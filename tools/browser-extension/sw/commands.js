// // 命令实现：navigate/snapshot/click/fill/upload/read/scroll/screenshot/close 的编排逻辑。
// 依赖（调用时）：groups（作用域/工作页）、runtime（注入与派发）、cursor、guard、task、logic。

// ------------------------------------------------------------------ commands

async function collectPageSnapshot(tab, opts) {
  const framesList = await listTabFrames(tab.id, tab.url || '');
  const scopeFrameId = opts && typeof opts.scopeFrameId === 'number' ? opts.scopeFrameId : null;
  let scopeFound = true;
  const frameResults = [];
  for (const fr of framesList.slice(0, 12)) {
    throwIfCancelled(currentTask);
    const frameOpts =
      opts && opts.scopeCssPath && fr.frameId === scopeFrameId ? { scopeCssPath: opts.scopeCssPath } : {};
    let res = null;
    try {
      res = await requestContentSnapshot(tab.id, fr.frameId, frameOpts);
    } catch {
      res = null;
    }
    if (!res) {
      try {
        res = await runInPage(tab.id, pibextSnapshotPage, frameOpts, fr.frameId);
      } catch {
        res = null;
      }
    }
    if (res && Array.isArray(res.elements)) {
      if (frameOpts.scopeCssPath && res.scopeFound === false) scopeFound = false;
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
  return { merged: L.mergeFrameSnapshots(frameResults), scopeFound };
}

// 一次采集 + 世代决策 + 落盘 uid 映射：snapshot 与 find 共用，保证 find 返回的 uid 一定能点。
async function buildSnapshotState(tab, opts) {
  const collected = await collectPageSnapshot(tab, opts);
  const merged = collected.merged;
  const previous = await readUidMapRecord(tab.id);
  const plan = L.planSnapshotGeneration(previous, merged.elements);
  const rows = L.applyUidGeneration(merged.elements, plan.generation);
  const uids = {};
  for (const el of rows) {
    uids[el.uid] = { cssPath: el.locatorPath, frameId: el.frameId };
  }
  const saved = await writeUidMapRecord(tab.id, {
    uids,
    url: tab.url || '',
    savedAt: Date.now(),
    generation: plan.generation,
    fingerprints: plan.fingerprints,
  });
  return { merged, rows, plan, saved, scopeFound: collected.scopeFound };
}

async function cmdSnapshot(params) {
  const tab = await resolveTargetTab(params);
  if (currentTask && !currentTask.tabId) currentTask.tabId = tab.id;
  const state = await buildSnapshotState(tab, {});
  const merged = state.merged;
  const window = L.snapshotPageWindow(state.rows, {
    offset: params.offset,
    limit: params.limit,
    budgetChars: L.SNAPSHOT_CHAR_BUDGET,
  });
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
  const elements = window.rows.map((el) => {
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
    listTotal: window.total,
    listStart: window.offset,
    listEnd: window.endOffset,
    nextOffset: window.nextOffset,
    hasMore: window.hasMore,
    budgetLimited: window.budgetLimited,
    offsetOutOfRange: window.offsetOutOfRange,
    generation: state.plan.generation,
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

function selectChoiceError(uid, options, choice) {
  const list = L.formatSelectOptions(options, 20).text;
  if (choice.code === 'option_disabled') {
    return extError('option_disabled', `选项「${choice.option.label}」已禁用，未选中。当前可见选项：${list}`);
  }
  if (choice.code === 'option_out_of_range') {
    return extError(
      'option_out_of_range',
      `index=${choice.index} 超出范围（共 ${(options || []).length} 个选项），未选中。当前可见选项：${list}`,
    );
  }
  const wanted = choice.field === 'value' ? `value=${choice.wanted}` : `标签「${choice.wanted}」`;
  return extError('option_not_found', `没有找到 ${wanted} 对应的选项，未选中。当前可见选项：${list}`);
}

async function cmdFind(params) {
  const tab = await resolveTargetTab(params);
  const criteria = {
    text: typeof params.text === 'string' ? params.text : '',
    role: typeof params.role === 'string' ? params.role : '',
    label: typeof params.label === 'string' ? params.label : '',
    placeholder: typeof params.placeholder === 'string' ? params.placeholder : '',
    testid: typeof params.testid === 'string' ? params.testid : '',
  };
  if (!Object.values(criteria).some((v) => v.trim())) {
    throw extError('missing_criteria', 'browser_find 至少给一个匹配字段：text / role / label / placeholder / testid。');
  }
  let scopeLocator = null;
  // wire 上的 scope 是平台注入的会话作用域（relay 会覆盖），容器限定走 scopeUid。
  const scopeUid = typeof params.scopeUid === 'string' ? params.scopeUid.trim() : '';
  if (scopeUid) {
    scopeLocator = await getLocator(tab.id, scopeUid);
  }
  const state = await buildSnapshotState(
    tab,
    scopeLocator ? { scopeCssPath: scopeLocator.cssPath, scopeFrameId: scopeLocator.frameId } : {},
  );
  if (scopeLocator && state.scopeFound === false) {
    throw extError('stale_uid', `scope 元素 ${scopeUid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  const rows = scopeLocator
    ? state.rows.filter((row) => row.frameId === scopeLocator.frameId && row.inScope !== false)
    : state.rows;
  const result = L.matchFindRows(rows, criteria, params.limit);
  const suggestions = result.totalMatched === 0 ? L.suggestFindRows(state.rows, criteria, 3) : [];
  return {
    url: tab.url || '',
    matches: result.matches,
    totalMatched: result.totalMatched,
    limited: result.limited,
    scanned: rows.length,
    suggestions,
    generation: state.plan.generation,
  };
}

async function cmdSelect(params) {
  const tab = await resolveTargetTab(params);
  const uid = params.uid;
  if (!uid) throw extError('missing_uid', 'uid 必填：先取快照拿到选择框的 uid 再选。');
  const query = {
    label: typeof params.label === 'string' ? params.label : undefined,
    value: typeof params.value === 'string' ? params.value : undefined,
    index: Number.isInteger(params.index) ? params.index : undefined,
  };
  if (query.label === undefined && query.value === undefined && query.index === undefined) {
    throw extError('missing_selector', 'browser_select 需要 label / value / index 之一。');
  }
  const locator = await getLocator(tab.id, uid);
  const info = await runInPage(tab.id, pibextSelectInfoPage, locator, locator.frameId);
  if (!info || !info.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  if (info.multiple === true) {
    throw extError('multiple_select_unsupported', `元素 ${uid} 是多选下拉（multiple），本工具只支持单选下拉。`);
  }
  if (info.disabled === true) {
    throw extError('select_disabled', `元素 ${uid} 已禁用，不能选值。`);
  }
  const isNative = info.tag === 'select';
  const isCustom =
    !isNative && (info.role === 'combobox' || info.role === 'listbox' || info.hasPopup === 'listbox');
  if (!isNative && !isCustom) {
    throw extError(
      'not_selectable',
      `元素 ${uid} 不是下拉选择框（tag=${info.tag || '?'}，role=${info.role || '无'}）。输入框请用 browser_fill，按钮请用 browser_click。`,
    );
  }

  if (isNative) {
    const choice = L.resolveSelectOption(info.options, query);
    if (!choice.ok) throw selectChoiceError(uid, info.options, choice);
    let loc = await runInPage(tab.id, pibextLocatePage, locator, locator.frameId);
    if (!loc || !loc.found) {
      throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
    }
    if (L.needsScrollIntoView(loc.rect, loc.viewport)) {
      await runInPage(tab.id, pibextScrollIntoViewPage, locator, locator.frameId).catch(() => null);
      const loc2 = await runInPage(tab.id, pibextLocatePage, locator, locator.frameId);
      if (loc2 && loc2.found) loc = loc2;
    }
    await moveCursorFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
    const applied = await runInPage(
      tab.id,
      pibextApplySelectPage,
      { cssPath: locator.cssPath, index: choice.option.index },
      locator.frameId,
    );
    if (!applied || !applied.found) {
      throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
    }
    if (applied.disabled === true) throw extError('select_disabled', `元素 ${uid} 已禁用，不能选值。`);
    if (applied.missing === true || applied.disabledOption === true) {
      throw extError('option_not_found', `选项在第 ${choice.option.index + 1} 项，但页面回读时选项已不存在或已禁用。`);
    }
    const valueMatches = String(applied.value) === String(choice.option.value);
    const indexMatches = applied.selectedIndex === choice.option.index;
    const labelMatches = L.normalizeOptionText(applied.label) === L.normalizeOptionText(choice.option.label);
    if (!indexMatches || !valueMatches || !labelMatches) {
      throw extError(
        'select_not_applied',
        `已设置第 ${choice.option.index + 1} 项，但回读不一致（期望 selectedIndex=${choice.option.index} value=${choice.option.value}，实际 selectedIndex=${applied.selectedIndex} value=${applied.value}）。页面脚本可能拦截了选择，未确认成功。`,
      );
    }
    await highlightFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
    return {
      uid,
      mode: 'native',
      committed: true,
      selected: choice.option,
      matchedBy: choice.matchedBy,
      previousValue: info.value,
      previousLabel: info.displayValue,
      readback: { index: applied.selectedIndex, value: applied.value, label: applied.label },
    };
  }

  // 自定义下拉（antd / Element / ARIA combobox）：先点开触发器，再用真实鼠标点 role=option。
  if (!tab.active) {
    try {
      await chrome.tabs.update(tab.id, { active: true });
    } catch {
      // ignore
    }
  }
  let loc = await runInPage(tab.id, pibextLocatePage, locator, locator.frameId);
  if (!loc || !loc.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  if (L.needsScrollIntoView(loc.rect, loc.viewport)) {
    await runInPage(tab.id, pibextScrollIntoViewPage, locator, locator.frameId).catch(() => null);
    const loc2 = await runInPage(tab.id, pibextLocatePage, locator, locator.frameId);
    if (loc2 && loc2.found) loc = loc2;
  }
  await moveCursorFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
  await dispatchClick(tab.id, loc.x, loc.y);
  await sleepCancellable(260);
  const opened = await runInPage(tab.id, pibextDropdownOptionsPage, locator, locator.frameId);
  if (!opened || !opened.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  const choice = L.resolveSelectOption(opened.options, query);
  if (!choice.ok) throw selectChoiceError(uid, opened.options, choice);
  const target = opened.options[choice.option.index];
  await dispatchClick(tab.id, target.x + opened.offsetX, target.y + opened.offsetY);
  await sleepCancellable(260);
  const after = await runInPage(tab.id, pibextTriggerValuePage, locator, locator.frameId);
  const readback = after && after.found ? after.display : '';
  const verdict = L.dropdownCommitVerdict({
    before: info.displayValue,
    after: readback,
    label: choice.option.label,
  });
  return {
    uid,
    mode: 'custom',
    committed: verdict.committed,
    highlighted: verdict.committed !== true,
    reason: verdict.reason,
    selected: choice.option,
    matchedBy: choice.matchedBy,
    previousValue: info.displayValue,
    readback: { display: readback },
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
