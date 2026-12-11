// pi-bot 浏览器扩展 service worker：WebSocket 中继连接 + 页面原语执行。
// 纯逻辑（URL 拼装、退避、快照序列化、密码过滤）在 lib/logic.js，页面内函数必须自包含
// （经 scripting.executeScript 的 func 序列化进页面，不能引用本文件作用域）。
importScripts('lib/logic.js');

const L = globalThis.BrowserExtLogic;
const SESSION_GROUP_KEY = 'pibot:groupId';
const SESSION_WORK_TAB_KEY = 'pibot:workTab';
const SESSION_WORK_TABS_KEY = 'pibot:workTabs';
const NO_WORK_TAB_MESSAGE =
  '还没有工作标签页：先用 browser_navigate 打开网址（会自动新建工作标签页），或在扩展弹窗点「接管当前标签页」。';
const uidmapKey = (tabId) => `pibot:uidmap:${tabId}`;
const consoleKey = (tabId) => `pibot:console:${tabId}`;

// ------------------------------------------------------------------ page functions
// 以下函数会被序列化进页面执行，禁止引用外层变量。

function pibextSnapshotPage(opts) {
  // 自包含：注入页面后没有外层作用域，辅助逻辑必须全在这个函数体内。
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
  const selector =
    'a[href],button,input,select,textarea,summary,[role],[tabindex]:not([tabindex="-1"]),[contenteditable="true"]';
  const nodes = document.querySelectorAll(selector);
  const out = [];
  let total = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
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
      accept: type === 'file' ? (el.getAttribute('accept') || '') : '',
      inViewport,
      segments: segments(el),
    });
  }
  return { elements: out, totalElements: total, truncated: total > out.length };
}

