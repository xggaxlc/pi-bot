// 快照采集器（单一数据源）：content script 常驻响应路径与 service worker 按需注入路径共用这一份源码。
// 为什么独立成文件：此前 SW 注入版与 content.js 常驻版是两份靠「同步修改」维持一致的副本，
// 改一处忘一处只能靠人肉纪律；现在 content_scripts 在 content.js 前加载本文件、SW importScripts
// 引入同名函数后经 executeScript func 序列化进页面，两条路径必然同源。
// 约束：pibextSnapshotPage 必须保持自包含（不引用扩展作用域变量），否则注入页面后会静默炸成空结果。
function pibextSnapshotPage(opts) {
  // 自包含：注入页面后没有外层作用域，辅助逻辑必须全在这个函数体内；本文件是唯一数据源（见文件头）。
  function implicitRole(el) {
    const t = el.tagName.toLowerCase();
    if (t === 'button') return 'button';
    if (t === 'a') return 'link';
    if (t === 'select') return 'combobox';
    if (t === 'textarea') return 'textbox';
    if (t === 'summary') return 'button';
    if (t === 'input') {
      const ty = (el.getAttribute('type') || 'text').toLowerCase();
      if (ty === 'checkbox') return 'checkbox';
      if (ty === 'radio') return 'radio';
      if (ty === 'button' || ty === 'submit' || ty === 'reset' || ty === 'image') return 'button';
      if (ty === 'range') return 'slider';
      if (ty === 'file') return 'button';
      if (ty === 'number') return 'spinbutton';
      return 'textbox';
    }
    return '';
  }
  function segments(el) {
    const segs = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 10) {
      const tag = cur.tagName.toLowerCase();
      let nth = 1;
      if (cur.parentElement) {
        const sibs = Array.prototype.filter.call(cur.parentElement.children, (n) => n.tagName === cur.tagName);
        nth = sibs.indexOf(cur) + 1;
      }
      segs.unshift({ tag, id: cur.id || '', nth });
      if (cur.id) break;
      cur = cur.parentElement;
      depth += 1;
    }
    return segs;
  }
  function segsToCss(segs) {
    const parts = [];
    for (let i = 0; i < (segs || []).length; i += 1) {
      const seg = segs[i];
      const tag = String(seg.tag || '').toLowerCase();
      if (!tag) continue;
      if (seg.id) parts.push(tag + '#' + String(seg.id).replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c));
      else if (typeof seg.nth === 'number' && seg.nth > 1) parts.push(tag + ':nth-of-type(' + seg.nth + ')');
      else parts.push(tag);
    }
    return parts.join(' > ');
  }
  function labelText(el) {
    try {
      if (el.labels && el.labels[0]) return el.labels[0].innerText || '';
    } catch {
      // ignore
    }
    const labelledby = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledby) {
      let t = '';
      labelledby.split(/\s+/).forEach((id) => {
        const n = document.getElementById(id);
        if (n) t += `${n.innerText || ''} `;
      });
      return t;
    }
    return '';
  }
  // 同名控件靠「附近行文本」区分（列表每行的「编辑」）：往上找第一个有文字、且不等于控件自身文字的祖先。
  // 截 200 字只是为了不把整页大块文本带上 wire，平台侧再收到 40 字。
  function nearestRowText(el, ownText) {
    const own = String(ownText || '').replace(/\s+/g, ' ').trim();
    let node = el.parentElement;
    for (let depth = 0; node && depth < 8; depth += 1) {
      const text = String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
      if (text && text !== own) return text.slice(0, 200);
      node = node.parentElement;
    }
    return '';
  }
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
  // 作用域判定要穿透影子边界：parentElement 走不到 shadow host 时换 getRootNode().host。
  function isInsideScope(node, scopeEl) {
    if (!scopeEl) return true;
    let cur = node;
    let depth = 0;
    while (cur && depth < 64) {
      if (cur === scopeEl) return true;
      if (cur.parentElement) cur = cur.parentElement;
      else {
        const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
        cur = root && root.host ? root.host : null;
      }
      depth += 1;
    }
    return false;
  }
  const maxElements = (opts && opts.maxElements) || Number.POSITIVE_INFINITY;
  const scopeEl = opts && typeof opts.scopeCssPath === 'string' && opts.scopeCssPath ? resolvePierced(opts.scopeCssPath) : null;
  const SOFT_MS = 1500;
  const startedAt = Date.now();
  const selector =
    'a[href],button,input,select,textarea,summary,[role],[tabindex]:not([tabindex="-1"]),[contenteditable="true"]';
  const collected = [];
  function walk(root, prefix) {
    const nodes = root.querySelectorAll(selector);
    for (let i = 0; i < nodes.length; i += 1) collected.push({ el: nodes[i], prefix });
    const hosts = root.querySelectorAll('*');
    for (let i = 0; i < hosts.length; i += 1) {
      const h = hosts[i];
      if (h.shadowRoot) walk(h.shadowRoot, prefix.concat([segsToCss(segments(h))]));
    }
  }
  walk(document, []);
  const out = [];
  let total = 0;
  let budgetHit = false;
  for (let i = 0; i < collected.length; i += 1) {
    if ((i & 7) === 0 && Date.now() - startedAt >= SOFT_MS) {
      budgetHit = true;
      break;
    }
    const el = collected[i].el;
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    if (type === 'password' || type === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const hidden =
      !rect || (rect.width === 0 && rect.height === 0) || cs.display === 'none' || cs.visibility === 'hidden';
    // 文件控件常被样式藏起来（自定义上传按钮背后是真实 input），藏起来的文件控件也要进快照、能被赋值。
    if (hidden && type !== 'file') continue;
    const fileHidden =
      type === 'file' &&
      (!rect || rect.width === 0 || rect.height === 0 || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || Number(cs.opacity) === 0);
    total += 1;
    if (out.length >= maxElements) continue;
    const inViewport =
      rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
    const elSegs = segments(el);
    const spec = {
      tag,
      type,
      role: el.getAttribute('role') || implicitRole(el),
      ariaLabel: el.getAttribute('aria-label') || '',
      labelText: labelText(el),
      text: tag === 'input' || tag === 'textarea' ? '' : (el.innerText || el.textContent || '').trim().slice(0, 200),
      rowText: nearestRowText(el, tag === 'input' || tag === 'textarea' ? '' : el.innerText || el.textContent || ''),
      placeholder: el.getAttribute('placeholder') || '',
      nameAttr: el.getAttribute('name') || '',
      domId: el.id || '',
      autocomplete: el.getAttribute('autocomplete') || '',
      testId: el.getAttribute('data-testid') || el.getAttribute('data-test-id') || '',
      value: tag === 'input' || tag === 'textarea' ? String(el.value || '').slice(0, 80) : '',
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
      readOnly: el.readOnly === true,
      contentEditable: el.isContentEditable === true,
      accept: type === 'file' ? (el.getAttribute('accept') || '') : '',
      fileHidden: type === 'file' ? fileHidden === true : false,
      inViewport,
      inScope: isInsideScope(el, scopeEl),
      segments: elSegs,
      locatorPath: collected[i].prefix.concat([segsToCss(elSegs)]).join(' >>> '),
    };
    // 敏感字段在页面侧就先打码（lib/logic.js 是 content_scripts 先加载的同一份纯函数）；
    // 按需注入路径拿不到 BrowserExtLogic 时保留原值，由 SW 的 mergeFrameSnapshots 统一再打码。
    const logic = globalThis.BrowserExtLogic;
    if (logic && typeof logic.isSensitiveField === 'function' && logic.isSensitiveField(spec)) {
      spec.value = logic.SENSITIVE_VALUE_MASK || '[已隐藏]';
    }
    out.push(spec);
  }
  // scopeFound 只回答「点了名的容器在不在」：没点名容器一律 true；点名了就必须真的解析到（否则上层按 stale_uid 报错）。
  const scopeRequested = !!(opts && typeof opts.scopeCssPath === 'string' && opts.scopeCssPath);
  const scopeFound = scopeRequested ? scopeEl !== null : true;
  return { elements: out, totalElements: total, truncated: budgetHit || total > out.length, scopeFound };
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [pibextSnapshotPage];
