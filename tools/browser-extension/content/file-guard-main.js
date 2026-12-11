// MAIN world（页面真实 JS 环境）：配合 ISOLATED world 的短窗口一次性布防，
// 在 Bot 驱动点击前拦截页面 JS 对文件选择口的程序化触发（如隐藏/游离 input[type=file].click()、
// label.click()、input.showPicker()、showOpenFilePicker()），避免弹出原生系统文件选择器卡死。
// 未布防时零开销直通，不影响用户自己的任何页面交互。
(function () {
  if (window.__pibextFileGuardInstalled) return;
  window.__pibextFileGuardInstalled = true;

  const origHtmlClick = typeof HTMLElement !== 'undefined' ? HTMLElement.prototype.click : null;
  const origShowPicker = typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype.showPicker : null;
  const origShowOpenFilePicker =
    typeof window.showOpenFilePicker === 'function' ? window.showOpenFilePicker.bind(window) : null;

  let activeToken = '';
  let expiresAt = 0;

  function clampTtl(ttlMs) {
    const n = typeof ttlMs === 'number' && Number.isFinite(ttlMs) ? ttlMs : 3000;
    return Math.min(5000, Math.max(50, n));
  }

  function isArmed() {
    if (!activeToken) return false;
    if (Date.now() > expiresAt) {
      activeToken = '';
      expiresAt = 0;
      return false;
    }
    return true;
  }

  function consumeAndEmit(trigger, info) {
    const token = activeToken;
    activeToken = '';
    expiresAt = 0;
    try {
      window.dispatchEvent(
        new CustomEvent('pibext:file-guard-hit', {
          detail: {
            token,
            trigger,
            accept: info && typeof info.accept === 'string' ? info.accept : '',
            inputId: info && typeof info.inputId === 'string' ? info.inputId : '',
            disabled: !!(info && info.disabled),
          },
        }),
      );
    } catch {
      // ignore
    }
  }

  function isFileInputNode(node) {
    return (
      !!node &&
      typeof HTMLInputElement !== 'undefined' &&
      node instanceof HTMLInputElement &&
      String(node.getAttribute('type') || node.type || '').toLowerCase() === 'file'
    );
  }

  function fileControlForLabel(node) {
    if (!node || typeof HTMLLabelElement === 'undefined' || !(node instanceof HTMLLabelElement)) return null;
    let ctrl = null;
    try {
      ctrl = node.control || null;
    } catch {
      ctrl = null;
    }
    if (!ctrl && node.htmlFor) {
      try {
        const root = typeof node.getRootNode === 'function' ? node.getRootNode() : document;
        if (root && typeof root.getElementById === 'function') ctrl = root.getElementById(node.htmlFor);
      } catch {
        ctrl = null;
      }
    }
    if (!ctrl && !node.getAttribute('for')) {
      try {
        ctrl = node.querySelector('input[type="file"]');
      } catch {
        ctrl = null;
      }
    }
    return isFileInputNode(ctrl) ? ctrl : null;
  }

  window.addEventListener('pibext:file-guard-ctrl', (e) => {
    const d = e && e.detail && typeof e.detail === 'object' ? e.detail : null;
    if (!d) return;
    if (d.action === 'arm' && typeof d.token === 'string' && d.token) {
      activeToken = d.token;
      expiresAt = Date.now() + clampTtl(d.ttlMs);
    } else if (d.action === 'disarm' && d.token === activeToken) {
      activeToken = '';
      expiresAt = 0;
    }
  });

  if (typeof origHtmlClick === 'function') {
    HTMLElement.prototype.click = function pibextGuardedClick() {
      if (isArmed()) {
        if (isFileInputNode(this)) {
          consumeAndEmit('js_file_input_click', {
            accept: this.getAttribute('accept') || '',
            inputId: this.id || '',
            disabled: this.disabled === true,
          });
          return undefined;
        }
        const ctrl = fileControlForLabel(this);
        if (ctrl) {
          consumeAndEmit('label_for_file', {
            accept: ctrl.getAttribute('accept') || '',
            inputId: ctrl.id || '',
            disabled: ctrl.disabled === true,
          });
          return undefined;
        }
      }
      return origHtmlClick.apply(this, arguments);
    };
  }

  if (typeof origShowPicker === 'function') {
    HTMLInputElement.prototype.showPicker = function pibextGuardedShowPicker() {
      if (isArmed() && isFileInputNode(this)) {
        consumeAndEmit('js_file_input_show_picker', {
          accept: this.getAttribute('accept') || '',
          inputId: this.id || '',
          disabled: this.disabled === true,
        });
        return undefined;
      }
      return origShowPicker.apply(this, arguments);
    };
  }

  if (origShowOpenFilePicker) {
    window.showOpenFilePicker = function pibextGuardedShowOpenFilePicker() {
      if (isArmed()) {
        consumeAndEmit('js_show_open_file_picker', {});
        return Promise.reject(new DOMException('The user aborted a request.', 'AbortError'));
      }
      return origShowOpenFilePicker.apply(this, arguments);
    };
  }
})();
