'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const STORE_KEY = 'lb_phone_bridge_binding_v1';

  // 站点托管网关的 sharecode：从地址栏读取并记住，所有相对请求都带上它
  const SC = (() => {
    try {
      const sc = new URLSearchParams(location.search).get('sharecode');
      if (sc) { localStorage.setItem('lb_phone_bridge_sc', sc); return sc; }
      return localStorage.getItem('lb_phone_bridge_sc') || '';
    } catch { return ''; }
  })();
  function api(path) {
    if (!SC) return path;
    return path + (path.includes('?') ? '&' : '?') + 'sharecode=' + encodeURIComponent(SC);
  }

  const bindEl = $('bind');
  const statusEl = $('status');
  const appEl = $('app');
  const codeInput = $('code-input');
  const btnBind = $('btn-bind');
  const bindMsg = $('bind-msg');
  const autoAccept = $('auto-accept');
  const autoSurrenderOff = $('auto-surrender-off');
  const remoteState = $('remote-state');

  let binding = null; // { sid, viewToken, controlToken, expiresAt }
  let es = null;
  let pollTimer = null;
  let stopped = false;
  let sseFails = 0;
  let lastRenderAt = 0;

  function loadBinding() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      const b = JSON.parse(raw);
      if (!b || !b.sid || !b.viewToken || !b.expiresAt) return null;
      if (Date.now() >= b.expiresAt) { localStorage.removeItem(STORE_KEY); return null; }
      return b;
    } catch { return null; }
  }
  function saveBinding(b) {
    binding = b;
    try { localStorage.setItem(STORE_KEY, JSON.stringify(b)); } catch {}
  }
  function clearBinding() {
    binding = null;
    try { localStorage.removeItem(STORE_KEY); } catch {}
  }

  function setStatus(state, text) {
    statusEl.hidden = false;
    statusEl.dataset.state = state;
    statusEl.textContent = text;
  }
  function showBind(msg) {
    stopStreams();
    bindEl.hidden = false;
    appEl.hidden = true;
    statusEl.hidden = true;
    bindMsg.textContent = msg || '';
    $('clock').textContent = '--:--';
  }
  function showApp() {
    bindEl.hidden = true;
    appEl.hidden = false;
    const mins = binding && binding.expiresAt ? new Date(binding.expiresAt).toLocaleString('zh-CN', { hour12: false }) : '--';
    $('expire-info').textContent = '有效至 ' + mins;
  }

  function fmtClock(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '--:--';
    const s = Math.floor(sec);
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }
  function fmtGold(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '—';
    return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
  }
  function fmtSigned(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '—';
    return (n >= 0 ? '+' : '') + fmtGold(n);
  }
  function text(v) { return v === undefined || v === null || v === '' ? '—' : String(v); }

  function teamCard(team) {
    const side = team && (team.side === 'enemy' ? 'enemy' : 'ally');
    const label = text(team && (team.name || (side === 'enemy' ? '敌方' : '我方')));
    const players = Array.isArray(team && team.players) ? team.players : [];
    let sumK = 0, sumD = 0, sumGold = 0, hasGold = false;
    const rows = players.map((p) => {
      const k = typeof p.k === 'number' ? p.k : 0;
      const d = typeof p.d === 'number' ? p.d : 0;
      const a = typeof p.a === 'number' ? p.a : 0;
      sumK += k; sumD += d;
      if (typeof p.gold === 'number') { sumGold += p.gold; hasGold = true; }
      return '<div class="row">'
        + '<div class="name">' + text(p.champion) + '<small>' + text(p.name) + '</small></div>'
        + '<div class="kda">' + k + '/' + d + '/' + a + '</div>'
        + '<div class="num">Lv' + text(p.level) + '</div>'
        + '<div class="num">' + text(p.cs) + '</div>'
        + '<div class="num gold">' + fmtGold(p.gold) + '</div>'
        + '</div>';
    }).join('');
    return '<section class="team ' + side + '">'
      + '<h2>' + label + '<span class="sum">击杀 ' + sumK + ' / 死亡 ' + sumD + (hasGold ? ' · 经济 ' + fmtGold(sumGold) : '') + '</span></h2>'
      + '<div class="row head"><span>英雄</span><span>K/D/A</span><span>等级</span><span>补刀</span><span>经济</span></div>'
      + (rows || '<div class="row"><div class="name" style="color:var(--muted)">等待选手数据…</div></div>')
      + '</section>';
  }

  function renderEvents(events) {
    const list = Array.isArray(events) ? events.slice(-40).reverse() : [];
    $('event-list').innerHTML = list.length
      ? list.map((e) => '<li><span class="t">' + fmtClock(e.t) + '</span><span>' + text(e.text) + '</span></li>').join('')
      : '<li class="empty">暂无事件</li>';
  }

  function renderRemote(frame) {
    const state = frame.state || {};
    const canRemote = !!binding.controlToken && frame.remoteEnabled !== false;
    const remoteEl = $('remote');
    remoteEl.hidden = !canRemote;
    if (!canRemote) return;
    const phase = state.phase || '';
    const buttons = [
      { type: 'flow.accept', label: '接受对局', show: phase === 'readycheck' },
      { type: 'flow.decline', label: '拒绝对局', danger: true, show: phase === 'readycheck' },
      { type: 'flow.start', label: '开始匹配', show: phase === 'lobby' || phase === 'waiting' || !phase },
      { type: 'flow.stop', label: '停止匹配', show: true },
      { type: 'flow.leave', label: '离开房间', danger: true, show: true },
      { type: 'flow.rescan', label: '刷新匹配码', show: true },
    ].filter((b) => b.show);
    $('remote-grid').innerHTML = buttons.map((b) =>
      '<button data-cmd="' + b.type + '"' + (b.danger ? ' class="danger"' : '') + '>' + b.label + '</button>'
    ).join('');
    if (state.autoRules) {
      if (typeof state.autoRules.autoAccept === 'boolean') autoAccept.checked = state.autoRules.autoAccept;
      if (typeof state.autoRules.autoSurrenderOff === 'boolean') autoSurrenderOff.checked = state.autoRules.autoSurrenderOff;
    }
    const ack = frame.lastAck;
    if (ack) remoteState.textContent = '指令 #' + ack.seq + '：' + (ack.ok ? '已执行' : '失败') + (ack.message ? ' · ' + ack.message : '');
  }

  function render(frame) {
    if (!frame || stopped) return;
    const state = frame.state || {};
    $('clock').textContent = fmtClock(state.clock);
    const teams = Array.isArray(state.teams) ? state.teams : [];
    $('teams').innerHTML = teams.map(teamCard).join('');
    const ally = teams.find((t) => t.side !== 'enemy');
    const enemy = teams.find((t) => t.side === 'enemy');
    const diff = (ally && ally.gold) - (enemy && enemy.gold);
    const ecoEl = $('eco');
    if (ally && enemy && typeof ally.gold === 'number' && typeof enemy.gold === 'number') {
      ecoEl.hidden = false;
      $('eco-ally').textContent = fmtSigned(diff);
      $('eco-enemy').textContent = fmtSigned(-diff);
    } else {
      ecoEl.hidden = true;
    }
    renderEvents(state.events);
    renderRemote(frame);
    const age = frame.updatedAt ? Date.now() - frame.updatedAt : 99999;
    setStatus(age > 6000 ? 'stale' : 'live', age > 6000 ? '数据延迟，正在重连…' : '实时连接中 · 每 1 秒刷新');
  }

  function handleExpired() {
    if (stopped) return;
    clearBinding();
    showBind('配对已过期（8 小时到期），请重新扫描电脑上的二维码');
  }

  async function fetchSnapshot() {
    if (!binding || stopped) return;
    try {
      const res = await fetch(api('/s/' + binding.sid + '?v=' + encodeURIComponent(binding.viewToken)), { cache: 'no-store' });
      if (res.status === 410) return handleExpired();
      if (res.status === 403) return handleExpired();
      if (!res.ok) return;
      const frame = await res.json();
      render(frame);
    } catch {}
  }

  function startStreams() {
    stopStreams();
    fetchSnapshot();
    pollTimer = setInterval(fetchSnapshot, 1200);
    try {
      es = new EventSource(api('/s/' + binding.sid + '/events?v=' + encodeURIComponent(binding.viewToken)));
      es.onmessage = (ev) => {
        sseFails = 0;
        try { render(JSON.parse(ev.data)); } catch {}
      };
      es.addEventListener('expired', handleExpired);
      es.onerror = () => {
        sseFails += 1;
        if (sseFails >= 3) { try { es.close(); } catch {} es = null; }
      };
    } catch { es = null; }
  }
  function stopStreams() {
    if (es) { try { es.close(); } catch {} es = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  async function doBind(code) {
    bindMsg.textContent = '';
    const deviceId = (() => {
      try { let v = localStorage.getItem('lb_phone_bridge_dev'); if (!v) { v = Math.random().toString(36).slice(2) + Date.now().toString(36); localStorage.setItem('lb_phone_bridge_dev', v); } return v; } catch { return 'anon'; }
    })();
    try {
      const res = await fetch(api('/bind'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, deviceId }),
      });
      const j = await res.json().catch(() => ({}));
      if (res.status === 410) { bindMsg.textContent = '匹配码已过期，请重新扫描电脑二维码'; return; }
      if (res.status === 429 && j.error === 'device_limit') { bindMsg.textContent = '该匹配码已被另一台设备绑定，请在电脑上刷新匹配码后重新扫码'; return; }
      if (res.status === 429) { bindMsg.textContent = '尝试过于频繁，请稍后再试'; return; }
      if (!res.ok || !j.ok) { bindMsg.textContent = '匹配码无效，请核对后重试'; return; }
      saveBinding({ sid: j.sid, viewToken: j.viewToken, controlToken: j.controlToken, expiresAt: j.expiresAt });
      if (location.hash) {
        try { history.replaceState(null, '', location.pathname + location.search); } catch {}
      }
      showApp();
      startStreams();
    } catch {
      bindMsg.textContent = '连接失败，请检查网络';
    }
  }

  async function sendCmd(type) {
    if (!binding || !binding.controlToken) return;
    remoteState.textContent = '下发中…';
    const payload = {};
    if (type === 'flow.auto') payload.autoAccept = autoAccept.checked;
    if (type === 'flow.auto') payload.autoSurrenderOff = autoSurrenderOff.checked;
    try {
      const res = await fetch(api('/s/' + binding.sid + '/cmds?k=' + encodeURIComponent(binding.controlToken)), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, payload }),
      });
      const j = await res.json().catch(() => ({}));
      if (res.status === 410) return handleExpired();
      if (!res.ok) { remoteState.textContent = '指令被拒绝：' + (j.error || res.status); return; }
      remoteState.textContent = '指令 #' + j.seq + ' 已下发，等待电脑执行…';
    } catch {
      remoteState.textContent = '下发失败，请检查网络';
    }
  }

  btnBind.addEventListener('click', () => {
    const code = codeInput.value.replace(/\D/g, '').slice(0, 6);
    if (code.length !== 6) { bindMsg.textContent = '请输入 6 位数字匹配码'; return; }
    doBind(code);
  });
  codeInput.addEventListener('input', () => { codeInput.value = codeInput.value.replace(/\D/g, '').slice(0, 6); });
  codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') btnBind.click(); });

  $('remote-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cmd]');
    if (btn) sendCmd(btn.getAttribute('data-cmd'));
  });
  const sendAuto = () => sendCmd('flow.auto');
  autoAccept.addEventListener('change', sendAuto);
  autoSurrenderOff.addEventListener('change', sendAuto);
  $('btn-unbind').addEventListener('click', () => { clearBinding(); showBind(''); codeInput.value = ''; });

  document.addEventListener('visibilitychange', () => { if (!document.hidden && binding) fetchSnapshot(); });
  window.addEventListener('focus', () => { if (binding) fetchSnapshot(); });

  // 扫码进入：URL hash 带 #c=123456 自动填码并绑定
  const hash = location.hash || '';
  const m = hash.match(/c=(\d{6})/);
  const existing = loadBinding();
  if (existing) {
    saveBinding(existing);
    showApp();
    startStreams();
  } else if (m) {
    codeInput.value = m[1];
    doBind(m[1]);
  } else {
    showBind('');
  }
})();
