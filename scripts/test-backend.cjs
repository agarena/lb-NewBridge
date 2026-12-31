'use strict';
// 离线自测：relay 协议全流程（配对/8h过期/权限分离/限流/指令队列）+ QR 编码器 + 采集器
// 运行：node scripts/test-backend.cjs

const assert = require('node:assert/strict');
const http = require('node:http');
const { createServer } = require('../relay/server.js');
const qr = require('../plugin/server/qr.cjs');
const { buildState, roughGold } = require('../plugin/server/collector.cjs');
const { FLOW_WHITELIST } = require('../plugin/server/lcu.cjs');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function req(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const r = http.request({
      host: '127.0.0.1', port, path, method,
      headers: Object.assign({}, payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}, headers),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

async function main() {
  let clock = 1700000000000;
  const { server } = createServer({ now: () => clock, SESSION_TTL_MS: 8 * 3600 * 1000, BIND_MAX_FAILS: 3 });
  const port = await listen(server);
  const ok = (cond, msg) => assert.ok(cond, msg);

  // 1. 申请会话
  const s = await req(port, 'POST', '/session', {});
  ok(s.status === 200 && s.json.ok, 'session created');
  ok(/^\d{6}$/.test(s.json.code), '6-digit code');
  ok(s.json.expiresAt === clock + 8 * 3600 * 1000, '8h expiry');
  const { sid, code, pushToken } = s.json;
  console.log('[1] session ok, code=', code, 'ttl=8h');

  // 2. 错误码绑定被拒 + 限流
  const bad = await req(port, 'POST', '/bind', { code: '000000' });
  ok(bad.status === 410, 'bad code rejected');
  console.log('[2] bad code rejected');

  // 3. 正确码绑定，拿到 view/control token
  const b = await req(port, 'POST', '/bind', { code, deviceId: 'phone-1' });
  ok(b.status === 200 && b.json.sid === sid && b.json.viewToken && b.json.controlToken, 'bind ok');
  const { viewToken, controlToken } = b.json;
  console.log('[3] bind ok, tokens separated');

  // 4. 推送状态
  const state = buildState({
    gameData: { gameTime: 120 },
    allPlayers: [
      { team: 'ORDER', championName: 'Ahri', summonerName: 'Me', level: 8, scores: { kills: 3, deaths: 1, assists: 5, creepScore: 90 }, items: [{ itemID: 1001 }] },
      { team: 'CHAOS', championName: 'Zed', summonerName: 'Fo', level: 7, scores: { kills: 1, deaths: 3, assists: 2, creepScore: 80 }, items: [] },
    ],
  }, { Events: [{ EventName: 'FirstBlood', EventTime: 60 }] }, 'game');
  ok(state.teams[0].players[0].gold > state.teams[1].players[0].gold, 'gold estimate');
  const push = await req(port, 'POST', `/s/${sid}`, state, { 'x-push-token': pushToken });
  ok(push.status === 200, 'push ok');
  const noAuth = await req(port, 'GET', `/s/${sid}`);
  ok(noAuth.status === 403, 'view requires token');
  const read = await req(port, 'GET', `/s/${sid}`, undefined, { 'x-view-token': viewToken });
  ok(read.status === 200 && read.json.state.clock === 120, 'view read ok');
  console.log('[4] push + view read ok');

  // 5. 遥控指令下发与拉取
  const cmd = await req(port, 'POST', `/s/${sid}/cmds`, { type: 'flow.accept', payload: {} }, { 'x-control-token': controlToken });
  ok(cmd.status === 200 && cmd.json.seq === 1, 'cmd queued');
  const noCtrl = await req(port, 'POST', `/s/${sid}/cmds`, { type: 'flow.accept' }, { 'x-view-token': viewToken });
  ok(noCtrl.status === 403, 'view token cannot control');
  const pull = await req(port, 'GET', `/s/${sid}/cmds?since=0`, undefined, { 'x-push-token': pushToken });
  ok(pull.status === 200 && pull.json.cmds.length === 1 && pull.json.cmds[0].type === 'flow.accept', 'cmd pulled');
  const ack = await req(port, 'POST', `/s/${sid}/ack`, { seq: 1, ok: true, message: 'ok' }, { 'x-push-token': pushToken });
  ok(ack.status === 200, 'ack ok');
  console.log('[5] remote cmd + ack ok');

  // 6. 关闭遥控权限后 controlToken 失效
  const cfg = await req(port, 'POST', `/s/${sid}/config`, { remoteEnabled: false }, { 'x-push-token': pushToken });
  ok(cfg.status === 200 && cfg.json.remoteEnabled === false, 'remote disabled');
  const denied = await req(port, 'POST', `/s/${sid}/cmds`, { type: 'flow.accept' }, { 'x-control-token': controlToken });
  ok(denied.status === 403, 'control revoked');
  console.log('[6] remote permission revocation ok');

  // 7. 8 小时到期：不随推送滑动，到期后 410
  const steps = 10;
  for (let i = 0; i < steps; i++) {
    clock += 47 * 60 * 1000; // 共 470 分钟 < 8h
    const r = await req(port, 'POST', `/s/${sid}`, state, { 'x-push-token': pushToken });
    ok(r.status === 200, 'alive within 8h');
  }
  clock += 60 * 60 * 1000; // 累计 > 8h
  const expired = await req(port, 'GET', `/s/${sid}`, undefined, { 'x-view-token': viewToken });
  ok(expired.status === 410 && expired.json.needRescan === true, 'hard 8h expiry');
  const expiredPush = await req(port, 'POST', `/s/${sid}`, state, { 'x-push-token': pushToken });
  ok(expiredPush.status === 410, 'push after expiry 410');
  const rebuy = await req(port, 'POST', '/bind', { code });
  ok(rebuy.status === 410, 'old code cannot rebind');
  console.log('[7] hard 8h expiry + rescan required ok');

  // 8. QR 编码
  const svg = qr.toSvg('https://demo.workbuddy.link/#c=482913');
  ok(svg.startsWith('<svg') && svg.includes('</svg>') && svg.length > 1000, 'qr svg');
  const max = qr.chooseVersion(200);
  ok(max <= 10, 'qr version in range');
  console.log('[8] QR encode ok, version=', qr.encode('https://demo.workbuddy.link/#c=482913').version);

  // 9. 一机一码 + 单活会话
  const s2 = await req(port, 'POST', '/session', {});
  ok(s2.status === 200, 'new session created');
  const b2 = await req(port, 'POST', '/bind', { code: s2.json.code, deviceId: 'phone-A' });
  ok(b2.status === 200, 'first device bound');
  const b2other = await req(port, 'POST', '/bind', { code: s2.json.code, deviceId: 'phone-B' });
  ok(b2other.status === 429 && b2other.json.error === 'device_limit', 'second device rejected');
  const b2same = await req(port, 'POST', '/bind', { code: s2.json.code, deviceId: 'phone-A' });
  ok(b2same.status === 200 && b2same.json.viewToken, 'same device rebind allowed');
  const s3 = await req(port, 'POST', '/session', {});
  ok(s3.status === 200, 'another session created');
  const oldView = await req(port, 'GET', `/s/${s2.json.sid}`, undefined, { 'x-view-token': b2same.json.viewToken });
  ok(oldView.status === 410, 'old session invalidated by new session (single active)');
  console.log('[9] one-device-per-code + single active session ok');

  // 10. 采集与白名单
  ok(Object.keys(FLOW_WHITELIST).length >= 5, 'flow whitelist');
  ok(roughGold({ scores: { creepScore: 10 }, level: 1, items: [] }) === 200, 'roughGold');

  await new Promise((r) => server.close(r));
  console.log('\nALL TESTS PASSED');
}

main().catch((e) => { console.error('TEST FAILED:', e); process.exit(1); });
