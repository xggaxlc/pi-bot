(function () {
  'use strict';
  if (window.__pibextContentInstalled) return;
  window.__pibextContentInstalled = true;
  // 全框架快照采集 + click 文件选择口短窗口捕获拦截（all_frames 注入，document_start）：
  // 1) 响应 pibext:snapshot-request，把本框架（含影子 DOM）的可交互元素规格回给 background 聚合；
  // 2) 响应 pibext:arm-file-guard / pibext:disarm-file-guard，在 Bot click 前布防一次性捕获拦截。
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
    const fileHidden =
      type === 'file' &&
      (!rect || rect.width === 0 || rect.height === 0 || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || Number(cs.opacity) === 0);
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
      fileHidden: type === 'file' ? fileHidden === true : false,
      inViewport,
      segments: elSegs,
      locatorPath: collected[i].prefix.concat([segsToCss(elSegs)]).join(' >>> '),
    });
  }
  return { elements: out, totalElements: total, truncated: budgetHit || total > out.length };
}

  // ------------------------------------------------------------------ file chooser capture guard

  function describeLabelControl(labelEl) {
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
    if (!ctrl && !labelEl.getAttribute('for')) {
      try {
        ctrl = labelEl.querySelector('input[type="file"]');
      } catch {
        ctrl = null;
      }
    }
    if (!ctrl || ctrl.nodeType !== 1 || !ctrl.tagName) return null;
    const tag = String(ctrl.tagName).toLowerCase();
    return {
      tag,
      type: tag === 'input' ? String(ctrl.getAttribute('type') || 'text').toLowerCase() : '',
      disabled: ctrl.disabled === true,
      accept: tag === 'input' ? String(ctrl.getAttribute('accept') || '') : '',
      id: String(ctrl.id || ''),
    };
  }

  function describeElementForGuard(el) {
    const tag = String(el.tagName || '').toLowerCase();
    return {
      tag,
      type: tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : '',
      disabled: el.disabled === true,
      accept: tag === 'input' ? String(el.getAttribute('accept') || '') : '',
      id: String(el.id || ''),
      hasHref: tag === 'a' ? el.hasAttribute('href') : false,
      control: tag === 'label' ? describeLabelControl(el) : null,
    };
  }

  function buildEventChain(e) {
    const raw = typeof e.composedPath === 'function' ? e.composedPath() : [];
    const chain = [];
    if (Array.isArray(raw) && raw.length > 0) {
      for (let i = 0; i < raw.length; i += 1) {
        const node = raw[i];
        if (node && node.nodeType === 1 && node.tagName) chain.push(describeElementForGuard(node));
      }
      return chain;
    }
    let cur = e && e.target;
    while (cur && cur.nodeType === 1 && cur.tagName) {
      chain.push(describeElementForGuard(cur));
      const root = !cur.parentElement && typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    return chain;
  }

  // 回退逻辑：若按需注入环境尚未加载 BrowserExtLogic，仍按同口径判定（正常由 manifest 先载入 lib/logic.js）。
  function classifyChain(chain) {
    const logic = globalThis.BrowserExtLogic;
    if (logic && typeof logic.classifyFileChooserPath === 'function') {
      return logic.classifyFileChooserPath(chain);
    }
    for (let i = 0; i < chain.length; i += 1) {
      const n = chain[i];
      if (!n) continue;
      if (n.tag === 'input' && n.type === 'file') {
        return { blocked: true, trigger: i === 0 ? 'file_input' : 'file_input_descendant', accept: n.accept || '', inputId: n.id || '', disabled: !!n.disabled };
      }
      if (n.tag === 'button' || n.tag === 'select' || n.tag === 'textarea' || n.tag === 'summary' || (n.tag === 'a' && n.hasHref !== false) || (n.tag === 'input' && n.type !== 'file')) {
        break;
      }
      if (n.tag === 'label' && n.control && n.control.tag === 'input' && n.control.type === 'file') {
        return { blocked: true, trigger: 'label_for_file', accept: n.control.accept || '', inputId: n.control.id || '', disabled: !!n.control.disabled };
      }
    }
    return null;
  }

  let activeGuard = null;
  let lastDisarmHit = null;

  function disarmGuard(preserveHit) {
    if (!activeGuard) return preserveHit ? lastDisarmHit : null;
    const guard = activeGuard;
    activeGuard = null;
    if (guard.timer) clearTimeout(guard.timer);
    if (guard.hit) lastDisarmHit = guard.hit;
    try {
      window.dispatchEvent(
        new CustomEvent('pibext:file-guard-ctrl', {
          detail: { action: 'disarm', token: guard.token },
        }),
      );
    } catch {
      // ignore
    }
    const hit = guard.hit;
    if (!preserveHit) lastDisarmHit = null;
    return hit;
  }

  function onGuardedClick(e) {
    if (!activeGuard) return;
    if (Date.now() > activeGuard.expiresAt) {
      disarmGuard(false);
      return;
    }
    const verdict = classifyChain(buildEventChain(e));
    if (!verdict || !verdict.blocked) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    activeGuard.hit = verdict;
    disarmGuard(true);
  }

  function onMainWorldHit(e) {
    if (!activeGuard) return;
    const d = e && e.detail && typeof e.detail === 'object' ? e.detail : null;
    if (!d || d.token !== activeGuard.token) return;
    if (Date.now() > activeGuard.expiresAt) {
      disarmGuard(false);
      return;
    }
    activeGuard.hit = {
      blocked: true,
      trigger: typeof d.trigger === 'string' && d.trigger ? d.trigger : 'js_file_input_click',
      accept: typeof d.accept === 'string' ? d.accept : '',
      inputId: typeof d.inputId === 'string' ? d.inputId : '',
      disabled: d.disabled === true,
    };
    disarmGuard(true);
  }

  window.addEventListener('click', onGuardedClick, { capture: true });
  window.addEventListener('pibext:file-guard-hit', onMainWorldHit);

  function armGuard(ttlMs) {
    disarmGuard(false);
    lastDisarmHit = null;
    const clamped = Math.min(5000, Math.max(50, typeof ttlMs === 'number' && Number.isFinite(ttlMs) ? ttlMs : 3000));
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const guard = {
      token,
      expiresAt: Date.now() + clamped,
      hit: null,
      timer: setTimeout(() => {
        if (activeGuard && activeGuard.token === token) disarmGuard(false);
      }, clamped),
    };
    activeGuard = guard;
    try {
      window.dispatchEvent(
        new CustomEvent('pibext:file-guard-ctrl', {
          detail: { action: 'arm', token, ttlMs: clamped },
        }),
      );
    } catch {
      // ignore
    }
    return { ok: true, armed: true };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return undefined;
    if (msg.type === 'pibext:arm-file-guard') {
      sendResponse(armGuard(msg.ttlMs));
      return undefined;
    }
    if (msg.type === 'pibext:disarm-file-guard') {
      const hit = activeGuard ? disarmGuard(false) : lastDisarmHit;
      lastDisarmHit = null;
      sendResponse({ ok: true, intercepted: !!(hit && hit.blocked), hit: hit || null });
      return undefined;
    }
    if (msg.type !== 'pibext:snapshot-request') return undefined;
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
