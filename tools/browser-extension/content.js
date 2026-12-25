(function () {
  'use strict';
  if (window.__pibextContentInstalled) return;
  window.__pibextContentInstalled = true;
  // 全框架快照采集 + click 文件选择口短窗口捕获拦截（all_frames 注入，document_start）：
  // 1) 响应 pibext:snapshot-request，把本框架（含影子 DOM）的可交互元素规格回给 background 聚合；
  // 2) 响应 pibext:arm-file-guard / pibext:disarm-file-guard，在 Bot click 前布防一次性捕获拦截。

  // ------------------------------------------------------------------ file chooser capture guard

  function resolveLabelControl(labelEl) {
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
    return ctrl;
  }

  function describeLabelControl(labelEl) {
    const ctrl = resolveLabelControl(labelEl);
    if (!ctrl) return null;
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

  // 必须与 sw/state.js、content/file-guard-main.js 中的同名常量保持同步。
  const FILE_CAPTURE_TTL_MS = 5 * 60 * 1000;
  const FILE_CAPTURE_MAX = 8;
  const isolatedCapturedInputs = new Map();
  const mainCaptureTokens = new Map();
  let isoCaptureSeq = 0;
  let uploadReqSeq = 0;
  let activeGuard = null;
  let lastDisarmHit = null;

  function pruneCaptureMap(map, now) {
    for (const [id, entry] of map.entries()) {
      if (!entry || now - entry.capturedAt > FILE_CAPTURE_TTL_MS) map.delete(id);
    }
    while (map.size > FILE_CAPTURE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function rememberIsolatedInput(el) {
    if (!el) return '';
    const now = Date.now();
    pruneCaptureMap(isolatedCapturedInputs, now);
    for (const [id, entry] of isolatedCapturedInputs.entries()) {
      if (entry && entry.el === el) {
        isolatedCapturedInputs.delete(id);
        isolatedCapturedInputs.set(id, { el, capturedAt: now });
        return id;
      }
    }
    isoCaptureSeq += 1;
    const id = 'fi-' + isoCaptureSeq + '-' + Math.random().toString(36).slice(2, 8);
    isolatedCapturedInputs.set(id, { el, capturedAt: now });
    pruneCaptureMap(isolatedCapturedInputs, now);
    return id;
  }

  function findFileInputNodeFromEvent(e) {
    const nodes = [];
    const raw = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (Array.isArray(raw) && raw.length > 0) {
      for (let i = 0; i < raw.length; i += 1) {
        const node = raw[i];
        if (node && node.nodeType === 1 && node.tagName) nodes.push(node);
      }
    } else {
      let cur = e && e.target;
      while (cur && cur.nodeType === 1 && cur.tagName) {
        nodes.push(cur);
        const root = !cur.parentElement && typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
        cur = cur.parentElement || (root && root.host) || null;
      }
    }
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const tag = String(node.tagName || '').toLowerCase();
      const type = tag === 'input' && typeof node.getAttribute === 'function' ? String(node.getAttribute('type') || 'text').toLowerCase() : '';
      if (tag === 'input' && type === 'file') return node;
      const hasHref = tag === 'a' && typeof node.hasAttribute === 'function' ? node.hasAttribute('href') : false;
      if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary' || (tag === 'a' && hasHref) || (tag === 'input' && type !== 'file')) {
        break;
      }
      if (tag === 'label') {
        const ctrl = resolveLabelControl(node);
        if (ctrl && String(ctrl.tagName).toLowerCase() === 'input' && typeof ctrl.getAttribute === 'function' && String(ctrl.getAttribute('type') || 'text').toLowerCase() === 'file') {
          return ctrl;
        }
      }
    }
    return null;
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

  function decodeBase64(b64) {
    const logic = globalThis.BrowserExtLogic;
    if (logic && typeof logic.decodeBase64Chunked === 'function') {
      return logic.decodeBase64Chunked(b64);
    }
    const bin = atob(typeof b64 === 'string' ? b64 : '');
    const bytes = new Uint8Array(bin.length);
    const CHUNK = 0x8000;
    for (let i = 0; i < bin.length; i += CHUNK) {
      const sub = bin.slice(i, i + CHUNK);
      for (let j = 0; j < sub.length; j += 1) bytes[i + j] = sub.charCodeAt(j);
    }
    return bytes;
  }

  // 必须与 content/file-guard-main.js 的 assignFileToInput（以及 sw/upload.js 的赋值逻辑）保持同步。
  function assignFileToInput(el, fd) {
    const data = fd && typeof fd === 'object' ? fd : {};
    const bytes = decodeBase64(typeof data.dataBase64 === 'string' ? data.dataBase64 : '');
    const file = new File([bytes], typeof data.filename === 'string' && data.filename ? data.filename : 'upload', {
      type: typeof data.mimeType === 'string' ? data.mimeType : '',
      lastModified: Date.now(),
    });
    const dt = new DataTransfer();
    dt.items.add(file);
    try {
      el.files = dt.files;
    } catch (err) {
      return { found: true, isFile: true, assignedFiles: [], files: [], error: String((err && err.message) || err) };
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

  function uploadToCapturedInput(msg) {
    const captureId = typeof msg.captureId === 'string' ? msg.captureId : '';
    const captureWorld = msg.captureWorld === 'ISOLATED' ? 'ISOLATED' : 'MAIN';
    if (!captureId) return { ok: true, found: false, expired: true };
    const now = Date.now();
    if (captureWorld === 'ISOLATED') {
      pruneCaptureMap(isolatedCapturedInputs, now);
      const entry = isolatedCapturedInputs.get(captureId);
      if (!entry) return { ok: true, found: false, expired: true };
      try {
        return { ok: true, ...assignFileToInput(entry.el, msg.fileData) };
      } catch (err) {
        return { ok: true, found: true, isFile: true, assignedFiles: [], files: [], error: String((err && err.message) || err) };
      }
    }
    pruneCaptureMap(mainCaptureTokens, now);
    const meta = mainCaptureTokens.get(captureId);
    if (!meta) return { ok: true, found: false, expired: true };
    uploadReqSeq += 1;
    const reqId = Date.now().toString(36) + '-' + uploadReqSeq + '-' + Math.random().toString(36).slice(2, 6);
    let reply = null;
    const onResult = (ev) => {
      const d = ev && ev.detail && typeof ev.detail === 'object' ? ev.detail : null;
      if (!d || d.reqId !== reqId) return;
      if (d.result && typeof d.result === 'object') reply = d.result;
    };
    window.addEventListener('pibext:file-guard-upload-result', onResult);
    try {
      window.dispatchEvent(
        new CustomEvent('pibext:file-guard-upload', {
          detail: { reqId, captureId, token: meta.token, fileData: msg.fileData },
        }),
      );
    } finally {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('pibext:file-guard-upload-result', onResult);
      }
    }
    if (!reply) return { ok: true, found: false, expired: false, error: 'main_guard_unavailable' };
    if (reply.expired) mainCaptureTokens.delete(captureId);
    return { ok: true, ...reply };
  }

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
    const targetEl = findFileInputNodeFromEvent(e);
    const captureId = targetEl ? rememberIsolatedInput(targetEl) : '';
    activeGuard.hit = captureId ? { ...verdict, captureId, captureWorld: 'ISOLATED' } : verdict;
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
    const captureId = typeof d.captureId === 'string' && d.captureId ? d.captureId : '';
    if (captureId) {
      const now = Date.now();
      pruneCaptureMap(mainCaptureTokens, now);
      mainCaptureTokens.set(captureId, { token: activeGuard.token, capturedAt: now });
      pruneCaptureMap(mainCaptureTokens, now);
    }
    activeGuard.hit = {
      blocked: true,
      trigger: typeof d.trigger === 'string' && d.trigger ? d.trigger : 'js_file_input_click',
      accept: typeof d.accept === 'string' ? d.accept : '',
      inputId: typeof d.inputId === 'string' ? d.inputId : '',
      disabled: d.disabled === true,
      ...(captureId ? { captureId, captureWorld: 'MAIN' } : {}),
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
    if (msg.type === 'pibext:upload-captured') {
      sendResponse(uploadToCapturedInput(msg));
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
