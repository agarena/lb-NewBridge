'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  let serverInfo = null;
  let pollTimer = null;
  let busy = false;

  function call(method, params = {}) {
    return window.lbPlugin.backend.call(method, params);
  }

  function setOnline(on) {
    $('dot').dataset.on = on ? '1' : '0';
    $('state-text').textContent = on ? '运行中' : '未启动';
    $('btn-toggle').textContent = on ? '停止服务' : '启动服务';
  }

  function fmtDuration(sec) {
    if (!sec || sec <= 0) return '--';
    const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60);
    return h + ' 小时 ' + m + ' 分';
  }

  function render(st) {
    if (!st) return;
    setOnline(!!st.running);
    if (serverInfo && !$('relay-url').value) $('relay-url').value = st.relayBaseUrl || '';
    else if (!document.activeElement || document.activeElement !== $('relay-url')) {
      $('relay-url').value = st.relayBaseUrl || $('relay-url').value;
    }
    $('code').textContent = st.code || '------';
    $('expire').textContent = st.expiresAt ? '剩余 ' + fmtDuration(st.expiresInSec) + '（到期需重新扫码）' : '有效期 --';
    $('push-count').textContent = String(st.pushCount || 0);
    $('last-ack').textContent = st.lastAck ? '#' + st.lastAck.seq + ' ' + (st.lastAck.ok ? '已执行' : '失败') + (st.lastAck.message ? ' · ' + st.lastAck.message : '') : '—';
    $('last-error').textContent = st.lastError || '—';
    $('auto-accept').checked = !!(st.autoRules && st.autoRules.autoAccept);
    $('btn-rescan').disabled = !st.running;

    const box = $('qr-box');
    if (st.pairUrl && serverInfo && serverInfo.qrUrl) {
      const src = serverInfo.qrUrl + '&c=' + encodeURIComponent(st.code);
      if (box.dataset.src !== src) {
        box.dataset.src = src;
        box.innerHTML = '<img alt="扫码配对二维码">';
        box.firstChild.src = src;
      }
    } else {
      box.dataset.src = '';
      box.innerHTML = '<div class="qr-empty">启动后显示二维码</div>';
    }
  }

  async function refresh() {
    if (busy) return;
    try { render(await call('bridge.status')); } catch (_) {}
  }

  async function action(fn) {
    if (busy) return;
    busy = true;
    try { render(await fn()); } catch (e) {
      $('last-error').textContent = e && e.message ? e.message : '操作失败';
    } finally { busy = false; }
  }

  $('btn-toggle').addEventListener('click', () => {
    action(() => call($('dot').dataset.on === '1' ? 'bridge.stop' : 'bridge.start'));
  });
  $('btn-save-url').addEventListener('click', () => {
    const url = $('relay-url').value.trim();
    action(() => call('bridge.setRelayUrl', { url }));
  });
  $('btn-rescan').addEventListener('click', () => {
    action(() => call('bridge.rescan'));
  });
  $('btn-copy').addEventListener('click', async () => {
    const st = await call('bridge.status').catch(() => null);
    if (!st || !st.pairUrl) return;
    const btn = $('btn-copy');
    try {
      await navigator.clipboard.writeText(st.pairUrl);
      btn.textContent = '已复制';
      setTimeout(() => { btn.textContent = '复制扫码链接'; }, 1500);
    } catch {
      $('last-error').textContent = st.pairUrl;
    }
  });
  $('auto-accept').addEventListener('change', () => {
    action(() => call('bridge.setAutoRules', { rules: { autoAccept: $('auto-accept').checked } }));
  });

  window.lbPlugin.ready.then(async () => {
    try { serverInfo = await call('server.info'); } catch (_) {}
    await refresh();
    pollTimer = setInterval(refresh, 1500);
  });
})();
