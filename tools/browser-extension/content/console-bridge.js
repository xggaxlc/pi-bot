// ISOLATED world 桥：把 MAIN world 发来的 DOM 自定义事件转给 service worker（按 tab 缓冲）。
(function () {
  if (window.__pibextConsoleBridgeInstalled) return;
  window.__pibextConsoleBridgeInstalled = true;
  window.addEventListener('pibext:console-error', (e) => {
    try {
      const entry = e.detail && typeof e.detail === 'object' ? e.detail : { level: 'error', message: String(e.detail ?? '') };
      chrome.runtime.sendMessage({ type: 'pibext:console', entry }).catch(() => {});
    } catch {
      // 扩展上下文失效（更新/重载后）时静默：页面自己照常跑
    }
  });
})();
