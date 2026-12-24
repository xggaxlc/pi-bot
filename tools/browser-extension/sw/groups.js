// // 分组与作用域管理：按对话 scope 维护工作标签页与标签组（建组/命名/颜色、目标标签解析）。
// 职责边界：只管 storage.session 里的分组记录与 chrome.tabGroups 操作，不管命令执行。
// 两个映射（pibot:workTabs / pibot:scopeGroups）都是整张读改写，必须经 state.js 的
// withStorageWrite 按 key 排队，否则并发保存会丢绑定（#824）。
// 依赖（调用时）：state（键常量、写队列）、logic（scopeKeyForConversation/标签清洗/颜色哈希）。

const UNGROUPED_TAKEOVER_WARNING = '当前窗口不支持分组，已无分组接管活动页，关闭前请确认。';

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

// 写路径统一走 withStorageWrite(同 key 排队)：映射是「读整张 → 改一项 → 整体写回」，
// 不排队时两个对话并发保存会互相覆盖（#824）。
async function setWorkTabRecord(scope, tabId, groupId, rawLabel, extra) {
  try {
    await withStorageWrite(SESSION_WORK_TABS_KEY, async () => {
      const map = await readWorkTabsMap();
      map[scope] = { tabId, groupId };
      if (rawLabel != null) map[scope].label = L.sanitizeGroupLabel(rawLabel);
      if (extra && extra.takeoverUngrouped === true) map[scope].takeoverUngrouped = true;
      const patch = { [SESSION_WORK_TABS_KEY]: map };
      // 分组降级时 groupId 为 null：别把其他分组对话依赖的 legacy groupId 覆写成 null。
      if (typeof groupId === 'number') patch[SESSION_GROUP_KEY] = groupId;
      await chrome.storage.session.set(patch);
    });
  } catch {
    // ignore：session 不可用时后续命令会报无工作页，navigate 仍可重建
  }
}