function pibextLocatePage(locator) {
  let el = null;
  try {
    el = document.querySelector(locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  const type = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
  return {
    found: true,
    tag: el.tagName.toLowerCase(),
    type,
    x: r.left + r.width / 2,
    y: r.top + r.height / 2,
    isPassword: el.tagName === 'INPUT' && type === 'password',
    valueLength: el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? String(el.value || '').length : null,
  };
}

function pibextFocusPage(locator) {
  let el = null;
  try {
    el = document.querySelector(locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  const type = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
  const isPassword = el.tagName === 'INPUT' && type === 'password';
  if (!isPassword) {
    el.focus();
    try {
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        el.setSelectionRange(0, String(el.value || '').length);
      } else if (el.isContentEditable) {
        document.execCommand('selectAll', false, null);
      }
    } catch (e) {
      // 有的元素不支持选区，聚焦成功就算填入前置完成
    }
  }
  return { found: true, tag: el.tagName.toLowerCase(), type, isPassword };
}

function pibextReadPage(arg) {
  let target = null;
  if (arg && arg.cssPath) {
    try {
      target = document.querySelector(arg.cssPath);
    } catch (e) {
      return { found: false, text: '' };
    }
    if (!target) return { found: false, text: '' };
  }
  if (
    target &&
    target.tagName === 'INPUT' &&
    (target.getAttribute('type') || '').toLowerCase() === 'password'
  ) {
    return { found: true, isPassword: true, text: '' };
  }
  let text = '';
  if (target) {
    text = target.innerText || target.value || target.getAttribute('aria-label') || target.textContent || '';
  } else {
    text = document.body ? document.body.innerText || '' : '';
  }
  return { found: true, text: String(text) };
}

function pibextScrollPage(arg) {
  if (arg && arg.cssPath) {
    let el = null;
    try {
      el = document.querySelector(arg.cssPath);
    } catch (e) {
      return { found: false };
    }
    if (!el) return { found: false };
    el.scrollIntoView({ block: 'center' });
    return { found: true, mode: 'element' };
  }
  const amt = arg && typeof arg.amount === 'number' && arg.amount > 0 ? arg.amount : 600;
  const dy = arg && arg.direction === 'up' ? -amt : amt;
  window.scrollBy(0, dy);
  return { found: true, mode: 'direction', dy };
}

function pibextSummaryPage() {
  const text = document.body ? document.body.innerText || '' : '';
  return { url: location.href, title: document.title, textLength: text.length, snippet: text.slice(0, 300) };
}

// ------------------------------------------------------------------ helpers

function extError(code, message) {
  const err = new Error(message);
  err.extCode = code;
  return err;
}

function scopeOf(params) {
  return L.scopeKeyForConversation(params && params.scope);
}

async function readWorkTabsMap() {
  try {
    const s = await chrome.storage.session.get(SESSION_WORK_TABS_KEY);
    const v = s[SESSION_WORK_TABS_KEY];
    if (v && typeof v === 'object') return v;
  } catch {
    // ignore
  }
  // 迁移：上一版单工作页记录视作 default 作用域。
  try {
    const legacy = await chrome.storage.session.get(SESSION_WORK_TAB_KEY);
    const rec = legacy[SESSION_WORK_TAB_KEY];
    if (rec && typeof rec.tabId === 'number') return { default: rec };
  } catch {
    // ignore
  }
  return {};
}

async function getWorkTabRecord(scope) {
  const map = await readWorkTabsMap();
  return L.workTabForScope(map, scope);
}

async function setWorkTabRecord(scope, tabId, groupId) {
  try {
    const map = await readWorkTabsMap();
    map[scope] = { tabId, groupId };
    await chrome.storage.session.set({ [SESSION_WORK_TABS_KEY]: map, [SESSION_GROUP_KEY]: groupId });
  } catch {
    // ignore：session 不可用时后续命令会报无工作页，navigate 仍可重建
  }
}

// scope 给定时清该作用域；scope 为 null 时清所有指向 tabId 的作用域记录。
async function clearWorkTabRecord(scope, tabId) {
  try {
    const map = await readWorkTabsMap();
    if (scope) {
      if (tabId == null || (map[scope] && map[scope].tabId === tabId)) delete map[scope];
    } else {
      for (const k of Object.keys(map)) {
        if (map[k] && map[k].tabId === tabId) delete map[k];
      }
    }
    await chrome.storage.session.set({ [SESSION_WORK_TABS_KEY]: map });
  } catch {
    // ignore
  }
}

// 有效的工作页：该作用域记录的 tab 还在、且仍在记录的组里；无效时清掉该作用域记录。
async function getValidWorkTab(scope) {
  const rec = await getWorkTabRecord(scope);
  if (!rec) return null;
  let tab;
  try {
    tab = await chrome.tabs.get(rec.tabId);
  } catch {
    await clearWorkTabRecord(scope, rec.tabId);
    return null;
  }
  if (rec.groupId != null && tab.groupId !== rec.groupId) {
    await clearWorkTabRecord(scope, rec.tabId);
    return null;
  }
  return tab;
}

async function getGroupId() {
  const map = await readWorkTabsMap();
  for (const rec of Object.values(map)) {
    if (rec && typeof rec.groupId === 'number') return rec.groupId;
  }
  try {
    const s = await chrome.storage.session.get(SESSION_GROUP_KEY);
    const v = s[SESSION_GROUP_KEY];
    return typeof v === 'number' ? v : null;
  } catch {
    return null;
  }
}

// 把 tab 放进本连接共享的标签组（有旧组就复用，没有就新建并命名 pi-bot），只动这一页。
async function ensureTabInWorkGroup(tab) {
  const existing = await getGroupId();
  let groupId = null;
  if (existing != null) {
    try {
      const g = await chrome.tabGroups.get(existing);
      if (g && g.windowId === tab.windowId) {
        groupId = await chrome.tabs.group({ tabIds: [tab.id], groupId: existing });
      }
    } catch {
      groupId = null;
    }
  }
  if (groupId == null) {
    groupId = await chrome.tabs.group({ createProperties: { windowId: tab.windowId }, tabIds: [tab.id] });
  }
  try {
    await chrome.tabGroups.update(groupId, { title: 'pi-bot', color: 'blue', collapsed: false });
  } catch {
    // ignore
  }
  return groupId;
}

async function resolveTargetTab(params) {
  const scope = scopeOf(params);
  const workTab = await getValidWorkTab(scope);
  if (params && typeof params.tabId === 'number') {
    const tab = await chrome.tabs.get(params.tabId);
    if (workTab && tab.id === workTab.id) return tab;
    const groupId = await getGroupId();
    if (groupId != null && tab.groupId === groupId) return tab;
    if (!workTab && groupId == null) return tab;
    throw extError(
      'tab_not_in_group',
      `tabId ${params.tabId} 不在 Bot 的工作标签组里（Bot 只操作组内页面）。要操作它请先在弹窗接管该页，或改用本对话的工作标签页。`,
    );
  }
  if (!workTab) throw extError('no_work_tab', NO_WORK_TAB_MESSAGE);
  return workTab;
}

function pibextUploadPage(arg) {
  // 自包含：base64 分块解码与赋值全在本函数内（注入页面后没有外层作用域）。
  let el = null;
  try {
    el = document.querySelector(arg.cssPath);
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

async function runInPage(tabId, func, arg) {
  let results;
  try {
    results = await chrome.scripting.executeScript({ target: { tabId }, func, args: [arg] });
  } catch (e) {
    throw extError('script_failed', `页面脚本执行失败（${e && e.message ? e.message : String(e)}）：该页面可能不允许扩展脚本注入（如浏览器商店页）。`);
  }
  const injected = results && results[0];
  if (injected && injected.exceptionDetails) {
    const d = injected.exceptionDetails;
    const msg = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'unknown';
    throw extError('script_failed', `页面脚本执行异常：${String(msg).slice(0, 300)}`);
  }
  return injected ? injected.result : undefined;
}

async function getLocator(tabId, uid) {
  if (!uid) throw extError('missing_uid', 'uid 必填：先取快照拿到元素 uid 再操作。');
  const key = uidmapKey(tabId);
  let stored;
  try {
    stored = (await chrome.storage.session.get(key))[key];
  } catch {
    stored = undefined;
  }
  const locator = stored && stored.uids ? stored.uids[uid] : undefined;
  if (!locator) {
    throw extError('stale_uid', `uid ${uid} 已失效或不存在（页面可能已导航），请重新取快照。`);
  }
  return locator;
}

async function attachDebugger(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (!/already attached/i.test(msg)) {
      throw extError('debugger_attach_failed', `无法接管调试通道（${msg}）。若浏览器弹出调试提示请点允许后重试。`);
    }
  }
}

async function detachDebugger(tabId) {
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // ignore
  }
}

async function dispatchClick(tabId, x, y) {
  await attachDebugger(tabId);
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button: 'left', clickCount: 1,
    });
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', clickCount: 1,
    });
  } finally {
    await detachDebugger(tabId);
  }
}

