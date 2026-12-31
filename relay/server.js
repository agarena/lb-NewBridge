'use strict';
// LeagueBuddy 扫码投手机 · 公网中转服务（零外部依赖，Node >= 18）
//
// 与资料包原版的关键差异：
//   1. 会话由 PC 端 POST /session 申请，relay 下发 sid + 6 位数字匹配码 + 三类 token
//   2. 手机用 6 位码（或扫二维码，二维码内容即带码 URL）调用 POST /bind 换取凭证
//   3. 观看凭证(viewToken) 与 遥控凭证(controlToken) 分离；PC 可随时开关遥控权限
//   4. 会话硬过期 8 小时（不随推送滑动），到期后 PC 自动建新会话、手机必须重新扫码
//   5. /bind 限流防爆破 6 位码
//
// ── 协议 ───────────────────────────────────────────────────────────────
//   PC:
//     POST /session                -> { sid, code, pushToken, expiresAt, pageUrl }
//     POST /s/{sid}        [push]  -> 全量状态快照（每秒）
//     GET  /s/{sid}/cmds   [push]  -> ?since=N 拉取遥控指令
//     POST /s/{sid}/ack    [push]  -> { seq, ok, message } 回显执行结果
//     POST /s/{sid}/config [push]  -> { remoteEnabled } 开关遥控
//   手机:
//     POST /bind                   -> { code, deviceId } => { sid, viewToken, controlToken?, expiresAt }
//     GET  /s/{sid}        [view]  -> 快照（轮询兜底）
//     GET  /s/{sid}/events [view]  -> SSE 即时推送
//     POST /s/{sid}/cmds   [ctrl]  -> { type, ... } 下发遥控指令
//   token 可放 header（x-push-token / x-view-token / x-control-token）
//   或 query（p / v / k，SSE 用 EventSource 只能放 query）
// ── STATE_SCHEMA v1（同资料包）─────────────────────────────────────────
//   { v:1, phase, clock, teams:[{side,name,players:[{name,champion,level,k,d,a,cs,gold}]}],
//     events:[{t,type,text}], remoteEnabled?, lastAck? }

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULTS = {
  PORT: Number(process.env.PORT) || 8000,
  HOST: '0.0.0.0',
  SESSION_TTL_MS: Number(process.env.LB_SESSION_TTL_MS) || 8 * 60 * 60 * 1000, // 硬 8 小时
  TOMBSTONE_MS: 24 * 60 * 60 * 1000,
  MAX_BODY_BYTES: 256 * 1024,
  MAX_SUBS: 20,
  MAX_EVENTS: 40,
  MAX_DEVICES_PER_SESSION: 1, // 一机一码：一个匹配码只允许一台设备绑定
  MAX_CMDS: 200,
  BIND_WINDOW_MS: 10 * 60 * 1000,
  BIND_MAX_FAILS: 12,
  SESSION_CREATE_WINDOW_MS: 10 * 60 * 1000,
  SESSION_CREATE_MAX: 30,
};

