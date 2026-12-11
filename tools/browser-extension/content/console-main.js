// MAIN world（页面真实 JS 环境）：缓冲 console.error / window 错误，经 DOM 事件交给 isolated 桥。
(function () {
  if (window.__pibextConsoleInstalled) return;
  window.__pibextConsoleInstalled = true;

  function emit(level, message, source) {
    try {
      const text = String(message == null ? '' : message).slice(0, 500);
      window.dispatchEvent(
        new CustomEvent('pibext:console-error', {
          detail: { level, message: text, source: source || '', ts: Date.now() },
        }),
      );
    } catch {
      // ignore
    }
  }

  function formatArg(arg) {
    try {
      if (typeof arg === 'string') return arg;
      if (arg && arg.stack) return String(arg.stack).split('\n')[0];
      return String(arg);
    } catch {
      return '';
    }
  }

  const originalError = console.error.bind(console);
  console.error = function wrappedConsoleError(...args) {
    emit('error', args.map(formatArg).join(' '));
    return originalError(...args);
  };

  window.addEventListener('error', (e) => {
    const where = e.filename ? ` @ ${e.filename}:${e.lineno}` : '';
    emit('error', `${e.message || 'window error'}${where}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const reason = e.reason;
    emit('error', `unhandledrejection: ${reason && reason.message ? reason.message : String(reason)}`);
  });
})();