async function insertText(tabId, text) {
  await attachDebugger(tabId);
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text });
  } finally {
    await detachDebugger(tabId);
  }
}

async function waitForChange(tabId, before, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 2000);
  let last = before;
  for (;;) {
    try {
      last = await runInPage(tabId, pibextSummaryPage, null);
    } catch {
      break;
    }
    if (!last) break;
    if (last.url !== before.url || last.snippet !== before.snippet || last.textLength !== before.textLength) break;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  return last || before;
}

// ------------------------------------------------------------------ commands

async function cmdSnapshot(params) {
  const tab = await resolveTargetTab(params);
  const raw = await runInPage(tab.id, pibextSnapshotPage, { maxElements: 200 });
  const elements = [];
  const uids = {};
  let counter = 0;
  for (const el of (raw && raw.elements) || []) {
    if (L.isPasswordField(el)) continue;
    counter += 1;
    const uid = `e${counter}`;
    uids[uid] = { cssPath: L.cssPathFromSegments(el.segments) };
    elements.push(L.serializeSnapshotElement(el, uid));
  }
  try {
    await chrome.storage.session.set({
      [uidmapKey(tab.id)]: { uids, url: tab.url || '', savedAt: Date.now() },
    });
  } catch {
    // session storage 不可用时命令仍返回快照，后续 uid 操作会提示失效
  }
  const groupId = await getGroupId();
  let tabs = groupId != null ? await chrome.tabs.query({ groupId }) : [];
  if (!tabs.length) tabs = [tab];
  let consoleErrors = [];
  try {
    consoleErrors = (await chrome.storage.session.get(consoleKey(tab.id)))[consoleKey(tab.id)] || [];
  } catch {
    consoleErrors = [];
  }
  return {
    url: tab.url || '',
    title: tab.title || '',
    currentTabId: tab.id,
    tabs: tabs.map((t) => ({ tabId: t.id, url: t.url || '', title: t.title || '', active: t.active === true })),
    elements,
    totalElements: raw ? raw.totalElements : elements.length,
    truncated: !!(raw && raw.truncated),
    consoleErrors,
  };
}