// scope 给定时清该作用域；scope 为 null 时清所有指向 tabId 的作用域记录。
async function clearWorkTabRecord(scope, tabId) {
  try {
    await withStorageWrite(SESSION_WORK_TABS_KEY, async () => {
      const map = await readWorkTabsMap();
      if (scope) {
        if (tabId == null || (map[scope] && map[scope].tabId === tabId)) delete map[scope];
      } else {
        for (const k of Object.keys(map)) {
          if (map[k] && map[k].tabId === tabId) delete map[k];
        }
      }
      await chrome.storage.session.set({ [SESSION_WORK_TABS_KEY]: map });
    });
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
  if (rec.groupId == null && typeof tab.groupId === 'number' && tab.groupId >= 0) {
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
    await withStorageWrite(SESSION_SCOPE_GROUPS_KEY, async () => {
      const map = await readScopeGroupsMap();
      map[scope] = groupId;
      await chrome.storage.session.set({ [SESSION_SCOPE_GROUPS_KEY]: map });
    });
  } catch {
    // ignore
  }
}

// 本对话自己的标签组 id：优先作用域组记录，其次工作页记录；都没有返回 null。
async function getScopeGroupId(scope) {
  const scopeKey = L.scopeKeyForConversation(scope);
  const groups = await readScopeGroupsMap();
  if (typeof groups[scopeKey] === 'number') return groups[scopeKey];
  const rec = await getWorkTabRecord(scopeKey).catch(() => null);
  return rec && typeof rec.groupId === 'number' ? rec.groupId : null;
}

// 某个标签组归哪个作用域：只认作用域记录（scopeGroups → 工作页记录），不做任何数值/名称猜测。
// 用来回答「这个标签页是别的对话的工作页，还是用户自己的页」。
async function scopeKeyOwningGroup(groupId) {
  if (typeof groupId !== 'number' || groupId < 0) return null;
  const groups = await readScopeGroupsMap();
  for (const [key, value] of Object.entries(groups)) {
    if (value === groupId) return key;
  }
  const workTabs = await readWorkTabsMap();
  for (const [key, rec] of Object.entries(workTabs)) {
    if (rec && rec.groupId === groupId) return key;
  }
  return null;
}

// 兜底归属（无分组降级）：窗口不支持标签分组时 groupId 为 null（tab.groupId === -1），
// 仅按 groupId 判归属会让别的对话把该页误判成「用户自己的页」并抢走。
// 这里回查 workTabs 的 scope→tabId 记录，保证降级后不同对话仍不共享/互抢工作页。
async function scopeKeyOwningTabId(tabId) {
  if (typeof tabId !== 'number') return null;
  const workTabs = await readWorkTabsMap();
  for (const [key, rec] of Object.entries(workTabs)) {
    // 只认无分组降级绑定（groupId == null）：有真实分组 id 的记录由 scopeKeyOwningGroup 判定，
    // 否则用户把标签页拖出分组后，过期记录会阻断其他对话接管自由页。
    if (rec && rec.groupId == null && rec.tabId === tabId) return key;
  }
  return null;
}

// 快照里列出的标签页：只列本对话作用域组内的页（别的对话的组一律不列，快照不暴露别人的页）。
async function listScopeTabs(scope, fallbackTab) {
  if (fallbackTab) {
    const rec = await getWorkTabRecord(scope).catch(() => null);
    const isUngroupedTab = typeof fallbackTab.groupId === 'number' && fallbackTab.groupId < 0;
    const isFallbackBound = !!(rec && rec.groupId == null && (fallbackTab.id == null || rec.tabId === fallbackTab.id));
    if (isUngroupedTab || isFallbackBound) return [fallbackTab];
  }
  const groupId = await getScopeGroupId(scope);
  let tabs = [];
  if (groupId != null) {
    try {
      tabs = await chrome.tabs.query({ groupId });
    } catch {
      tabs = [];
    }
  }
  if (!tabs.length && fallbackTab) return [fallbackTab];
  return tabs;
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
  const previousGroupId = groupId;
  let existingGroupAlive = false;
  let placed = false;
  if (groupId != null) {
    try {
      const g = await chrome.tabGroups.get(groupId);
      existingGroupAlive = !!g;
      if (g && g.windowId === tab.windowId) {
        await chrome.tabs.group({ tabIds: [tab.id], groupId });
        placed = true;
      }
    } catch {
      placed = false;
    }
  }
  if (!placed) {
    try {
      groupId = await chrome.tabs.group({ createProperties: { windowId: tab.windowId }, tabIds: [tab.id] });
      placed = true;
    } catch (e) {
      // 无痕窗口 / 特殊窗口类型等 Chrome 不支持标签分组：降级为不分组但照常绑定 scope→tabId。
      groupId = null;
      console.warn(
        '[pi-bot] tab grouping unavailable, falling back to ungrouped binding:',
        e && e.message ? String(e.message) : String(e),
      );
    }
  }
  // 降级时不得用 null 覆盖既有且仍然存活的分组绑定，否则原分组标签页会失去归属。
  if (groupId != null || !(previousGroupId != null && existingGroupAlive)) {
    await setScopeGroup(scopeKey, groupId);
  }
  if (groupId != null) {
    try {
      await chrome.tabGroups.update(groupId, { title, color: L.groupColorForLabel(title), collapsed: false });
    } catch {
      // ignore
    }
  }
  return groupId;
}

// 把标签页绑进本对话作用域：归组 + 记录 scope→tabId（自动接管复用同一套逻辑）。
async function bindTabToScope(tab, scope, rawLabel, extra) {
  const groupId = await ensureTabInWorkGroup(tab, scope, rawLabel);
  const recordExtra = extra && extra.fromTakeoverActive && groupId == null ? { takeoverUngrouped: true } : undefined;
  await setWorkTabRecord(scope, tab.id, groupId, rawLabel, recordExtra);
  return { tab, groupId };
}

async function resolveTargetTab(params) {
  const scope = scopeOf(params);
  const hasScope = !!(params && params.scope != null && String(params.scope).trim());
  const workTab = await getValidWorkTab(scope);
  const explicitTab = params && typeof params.tabId === 'number';
  const scopeGroupId = await getScopeGroupId(scope);
  let tab = null;
  let tabGroupOwner = null;
  if (explicitTab) {
    tab = await chrome.tabs.get(params.tabId);
    if (workTab && tab.id === workTab.id) return tab;
    // 归属只按作用域记录算：先查 groupId，再查无分组降级下的 scope→tabId 记录。
    tabGroupOwner = await scopeKeyOwningGroup(tab.groupId);
    if (tabGroupOwner == null) tabGroupOwner = await scopeKeyOwningTabId(tab.id);
  }
  const inScopeGroup = !!(tab && scopeGroupId != null && tab.groupId === scopeGroupId);
  const inOtherScopeGroup = !!(tab && tabGroupOwner != null && tabGroupOwner !== scope);
  const decision = L.decideTabResolution({
    hasWorkTab: !!workTab,
    hasScope,
    hasExplicitTab: explicitTab,
    inScopeGroup,
    inOtherScopeGroup,
    knownGroupCount: explicitTab && !hasScope && !workTab ? (await knownWorkGroupIds()).size : 0,
  });
  if (decision === 'use') {
    if (tab) return tab;
    if (workTab) return workTab;
  }
  if (decision === 'takeover') {
    // 本对话还没有工作页、命令点名了组外标签页：自动按原接管逻辑归组并绑定该页。
    return (await bindTabToScope(tab, scope, params.botLabel)).tab;
  }
  if (decision === 'takeover_active') {
    // 本对话还没有工作页且没点名 tabId：接管当前活动页，但绝不抢别的对话已经在用的工作页。
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!active) throw extError('no_active_tab', '找不到当前活动标签页，无法自动接管。');
    let owner = await scopeKeyOwningGroup(active.groupId);
    if (owner == null) owner = await scopeKeyOwningTabId(active.id);
    if (owner != null && owner !== scope) {
      throw extError(
        'tab_not_in_scope',
        '当前活动标签页属于其他对话的浏览器标签分组，本对话还没有工作页：用 browser_navigate 打开自己的页（会自动新建并归组），不要占用别的对话的页。',
      );
    }
    const bound = await bindTabToScope(active, scope, params.botLabel, { fromTakeoverActive: true });
    if (bound.groupId == null) {
      return { ...bound.tab, ungroupedTakeover: true, takeoverWarning: UNGROUPED_TAKEOVER_WARNING };
    }
    return bound.tab;
  }
  if (inOtherScopeGroup) {
    throw extError(
      'tab_not_in_scope',
      `tabId ${params.tabId} 这个标签页不属于本对话（是其他对话的工作页）：用 browser_navigate 打开自己的页，或不传 tabId 用当前工作页。`,
    );
  }
  if (explicitTab) {
    throw extError(
      'tab_not_in_group',
      `tabId ${params.tabId} 不在本对话的 Bot 工作标签组里（已有绑定不改绑）。请改用本对话的工作标签页。`,
    );
  }
  throw extError('no_work_tab', NO_WORK_TAB_MESSAGE);
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [UNGROUPED_TAKEOVER_WARNING, listScopeTabs, resolveTargetTab];
