// // 分组与作用域管理：按对话 scope 维护工作标签页与标签组（建组/命名/颜色、目标标签解析）。
// 职责边界：只管 storage.session 里的分组记录与 chrome.tabGroups 操作，不管命令执行。
// 依赖（调用时）：state（键常量）、logic（scopeKeyForConversation/标签清洗/颜色哈希）。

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
