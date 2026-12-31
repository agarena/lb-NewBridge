'use strict';
// 端到端联调：真实 relay 进程（前面套一层模拟站点托管网关）+ 插件本地服务 + 模拟手机
// 运行：node scripts/test-e2e.cjs

const assert = require('node:assert/strict');
const http = require('node:http');
const { createServer } = require('../relay/server.js');
const { createService } = require('../plugin/server/app.cjs');
const { reqJson } = require('../plugin/server/bridge.cjs');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// 模拟 WorkBuddy 站点托管网关：没带 sharecode（且没有 __wb_rsc cookie）一律 403
function startGate(relayPort, sc) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://gate.local');
    const ok = u.searchParams.get('sharecode') === sc || /(?:^|;\s*)__wb_rsc=/.test(req.headers.cookie || '');
    if (!ok) {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<h1>403 link incomplete</h1>');
    }
    const preq = http.request({
      host: '127.0.0.1', port: relayPort, path: u.pathname + u.search, method: req.method, headers: req.headers,
    }, (pres) => { res.writeHead(pres.statusCode, pres.headers); pres.pipe(res); });
    preq.on('error', () => { try { res.destroy(); } catch {} });
    req.pipe(preq);
  });
  return listen(server).then((port) => ({ server, port }));
}

async function main() {
  const { server: relayServer } = createServer({ SESSION_TTL_MS: 8 * 3600 * 1000 });
  const relayPort = await listen(relayServer);

  const SC = 'GATE123';
  const gate = await startGate(relayPort, SC);
  const gateBase = `http://127.0.0.1:${gate.port}`;
  const relayBase = `${gateBase}/?sharecode=${SC}`;

  const mem = {};
  const storage = { get: (k) => mem[k] || null, set: (k, v) => { mem[k] = v; } };
  const svc = createService({ log: () => {}, storage });
  const info = await svc.listen();

  // 配置中转地址（完整分享链接）-> 启动后端
  let st = await reqJson(`${info.baseUrl}/action`, { method: 'POST', body: { action: 'setRelayUrl', url: relayBase }, headers: { 'x-token': info.token } });
  assert.equal(st.ok, true, 'setRelayUrl');
  assert.equal(st.json.relayBaseUrl, relayBase, 'relayBaseUrl 原样保存（含 sharecode）');

  // 网关门禁：不带 sharecode 的请求被打回 403
  const blocked = await reqJson(`${gateBase}/session`, { method: 'POST', body: {} });
  assert.equal(blocked.status, 403, 'gate blocks request without sharecode');

  st = await reqJson(`${info.baseUrl}/action`, { method: 'POST', body: { action: 'start' }, headers: { 'x-token': info.token } });
  assert.equal(st.ok, true, 'start');
  assert.equal(st.json.running, true);
  assert.match(st.json.code, /^\d{6}$/);
  assert.match(st.json.pairUrl, new RegExp(`sharecode=${SC}#c=${st.json.code}$`), 'pairUrl 带 sharecode 与 #c=');
  const code = st.json.code;
  console.log('[E2E] backend started, code=', code, 'pairUrl=', st.json.pairUrl);

  // 二维码接口
  const qrRes = await reqJson(`${info.baseUrl}/qr.svg?t=${info.token}`);
  assert.equal(qrRes.ok, true);
  assert.ok(qrRes.text && qrRes.text.includes('<svg'));
  console.log('[E2E] QR svg served');

  // 模拟手机扫码绑定（只带 sharecode 查询串，不带 cookie）
  const bind = await reqJson(`${gateBase}/bind?sharecode=${SC}`, { method: 'POST', body: { code, deviceId: 'e2e-phone' } });
  assert.equal(bind.ok, true, 'phone bind');
  const { sid, viewToken, controlToken } = bind.json;
  console.log('[E2E] phone bound, sid=', sid);

  // 手机读快照（后端每秒推送，稍等）
  await new Promise((r) => setTimeout(r, 1300));
  const snap = await reqJson(`${gateBase}/s/${sid}?sharecode=${SC}`, { headers: { 'x-view-token': viewToken } });
  assert.equal(snap.ok, true, 'phone read snapshot');
  assert.equal(snap.json.state.v, 1);
  console.log('[E2E] phone read state clock=', snap.json.state.clock, 'phase=', snap.json.state.phase);

  // 手机下发遥控指令
  const cmd = await reqJson(`${gateBase}/s/${sid}/cmds?k=${controlToken}&sharecode=${SC}`, {
    method: 'POST', body: { type: 'flow.auto', payload: { autoAccept: true } },
  });
  assert.equal(cmd.ok, true, 'phone send cmd');
  await new Promise((r) => setTimeout(r, 1300));
  const st2 = await reqJson(`${info.baseUrl}/status`, { headers: { 'x-token': info.token } });
  assert.equal(st2.json.lastAck && st2.json.lastAck.ok, true, 'cmd executed & acked');
  assert.equal(st2.json.autoRules.autoAccept, true, 'auto rule updated');
  console.log('[E2E] remote cmd executed, lastAck=', JSON.stringify(st2.json.lastAck));

  // 停止后端 -> 会话立即关闭，手机旧绑定失效
  const stopped = await reqJson(`${info.baseUrl}/action`, { method: 'POST', body: { action: 'stop' }, headers: { 'x-token': info.token } });
  assert.equal(stopped.json.running, false);
  const afterStop = await reqJson(`${gateBase}/s/${sid}?sharecode=${SC}`, { headers: { 'x-view-token': viewToken } });
  assert.equal(afterStop.status, 410, 'session closed on stop');
  console.log('[E2E] stop closes session, phone gets 410');

  await svc.close();
  await new Promise((r) => gate.server.close(r));
  await new Promise((r) => relayServer.close(r));
  console.log('\nE2E PASSED');
}

main().catch((e) => { console.error('E2E FAILED:', e); process.exit(1); });
