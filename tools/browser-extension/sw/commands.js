// // 命令实现：navigate/snapshot/click/fill/upload/read/scroll/screenshot/close 的编排逻辑。
// 依赖（调用时）：groups（作用域/工作页）、runtime（注入与派发）、cursor、guard、task、logic。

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
  if (L.isSensitiveField(loc.fieldMeta)) {
    return {
      uid,
      skipped: true,
      skippedSensitive: 1,
      message: '目标是敏感字段（密码/验证码/银行卡/证件号等），已跳过 1 个敏感字段：未填写、未回显。',
    };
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
  if (L.isSensitiveField(focused.fieldMeta)) {
    return {
      uid,
      skipped: true,
      skippedSensitive: 1,
      message: '目标是敏感字段（密码/验证码/银行卡/证件号等），已跳过 1 个敏感字段：未填写、未回显。',
    };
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
  if (L.isSensitiveField(res.fieldMeta)) {
    throw extError('sensitive_refused', '目标是敏感字段（密码/验证码/银行卡/证件号等），内容不读出。');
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

function closeRejectMessage(target, tabId, released) {
  const tail = released ? '绑定已解除，下次 browser_navigate 会新建工作标签页。' : '';
  if (target === 'user_tab') {
    return `tabId ${tabId} 是用户自己的标签页（不在任何 pi-bot 标签分组里），不会关闭。${tail}`;
  }
  if (target === 'other_group') {
    return `tabId ${tabId} 属于其他对话的浏览器标签分组，不是当前对话的标签页，未关闭。${tail}`;
  }
  return `tabId ${tabId} 不在当前对话的浏览器标签分组里，未关闭。${tail}`;
}

async function cmdClose(params) {
  const scope = scopeOf(params);
  const hasExplicitTab = typeof params.tabId === 'number';
  const rec = await getWorkTabRecord(scope).catch(() => null);
  const boundTabId = rec && typeof rec.tabId === 'number' ? rec.tabId : null;
  const targetTabId = hasExplicitTab ? params.tabId : boundTabId;

  if (targetTabId == null) {
    return { closed: false, noWorkTab: true, scope };
  }

  const readTab = () => chrome.tabs.get(targetTabId).catch(() => null);
  const alreadyClosed = async () => {
    const unbound = boundTabId === targetTabId;
    if (unbound) await clearWorkTabRecord(scope, targetTabId);
    return { closed: false, alreadyClosed: true, tabId: targetTabId, scope, unbound };
  };

  let tab = await readTab();
  if (!tab) return alreadyClosed();

  const scopeGroupId = await getScopeGroupId(scope);
  const target = L.classifyCloseTarget({ tabGroupId: tab.groupId, scopeGroupId });
  const action = L.decideCloseAction({
    explicitTab: hasExplicitTab,
    hasWorkTab: boundTabId != null,
    tabExists: true,
    target,
  });
  if (action === 'no_work_tab') return { closed: false, noWorkTab: true, scope };
  if (action !== 'close') {
    const released = boundTabId === targetTabId;
    if (released) await clearWorkTabRecord(scope, targetTabId);
    throw extError('tab_not_in_scope', closeRejectMessage(target, targetTabId, released));
  }

  // 关闭前再取一次，缩小「用户刚好把标签页拖出分组」的竞态窗口。
  tab = await readTab();
  if (!tab) return alreadyClosed();
  const confirmTarget = L.classifyCloseTarget({ tabGroupId: tab.groupId, scopeGroupId });
  if (confirmTarget !== 'in_scope_group') {
    const released = boundTabId === targetTabId;
    if (released) await clearWorkTabRecord(scope, targetTabId);
    throw extError('tab_not_in_scope', closeRejectMessage(confirmTarget, targetTabId, released));
  }

  try {
    await chrome.tabs.remove(targetTabId);
  } catch (err) {
    if (/No tab with id/i.test(String(err && err.message))) return alreadyClosed();
    throw extError('close_failed', `关闭标签页失败：${err && err.message ? err.message : String(err)}`);
  }
  const unbound = L.shouldUnbindAfterClose({ closedTabId: targetTabId, boundTabId });
  if (unbound) await clearWorkTabRecord(scope, targetTabId);
  return { closed: true, tabId: targetTabId, scope, unbound };
}
