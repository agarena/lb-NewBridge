'use strict';
// 自包含 LCU / 2999 客户端（零外部依赖，供插件后端独立子进程使用）
// 凭据探测复用 LeagueBuddy core/lcu/connection.js 的成熟路径：lockfile + 客户端日志。

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

function listDrives() {
  // 注意返回带冒号的盘符（'C:' / 'D:'），否则拼出来的是相对路径 C\WeGameApps\... 永远找不到
  const out = ['C:'];
  try {
    for (let i = 68; i <= 90; i++) {
      const d = String.fromCharCode(i) + ':';
      if (fs.existsSync(d + '\\')) out.push(d);
    }
  } catch {}
  return out;
}

const CLIENT_DIRS = [
  'WeGameApps\\英雄联盟\\LeagueClient',
  'WeGameApps\\League of Legends\\LeagueClient',
  'Program Files\\Tencent\\英雄联盟\\LeagueClient',
  'Program Files (x86)\\Tencent\\英雄联盟\\LeagueClient',
  '腾讯游戏\\英雄联盟\\LeagueClient',
  'Tencent\\英雄联盟\\LeagueClient',
  'Games\\英雄联盟\\LeagueClient',
  'Game\\英雄联盟\\LeagueClient',
  'LOL\\LeagueClient',
  'Riot Games\\League of Legends',
  'Program Files\\Riot Games\\League of Legends',
  'Program Files (x86)\\Riot Games\\League of Legends',
  'Games\\Riot Games\\League of Legends',
];

function lockfileCandidates(extraDir) {
  const roots = [];
  for (const d of listDrives()) for (const r of CLIENT_DIRS) roots.push(path.join(`${d}\\`, r, 'lockfile'));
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

// 读客户端日志开头 128KB：启动参数（--app-port / --remoting-auth-token）就在最前面
function parseClientLog(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = Math.min(fs.fstatSync(fd).size, 128 * 1024);
    const buf = Buffer.alloc(size);
    const read = fs.readSync(fd, buf, 0, size, 0);
    const raw = buf.toString('utf8', 0, read);
    const ports = [...raw.matchAll(/--app-port=(\d+)/g)];
    const tokens = [...raw.matchAll(/--remoting-auth-token=([^\s"&]+)/g)];
    const port = Number(ports.length ? ports[ports.length - 1][1] : 0);
    const token = tokens.length ? tokens[tokens.length - 1][1] : '';
    return port && token ? { port, token, log: file } : null;
  } catch {
    return null;
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }
}

// 国服 lockfile 常为空文件：客户端会把启动参数写进自己的日志。
// 日志可能在 <目录>/Logs/LeagueClientUx.log，也可能是 <LeagueClient 目录>/2026-.._LeagueClientUx.log，取最新的一份。
function fromClientLog(baseDir) {
  const dirs = [path.join(baseDir, 'Logs'), baseDir, path.join(baseDir, 'LeagueClient', 'Logs'), path.join(baseDir, 'LeagueClient')];
  for (const dir of dirs) {
    let best = null;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/LeagueClientUx\.log$/i.test(name)) continue;
        const file = path.join(dir, name);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(file).mtimeMs; } catch { continue; }
        if (!best || mtimeMs > best.mtimeMs) best = { file, mtimeMs };
      }
    } catch { continue; }
    if (!best) continue;
    const hit = parseClientLog(best.file);
    if (hit) return hit;
  }
  return null;
}

function discoverLcu(extraDir) {
  const tried = new Set();
  for (const file of lockfileCandidates(extraDir)) {
    if (tried.has(file)) continue;
    tried.add(file);
    const hit = parseLockfile(file);
    if (hit) return hit;
    const clientDir = path.dirname(file);
    const base = clientDir.replace(/[\\/]LeagueClient$/i, '');
    const fromLog = fromClientLog(base) || fromClientLog(clientDir);
    if (fromLog) return fromLog;
  }
  if (extraDir) {
    const hit = fromClientLog(String(extraDir));
    if (hit) return hit;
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
  // 离开房间：正常房间走 DELETE lobby；选人阶段该接口会 405，回退到「退出选人」
  'flow.leave': {
    method: 'DELETE', path: '/lol-lobby/v2/lobby',
    fallback: [{ method: 'POST', path: '/lol-lobby-team-builder/champ-select/v1/session/quit' }],
  },
};

async function execFlow(type, _lcu, payload = {}) {
  const spec = FLOW_WHITELIST[type];
  if (!spec) return { ok: false, message: `不支持的遥控指令：${type}` };
  const conn = discoverLcu(_lcu && _lcu.extraDir);
  if (!conn) return { ok: false, message: '未找到 LCU 凭据，请确认客户端已登录' };
  const attempts = [{ method: spec.method, path: spec.path }, ...(spec.fallback || [])];
  let lastErr = null;
  for (const a of attempts) {
    try {
      await rawRequest({ port: conn.port, token: conn.token, method: a.method, reqPath: a.path });
      return { ok: true, message: type };
    } catch (e) {
      lastErr = e;
    }
  }
  return { ok: false, message: lastErr && lastErr.message ? lastErr.message.slice(0, 120) : '执行失败' };
}

module.exports = { discoverLcu, rawRequest, liveRequest, execFlow, FLOW_WHITELIST, lockfileCandidates };