async function cmdClick(params) {
  const tab = await resolveTargetTab(params);
  const uid = params.uid;
  const locator = await getLocator(tab.id, uid);
  const before = await runInPage(tab.id, pibextSummaryPage, null);
  const loc = await runInPage(tab.id, pibextLocatePage, locator);
  if (!loc || !loc.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  await dispatchClick(tab.id, loc.x, loc.y);
  const after = await waitForChange(tab.id, before);
  const urlChanged = after.url !== before.url;
  const textChanged = after.snippet !== before.snippet || after.textLength !== before.textLength;
  return {
    uid,
    changed: {
      urlBefore: before.url,
      urlAfter: after.url,
      urlChanged,
      textChanged,
    },
    newTextSnippet: textChanged ? String(after.snippet || '').slice(0, 300) : '',
  };
}

async function cmdFill(params) {
  const tab = await resolveTargetTab(params);
  const uid = params.uid;
  const locator = await getLocator(tab.id, uid);
  const focused = await runInPage(tab.id, pibextFocusPage, locator);
  if (!focused || !focused.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  if (focused.isPassword) {
    throw extError('password_refused', '目标是密码框，扩展拒绝填写。');
  }
  const text = typeof params.text === 'string' ? params.text : '';
  await insertText(tab.id, text);
  const after = await runInPage(tab.id, pibextLocatePage, locator);
  return {
    uid,
    tag: focused.tag,
    type: focused.type,
    valueLength: after && typeof after.valueLength === 'number' ? after.valueLength : text.length,
  };
}

async function cmdUpload(params) {
  const tab = await resolveTargetTab(params);
  const uid = params.uid;
  const fileData = params.fileData;
  if (!fileData || typeof fileData.dataBase64 !== 'string' || !fileData.dataBase64) {
    throw extError('bad_file_data', '缺少文件数据：平台侧应先读好文件字节再下发，扩展无法直接读平台文件。');
  }
  const locator = await getLocator(tab.id, uid);
  const res = await runInPage(tab.id, pibextUploadPage, { cssPath: locator.cssPath, fileData });
  if (!res || !res.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  if (!res.isFile) {
    throw extError(
      'not_file_input',
      `编号 ${uid} 不是文件控件（实际是 ${res.tag}${res.type ? ` type=${res.type}` : ''}），无法上传文件。请重新取快照，找到标为文件控件的元素再试。`,
    );
  }
  const files = L.summarizeFileSelection(res.files);
  if (!files.length) {
    throw extError(
      'upload_failed',
      '赋值后文件控件为空：页面脚本可能接管了这个上传控件，赋值无效。请确认控件是原生文件输入，或改用页面上可见的上传方式。',
    );
  }
  return { uid, files };
}

async function cmdRead(params) {
  const tab = await resolveTargetTab(params);
  let arg = {};
  if (params.uid) arg = await getLocator(tab.id, params.uid);
  const res = await runInPage(tab.id, pibextReadPage, arg);
  if (!res || !res.found) {
    throw extError('stale_uid', '要读的元素在当前页面找不到（可能已变更），请重新取快照。');
  }
  if (res.isPassword) {
    throw extError('password_refused', '密码框内容不读出。');
  }
  const clipped = L.truncateText(typeof res.text === 'string' ? res.text : '', 20000);
  return { text: clipped.text, truncated: clipped.truncated, url: tab.url || '' };
}

async function cmdScroll(params) {
  const tab = await resolveTargetTab(params);
  if (params.uid) {
    const locator = await getLocator(tab.id, params.uid);
    const res = await runInPage(tab.id, pibextScrollPage, locator);
    if (!res || !res.found) {
      throw extError('stale_uid', `元素 ${params.uid} 在当前页面找不到（可能已变更），请重新取快照。`);
    }
    return { message: `已把元素 ${params.uid} 滚动到视口中央。` };
  }
  const direction = params.direction === 'up' ? 'up' : 'down';
  const amount = typeof params.amount === 'number' && params.amount > 0 ? params.amount : 600;
  await runInPage(tab.id, pibextScrollPage, { direction, amount });
  return { message: `已向${direction === 'up' ? '上' : '下'}滚动 ${amount} 像素。` };
}

function waitTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(v);
    };
    const onUpdated = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === 'complete') finish(true);
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.get(tabId)
      .then((tab) => {
        if (tab && tab.status === 'complete') finish(true);
      })
      .catch(() => finish(false));
  });
}

