'use strict';
// 模拟宿主 fork 插件后端，验证 IPC 协议与生命周期
// 运行：node tests/ipc-smoke.test.cjs

const assert = require('node:assert/strict');
const path = require('node:path');
const { fork } = require('node:child_process');

const mainPath = path.join(__dirname, '..', 'plugin', 'main.cjs');

function waitReady(child) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ready timeout')), 10000);
    child.on('message', (msg) => {
      if (msg && msg.type === 'ready') { clearTimeout(t); resolve(); }
    });
    child.on('exit', (code) => { clearTimeout(t); reject(new Error('exited early ' + code)); });
  });
}
function rpc(child, method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const t = setTimeout(() => reject(new Error('rpc timeout ' + method)), 6000);
    const onMsg = (msg) => {
      if (!msg || msg.id !== id || msg.type !== 'response') return;
      clearTimeout(t);
      child.off('message', onMsg);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    };
    child.on('message', onMsg);
    child.send({ type: 'request', id, method, params });
  });
}

async function main() {
  const child = fork(mainPath, [], {
    cwd: path.join(__dirname, '..', 'plugin'),
    env: { ...process.env, LB_PLUGIN_ID: 'lb-newbridge', LB_PLUGIN_DIR: path.join(__dirname, '..', 'plugin') },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  await waitReady(child);
  const info = await rpc(child, 'server.info');
  assert.ok(info.baseUrl && info.token, 'server.info');
  const st = await rpc(child, 'bridge.status');
  assert.equal(st.running, false);
  assert.ok('autoRules' in st);
  const rules = await rpc(child, 'bridge.setAutoRules', { rules: { autoAccept: true } });
  assert.equal(rules.autoRules.autoAccept, true);
  console.log('[IPC] ready / server.info / bridge.status / setAutoRules ok');

  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const res = await rpc(child, 'deactivate');
  assert.equal(res.ok, true);
  const code = await exited;
  assert.equal(code, 0);
  console.log('[IPC] deactivate -> clean exit code', code);
  console.log('\nIPC SMOKE PASSED');
}

main().catch((e) => { console.error('IPC FAILED:', e); process.exit(1); });
