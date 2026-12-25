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

  // 必须与 sw/state.js、content.js 中的同名常量保持同步。
  const FILE_CAPTURE_TTL_MS = 5 * 60 * 1000;
  const FILE_CAPTURE_MAX = 8;
  const capturedInputs = new Map();
  let captureSeq = 0;
  let activeToken = '';
  let expiresAt = 0;

  function pruneCapturedInputs(now) {
    for (const [id, entry] of capturedInputs.entries()) {
      if (!entry || now - entry.capturedAt > FILE_CAPTURE_TTL_MS) capturedInputs.delete(id);
    }
    while (capturedInputs.size > FILE_CAPTURE_MAX) {
      const oldest = capturedInputs.keys().next().value;
      if (oldest === undefined) break;
      capturedInputs.delete(oldest);
    }
  }

  function rememberFileInput(el, token) {
    if (!el || !token) return '';
    const now = Date.now();
    pruneCapturedInputs(now);
    for (const [id, entry] of capturedInputs.entries()) {
      if (entry && entry.el === el) {
        capturedInputs.delete(id);
        capturedInputs.set(id, { el, capturedAt: now, token });
        return id;
      }
    }
    captureSeq += 1;
    const id = 'fm-' + captureSeq + '-' + Math.random().toString(36).slice(2, 8);
    capturedInputs.set(id, { el, capturedAt: now, token });
    pruneCapturedInputs(now);
    return id;
  }

  function readInputFiles(el) {
    const out = [];
    const list = el && el.files;
    if (!list || typeof list.length !== 'number') return out;
    for (let i = 0; i < list.length; i += 1) {
      const f = list[i];
      if (!f) continue;
      out.push({ name: f.name, size: f.size, type: f.type });
    }
    return out;
  }

  // 必须与 content.js 的 assignFileToInput（以及 sw/upload.js 的赋值逻辑）保持同步。
  function assignFileToInput(el, fd) {
    const data = fd && typeof fd === 'object' ? fd : {};
    const bin = atob(typeof data.dataBase64 === 'string' ? data.dataBase64 : '');
    const bytes = new Uint8Array(bin.length);
    const CHUNK = 0x8000;
    for (let i = 0; i < bin.length; i += CHUNK) {
      const sub = bin.slice(i, i + CHUNK);
      for (let j = 0; j < sub.length; j += 1) bytes[i + j] = sub.charCodeAt(j);
    }
    const file = new File([bytes], typeof data.filename === 'string' && data.filename ? data.filename : 'upload', {
      type: typeof data.mimeType === 'string' ? data.mimeType : '',
      lastModified: Date.now(),
    });
    const dt = new DataTransfer();
    dt.items.add(file);
    try {
      el.files = dt.files;
    } catch (e) {
      return { found: true, isFile: true, assignedFiles: [], files: [], error: String((e && e.message) || e) };
    }
    const assignedFiles = readInputFiles(el);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    const files = readInputFiles(el);
    return {
      found: true,
      isFile: true,
      assignedFiles,
      files,
      clearedAfterDispatch: assignedFiles.length > 0 && files.length === 0,
    };
  }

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

  function consumeAndEmit(trigger, info, targetEl) {
    const token = activeToken;
    activeToken = '';
    expiresAt = 0;
    const captureId = targetEl ? rememberFileInput(targetEl, token) : '';
    try {
      window.dispatchEvent(
        new CustomEvent('pibext:file-guard-hit', {
          detail: {
            token,
            trigger,
            accept: info && typeof info.accept === 'string' ? info.accept : '',
            inputId: info && typeof info.inputId === 'string' ? info.inputId : '',
            disabled: !!(info && info.disabled),
            ...(captureId ? { captureId, captureWorld: 'MAIN' } : {}),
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

  window.addEventListener('pibext:file-guard-upload', (e) => {
    const d = e && e.detail && typeof e.detail === 'object' ? e.detail : null;
    if (!d || typeof d.reqId !== 'string' || !d.reqId || typeof d.captureId !== 'string' || !d.captureId) return;
    const now = Date.now();
    pruneCapturedInputs(now);
    const entry = capturedInputs.get(d.captureId);
    let result;
    if (!entry) {
      result = { found: false, expired: true };
    } else if (typeof d.token !== 'string' || d.token !== entry.token) {
      result = { found: false, error: 'token_mismatch' };
    } else {
      try {
        result = assignFileToInput(entry.el, d.fileData);
      } catch (err) {
        result = { found: true, isFile: true, assignedFiles: [], files: [], error: String((err && err.message) || err) };
      }
    }
    try {
      window.dispatchEvent(new CustomEvent('pibext:file-guard-upload-result', { detail: { reqId: d.reqId, result } }));
    } catch {
      // ignore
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
          }, this);
          return undefined;
        }
        const ctrl = fileControlForLabel(this);
        if (ctrl) {
          consumeAndEmit('label_for_file', {
            accept: ctrl.getAttribute('accept') || '',
            inputId: ctrl.id || '',
            disabled: ctrl.disabled === true,
          }, ctrl);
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
        }, this);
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