async function cmdNavigate(params) {
  const url = typeof params.url === 'string' ? params.url.trim() : '';
  if (!L.isSupportedUrl(url)) {
    throw extError('bad_url', `只支持 http/https 地址（${url || '空'}）。`);
  }
  const scope = scopeOf(params);
  const workTab = await getValidWorkTab(scope);
  const action = L.decideWorkTabAction({ hasWorkTab: !!workTab, tool: 'navigate' });
  if (action === 'create') {
    // 免接管：为本作用域自动新建工作标签页（不抢焦点）、入组并记住，之后本对话动作默认作用于它。
    const tab = await chrome.tabs.create({ url, active: false });
    const groupId = await ensureTabInWorkGroup(tab);
    await setWorkTabRecord(scope, tab.id, groupId);
    await waitTabComplete(tab.id, 10000);
    const afterTab = await chrome.tabs.get(tab.id).catch(() => null);
    return {
      created: true,
      scope,
      tabId: tab.id,
      groupId,
      urlBefore: '',
      urlAfter: afterTab && afterTab.url ? afterTab.url : url,
    };
  }
  const tab = workTab;
  const before = tab.url || '';
  await chrome.tabs.update(tab.id, { url });
  await waitTabComplete(tab.id, 10000);
  try {
    await chrome.storage.session.remove(uidmapKey(tab.id));
  } catch {
    // ignore
  }
  const afterTab = await chrome.tabs.get(tab.id).catch(() => null);
  return {
    created: false,
    scope,
    tabId: tab.id,
    groupId: tab.groupId,
    urlBefore: before,
    urlAfter: afterTab && afterTab.url ? afterTab.url : url,
  };
}

async function cmdScreenshot(params) {
  const tab = await resolveTargetTab(params);
  await attachDebugger(tab.id);
  let data;
  try {
    const res = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
    });
    data = res && res.data;
  } finally {
    await detachDebugger(tab.id);
  }
  if (!data) throw extError('screenshot_failed', '截图没有返回数据。');
  return { data, mimeType: 'image/png' };
}

async function handleCommand(cmd) {
  const params = cmd.params || {};
  switch (cmd.tool) {
    case 'snapshot': return cmdSnapshot(params);
    case 'click': return cmdClick(params);
    case 'fill': return cmdFill(params);
    case 'upload': return cmdUpload(params);
    case 'read': return cmdRead(params);
    case 'scroll': return cmdScroll(params);
    case 'navigate': return cmdNavigate(params);
    case 'screenshot': return cmdScreenshot(params);
    default: throw extError('unknown_tool', `未知命令：${cmd.tool}`);
  }
}

// ------------------------------------------------------------------ connection

let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let manualDisconnect = false;
let confirmedAssetId = '';
let confirmedLabel = '';

async function readSettings() {
  const s = await chrome.storage.local.get(['pibot:wsUrl', 'pibot:token']);
  return {
    wsUrl: typeof s['pibot:wsUrl'] === 'string' ? s['pibot:wsUrl'] : '',
    token: typeof s['pibot:token'] === 'string' ? s['pibot:token'] : '',
  };
}

function scheduleReconnect() {
  if (manualDisconnect) return;
  if (reconnectTimer) return;
  const delay = L.backoffDelay(reconnectAttempt, 1000, 30000);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureConnection();
  }, delay);
}

function sendWs(payload) {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore：close 事件会触发重连
    }
  }
}

