'use strict';
// 房间底部插件区卡片：显示状态 / 6 位匹配码 / 二维码，并提供「打开面板」「刷新匹配码」。
(function () {
  const $ = (id) => document.getElementById(id);
  let serverInfo = null;
  let pollTimer = null;
  let busy = false;

  function call(method, params = {}) {
    return window.lbPlugin.backend.call(method, params);
  }

  function fmtDuration(sec) {
    if (!sec || sec <= 0) return '--';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return h + ' 小时 ' + m + ' 分';
  }

  function setState(kind, label) {
    $('state').dataset.on = kind; // '0' 未启动 / '1' 运行中 / '2' 未配置
    $('state-text').textContent = label;
  }

  function setQr(src, emptyText) {
    const box = $('qr-box');
    if (src) {
      if (box.dataset.src !== src) {
        box.dataset.src = src;
        box.innerHTML = '<img alt="扫码配对二维码">';
        box.firstChild.src = src;
      }
    } else {
      box.dataset.src = '';
      box.innerHTML = '<div class="qr-empty">' + emptyText + '</div>';
    }
  }

  function render(st) {
    if (!st) return;
    const configured = !!st.configured;
    const running = !!st.running;

    if (!configured) {
      setState('2', '未配置');
      $('code').textContent = '------';
      $('code').classList.add('is-empty');
      $('expire').textContent = '请先配置中转站点';
      $('note').textContent = '点右上角「面板 ›」粘贴公网站点的分享链接';
      setQr('', '未配置站点');
      $('btn-rescan').disabled = true;
      $('err').textContent = st.lastError || '';
      return;
    }

    if (!running) {
      setState('0', '未启动');
      $('code').textContent = '------';
      $('code').classList.add('is-empty');
      $('expire').textContent = '服务未启动';
      $('note').textContent = '点右上角「面板 ›」启动服务';
      setQr('', '未启动');
      $('btn-rescan').disabled = true;
      $('err').textContent = st.lastError || '';
      return;
    }

    setState('1', '运行中');
    $('code').textContent = st.code || '------';
    $('code').classList.toggle('is-empty', !st.code);
    $('expire').textContent = st.expiresAt ? '剩余 ' + fmtDuration(st.expiresInSec) + '（到期重扫）' : '有效期 --';
    $('note').textContent = '手机扫码即可看对局并遥控';
    $('btn-rescan').disabled = !st.code;
    $('err').textContent = st.lastError || '';

    if (st.code && serverInfo && serverInfo.qrUrl) {
      setQr(serverInfo.qrUrl + '&c=' + encodeURIComponent(st.code), '');
    } else {
      setQr('', '等待匹配码');
    }
  }

  async function refresh() {
    if (busy) return;
    try { render(await call('bridge.status')); } catch (_) {}
  }

  $('btn-panel').addEventListener('click', () => {
    try { window.lbPlugin.panel.open('console'); } catch (_) {}
  });

  $('btn-rescan').addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    try { render(await call('bridge.rescan')); } catch (e) {
      $('err').textContent = e && e.message ? e.message : '刷新失败';
    } finally { busy = false; }
  });

  window.lbPlugin.ready.then(async () => {
    try { serverInfo = await call('server.info'); } catch (_) {}
    await refresh();
    pollTimer = setInterval(refresh, 1500);
    window.addEventListener('pagehide', () => { if (pollTimer) clearInterval(pollTimer); });
  });
})();
