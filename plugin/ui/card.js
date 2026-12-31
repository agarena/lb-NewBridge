'use strict';
// 房间底部插件区卡片（紧凑版）：只显示连接状态 + 一个打开面板的按钮。
// 二维码 / 匹配码 / 中转设置 / 自动规则都在控制台面板里，避免卡片占空间。
(function () {
  const $ = (id) => document.getElementById(id);
  let busy = false;

  function call(method, params = {}) {
    return window.lbPlugin.backend.call(method, params);
  }

  function fmtDuration(sec) {
    if (!sec || sec <= 0) return '--';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    if (h > 0) return h + ' 小时 ' + m + ' 分';
    return m + ' 分钟';
  }

  function setState(kind, label) {
    $('state').dataset.on = kind; // '0' 未启动 / '1' 运行中 / '2' 未配置
    $('state-text').textContent = label;
  }

  function render(st) {
    if (!st) return;
    const btn = $('btn-open');
    if (!st.configured) {
      setState('2', '未配置');
      $('sub').textContent = '还没绑定中转站点，点右侧去配置';
      $('btn-label').textContent = '去配置';
      btn.classList.add('is-idle');
      return;
    }
    if (!st.running) {
      setState('0', '未启动');
      $('sub').textContent = st.lastError || '服务未启动，点右侧打开面板';
      $('btn-label').textContent = '打开面板';
      btn.classList.add('is-idle');
      return;
    }
    setState('1', '运行中');
    const left = st.expiresAt ? '剩余 ' + fmtDuration(st.expiresInSec) : '';
    $('sub').textContent = st.lastError ? st.lastError : '手机可扫码连接' + (left ? ' · ' + left : '');
    $('btn-label').textContent = '扫码连接';
    btn.classList.remove('is-idle');
  }

  async function refresh() {
    if (busy) return;
    try { render(await call('bridge.status')); } catch (_) {}
  }

  $('btn-open').addEventListener('click', () => {
    try { window.lbPlugin.panel.open('console'); } catch (_) {}
  });

  window.lbPlugin.ready.then(async () => {
    await refresh();
    const timer = setInterval(refresh, 1500);
    window.addEventListener('pagehide', () => clearInterval(timer));
  });
})();
