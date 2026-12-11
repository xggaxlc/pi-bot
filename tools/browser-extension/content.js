(function () {
  'use strict';
  // 全框架快照采集（all_frames 注入，document_start）：响应 background 的 pibext:snapshot-request，
  // 把本框架（含影子 DOM）的可交互元素规格回给 background 聚合；与 sw.js 的 pibextSnapshotPage 同口径。
function collectSnapshot(opts) {
  // 自包含：注入页面后没有外层作用域，辅助逻辑必须全在这个函数体内；content.js 里有同口径副本，改一处同步另一处。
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
    } catch (e) {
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
  const maxElements = (opts && opts.maxElements) || 200;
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
    total += 1;
    if (out.length >= maxElements) continue;
    const inViewport =
      rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
    const elSegs = segments(el);
    out.push({
      tag,
      type,
      role: el.getAttribute('role') || implicitRole(el),
      ariaLabel: el.getAttribute('aria-label') || '',
      labelText: labelText(el),
      text: tag === 'input' || tag === 'textarea' ? '' : (el.innerText || el.textContent || '').trim().slice(0, 200),
      placeholder: el.getAttribute('placeholder') || '',
      value: tag === 'input' || tag === 'textarea' ? String(el.value || '').slice(0, 80) : '',
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
      readOnly: el.readOnly === true,
      contentEditable: el.isContentEditable === true,
      accept: type === 'file' ? (el.getAttribute('accept') || '') : '',
      inViewport,
      segments: elSegs,
      locatorPath: collected[i].prefix.concat([segsToCss(elSegs)]).join(' >>> '),
    });
  }
  return { elements: out, totalElements: total, truncated: budgetHit || total > out.length };
}

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'pibext:snapshot-request') return undefined;
    try {
      const res = collectSnapshot(msg.opts || {});
      res.url = location.href;
      sendResponse(res);
    } catch (e) {
      sendResponse({ elements: [], totalElements: 0, truncated: false, url: location.href, error: String((e && e.message) || e) });
    }
    return undefined;
  });
})();
