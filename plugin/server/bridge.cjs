'use strict';
// 扫码投手机核心编排：会话管理、1 秒推流、指令轮询执行、自动规则、8 小时轮换。
// 纯单进程，所有定时器收在实例内，stop() 全部清理，随 LB 退出而退出。

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { collect } = require('./collector.cjs');
const { discoverLcu, rawRequest, execFlow, FLOW_WHITELIST } = require('./lcu.cjs');
const qr = require('./qr.cjs');

function reqJson(urlStr, { method = 'GET', body, headers = {}, timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { return reject(new Error('bad_url')); }
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = mod.request({
      host: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method, timeout: timeoutMs,
      headers: Object.assign({ Accept: 'application/json' },
        payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
        headers),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, json, text, ok: res.statusCode >= 200 && res.statusCode < 300 });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function defaultRelay() {
  return process.env.LB_RELAY_URL || '';
}

function createBridge({ log = () => {}, storage = null, lcuExtraDir = '', dataDir = '' } = {}) {
  let relayBaseUrl = defaultRelay();
  let running = false;
  let session = null; // { sid, code, pushToken, expiresAt }
  let pushTimer = null;
  let cmdCursor = 0;
  let pushCount = 0;
  let lastError = '';
  let lastAck = null;
  let lastAutoAcceptAt = 0;
  let busy = false;
  let deviceId = 'lb-phone-bridge-' + Math.random().toString(36).slice(2, 10);
  const autoRules = { autoAccept: false, autoSurrenderOff: true };
  const configFile = dataDir ? path.join(dataDir, 'config.json') : '';

  // 中转地址既可以是裸域名（自建/其他托管），也可以是带 ?sharecode= 的分享链接
  // （WorkBuddy 站点托管会在网关层校验 sharecode：查询参数或 __wb_rsc cookie，二者其一）
  function splitBase(raw) {
    const s = String(raw || '').trim();
    if (!s) return { origin: '', sharecode: '' };
    try {
      const u = new URL(s);
      const sc = u.searchParams.get('sharecode') || '';
      const origin = (u.origin + u.pathname).replace(/\/+$/, '');
      return { origin, sharecode: sc };
    } catch {
      return { origin: s.replace(/\/+$/, ''), sharecode: '' };
    }
  }

  function base() { return splitBase(relayBaseUrl).origin; }
  function sharecode() { return splitBase(relayBaseUrl).sharecode; }
  // 给每个中转请求带上 sharecode（无 sharecode 时原样返回）
  function api(pth) {
    const b = base();
    if (!b) return '';
    const sc = sharecode();
    if (!sc) return `${b}${pth}`;
    const sep = pth.includes('?') ? '&' : '?';
    return `${b}${pth}${sep}sharecode=${encodeURIComponent(sc)}`;
  }
  function pairUrl(code) {
    const b = base();
    if (!b) return '';
    const sc = sharecode();
    return sc ? `${b}/?sharecode=${encodeURIComponent(sc)}#c=${code}` : `${b}/#c=${code}`;
  }
  function qrSvg(code) { return pairUrl(code) ? qr.toSvg(pairUrl(code), { scale: 6, border: 4 }) : ''; }

  function status() {
    return {
      running,
      relayBaseUrl: String(relayBaseUrl || '').trim(),
      configured: !!base(),
      code: session ? session.code : '',
      pairUrl: session ? pairUrl(session.code) : '',
      expiresAt: session ? session.expiresAt : 0,
      expiresInSec: session ? Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000)) : 0,
      remoteEnabled: true,
      pushCount,
      lastError,
      lastAck,
      autoRules: { ...autoRules },
    };
  }

  function readConfigFile() {
    if (!configFile) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      return raw && typeof raw === 'object' ? raw : null;
    } catch { return null; }
  }

  function persist() {
    const cfg = { relayBaseUrl: String(relayBaseUrl || '').trim(), autoRules: { ...autoRules } };
    if (configFile) {
      try {
        fs.mkdirSync(path.dirname(configFile), { recursive: true });
        fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      } catch {}
    }
    if (storage) {
      try { storage.set('bridge_config', cfg); } catch {}
    }
  }

  function applyConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    if (typeof cfg.relayBaseUrl === 'string' && cfg.relayBaseUrl && !process.env.LB_RELAY_URL) relayBaseUrl = cfg.relayBaseUrl;
    const rules = cfg.autoRules && typeof cfg.autoRules === 'object' ? cfg.autoRules : cfg;
    if (rules && typeof rules.autoAccept === 'boolean') autoRules.autoAccept = rules.autoAccept;
    if (rules && typeof rules.autoSurrenderOff === 'boolean') autoRules.autoSurrenderOff = rules.autoSurrenderOff;
  }

  function load() {
    // 配置优先级：环境变量 LB_RELAY_URL > data/config.json（安装脚本可写）> 宿主 storage
    applyConfig(readConfigFile());
    if (storage && typeof storage.get === 'function') {
      try {
        const cfg = storage.get('bridge_config');
        if (cfg && typeof cfg.then === 'function') cfg.then(applyConfig).catch(() => {});
        else applyConfig(cfg);
      } catch {}
    }
  }

  async function ensureSession(force = false) {
    if (!base()) { lastError = '未配置中转地址'; return null; }
    const now = Date.now();
    if (!force && session && now < session.expiresAt - 5000) return session;
    if (session && !force && now >= session.expiresAt) {
      // 8 小时硬到期：手机必须重新扫码，旧会话不再续期
      log('info', '配对 8 小时到期，等待 PC 重新申请匹配码');
    }
    const res = await reqJson(api('/session'), {
      method: 'POST',
      body: { deviceId },
    });
    if (!res.ok || !res.json || !res.json.ok) {
      throw new Error(`申请会话失败：${res.status} ${res.json && res.json.error || ''}`);
    }
    session = {
      sid: res.json.sid,
      code: res.json.code,
      pushToken: res.json.pushToken,
      expiresAt: res.json.expiresAt,
    };
    cmdCursor = 0;
    lastError = '';
    log('info', `新匹配码 ${session.code}，有效期 8 小时，二维码 ${pairUrl(session.code)}`);
    return session;
  }

  function pushHeaders() { return { 'x-push-token': session.pushToken }; }

  async function pushOnce() {
    if (!running || !base()) return;
    if (!session || Date.now() >= session.expiresAt - 2000) {
      await ensureSession(true);
      if (!session) return;
    }
    let phase = 'game';
    let state = null;
    try {
      const conn = discoverLcu(lcuExtraDir);
      if (conn) {
        try {
          const gf = await rawRequest({ port: conn.port, token: conn.token, reqPath: '/lol-gameflow/v1/session', timeoutMs: 1000 });
          const rawPhase = gf && gf.json && gf.json.phase;
          if (rawPhase === 'ReadyCheck') phase = 'readycheck';
          else if (rawPhase === 'ChampSelect') phase = 'champselect';
          else if (rawPhase === 'Lobby') phase = 'lobby';
          else if (rawPhase === 'InProgress') phase = 'game';
          else phase = 'lobby';
        } catch {}
      }
      state = await collect({ phase });
    } catch {
      phase = 'waiting';
      state = { v: 1, phase: 'waiting', clock: 0, teams: [], events: [] };
    }
    state.autoRules = { ...autoRules };
    const res = await reqJson(api(`/s/${session.sid}`), {
      method: 'POST', body: state, headers: pushHeaders(), timeoutMs: 4000,
    });
    if (res.status === 410) {
      // 会话过期：轮换新码，手机需重新扫码
      session = null;
      await ensureSession(true);
      return;
    }
    if (!res.ok) throw new Error(`推送失败 ${res.status}`);
    pushCount += 1;
    lastError = '';
  }

  async function pollCommands() {
    if (!running || !session) return;
    const res = await reqJson(api(`/s/${session.sid}/cmds?since=${cmdCursor}`), {
      headers: pushHeaders(), timeoutMs: 4000,
    });
    if (res.status === 410) { session = null; await ensureSession(true); return; }
    if (!res.ok || !res.json || !Array.isArray(res.json.cmds)) return;
    for (const cmd of res.json.cmds) {
      if (cmd.seq <= cmdCursor) continue;
      cmdCursor = cmd.seq;
      await executeCommand(cmd);
    }
  }

  async function executeCommand(cmd) {
    const type = String(cmd.type || '');
    const payload = cmd.payload || {};
    let result = { ok: false, message: `未知指令：${type}` };
    try {
      if (type === 'flow.rescan') {
        await ensureSession(true);
        result = { ok: true, message: '已刷新匹配码，请重新扫码' };
      } else if (type === 'flow.auto') {
        if (typeof payload.autoAccept === 'boolean') autoRules.autoAccept = payload.autoAccept;
        if (typeof payload.autoSurrenderOff === 'boolean') autoRules.autoSurrenderOff = payload.autoSurrenderOff;
        persist();
        result = { ok: true, message: '自动规则已更新' };
      } else if (FLOW_WHITELIST[type]) {
        result = await execFlow(type, { extraDir: lcuExtraDir }, payload);
      }
    } catch (e) {
      result = { ok: false, message: e && e.message ? e.message.slice(0, 120) : '执行异常' };
    }
    lastAck = { seq: cmd.seq, ok: result.ok, message: result.message, at: Date.now() };
    log('info', `遥控 #${cmd.seq} ${type} -> ${result.ok ? 'ok' : result.message}`);
    try {
      await reqJson(api(`/s/${session.sid}/ack`), {
        method: 'POST', body: lastAck, headers: pushHeaders(), timeoutMs: 3000,
      });
    } catch {}
  }

  async function autoRulesTick() {
    if (!running || !autoRules.autoAccept) return;
    const now = Date.now();
    if (now - lastAutoAcceptAt < 2000) return;
    try {
      const conn = discoverLcu(lcuExtraDir);
      if (!conn) return;
      const gf = await rawRequest({ port: conn.port, token: conn.token, reqPath: '/lol-gameflow/v1/session', timeoutMs: 1000 });
      if (gf && gf.json && gf.json.phase === 'ReadyCheck') {
        lastAutoAcceptAt = now;
        await execFlow('flow.accept', { extraDir: lcuExtraDir });
        log('info', '自动规则：已接受对局');
      }
    } catch {}
  }

  async function tick() {
    if (!running || busy) return;
    busy = true;
    try {
      await ensureSession(false);
      await pushOnce();
      await pollCommands();
      await autoRulesTick();
    } catch (e) {
      lastError = e && e.message ? e.message.slice(0, 160) : '运行异常';
      if (pushCount % 15 === 0) log('warn', lastError);
    } finally {
      busy = false;
    }
  }

  async function start() {
    if (running) return status();
    load();
    if (!base()) {
      lastError = '请先在面板配置中转地址';
      return status();
    }
    running = true;
    lastError = '';
    try { await ensureSession(true); } catch (e) { lastError = e.message; }
    await tick();
    pushTimer = setInterval(tick, 1000);
    log('info', '扫码投手机服务已启动');
    return status();
  }

  async function stop() {
    if (!running && !pushTimer) return status();
    running = false;
    if (pushTimer) { clearInterval(pushTimer); pushTimer = null; }
    if (session && base()) {
      try { await reqJson(api(`/s/${session.sid}/close`), { method: 'POST', headers: pushHeaders(), timeoutMs: 2000 }); } catch {}
    }
    session = null;
    pushCount = 0;
    cmdCursor = 0;
    lastAck = null;
    log('info', '扫码投手机服务已停止');
    return status();
  }

  async function setRelayUrl(url) {
    relayBaseUrl = String(url || '').trim().replace(/\/+$/, '');
    persist();
    lastError = '';
    if (running) {
      if (session && base()) {
        try { await reqJson(api(`/s/${session.sid}/close`), { method: 'POST', headers: pushHeaders(), timeoutMs: 2000 }); } catch {}
      }
      session = null;
      await ensureSession(true);
      await tick();
    }
    return status();
  }

  function setAutoRules(patch) {
    if (patch && typeof patch === 'object') {
      if (typeof patch.autoAccept === 'boolean') autoRules.autoAccept = patch.autoAccept;
      if (typeof patch.autoSurrenderOff === 'boolean') autoRules.autoSurrenderOff = patch.autoSurrenderOff;
    }
    persist();
    return status();
  }

  function dispose() {
    running = false;
    if (pushTimer) { clearInterval(pushTimer); pushTimer = null; }
    session = null;
  }

  load();
  return { start, stop, status, setRelayUrl, setAutoRules, dispose, ensureSession, executeCommand, base, pairUrl };
}

module.exports = { createBridge, reqJson, defaultRelay, qr };
