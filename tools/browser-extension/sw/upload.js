// // 页面内上传原语：DataTransfer 赋值进真实 file input（可见/隐藏均可）与对拖拽容器的 drop 分派。
// 同为注入页面执行的自包含函数，禁止引用外层作用域；命令侧编排在 commands.js 的 cmdUpload。

function pibextUploadPage(arg) {
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  // 自包含：base64 分块解码与赋值全在本函数内（注入页面后没有外层作用域）。
  let el = null;
  try {
    el = resolvePierced(arg.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  function readFiles(input) {
    const out = [];
    const list = input && input.files;
    if (!list || typeof list.length !== 'number') return out;
    for (let i = 0; i < list.length; i += 1) {
      const f = list[i];
      if (!f) continue;
      out.push({ name: f.name, size: f.size, type: f.type });
    }
    return out;
  }
  function resolveLabelFileControl(labelEl) {
    let ctrl = null;
    try {
      ctrl = labelEl.control || null;
    } catch {
      ctrl = null;
    }
    if (!ctrl && labelEl.htmlFor) {
      try {
        const root = typeof labelEl.getRootNode === 'function' ? labelEl.getRootNode() : document;
        if (root && typeof root.getElementById === 'function') ctrl = root.getElementById(labelEl.htmlFor);
      } catch {
        ctrl = null;
      }
    }
    if (!ctrl && typeof labelEl.getAttribute === 'function' && !labelEl.getAttribute('for')) {
      try {
        ctrl = labelEl.querySelector('input[type="file"]');
      } catch {
        ctrl = null;
      }
    }
    if (!ctrl || ctrl.nodeType !== 1 || !ctrl.tagName) return null;
    if (String(ctrl.tagName).toLowerCase() !== 'input') return null;
    if (String(ctrl.getAttribute('type') || 'text').toLowerCase() !== 'file') return null;
    return ctrl;
  }
  const tag = el.tagName.toLowerCase();
  const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
  let resolvedFromLabel = false;
  if (tag === 'label') {
    const labelTarget = resolveLabelFileControl(el);
    if (labelTarget) {
      el = labelTarget;
      resolvedFromLabel = true;
    }
  }
  if (!resolvedFromLabel && (tag !== 'input' || type !== 'file')) return { found: true, isFile: false, tag, type };
  const fd = arg.fileData || {};
  const bin = atob(typeof fd.dataBase64 === 'string' ? fd.dataBase64 : '');
  const bytes = new Uint8Array(bin.length);
  const CHUNK = 0x8000;
  for (let i = 0; i < bin.length; i += CHUNK) {
    const sub = bin.slice(i, i + CHUNK);
    for (let j = 0; j < sub.length; j += 1) bytes[i + j] = sub.charCodeAt(j);
  }
  const file = new File([bytes], typeof fd.filename === 'string' && fd.filename ? fd.filename : 'upload', {
    type: typeof fd.mimeType === 'string' ? fd.mimeType : '',
    lastModified: Date.now(),
  });
  const dt = new DataTransfer();
  dt.items.add(file);
  try {
    el.files = dt.files;
  } catch (e) {
    return { found: true, isFile: true, assignedFiles: [], files: [], error: String((e && e.message) || e) };
  }
  const assignedFiles = readFiles(el);
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  const files = readFiles(el);
  return {
    found: true,
    isFile: true,
    assignedFiles,
    files,
    clearedAfterDispatch: assignedFiles.length > 0 && files.length === 0,
    ...(resolvedFromLabel ? { resolvedFromLabel: true } : {}),
  };
}

function pibextDropPage(arg) {
  // 自包含：非文件控件目标的拖放分派——在目标上依次派发 dragenter/dragover/drop（自带 files 的 DataTransfer）。
  function resolvePierced(cssPath) {
    const parts = String(cssPath || '').split(' >>> ');
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        root = el.shadowRoot;
        if (!root) return null;
      }
    }
    return el;
  }
  let el = null;
  try {
    el = resolvePierced(arg.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  const fd = arg.fileData || {};
  const bin = atob(typeof fd.dataBase64 === 'string' ? fd.dataBase64 : '');
  const bytes = new Uint8Array(bin.length);
  const CHUNK = 0x8000;
  for (let i = 0; i < bin.length; i += CHUNK) {
    const sub = bin.slice(i, i + CHUNK);
    for (let j = 0; j < sub.length; j += 1) bytes[i + j] = sub.charCodeAt(j);
  }
  const file = new File([bytes], typeof fd.filename === 'string' && fd.filename ? fd.filename : 'upload', {
    type: typeof fd.mimeType === 'string' ? fd.mimeType : '',
    lastModified: Date.now(),
  });
  const dt = new DataTransfer();
  dt.items.add(file);
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const types = ['dragenter', 'dragover', 'drop'];
  const defaultPrevented = { dragenter: false, dragover: false, drop: false };
  let dispatched = 0;
  for (let i = 0; i < types.length; i += 1) {
    const ev = new DragEvent(types[i], {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      dataTransfer: dt,
    });
    el.dispatchEvent(ev);
    defaultPrevented[types[i]] = ev.defaultPrevented === true;
    dispatched += 1;
  }
  return {
    found: true,
    dispatched,
    events: types,
    defaultPrevented,
    dropHandled: defaultPrevented.dragover === true || defaultPrevented.drop === true,
    tag: el.tagName.toLowerCase(),
  };
}

function pibextDropObservePage() {
  const text = document.body ? document.body.innerText || '' : '';
  const imgs = document.querySelectorAll('img');
  let imgSig = String(imgs.length);
  for (let i = 0; i < imgs.length && i < 64; i += 1) {
    const src = imgs[i].currentSrc || (typeof imgs[i].getAttribute === 'function' ? imgs[i].getAttribute('src') : '') || '';
    imgSig += '|' + src.slice(0, 64) + ':' + src.length;
  }
  const canvases = document.querySelectorAll('canvas').length;
  const bgNodes = document.querySelectorAll('[style*="background-image"]').length;
  return {
    url: location.href,
    textLength: text.length,
    snippet: text.slice(0, 300),
    mediaSig: `${imgSig}#c${canvases}#b${bgNodes}`,
  };
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [pibextUploadPage, pibextDropPage, pibextDropObservePage];
