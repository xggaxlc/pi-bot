(function () {
  'use strict';
  if (window.__pibextContentInstalled) return;
  window.__pibextContentInstalled = true;
  // 全框架快照采集 + click 文件选择口短窗口捕获拦截（all_frames 注入，document_start）：
  // 1) 响应 pibext:snapshot-request，把本框架（含影子 DOM）的可交互元素规格回给 background 聚合；
  // 2) 响应 pibext:arm-file-guard / pibext:disarm-file-guard，在 Bot click 前布防一次性捕获拦截。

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
      const res = pibextSnapshotPage(msg.opts || {});
      res.url = location.href;
      sendResponse(res);
    } catch (e) {
      sendResponse({ elements: [], totalElements: 0, truncated: false, url: location.href, error: String((e && e.message) || e) });
    }
    return undefined;
  });
})();