const rand = (bytes) => crypto.randomBytes(bytes).toString('base64url');
const CODE_RE = /^\d{6}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function createServer(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const nowFn = cfg.now || (() => Date.now());
  /** @type {Map<string, any>} sid -> session */
  const sessions = new Map();
  /** @type {Map<string, string[]>} IP -> fail timestamps */
  const bindFails = new Map();
  /** @type {Map<string, number[]>} IP -> session-create timestamps */
  const createHits = new Map();
  const viewerDir = path.join(__dirname, 'viewer');

  const STATIC_FILES = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/style.css': ['style.css', 'text/css; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  };

  function sendJson(res, code, obj) {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify(obj));
  }

  function sendFile(res, name, type) {
    fs.readFile(path.join(viewerDir, name), (err, buf) => {
      if (err) return sendJson(res, 404, { error: 'not_found' });
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(buf);
    });
  }

  function readBody(req, cb) {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > cfg.MAX_BODY_BYTES) { req.destroy(); cb(new Error('too_large')); return; }
      chunks.push(c);
    });
    req.on('end', () => cb(null, Buffer.concat(chunks)));
    req.on('error', () => cb(new Error('aborted')));
  }

  function prune() {
    const now = nowFn();
    for (const [sid, s] of sessions) {
      if (now - s.expiresAt > cfg.TOMBSTONE_MS) sessions.delete(sid);
    }
    for (const [ip, ts] of bindFails) {
      const kept = ts.filter((t) => now - t < cfg.BIND_WINDOW_MS);
      if (kept.length) bindFails.set(ip, kept); else bindFails.delete(ip);
    }
    for (const [ip, ts] of createHits) {
      const kept = ts.filter((t) => now - t < cfg.SESSION_CREATE_WINDOW_MS);
      if (kept.length) createHits.set(ip, kept); else createHits.delete(ip);
    }
  }

  function clientIp(req) {
    const xf = req.headers['x-forwarded-for'];
    if (typeof xf === 'string' && xf.length) return xf.split(',')[0].trim().slice(0, 64);
    return (req.socket && req.socket.remoteAddress) || 'unknown';
  }

  function bindBlocked(ip) {
    const ts = bindFails.get(ip) || [];
    return ts.length >= cfg.BIND_MAX_FAILS;
  }

  function noteBindFail(ip) {
    const now = nowFn();
    const ts = (bindFails.get(ip) || []).filter((t) => now - t < cfg.BIND_WINDOW_MS);
    ts.push(now);
    bindFails.set(ip, ts);
  }

  function clearBindFails(ip) { bindFails.delete(ip); }

  function newCode() {
    for (let i = 0; i < 200; i++) {
      // 100000..999999，避免前导 0 带来的输入歧义
      const code = String(100000 + crypto.randomInt(0, 900000));
      let used = false;
      for (const s of sessions.values()) {
        if (s.code === code && nowFn() < s.expiresAt) { used = true; break; }
      }
      if (!used) return code;
    }
    return null;
  }

  function expireSession(s) {
    for (const r of s.clients) {
      try { r.write('event: expired\ndata: {"reason":"replaced"}\n\n'); r.end(); } catch {}
    }
    s.clients.clear();
    s.devices.clear();
    s.state = null;
    s.expiresAt = nowFn() - 1;
  }

  function newSession() {
    const now = nowFn();
    const code = newCode();
    if (!code) return null;
    // 单活会话：每站点只保留最新一个会话，旧会话与旧匹配码立即作废
    for (const old of sessions.values()) {
      if (old.expiresAt > now) expireSession(old);
    }
    const sid = rand(16);
    const s = {
      sid,
      code,
      pushToken: rand(24),
      createdAt: now,
      expiresAt: now + cfg.SESSION_TTL_MS,
      remoteEnabled: true,
      state: null,
      updatedAt: 0,
      pushAt: now,
      devices: new Map(), // viewToken -> { deviceId, controlToken }
      clients: new Set(), // SSE responses
      cmds: [],
      cmdSeq: 0,
      lastAck: null,
    };
    sessions.set(sid, s);
    return s;
  }

  function getLive(sid) {
    const s = sessions.get(sid);
    if (!s) return { status: 'none' };
    const now = nowFn();
    if (now >= s.expiresAt) {
      // 硬过期：关闭所有 SSE、清空设备与状态（必须重新扫码绑定）
      for (const res of s.clients) {
        try { res.write('event: expired\ndata: {"reason":"session_expired"}\n\n'); res.end(); } catch {}
      }
      s.clients.clear();
      s.devices.clear();
      s.state = null;
      return { status: 'expired' };
    }
    return { status: 'live', s };
  }

  function tokenOf(req, u, header, queryKey) {
    const h = req.headers[header];
    if (typeof h === 'string' && h) return h;
    const q = u.searchParams.get(queryKey);
    return typeof q === 'string' && q ? q : '';
  }

  function snapshot(s) {
    return {
      v: 1,
      updatedAt: s.updatedAt,
      remoteEnabled: s.remoteEnabled,
      lastAck: s.lastAck,
      state: s.state,
    };
  }

  function broadcast(s) {
    if (!s.clients.size) return;
    const frame = `data: ${JSON.stringify(snapshot(s))}\n\n`;
    for (const res of s.clients) {
      try { res.write(frame); } catch { s.clients.delete(res); }
    }
  }

  function handleEvents(req, res, u, s) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no',
    });
    if (s.clients.size >= cfg.MAX_SUBS) {
      res.write('event: full\ndata: {}\n\n');
      res.end();
      return;
    }
    if (s.updatedAt > 0) res.write(`data: ${JSON.stringify(snapshot(s))}\n\n`);
    s.clients.add(res);
    const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch {} }, 15000);
    req.on('close', () => { clearInterval(hb); s.clients.delete(res); });
  }

  const server = http.createServer((req, res) => {
    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch { return sendJson(res, 400, { error: 'bad_url' }); }
    const p = u.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, x-push-token, x-view-token, x-control-token',
      });
      return res.end();
    }

    if (req.method === 'GET' && p === '/healthz') {
      prune();
      return sendJson(res, 200, { ok: true, sessions: sessions.size, uptime: Math.floor(process.uptime()) });
    }

    const staticEntry = req.method === 'GET' ? STATIC_FILES[p] : undefined;
    if (staticEntry) return sendFile(res, staticEntry[0], staticEntry[1]);

    // PC 申请新会话（返回 6 位匹配码 + 三类 token）
    if (req.method === 'POST' && p === '/session') {
      prune();
      const ip = clientIp(req);
      const hits = (createHits.get(ip) || []).filter((t) => nowFn() - t < cfg.SESSION_CREATE_WINDOW_MS);
      if (hits.length >= cfg.SESSION_CREATE_MAX) return sendJson(res, 429, { error: 'rate_limited' });
      hits.push(nowFn());
      createHits.set(ip, hits);
      const s = newSession();
      if (!s) return sendJson(res, 503, { error: 'code_exhausted' });
      return sendJson(res, 200, {
        ok: true,
        sid: s.sid,
        code: s.code,
        pushToken: s.pushToken,
        expiresAt: s.expiresAt,
        ttlMs: cfg.SESSION_TTL_MS,
      });
    }

    // 手机用 6 位码绑定（扫码 = 自动填码走同一入口）
    if (req.method === 'POST' && p === '/bind') {
      prune();
      const ip = clientIp(req);
      if (bindBlocked(ip)) return sendJson(res, 429, { error: 'too_many_attempts', retryAfterSec: Math.ceil(cfg.BIND_WINDOW_MS / 1000) });
      return readBody(req, (err, buf) => {
        if (err) return sendJson(res, 413, { error: 'body_too_large' });
        let body;
        try { body = JSON.parse(buf.toString('utf8')); } catch { return sendJson(res, 400, { error: 'bad_json' }); }
        const code = String(body && body.code || '');
        if (!CODE_RE.test(code)) { noteBindFail(ip); return sendJson(res, 400, { error: 'bad_code' }); }
        let target = null;
        for (const s of sessions.values()) {
          if (s.code === code) { target = s; break; }
        }
        const live = target ? getLive(target.sid) : { status: 'none' };
        if (live.status !== 'live') { noteBindFail(ip); return sendJson(res, 410, { error: 'code_expired', needRescan: true }); }
        const s = live.s;
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.slice(0, 64) : '';
        if (s.devices.size >= cfg.MAX_DEVICES_PER_SESSION) {
          // 一机一码：已绑过别的设备就拒绝；同一设备重绑允许（换发新 token，收回旧 token）
          let owns = false;
          for (const d of s.devices.values()) if (deviceId && d.deviceId === deviceId) { owns = true; break; }
          if (!owns) return sendJson(res, 429, { error: 'device_limit' });
          s.devices.clear();
        }
        clearBindFails(ip);
        const viewToken = rand(24);
        const controlToken = s.remoteEnabled ? rand(24) : null;
        s.devices.set(viewToken, { deviceId, controlToken });
        return sendJson(res, 200, {
          ok: true,
          sid: s.sid,
          viewToken,
          controlToken,
          remoteEnabled: s.remoteEnabled,
          expiresAt: s.expiresAt,
        });
      });
    }

    // SSE 订阅
    const evMatch = p.match(/^\/s\/([A-Za-z0-9_-]{8,64})\/events$/);
    if (req.method === 'GET' && evMatch) {
      const live = getLive(evMatch[1]);
      if (live.status === 'expired') return sendJson(res, 410, { error: 'expired', needRescan: true });
      if (live.status === 'none') return sendJson(res, 404, { error: 'waiting' });
      const s = live.s;
      const vt = tokenOf(req, u, 'x-view-token', 'v');
      if (!vt || !s.devices.has(vt)) return sendJson(res, 403, { error: 'unauthorized' });
      return handleEvents(req, res, u, s);
    }

    // 状态推送 / 快照读取
    const sMatch = p.match(/^\/s\/([A-Za-z0-9_-]{8,64})$/);
    if (sMatch) {
      const live = getLive(sMatch[1]);
      if (live.status === 'expired') {
        return sendJson(res, 410, { error: 'expired', needRescan: true });
      }
      if (live.status === 'none') {
        return sendJson(res, req.method === 'POST' ? 404 : 404, { error: 'waiting' });
      }
      const s = live.s;
      if (req.method === 'POST') {
        const pt = tokenOf(req, u, 'x-push-token', 'p');
        if (pt !== s.pushToken) return sendJson(res, 403, { error: 'unauthorized' });
        return readBody(req, (err, buf) => {
          if (err) return sendJson(res, 413, { error: 'body_too_large' });
          let state;
          try { state = JSON.parse(buf.toString('utf8')); } catch { return sendJson(res, 400, { error: 'bad_json' }); }
          if (!state || typeof state !== 'object' || Array.isArray(state)) return sendJson(res, 400, { error: 'bad_state' });
          if (Array.isArray(state.events) && state.events.length > cfg.MAX_EVENTS) state.events = state.events.slice(-cfg.MAX_EVENTS);
          const now = nowFn();
          s.state = state;
          s.updatedAt = now;
          s.pushAt = now;
          broadcast(s);
          return sendJson(res, 200, { ok: true, viewers: s.clients.size, devices: s.devices.size, expiresAt: s.expiresAt });
        });
      }
      if (req.method === 'GET') {
        const vt = tokenOf(req, u, 'x-view-token', 'v');
        if (!vt || !s.devices.has(vt)) return sendJson(res, 403, { error: 'unauthorized' });
        return sendJson(res, 200, snapshot(s));
      }
    }

    // 遥控指令队列：手机 POST 下发，PC GET 拉取
    const cMatch = p.match(/^\/s\/([A-Za-z0-9_-]{8,64})\/cmds$/);
    if (cMatch) {
      const live = getLive(cMatch[1]);
      if (live.status === 'expired') return sendJson(res, 410, { error: 'expired', needRescan: true });
      if (live.status === 'none') return sendJson(res, 404, { error: 'waiting' });
      const s = live.s;
      if (req.method === 'POST') {
        const ct = tokenOf(req, u, 'x-control-token', 'k');
        if (!ct) return sendJson(res, 403, { error: 'unauthorized' });
        let dev = null;
        for (const d of s.devices.values()) { if (d.controlToken === ct) { dev = d; break; } }
        if (!dev) return sendJson(res, 403, { error: 'control_forbidden' });
        if (!s.remoteEnabled) return sendJson(res, 403, { error: 'remote_disabled' });
        return readBody(req, (err, buf) => {
          if (err) return sendJson(res, 413, { error: 'body_too_large' });
          let body;
          try { body = JSON.parse(buf.toString('utf8')); } catch { return sendJson(res, 400, { error: 'bad_json' }); }
          if (!body || typeof body.type !== 'string' || body.type.length > 64) return sendJson(res, 400, { error: 'bad_cmd' });
          s.cmdSeq += 1;
          const cmd = { seq: s.cmdSeq, type: body.type, payload: body.payload && typeof body.payload === 'object' ? body.payload : {}, at: nowFn() };
          s.cmds.push(cmd);
          if (s.cmds.length > cfg.MAX_CMDS) s.cmds = s.cmds.slice(-cfg.MAX_CMDS);
          return sendJson(res, 200, { ok: true, seq: cmd.seq });
        });
      }
      if (req.method === 'GET') {
        const pt = tokenOf(req, u, 'x-push-token', 'p');
        if (pt !== s.pushToken) return sendJson(res, 403, { error: 'unauthorized' });
        const since = Number(u.searchParams.get('since') || 0) || 0;
        return sendJson(res, 200, { ok: true, cmds: s.cmds.filter((c) => c.seq > since), cursor: s.cmdSeq });
      }
    }

    // 指令执行回显（PC -> relay -> 手机）
    if (req.method === 'POST' && p.match(/^\/s\/([A-Za-z0-9_-]{8,64})\/ack$/)) {
      const sid = p.split('/')[2];
      const live = getLive(sid);
      if (live.status !== 'live') return sendJson(res, live.status === 'expired' ? 410 : 404, { error: live.status });
      const s = live.s;
      const pt = tokenOf(req, u, 'x-push-token', 'p');
      if (pt !== s.pushToken) return sendJson(res, 403, { error: 'unauthorized' });
      return readBody(req, (err, buf) => {
        if (err) return sendJson(res, 413, { error: 'body_too_large' });
        let body;
        try { body = JSON.parse(buf.toString('utf8')); } catch { return sendJson(res, 400, { error: 'bad_json' }); }
        if (!body || typeof body.seq !== 'number') return sendJson(res, 400, { error: 'bad_ack' });
        s.lastAck = { seq: body.seq, ok: !!body.ok, message: typeof body.message === 'string' ? body.message.slice(0, 200) : '', at: nowFn() };
        broadcast(s);
        return sendJson(res, 200, { ok: true });
      });
    }

    // 关闭会话（PC 面板停止服务时立即作废旧匹配码）
    if (req.method === 'POST' && p.match(/^\/s\/([A-Za-z0-9_-]{8,64})\/close$/)) {
      const sid = p.split('/')[2];
      const s = sessions.get(sid);
      const pt = tokenOf(req, u, 'x-push-token', 'p');
      if (!s || pt !== s.pushToken) return sendJson(res, 403, { error: 'unauthorized' });
      for (const r of s.clients) {
        try { r.write('event: expired\ndata: {"reason":"closed"}\n\n'); r.end(); } catch {}
      }
      s.clients.clear();
      s.devices.clear();
      s.state = null;
      s.expiresAt = nowFn() - 1;
      return sendJson(res, 200, { ok: true });
    }

    // 遥控权限开关（PC）
    if (req.method === 'POST' && p.match(/^\/s\/([A-Za-z0-9_-]{8,64})\/config$/)) {
      const sid = p.split('/')[2];
      const live = getLive(sid);
      if (live.status !== 'live') return sendJson(res, live.status === 'expired' ? 410 : 404, { error: live.status });
      const s = live.s;
      const pt = tokenOf(req, u, 'x-push-token', 'p');
      if (pt !== s.pushToken) return sendJson(res, 403, { error: 'unauthorized' });
      return readBody(req, (err, buf) => {
        if (err) return sendJson(res, 413, { error: 'body_too_large' });
        let body;
        try { body = JSON.parse(buf.toString('utf8')); } catch { return sendJson(res, 400, { error: 'bad_json' }); }
        if (body && typeof body.remoteEnabled === 'boolean') {
          s.remoteEnabled = body.remoteEnabled;
          if (!s.remoteEnabled) {
            for (const d of s.devices.values()) d.controlToken = null; // 撤销已下发遥控凭证
          }
          broadcast(s);
        }
        return sendJson(res, 200, { ok: true, remoteEnabled: s.remoteEnabled });
      });
    }

    sendJson(res, 404, { error: 'not_found' });
  });

  server.on('uncaughtException', (err) => console.error('[relay] uncaught:', err && err.message));
  return { server, sessions, cfg };
}

if (require.main === module) {
  const { server, cfg } = createServer();
  server.listen(cfg.PORT, cfg.HOST, () => console.log(`[relay] listening on ${cfg.HOST}:${cfg.PORT}`));
}

module.exports = { createServer, DEFAULTS };
