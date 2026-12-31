'use strict';
// 真机联调：对着「已经发布出去的公网站点」跑一遍完整链路（不是本地 relay）
// 运行：node scripts/test-live.cjs "https://xxx.workbuddy.host/?sharecode=XXXX"
// 也可不带参数：读 plugin/data/config.json 里的 relayBaseUrl，或环境变量 LB_RELAY_URL
//
// 覆盖：网关 sharecode 放行 / 会话创建 / 二维码 URL 形态 / 手机绑定 / 快照读取 /
//        SSE 能连上 / 遥控下发并被电脑 ack / 停止后手机会话变 410 / 无 sharecode 被网关拦

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { createService } = require('../plugin/server/app.cjs');
const { reqJson } = require('../plugin/server/bridge.cjs');

function resolveRelay() {
  const arg = process.argv[2];
  if (arg) return arg.trim();
  if (process.env.LB_RELAY_URL) return process.env.LB_RELAY_URL.trim();
  const f = path.join(__dirname, '..', 'plugin', 'data', 'config.json');
  try {
    const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (cfg && cfg.relayBaseUrl) return String(cfg.relayBaseUrl).trim();
  } catch {}
  return '';
}

function split(relay) {
  const u = new URL(relay);
  return { origin: u.origin, sc: u.searchParams.get('sharecode') || '' };
}

// 带 sharecode 的请求地址
function withSc(url, sc) {
  if (!sc) return url;
  const u = new URL(url);
  if (!u.searchParams.has('sharecode')) u.searchParams.set('sharecode', sc);
  return u.toString();
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// 原始 GET：返回 { status, headers, text, firstChunk }；firstChunk 用于 SSE 探活
function rawGet(url, { timeoutMs = 8000, stopAfterFirstChunk = false } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error('bad_url')); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(u, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      let done = false;
      const finish = (firstChunk) => {
        if (done) return;
        done = true;
        const text = Buffer.concat(chunks).toString('utf8');
        try { req.destroy(); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, firstChunk });
      };
      res.on('data', (c) => {
        chunks.push(c);
        if (stopAfterFirstChunk) finish(c.toString('utf8'));
      });
      res.on('end', () => finish(null));
      res.on('error', () => finish(null));
      if (stopAfterFirstChunk) setTimeout(() => finish(chunks.length ? Buffer.concat(chunks).toString('utf8') : null), 2500);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => { if (e.message !== 'socket hang up') reject(e); });
  });
}

async function main() {
  const relay = resolveRelay();
  if (!relay) {
    console.error('缺少中转地址：用法 node scripts/test-live.cjs "https://xxx.workbuddy.host/?sharecode=XXXX"');
    process.exit(2);
  }
  const { origin, sc } = split(relay);
  console.log('[LIVE] relay =', origin, '| sharecode =', sc ? '有' : '无');

  const mem = {};
  const storage = { get: (k) => mem[k] || null, set: (k, v) => { mem[k] = v; } };
  const svc = createService({ log: () => {}, storage });
  const info = await svc.listen();
  const action = (body) => reqJson(`${info.baseUrl}/action`, { method: 'POST', body, headers: { 'x-token': info.token } });

  let code = '';
  try {
    // 1) 网关行为：无 sharecode 的 API 请求
    const bare = await reqJson(`${origin}/session`, { method: 'POST', body: {} });
    if (sc) {
      assert.equal(bare.status, 403, '无 sharecode 应被网关拦 403');
      console.log('[LIVE] gate: 无 sharecode 被拦 403');
    } else {
      console.log('[LIVE] gate: 站点无 sharecode 门禁（自建/其它托管）');
    }

    // 2) 配地址 -> 启动 -> 拿到匹配码与配对 URL
    let st = await action({ action: 'setRelayUrl', url: relay });
    assert.equal(st.json.relayBaseUrl, relay, 'relayBaseUrl 应原样保存（含 sharecode）');
    st = await action({ action: 'start' });
    assert.equal(st.json.running, true, 'start');
    assert.match(st.json.code, /^\d{6}$/, '6 位匹配码');
    code = st.json.code;
    const pairUrl = st.json.pairUrl;
    assert.ok(pairUrl.startsWith(origin + '/'), 'pairUrl 同源');
    if (sc) assert.ok(pairUrl.includes(`sharecode=${sc}`), 'pairUrl 带 sharecode');
    assert.ok(pairUrl.endsWith(`#c=${code}`), 'pairUrl 带 #c=');
    console.log('[LIVE] session created, code =', code.slice(0, 2) + '****', '| pairUrl 形态 OK');

    // 3) 配对 URL 打开是 200 页面（与手机扫码拿到的一致）
    const page = await rawGet(pairUrl.split('#')[0]);
    assert.equal(page.status, 200, 'pairUrl 页面 200');
    assert.match(String(page.headers['content-type'] || ''), /text\/html/, 'pairUrl 返回 HTML');
    console.log('[LIVE] viewer page 200, content-type =', page.headers['content-type']);

    // 4) 手机绑定（不带 cookie，只靠 sharecode，验证纯查询串路径可用）
    const bind = await reqJson(withSc(`${origin}/bind`, sc), { method: 'POST', body: { code, deviceId: 'live-phone' } });
    assert.equal(bind.ok, true, '手机绑定');
    const { sid, viewToken, controlToken } = bind.json;
    console.log('[LIVE] phone bound');

    // 5) 快照 + SSE
    await sleep(1500);
    const snap = await reqJson(withSc(`${origin}/s/${sid}?v=${encodeURIComponent(viewToken)}`, sc));
    assert.equal(snap.ok, true, '快照读取');
    assert.equal(snap.json.state.v, 1, 'STATE_SCHEMA v1');
    console.log('[LIVE] snapshot ok, phase =', snap.json.state.phase, 'clock =', snap.json.state.clock);

    const sse = await rawGet(withSc(`${origin}/s/${sid}/events?v=${encodeURIComponent(viewToken)}`, sc), { stopAfterFirstChunk: true });
    assert.equal(sse.status, 200, 'SSE 200');
    assert.match(String(sse.headers['content-type'] || ''), /text\/event-stream/, 'SSE content-type');
    assert.ok(String(sse.text).includes('"v":1'), 'SSE 首帧带状态');
    console.log('[LIVE] SSE ok, first frame received');

    // 6) 遥控下发 -> 电脑执行 -> ack
    const cmd = await reqJson(withSc(`${origin}/s/${sid}/cmds?k=${encodeURIComponent(controlToken)}`, sc), {
      method: 'POST', body: { type: 'flow.auto', payload: { autoAccept: true } },
    });
    assert.equal(cmd.ok, true, '下发指令');
    await sleep(1800);
    const st2 = await reqJson(`${info.baseUrl}/status`, { headers: { 'x-token': info.token } });
    assert.ok(st2.json.lastAck && st2.json.lastAck.ok === true, '电脑已 ack');
    console.log('[LIVE] cmd acked:', st2.json.lastAck.message);

    // 7) 停止 -> 手机会话 410
    const st3 = await action({ action: 'stop' });
    assert.equal(st3.json.running, false, 'stop');
    const after = await reqJson(withSc(`${origin}/s/${sid}?v=${encodeURIComponent(viewToken)}`, sc));
    assert.equal(after.status, 410, '停止后手机 410');
    console.log('[LIVE] stop -> phone gets 410');

    console.log('\nLIVE PASSED');
  } catch (e) {
    console.error('\nLIVE FAILED:', e && e.message);
    try { await action({ action: 'stop' }); } catch {}
    process.exitCode = 1;
  } finally {
    try { await svc.close(); } catch {}
  }
}

main();
