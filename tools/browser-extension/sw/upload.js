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
  const tag = el.tagName.toLowerCase();
  const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
  if (tag !== 'input' || type !== 'file') return { found: true, isFile: false, tag, type };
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
  el.files = dt.files;
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  const files = [];
  for (let i = 0; i < el.files.length; i += 1) {
    const f = el.files[i];
    files.push({ name: f.name, size: f.size, type: f.type });
  }
  return { found: true, isFile: true, files };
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
    dispatched += 1;
  }
  return { found: true, dispatched, tag: el.tagName.toLowerCase() };
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [pibextUploadPage, pibextDropPage];
