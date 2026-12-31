'use strict';
// 扫码投手机（lb-newbridge）· 插件后端入口（独立子进程，Node IPC）
// 环境变量（宿主注入）：LB_PLUGIN_ID / LB_PLUGIN_DIR / LB_PLUGIN_DATA_DIR / LB_PLUGIN_CACHE_DIR / LB_PLUGIN_API_VERSION
// 协议见 docs/plugins/README.md 5.3。
// 生命周期：随 LB 宿主进程启动，收到 deactivate / disconnect / SIGTERM 立即停定时器、关闭本地服务并退出，不留孙进程。

const fs = require('node:fs');
const path = require('node:path');
const { createService } = require('./server/app.cjs');

const pluginDir = process.env.LB_PLUGIN_DIR || __dirname;
const dataDir = process.env.LB_PLUGIN_DATA_DIR || path.join(pluginDir, 'data');
const cacheDir = process.env.LB_PLUGIN_CACHE_DIR || path.join(pluginDir, 'cache');
const pluginId = process.env.LB_PLUGIN_ID || 'lb-newbridge';

function log(level, message) {
  try {
    const lv = level === 'error' || level === 'warn' ? level : 'info';
    const line = `[${pluginId}][${lv}] ${message}`;
    if (lv === 'error') console.error(line);
    else if (lv === 'warn') console.warn(line);
    else console.log(line);
  } catch (_) {}
}

function send(message) {
  if (typeof process.send !== 'function' || process.connected === false) return false;
  try { process.send(message); return true; } catch (_) { return false; }
}

let service = null;
let info = null;
let shuttingDown = false;
const pendingHost = new Map();
let hostSeq = 0;

function hostRpc(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++hostSeq;
    pendingHost.set(id, { resolve, reject });
    if (!send({ type: 'host-request', id, method, params })) {
      pendingHost.delete(id);
      reject(new Error('IPC 不可用'));
    }
    setTimeout(() => {
      if (pendingHost.has(id)) { pendingHost.delete(id); reject(new Error('host timeout')); }
    }, 5000).unref();
  });
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const finish = () => setTimeout(() => process.exit(0), 20).unref();
  if (service) service.close().then(finish).catch(finish);
  else finish();
}

async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'host-response') {
      const p = pendingHost.get(msg.id);
      if (!p) return;
      pendingHost.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'host error'), { code: msg.error.code }));
      else p.resolve(msg.result);
      return;
    }
    if (msg.type === 'event') {
      const name = String(msg.name || '');
      if (name === 'cache.cleared' || name === 'cache.clear') {
        try { /* 无采集缓存，仅保活 */ } catch (_) {}
      }
      return;
    }
    if (msg.type !== 'request') return;
    const id = msg.id;
    const method = String(msg.method || '');
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    try {
      let result;
      switch (method) {
        case 'server.info': result = info; break;
        case 'ping': result = { ok: true, at: Date.now() }; break;
        case 'bridge.status': result = service.bridge.status(); break;
        case 'bridge.start': result = await service.bridge.start(); break;
        case 'bridge.stop': result = await service.bridge.stop(); break;
        case 'bridge.setRelayUrl': result = await service.bridge.setRelayUrl(params.url); break;
        case 'bridge.setAutoRules': result = service.bridge.setAutoRules(params.rules); break;
        case 'bridge.rescan': result = await service.bridge.ensureSession(true) && service.bridge.status(); break;
        case 'onCacheClear':
        case 'cache.clear': result = { ok: true }; break;
        case 'deactivate':
          send({ type: 'response', id, result: { ok: true } });
          shutdown();
          return;
        default:
          throw Object.assign(new Error(`未知方法：${method}`), { code: 'METHOD_NOT_FOUND' });
      }
      send({ type: 'response', id, result: result === undefined ? null : result });
    } catch (err) {
      send({
        type: 'response', id,
        error: { message: (err && err.message) || '插件后端错误', code: (err && err.code) || 'BACKEND_ERROR' },
      });
    }
}

function serviceMakeStorage() {
  return {
    get(key) { return hostRpc('storage.get', { key }).then((r) => r && r.value).catch(() => null); },
    set(key, value) { return hostRpc('storage.set', { key, value }).catch(() => {}); },
  };
}

async function start() {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
  } catch (err) { log('warn', `创建目录失败：${err && err.message}`); }

  process.on('message', handleMessage);
  const storage = serviceMakeStorage();
  service = createService({ log, storage, dataDir });
  info = await service.listen();
  log('info', `本地服务已启动：${info.baseUrl}`);

  if (typeof process.send !== 'function') console.log('LB_PLUGIN_SERVER_INFO ' + JSON.stringify(info));
  send({ type: 'ready' });

  // LB 启动后自动开始推流（若已配置中转地址）；面板仍可独立停止/启动
  if (service.bridge.status().configured) {
    service.bridge.start().catch((err) => log('warn', `自动启动失败：${err && err.message}`));
  }
}

process.on('disconnect', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', (err) => log('error', `uncaughtException：${err && err.stack ? err.stack : err}`));
process.on('unhandledRejection', (err) => log('error', `unhandledRejection：${err && err.stack ? err.stack : err}`));

start().catch((err) => { log('error', `启动失败：${err && err.stack ? err.stack : err}`); process.exit(1); });