function onWsMessage(ev) {
  let msg;
  try {
    msg = JSON.parse(String(ev.data));
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.kind === 'welcome') {
    confirmedAssetId = typeof msg.assetId === 'string' ? msg.assetId : '';
    confirmedLabel = typeof msg.label === 'string' ? msg.label : '';
    return;
  }
  if (msg.kind !== 'command' || typeof msg.id !== 'string') return;
  handleCommand(msg)
    .then((result) => sendWs({ kind: 'result', id: msg.id, ok: true, result }))
    .catch((e) =>
      sendWs({
        kind: 'result',
        id: msg.id,
        ok: false,
        error: { code: (e && e.extCode) || 'error', message: e && e.message ? e.message : String(e) },
      }),
    );
}

function ensureConnection() {
  if (manualDisconnect) return;
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  readSettings()
    .then(({ wsUrl, token }) => {
      if (manualDisconnect) return;
      if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
      if (!wsUrl || !token) return;
      let url;
      try {
        url = L.buildWsUrl(wsUrl, token);
      } catch {
        scheduleReconnect();
        return;
      }
      let sock;
      try {
        sock = new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }
      ws = sock;
      sock.onopen = () => {
        reconnectAttempt = 0;
      };
      sock.onmessage = onWsMessage;
      sock.onclose = () => {
        if (ws === sock) ws = null;
        scheduleReconnect();
      };
      sock.onerror = () => {
        try {
          sock.close();
        } catch {
          // ignore
        }
      };
    })
    .catch(() => scheduleReconnect());
}

// ------------------------------------------------------------------ takeover + lifecycle

async function takeoverActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('找不到当前活跃标签页。');
  const groupId = await ensureTabInWorkGroup(tab);
  await setWorkTabRecord('default', tab.id, groupId);
  return { tabId: tab.id, groupId, url: tab.url || '', title: tab.title || '' };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.type === 'pibext:console' && sender.tab && typeof sender.tab.id === 'number') {
    const key = consoleKey(sender.tab.id);
    chrome.storage.session
      .get(key)
      .then((s) => chrome.storage.session.set({ [key]: L.pushConsoleError(s[key] || [], msg.entry || {}, 50) }))
      .catch(() => {});
    return undefined;
  }
  if (msg.type === 'pibot:status') {
    sendResponse({
      connected: !!ws && ws.readyState === 1,
      connecting: !!ws && ws.readyState === 0,
      assetId: confirmedAssetId || '',
      label: confirmedLabel || '',
      manualDisconnect,
    });
    return undefined;
  }
  if (msg.type === 'pibot:connect') {
    manualDisconnect = false;
    ensureConnection();
    sendResponse({ ok: true });
    return undefined;
  }
  if (msg.type === 'pibot:disconnect') {
    manualDisconnect = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      const sock = ws;
      ws = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    sendResponse({ ok: true });
    return undefined;
  }
  if (msg.type === 'pibot:takeover') {
    takeoverActiveTab()
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
    return true;
  }
  return undefined;
});

// 网页一键配对：只接受本机平台页（externally_connectable matches 已限定，这里再验 sender.url 与消息结构）。
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  if (!L.isAllowedPairingOrigin(sender && sender.url)) {
    sendResponse({ ok: false, error: '配对来源不被允许：仅本机平台页（localhost / 127.0.0.1）可发起配对' });
    return;
  }
  const checked = L.validatePairMessage(msg);
  if (!checked.ok) {
    sendResponse({ ok: false, error: checked.message });
    return;
  }
  (async () => {
    await chrome.storage.local.set({ 'pibot:wsUrl': checked.wsUrl, 'pibot:token': checked.token });
    manualDisconnect = false;
    if (ws) {
      const sock = ws;
      ws = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    ensureConnection();
    sendResponse({ ok: true });
  })().catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('pibot:keepalive', { periodInMinutes: 0.5 });
  ensureConnection();
});
chrome.runtime.onStartup.addListener(() => ensureConnection());
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'pibot:keepalive') ensureConnection();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    chrome.storage.session.remove(uidmapKey(tabId)).catch(() => {});
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session
    .remove([uidmapKey(tabId), consoleKey(tabId)])
    .catch(() => {});
  clearWorkTabRecord(null, tabId).catch(() => {});
});

ensureConnection();
