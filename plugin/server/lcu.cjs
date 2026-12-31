'use strict';
// 自包含 LCU / 2999 客户端（零外部依赖，供插件后端独立子进程使用）
// 凭据探测复用 LeagueBuddy core/lcu/connection.js 的成熟路径：lockfile + 客户端日志。

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

function listDrives() {
  const out = ['C'];
  try {
    for (let i = 68; i <= 90; i++) {
      const d = String.fromCharCode(i) + ':\\';
      if (fs.existsSync(d)) out.push(String.fromCharCode(i));
    }
  } catch {}
  return out;
}

function lockfileCandidates(extraDir) {
  const rel = [
    'WeGameApps\\英雄联盟\\LeagueClient',
    'WeGameApps\\League of Legends\\LeagueClient',
    'Program Files\\Tencent\\英雄联盟\\LeagueClient',
    'Program Files (x86)\\Tencent\\英雄联盟\\LeagueClient',
    '腾讯游戏\\英雄联盟\\LeagueClient',
    'Tencent\\英雄联盟\\LeagueClient',
    'Games\\英雄联盟\\LeagueClient',
    'Riot Games\\League of Legends',
    'Program Files\\Riot Games\\League of Legends',
  ];
  const roots = [];
  for (const d of listDrives()) for (const r of rel) roots.push(path.join(`${d}\\`, r, 'lockfile'));
  for (const env of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    const b = process.env[env];
    if (b) {
      roots.push(path.join(b, 'Tencent', '英雄联盟', 'LeagueClient', 'lockfile'));
      roots.push(path.join(b, 'Riot Games', 'League of Legends', 'lockfile'));
    }
  }
  if (extraDir) roots.unshift(path.join(extraDir, 'lockfile'));
  return [...new Set(roots)];
}

function parseLockfile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return null;
    const parts = raw.split(':');
    const port = Number(parts[2]);
    const token = parts[3];
    if (!port || !token) return null;
    return { port, token, lockfile: file };
  } catch { return null; }
}

function fromClientLog(baseDir) {
  try {
    const file = path.join(baseDir, 'Logs', 'LeagueClientUx.log');
    const raw = fs.readFileSync(file, 'utf8').slice(0, 128 * 1024);
    const ports = [...raw.matchAll(/--app-port=(\d+)/g)];
    const tokens = [...raw.matchAll(/--remoting-auth-token=([^\s"&]+)/g)];
    const port = Number(ports.length ? ports[ports.length - 1][1] : 0);
    const token = tokens.length ? tokens[tokens.length - 1][1] : '';
    return port && token ? { port, token, log: file } : null;
  } catch { return null; }
}

function discoverLcu(extraDir) {
  for (const file of lockfileCandidates(extraDir)) {
    const hit = parseLockfile(file);
    if (hit) return hit;
    const base = path.dirname(file).replace(/[\\/]LeagueClient$/, '');
    const fromLog = fromClientLog(base);
    if (fromLog) return fromLog;
  }
  return null;
}

function rawRequest({ port, token, method = 'GET', reqPath, body, timeoutMs = 1500 }) {
  return new Promise((resolve, reject) => {
    const auth = 'Basic ' + Buffer.from(`riot:${token}`).toString('base64');
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = https.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      rejectUnauthorized: false,
      timeout: timeoutMs,
      headers: Object.assign(
        { Authorization: auth, Accept: 'application/json' },
        payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}
      ),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({ ok: true, status: res.statusCode, json, text });
        else reject(Object.assign(new Error(`LCU ${method} ${reqPath} -> ${res.statusCode}`), { status: res.statusCode, json }));
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function liveRequest(reqPath = '/liveclientdata/allgamedata', timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port: 2999, path: reqPath, method: 'GET',
      rejectUnauthorized: false, timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) return reject(new Error(`2999 ${reqPath} -> ${res.statusCode}`));
        try { resolve(JSON.parse(text)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

// 流程类 LCU 写接口白名单（绝不允许任意 URL / 游戏内角色操控）
const FLOW_WHITELIST = {
  'flow.accept': { method: 'POST', path: '/lol-matchmaking/v1/ready-check/accept' },
  'flow.decline': { method: 'POST', path: '/lol-matchmaking/v1/ready-check/decline' },
  'flow.start': { method: 'POST', path: '/lol-lobby/v2/lobby/matchmaking/search' },
  'flow.stop': { method: 'DELETE', path: '/lol-lobby/v2/lobby/matchmaking/search' },
  'flow.leave': { method: 'POST', path: '/lol-lobby/v2/lobby' },
};

async function execFlow(type, _lcu, payload = {}) {
  const spec = FLOW_WHITELIST[type];
  if (!spec) return { ok: false, message: `不支持的遥控指令：${type}` };
  const conn = discoverLcu(_lcu && _lcu.extraDir);
  if (!conn) return { ok: false, message: '未找到 LCU 凭据，请确认客户端已登录' };
  try {
    await rawRequest({ port: conn.port, token: conn.token, method: spec.method, reqPath: spec.path });
    return { ok: true, message: type };
  } catch (e) {
    return { ok: false, message: e && e.message ? e.message.slice(0, 120) : '执行失败' };
  }
}

module.exports = { discoverLcu, rawRequest, liveRequest, execFlow, FLOW_WHITELIST, lockfileCandidates };
