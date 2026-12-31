'use strict';
// 插件本地 HTTP 服务（仅 127.0.0.1 随机端口 + token），供沙箱面板读取数据与二维码。
// 面板 UI 的 CSP 只允许连 127.0.0.1，所有网络/二维码/控制都经此服务与后端 IPC。

const http = require('node:http');
const crypto = require('node:crypto');
const { createBridge } = require('./bridge.cjs');

function createService({ log = () => {}, storage = null, lcuExtraDir = '', dataDir = '' } = {}) {
  const token = crypto.randomBytes(24).toString('base64url');
  const bridge = createBridge({ log, storage, lcuExtraDir, dataDir });
  let server = null;

  function ok(res, obj) {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify(obj));
  }
  function err(res, code, message) {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({ error: message || 'error' }));
  }

  const handler = (req, res) => {
    let u;
    try { u = new URL(req.url, 'http://127.0.0.1'); } catch { return err(res, 400, 'bad_url'); }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, x-token',
      });
      return res.end();
    }
    const t = req.headers['x-token'] || u.searchParams.get('t');
    if (t !== token) return err(res, 403, 'unauthorized');
    const p = u.pathname;

    if (req.method === 'GET' && p === '/status') return ok(res, bridge.status());
    if (req.method === 'GET' && p === '/qr.svg') {
      const st = bridge.status();
      if (!st.pairUrl) return err(res, 404, 'no_session');
      const svg = require('./qr.cjs').toSvg(st.pairUrl, { scale: 6, border: 4 });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      return res.end(svg);
    }
    if (p === '/action' && req.method === 'POST') {
      let chunks = [], size = 0;
      req.on('data', (c) => { size += c.length; if (size > 65536) { req.destroy(); return; } chunks.push(c); });
      req.on('end', async () => {
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return err(res, 400, 'bad_json'); }
        const act = body && body.action;
        try {
          let result;
          switch (act) {
            case 'start': result = await bridge.start(); break;
            case 'stop': result = await bridge.stop(); break;
            case 'rescan': result = await bridge.ensureSession(true) && bridge.status(); break;
            case 'setRelayUrl': result = await bridge.setRelayUrl(body.url); break;
            case 'setAutoRules': result = bridge.setAutoRules(body.rules); break;
            default: return err(res, 400, 'unknown_action');
          }
          return ok(res, result);
        } catch (e) {
          return err(res, 500, e && e.message ? e.message : 'action_failed');
        }
      });
      return;
    }
    err(res, 404, 'not_found');
  };

  async function listen() {
    server = http.createServer(handler);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    return { baseUrl: `http://127.0.0.1:${addr.port}`, token, qrUrl: `http://127.0.0.1:${addr.port}/qr.svg?t=${token}` };
  }

  async function close() {
    bridge.dispose();
    if (server) {
      const s = server;
      server = null;
      await new Promise((resolve) => { try { s.close(resolve); } catch { resolve(); } });
    }
  }

  // 宿主 storage API 适配器
  function makeHostStorage(rpc) {
    return {
      get(key) { return rpc('storage.get', { key }).then((r) => r && r.value).catch(() => null); },
      set(key, value) { return rpc('storage.set', { key, value }).catch(() => {}); },
    };
  }

  return { listen, close, bridge, token, makeHostStorage };
}

module.exports = { createService };
