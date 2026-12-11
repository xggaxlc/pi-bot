// pi-bot 浏览器扩展 service worker：WebSocket 中继连接 + 页面原语执行。
// 纯逻辑（URL 拼装、退避、快照序列化、密码过滤）在 lib/logic.js，页面内函数必须自包含
// （经 scripting.executeScript 的 func 序列化进页面，不能引用本文件作用域）。
importScripts('lib/logic.js', 'lib/cursor-motion.js');

const L = globalThis.BrowserExtLogic;
const SESSION_GROUP_KEY = 'pibot:groupId';
const SESSION_WORK_TAB_KEY = 'pibot:workTab';
const SESSION_WORK_TABS_KEY = 'pibot:workTabs';
const SESSION_SCOPE_GROUPS_KEY = 'pibot:scopeGroups';
const NO_WORK_TAB_MESSAGE =
  '还没有工作标签页：先用 browser_navigate 打开网址（会自动新建工作标签页），或在扩展弹窗点「接管当前标签页」。';
const uidmapKey = (tabId) => `pibot:uidmap:${tabId}`;
const consoleKey = (tabId) => `pibot:console:${tabId}`;

// ------------------------------------------------------------------ page functions
// 以下函数会被序列化进页面执行，禁止引用外层变量。

function pibextSnapshotPage(opts) {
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

function pibextLocatePage(locator) {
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
  function detectFileTrigger(node) {
    let cur = node;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 16) {
      const t = String(cur.tagName || '').toLowerCase();
      if (t === 'input' && String(cur.getAttribute('type') || 'text').toLowerCase() === 'file') {
        return {
          blocked: true,
          trigger: cur === node ? 'file_input' : 'file_input_descendant',
          accept: cur.getAttribute('accept') || '',
          inputId: cur.id || '',
          disabled: cur.disabled === true,
        };
      }
      if (
        t === 'button' ||
        t === 'select' ||
        t === 'textarea' ||
        t === 'summary' ||
        (t === 'a' && cur.hasAttribute('href')) ||
        (t === 'input' && String(cur.getAttribute('type') || 'text').toLowerCase() !== 'file')
      ) {
        break;
      }
      if (t === 'label') {
        let ctrl = null;
        try {
          ctrl = cur.control || null;
        } catch {
          ctrl = null;
        }
        if (!ctrl && cur.htmlFor) {
          try {
            const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : document;
            if (root && typeof root.getElementById === 'function') ctrl = root.getElementById(cur.htmlFor);
          } catch {
            ctrl = null;
          }
        }
        if (!ctrl && !cur.getAttribute('for')) {
          try {
            ctrl = cur.querySelector('input[type="file"]');
          } catch {
            ctrl = null;
          }
        }
        if (ctrl && ctrl.nodeType === 1 && String(ctrl.tagName || '').toLowerCase() === 'input') {
          const ct = String(ctrl.getAttribute('type') || 'text').toLowerCase();
          if (ct === 'file') {
            return {
              blocked: true,
              trigger: 'label_for_file',
              accept: ctrl.getAttribute('accept') || '',
              inputId: ctrl.id || '',
              disabled: ctrl.disabled === true,
            };
          }
        }
      }
      const root = !cur.parentElement && typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
      depth += 1;
    }
    return null;
  }
  function deepElementFromPoint(x, y) {
    let root = document;
    let hit = null;
    for (let d = 0; d < 8 && root && typeof root.elementFromPoint === 'function'; d += 1) {
      const cand = root.elementFromPoint(x, y);
      if (!cand || cand === hit) break;
      hit = cand;
      if (!cand.shadowRoot) break;
      root = cand.shadowRoot;
    }
    return hit;
  }
  let el = null;
  try {
    el = resolvePierced(locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  const type = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
  // 父框架偏移：定位跑在本元素所属框架里，debugger 的 Input 事件却按顶层框架坐标投递；
  // 逐层累加 frameElement 的位置得到顶层坐标（x/y），框架内坐标另存 frameX/frameY 供光标动画用。
  // 跨域父框架访问 frameElement 会被拒，偏移停在已累加部分（点击可能落偏，填写/读取不受影响）。
  let parentOffsetX = 0;
  let parentOffsetY = 0;
  try {
    let cur = window;
    while (cur !== cur.top && cur.frameElement) {
      const fr = cur.frameElement.getBoundingClientRect();
      parentOffsetX += fr.left;
      parentOffsetY += fr.top;
      cur = cur.parent;
    }
  } catch {
    // ignore
  }
  const frameX = r.left + r.width / 2;
  const frameY = r.top + r.height / 2;
  let fileChooserTrigger = detectFileTrigger(el);
  if (
    !fileChooserTrigger &&
    r.width > 0 &&
    r.height > 0 &&
    frameX >= 0 &&
    frameY >= 0 &&
    frameX <= window.innerWidth &&
    frameY <= window.innerHeight
  ) {
    try {
      const hit = deepElementFromPoint(frameX, frameY);
      if (hit && hit !== el) fileChooserTrigger = detectFileTrigger(hit);
    } catch {
      // ignore
    }
  }
  return {
    found: true,
    tag: el.tagName.toLowerCase(),
    type,
    x: frameX + parentOffsetX,
    y: frameY + parentOffsetY,
    frameX,
    frameY,
    isPassword: el.tagName === 'INPUT' && type === 'password',
    fileChooserTrigger,
    valueLength: el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? String(el.value || '').length : null,
    rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
}

function pibextScrollIntoViewPage(locator) {
  // 自包含：先 instant scrollIntoView 把元素滚到视口中心；仍不在视口内再逐层滚可滚动祖先+窗口兜底。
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
    el = resolvePierced(locator.cssPath);
  } catch (e) {
    return { found: false, error: String(e) };
  }
  if (!el) return { found: false };
  function fullyInside(rect) {
    return (
      !!rect &&
      rect.width > 0 &&
      rect.height > 0 &&
      rect.left >= 0 &&
      rect.top >= 0 &&
      rect.right <= window.innerWidth &&
      rect.bottom <= window.innerHeight
    );
  }
  let scrolled = false;
  try {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    scrolled = true;
  } catch {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      scrolled = true;
    } catch {
      // ignore
    }
  }
  if (!fullyInside(el.getBoundingClientRect())) {
    try {
      let node = el.parentElement;
      while (node && node !== document.body) {
        const cs = getComputedStyle(node);
        const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && node.scrollHeight > node.clientHeight;
        const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && node.scrollWidth > node.clientWidth;
        if (canY || canX) {
          const nr = el.getBoundingClientRect();
          const dy = canY ? nr.top + nr.height / 2 - (node.getBoundingClientRect().top + node.clientHeight / 2) : 0;
          const dx = canX ? nr.left + nr.width / 2 - (node.getBoundingClientRect().left + node.clientWidth / 2) : 0;
          node.scrollBy({ left: dx, top: dy, behavior: 'instant' });
          scrolled = true;
        }
        node = node.parentElement;
      }
      const wr = el.getBoundingClientRect();
      const wdx = wr.left + wr.width / 2 - window.innerWidth / 2;
      const wdy = wr.top + wr.height / 2 - window.innerHeight / 2;
      if (wdx !== 0 || wdy !== 0) {
        window.scrollBy({ left: wdx, top: wdy, behavior: 'instant' });
        scrolled = true;
      }
    } catch {
      // ignore
    }
  }
  return { found: true, scrolled, inViewport: fullyInside(el.getBoundingClientRect()) };
}

function pibextFocusPage(locator) {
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
    el = resolvePierced(locator.cssPath);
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
  const formField =
    el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable === true;
  const badType =
    type === 'file' ||
    type === 'hidden' ||
    type === 'checkbox' ||
    type === 'radio' ||
    type === 'button' ||
    type === 'submit' ||
    type === 'reset' ||
    type === 'image' ||
    type === 'range';
  const isValueSettable = !isPassword && formField && !badType && el.disabled !== true && el.readOnly !== true;
  return { found: true, tag: el.tagName.toLowerCase(), type, isPassword, isValueSettable };
}

function pibextReadPage(arg) {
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
  let target = null;
  if (arg && arg.cssPath) {
    try {
      target = resolvePierced(arg.cssPath);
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
  if (arg && arg.cssPath) {
    let el = null;
    try {
      el = resolvePierced(arg.cssPath);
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

async function setWorkTabRecord(scope, tabId, groupId, rawLabel) {
  try {
    const map = await readWorkTabsMap();
    map[scope] = { tabId, groupId };
    if (rawLabel != null) map[scope].label = L.sanitizeGroupLabel(rawLabel);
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

async function readScopeGroupsMap() {
  try {
    const s = await chrome.storage.session.get(SESSION_SCOPE_GROUPS_KEY);
    const v = s[SESSION_SCOPE_GROUPS_KEY];
    if (v && typeof v === 'object') return v;
  } catch {
    // ignore
  }
  return {};
}

async function setScopeGroup(scope, groupId) {
  try {
    const map = await readScopeGroupsMap();
    map[scope] = groupId;
    await chrome.storage.session.set({ [SESSION_SCOPE_GROUPS_KEY]: map });
  } catch {
    // ignore
  }
}

// 全部工作组 id 集合：各作用域组 + 工作页记录里的组 + 旧版单组（同名多组并存时逐个放行）。
async function knownWorkGroupIds() {
  const ids = new Set();
  const groups = await readScopeGroupsMap();
  for (const v of Object.values(groups)) if (typeof v === 'number') ids.add(v);
  const workTabs = await readWorkTabsMap();
  for (const rec of Object.values(workTabs)) {
    if (rec && typeof rec.groupId === 'number') ids.add(rec.groupId);
  }
  const legacy = await getGroupId();
  if (legacy != null) ids.add(legacy);
  return ids;
}

// 把 tab 放进本对话作用域自己的标签组：有该作用域的组就复用，没有就新建；组标题用清洗后的 Bot 显示名（拿不到时回退 'pi-bot'），颜色按标题稳定哈希。只动这一页。
async function ensureTabInWorkGroup(tab, scope, rawLabel) {
  const scopeKey = L.scopeKeyForConversation(scope);
  const title = L.sanitizeGroupLabel(rawLabel);
  const groups = await readScopeGroupsMap();
  let groupId = typeof groups[scopeKey] === 'number' ? groups[scopeKey] : null;
  if (groupId == null) {
    const rec = await getWorkTabRecord(scopeKey).catch(() => null);
    if (rec && typeof rec.groupId === 'number') groupId = rec.groupId;
  }
  let placed = false;
  if (groupId != null) {
    try {
      const g = await chrome.tabGroups.get(groupId);
      if (g && g.windowId === tab.windowId) {
        await chrome.tabs.group({ tabIds: [tab.id], groupId });
        placed = true;
      }
    } catch {
      placed = false;
    }
  }
  if (!placed) {
    groupId = await chrome.tabs.group({ createProperties: { windowId: tab.windowId }, tabIds: [tab.id] });
  }
  await setScopeGroup(scopeKey, groupId);
  try {
    await chrome.tabGroups.update(groupId, { title, color: L.groupColorForLabel(title), collapsed: false });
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
    const groupIds = await knownWorkGroupIds();
    if (groupIds.has(tab.groupId)) return tab;
    if (!workTab && groupIds.size === 0) return tab;
    throw extError(
      'tab_not_in_group',
      `tabId ${params.tabId} 不在 Bot 的工作标签组里（Bot 只操作组内页面）。要操作它请先在弹窗接管该页，或改用本对话的工作标签页。`,
    );
  }
  if (!workTab) throw extError('no_work_tab', NO_WORK_TAB_MESSAGE);
  return workTab;
}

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

function pibextCursorMovePage(arg) {
  // 自包含：虚拟光标的创建与移动在本函数内完成（注入页面后没有外层作用域）。
  const pts = (arg && arg.points) || [];
  if (!pts.length) return { moved: false };
  let box = document.getElementById('pibot-cursor');
  if (!box) {
    box = document.createElement('div');
    box.id = 'pibot-cursor';
    box.innerHTML =
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 2 L20 12 L11.2 13.2 L8 22 Z" fill="#047857" stroke="#ffffff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    box.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:none;width:22px;height:22px;left:0;top:0;will-change:transform;';
    document.documentElement.appendChild(box);
  }
  if (window.__pibotCursorTimer) clearInterval(window.__pibotCursorTimer);
  const startedAt = performance.now();
  function step() {
    const elapsed = performance.now() - startedAt;
    let pt = pts[pts.length - 1];
    for (let i = 0; i < pts.length; i += 1) {
      if (pts[i].atMs >= elapsed) {
        pt = pts[i];
        break;
      }
    }
    box.style.transform = 'translate(' + (pt.x - 3) + 'px,' + (pt.y - 2) + 'px)';
    if (elapsed >= pts[pts.length - 1].atMs) clearInterval(window.__pibotCursorTimer);
  }
  step();
  window.__pibotCursorTimer = setInterval(step, 16);
  return { moved: true, points: pts.length };
}

function pibextCursorFxPage(arg) {
  // 自包含：目标高亮环的创建与淡出在本函数内完成，淡出后自删，不留残留节点。
  const x = arg && typeof arg.x === 'number' ? arg.x : 0;
  const y = arg && typeof arg.y === 'number' ? arg.y : 0;
  const old = document.getElementById('pibot-cursor-ring');
  if (old) old.remove();
  const ring = document.createElement('div');
  ring.id = 'pibot-cursor-ring';
  ring.style.cssText =
    'position:fixed;z-index:2147483646;pointer-events:none;width:38px;height:38px;left:0;top:0;box-sizing:border-box;border:2px solid #047857;border-radius:9999px;opacity:0.95;transform:translate(' +
    (x - 19) +
    'px,' +
    (y - 19) +
    'px) scale(1.25);transition:transform 650ms cubic-bezier(0.16,1,0.3,1),opacity 650ms cubic-bezier(0.4,0,1,1);';
  document.documentElement.appendChild(ring);
  requestAnimationFrame(() => {
    ring.style.transform = 'translate(' + (x - 19) + 'px,' + (y - 19) + 'px) scale(1)';
    ring.style.opacity = '0';
  });
  setTimeout(() => {
    if (ring.parentNode) ring.remove();
  }, 750);
  return { highlighted: true };
}

function pibextCursorCleanupPage(arg) {
  // 自包含：清掉虚拟光标与高亮环、停掉移动计时器；重复调用安全。
  const mode = (arg && arg.mode) || 'all';
  if (window.__pibotCursorTimer) {
    clearInterval(window.__pibotCursorTimer);
    window.__pibotCursorTimer = null;
  }
  if (mode === 'all' || mode === 'cursor') {
    const box = document.getElementById('pibot-cursor');
    if (box) box.remove();
  }
  if (mode === 'all' || mode === 'ring') {
    const ring = document.getElementById('pibot-cursor-ring');
    if (ring) ring.remove();
  }
  return { cleaned: true };
}

// ------------------------------------------------------------------ task state / stop

let currentTask = null;
let snapshotRevisionSeq = 0;
const lastCursorPos = new Map();

function throwIfCancelled(task) {
  if (task && task.cancelled) throw extError('cancelled', '操作已停止。');
}

async function sleepCancellable(ms) {
  const endAt = Date.now() + Math.max(0, ms || 0);
  for (;;) {
    if (currentTask && currentTask.cancelled) throw extError('cancelled', '操作已停止。');
    const left = endAt - Date.now();
    if (left <= 0) return;
    await new Promise((r) => setTimeout(r, Math.min(25, left)));
  }
}

async function cursorFxEnabled() {
  try {
    const s = await chrome.storage.local.get('pibot:cursorFx');
    return s['pibot:cursorFx'] !== false;
  } catch {
    return true;
  }
}

async function moveCursorFx(tabId, frameId, loc) {
  if (!loc || typeof loc.x !== 'number' || typeof loc.y !== 'number') return;
  if (!(await cursorFxEnabled())) return;
  throwIfCancelled(currentTask);
  const key = `${tabId}:${typeof frameId === 'number' ? frameId : 0}`;
  const vw = loc.viewport && typeof loc.viewport.width === 'number' ? loc.viewport.width : 800;
  const vh = loc.viewport && typeof loc.viewport.height === 'number' ? loc.viewport.height : 600;
  const from = lastCursorPos.get(key) || { x: vw / 2, y: vh / 2 };
  const plan = BrowserExtMotion.planCursorPath(from, { x: loc.x, y: loc.y });
  lastCursorPos.set(key, { x: loc.x, y: loc.y });
  if (plan.totalMs <= 0) return;
  let moved = false;
  try {
    await runInPage(tabId, pibextCursorMovePage, { points: plan.points }, frameId);
    moved = true;
  } catch {
    moved = false;
  }
  if (moved) await sleepCancellable(plan.totalMs);
}

async function highlightFx(tabId, frameId, loc) {
  if (!loc || typeof loc.x !== 'number' || typeof loc.y !== 'number') return;
  if (!(await cursorFxEnabled())) return;
  try {
    await runInPage(tabId, pibextCursorFxPage, { x: loc.x, y: loc.y }, frameId);
  } catch {
    return;
  }
  setTimeout(() => {
    runInPage(tabId, pibextCursorCleanupPage, { mode: 'all' }, frameId).catch(() => {});
  }, 950);
}

async function stopCurrentBrowserTask() {
  const task = currentTask;
  if (!task) return { stopped: false };
  task.cancelled = true;
  if (typeof task.tabId === 'number') {
    try {
      await chrome.debugger.detach({ tabId: task.tabId });
    } catch {
      // ignore
    }
    try {
      await runInPage(task.tabId, pibextCursorCleanupPage, { mode: 'all' }, typeof task.frameId === 'number' ? task.frameId : undefined);
    } catch {
      // ignore
    }
  }
  return { stopped: true, tool: task.tool };
}

async function listTabFrames(tabId, fallbackUrl) {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    if (Array.isArray(frames) && frames.length) {
      return frames
        .filter((f) => f && typeof f.frameId === 'number')
        .sort((a, b) => a.frameId - b.frameId)
        .map((f) => ({ frameId: f.frameId, url: typeof f.url === 'string' ? f.url : '' }));
    }
  } catch {
    // webNavigation 不可用时退回主框架单帧
  }
  return [{ frameId: 0, url: fallbackUrl || '' }];
}

async function requestContentSnapshot(tabId, frameId) {
  const message = { type: 'pibext:snapshot-request', opts: { maxElements: 200 } };
  const options = typeof frameId === 'number' ? { frameId } : undefined;
  const replyP = chrome.tabs.sendMessage(tabId, message, options);
  const timeoutP = new Promise((resolve) => setTimeout(() => resolve(null), 4000));
  const reply = await Promise.race([Promise.resolve(replyP).catch(() => null), timeoutP]);
  if (!reply || !Array.isArray(reply.elements)) return null;
  return reply;
}

async function sendFrameMessage(tabId, frameId, message, timeoutMs) {
  const options = typeof frameId === 'number' ? { frameId } : undefined;
  const replyP = chrome.tabs.sendMessage(tabId, message, options);
  const timeoutP = new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs || 1500));
  return Promise.race([Promise.resolve(replyP).catch(() => null), timeoutP]);
}

async function injectFileGuardIntoFrame(tabId, frameId) {
  const target = typeof frameId === 'number' ? { tabId, frameIds: [frameId] } : { tabId };
  try {
    await chrome.scripting.executeScript({ target, files: ['lib/logic.js', 'content.js'] });
    await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['content/file-guard-main.js'] });
    return true;
  } catch {
    return false;
  }
}

async function armFileChooserGuardForTab(tabId, primaryFrameId, fallbackUrl) {
  const primary = typeof primaryFrameId === 'number' ? primaryFrameId : 0;
  const armedFrameIds = [];
  let primaryReply = await sendFrameMessage(tabId, primary, { type: 'pibext:arm-file-guard', ttlMs: 3000 }, 1500);
  if (!primaryReply || !primaryReply.armed) {
    const injected = await injectFileGuardIntoFrame(tabId, primary);
    if (injected) {
      primaryReply = await sendFrameMessage(tabId, primary, { type: 'pibext:arm-file-guard', ttlMs: 3000 }, 1500);
    }
  }
  if (primaryReply && primaryReply.armed) armedFrameIds.push(primary);
  const framesList = await listTabFrames(tabId, fallbackUrl);
  const others = framesList
    .map((f) => f.frameId)
    .filter((fid) => fid !== primary)
    .slice(0, 11);
  if (others.length) {
    const replies = await Promise.all(
      others.map(async (fid) => {
        const r = await sendFrameMessage(tabId, fid, { type: 'pibext:arm-file-guard', ttlMs: 3000 }, 600);
        return r && r.armed ? fid : null;
      }),
    );
    for (const fid of replies) {
      if (typeof fid === 'number') armedFrameIds.push(fid);
    }
  }
  return armedFrameIds;
}

async function disarmFileChooserGuardForTab(tabId, frameIds) {
  if (!Array.isArray(frameIds) || frameIds.length === 0) {
    return { ok: true, intercepted: false, hit: null };
  }
  const replies = await Promise.all(
    frameIds.map((fid) => sendFrameMessage(tabId, fid, { type: 'pibext:disarm-file-guard' }, 800)),
  );
  for (const r of replies) {
    if (r && r.intercepted && r.hit) return r;
  }
  return { ok: true, intercepted: false, hit: null };
}

async function runInPage(tabId, func, arg, frameId) {
  if (currentTask) {
    if (!currentTask.tabId) currentTask.tabId = tabId;
    if (typeof frameId === 'number') currentTask.frameId = frameId;
  }
  let results;
  try {
    const target = typeof frameId === 'number' ? { tabId, frameIds: [frameId] } : { tabId };
    results = await chrome.scripting.executeScript({ target, func, args: [arg] });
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

async function waitForChange(tabId, before, timeoutMs, frameId) {
  const deadline = Date.now() + (timeoutMs || 2000);
  let last = before;
  for (;;) {
    throwIfCancelled(currentTask);
    try {
      last = await runInPage(tabId, pibextSummaryPage, null, frameId);
    } catch {
      break;
    }
    if (!last) break;
    if (last.url !== before.url || last.snippet !== before.snippet || last.textLength !== before.textLength) break;
    if (Date.now() >= deadline) break;
    await sleepCancellable(120);
  }
  return last || before;
}

// ------------------------------------------------------------------ commands

async function cmdSnapshot(params) {
  const tab = await resolveTargetTab(params);
  if (currentTask && !currentTask.tabId) currentTask.tabId = tab.id;
  const framesList = await listTabFrames(tab.id, tab.url || '');
  const frameResults = [];
  for (const fr of framesList.slice(0, 12)) {
    throwIfCancelled(currentTask);
    let res = null;
    try {
      res = await requestContentSnapshot(tab.id, fr.frameId);
    } catch {
      res = null;
    }
    if (!res) {
      try {
        res = await runInPage(tab.id, pibextSnapshotPage, { maxElements: 200 }, fr.frameId);
      } catch {
        res = null;
      }
    }
    if (res && Array.isArray(res.elements)) {
      frameResults.push({
        frameId: fr.frameId,
        url: fr.url || res.url || '',
        reachable: true,
        elements: res.elements,
        totalElements: res.totalElements,
        truncated: res.truncated === true,
      });
    } else {
      frameResults.push({ frameId: fr.frameId, url: fr.url || '', reachable: false, elements: [] });
    }
  }
  const merged = L.mergeFrameSnapshots(frameResults, 200);
  const uids = {};
  for (const el of merged.elements) {
    uids[el.uid] = { cssPath: el.locatorPath, frameId: el.frameId };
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
  snapshotRevisionSeq += 1;
  const revision = `${Date.now().toString(36)}-${snapshotRevisionSeq}`;
  const elements = merged.elements.map((el) => {
    const copy = { ...el };
    delete copy.locatorPath;
    return copy;
  });
  return {
    url: tab.url || '',
    title: tab.title || '',
    currentTabId: tab.id,
    tabs: tabs.map((t) => ({ tabId: t.id, title: t.title || '', url: t.url || '', active: t.active === true })),
    elements,
    totalElements: merged.totalElements,
    truncated: merged.truncated,
    revision,
    frames: merged.frames,
    consoleErrors,
  };
}
async function cmdClick(params) {
  const tab = await resolveTargetTab(params);
  const uid = params.uid;
  const locator = await getLocator(tab.id, uid);
  const before = await runInPage(tab.id, pibextSummaryPage, null, locator.frameId);
  let loc = await runInPage(tab.id, pibextLocatePage, locator, locator.frameId);
  if (!loc || !loc.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  if (loc.fileChooserTrigger) {
    return L.buildFileChooserBlockedResult({ uid, hit: loc.fileChooserTrigger, urlBefore: before.url });
  }
  // 后台标签页或影子/iframe 目标在 macOS Chrome 下命中测试容易落空：真正派发点击前确保工作页在前台。
  if (!tab.active || locator.frameId !== 0 || String(locator.cssPath || '').includes(' >>> ')) {
    try {
      await chrome.tabs.update(tab.id, { active: true });
    } catch {
      // ignore
    }
  }
  let scrolledIntoView = false;
  if (L.needsScrollIntoView(loc.rect, loc.viewport)) {
    const sr = await runInPage(tab.id, pibextScrollIntoViewPage, locator, locator.frameId).catch(() => null);
    if (sr && sr.found) {
      scrolledIntoView = sr.scrolled === true;
      const loc2 = await runInPage(tab.id, pibextLocatePage, locator, locator.frameId);
      if (loc2 && loc2.found) loc = loc2;
    }
  }
  await moveCursorFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
  const armedFrames = await armFileChooserGuardForTab(tab.id, locator.frameId, tab.url || '');
  let disarmRes = null;
  try {
    await dispatchClick(tab.id, loc.x, loc.y);
    await sleepCancellable(45);
  } catch (err) {
    await runInPage(tab.id, pibextCursorCleanupPage, { mode: 'all' }, locator.frameId).catch(() => {});
    throw err;
  } finally {
    disarmRes = await disarmFileChooserGuardForTab(tab.id, armedFrames);
  }
  if (disarmRes && disarmRes.intercepted) {
    await runInPage(tab.id, pibextCursorCleanupPage, { mode: 'all' }, locator.frameId).catch(() => {});
    return L.buildFileChooserBlockedResult({ uid, hit: disarmRes.hit, urlBefore: before.url });
  }
  await highlightFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
  const after = await waitForChange(tab.id, before, undefined, locator.frameId);
  const urlChanged = after.url !== before.url;
  const textChanged = after.snippet !== before.snippet || after.textLength !== before.textLength;
  return {
    uid,
    scrolledIntoView,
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
  let loc = await runInPage(tab.id, pibextLocatePage, locator, locator.frameId);
  if (!loc || !loc.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  if (loc.isPassword) {
    throw extError('password_refused', '目标是密码框，扩展拒绝填写。');
  }
  let scrolledIntoView = false;
  if (L.needsScrollIntoView(loc.rect, loc.viewport)) {
    const sr = await runInPage(tab.id, pibextScrollIntoViewPage, locator, locator.frameId).catch(() => null);
    if (sr && sr.found) {
      scrolledIntoView = sr.scrolled === true;
      const loc2 = await runInPage(tab.id, pibextLocatePage, locator, locator.frameId);
      if (loc2 && loc2.found) loc = loc2;
    }
  }
  await moveCursorFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
  const focused = await runInPage(tab.id, pibextFocusPage, locator, locator.frameId);
  if (!focused || !focused.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  if (focused.isPassword) {
    throw extError('password_refused', '目标是密码框，扩展拒绝填写。');
  }
  if (!focused.isValueSettable) {
    throw extError(
      'not_settable',
      `元素 ${uid} 不可填写：它不是可填写的输入框，或已禁用/只读。请重新取快照，找带「可填」标记的元素。`,
    );
  }
  const text = typeof params.text === 'string' ? params.text : '';
  await insertText(tab.id, text);
  await highlightFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
  const after = await runInPage(tab.id, pibextLocatePage, locator, locator.frameId);
  return {
    uid,
    scrolledIntoView,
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
  const res = await runInPage(tab.id, pibextUploadPage, { cssPath: locator.cssPath, fileData }, locator.frameId);
  if (!res || !res.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  if (!res.isFile) {
    // 非文件控件目标：走拖放分派（拖拽上传区常见形态），不触发原生选择器。
    const dropped = await runInPage(tab.id, pibextDropPage, { cssPath: locator.cssPath, fileData }, locator.frameId);
    if (!dropped || !dropped.found) {
      throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
    }
    return {
      uid,
      mode: 'drop',
      files: [
        {
          name: typeof fileData.filename === 'string' && fileData.filename ? fileData.filename : 'upload',
          size: typeof fileData.size === 'number' ? fileData.size : 0,
          type: typeof fileData.mimeType === 'string' ? fileData.mimeType : '',
        },
      ],
    };
  }
  const files = L.summarizeFileSelection(res.files);
  if (!files.length) {
    throw extError(
      'upload_failed',
      '赋值后文件控件为空：页面脚本可能接管了这个上传控件，赋值无效。请确认控件是原生文件输入，或改用页面上可见的上传方式。',
    );
  }
  return { uid, mode: 'input', files };
}

async function cmdRead(params) {
  const tab = await resolveTargetTab(params);
  let arg = {};
  if (params.uid) arg = await getLocator(tab.id, params.uid);
  const res = await runInPage(tab.id, pibextReadPage, arg, arg && typeof arg.frameId === 'number' ? arg.frameId : undefined);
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
    const res = await runInPage(tab.id, pibextScrollPage, locator, locator.frameId);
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
    const groupId = await ensureTabInWorkGroup(tab, scope, params.botLabel);
    await setWorkTabRecord(scope, tab.id, groupId, params.botLabel);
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
  if (params.botLabel != null) {
    const gid = await ensureTabInWorkGroup(tab, scope, params.botLabel).catch(() => null);
    if (gid != null) await setWorkTabRecord(scope, tab.id, gid, params.botLabel);
  }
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
  const task = { tool: cmd.tool, tabId: null, frameId: null, cancelled: false, startedAt: Date.now() };
  currentTask = task;
  const run = async () => {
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
  };
  try {
    return await run();
  } finally {
    if (currentTask === task) currentTask = null;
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
  const groupId = await ensureTabInWorkGroup(tab, 'default', null);
  await setWorkTabRecord('default', tab.id, groupId);
  return { tabId: tab.id, groupId, url: tab.url || '', title: tab.title || '' };
}

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command === 'pi-bot-stop') stopCurrentBrowserTask().catch(() => {});
  });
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
      taskRunning: !!currentTask,
      taskTool: currentTask ? currentTask.tool : '',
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
  if (msg.type === 'pibot:stop') {
    stopCurrentBrowserTask()
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
    return true;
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
