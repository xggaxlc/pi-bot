// // 命令实现：navigate/snapshot/click/fill/upload/read/scroll/screenshot/close 的编排逻辑。
// 依赖（调用时）：groups（作用域/工作页）、runtime（注入与派发）、cursor、guard、task、logic。

// 敏感字段跳过的统一后果说明：跳过不是「完成了」，提交时这个字段会是空的。
const SENSITIVE_SKIPPED_CONSEQUENCE = '提交时该字段会为空，需要用户手工输入。';

function takeoverWarningFields(tab) {
  if (tab && tab.ungroupedTakeover === true && tab.takeoverWarning) {
    return { ungroupedTakeover: true, warning: tab.takeoverWarning };
  }
  return {};
}

// ------------------------------------------------------------------ commands

async function collectPageSnapshot(tab, opts) {
  const framesList = await listTabFrames(tab.id, tab.url || '');
  const scopeFrameId = opts && typeof opts.scopeFrameId === 'number' ? opts.scopeFrameId : null;
  // 点名了容器（scopeCssPath）时，「容器到底在不在了」必须能被否掉：默认 true 只适用于没有点名的情况。
  const scopeRequested = !!(opts && opts.scopeCssPath);
  let scopeFound = true;
  let scopeFrameSeen = false;
  const frameResults = [];
  for (const fr of framesList.slice(0, 12)) {
    throwIfCancelled(currentTask);
    const frameOpts =
      opts && opts.scopeCssPath && fr.frameId === scopeFrameId ? { scopeCssPath: opts.scopeCssPath } : {};
    if (frameOpts.scopeCssPath) scopeFrameSeen = true;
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
      // 容器所在的 frame 没采到（跨域注入失败 / frame 被冻结 / 已经没了）：容器无法确认存在，算没解析到。
      // 旧实现保持初始 true，于是「容器所在 frame 挂了」退化成 0 命中，而不是 stale_uid。
      if (frameOpts.scopeCssPath) scopeFound = false;
      frameResults.push({ frameId: fr.frameId, url: fr.url || '', reachable: false, elements: [] });
    }
  }
  // 点名的容器所在 frame 根本不在采集列表里（frame 已消失 / 超出采集上限）也同理：没解析到。
  if (scopeRequested && !scopeFrameSeen) scopeFound = false;
  return { merged: L.mergeFrameSnapshots(frameResults), scopeFound };
}

// 一次采集 + 世代决策 + 落盘 uid 映射：snapshot 与 find 共用，保证 find 返回的 uid 一定能点。
// 采集在锁外（慢、不共享状态）；世代决策与落盘整段交给 state.js 的 persistUidMap 在同一把 storage
// 写队列里完成：拆开做的话两次交错快照会各自基于同一份旧记录算世代（丢更新）。
async function buildSnapshotState(tab, opts) {
  const collected = await collectPageSnapshot(tab, opts);
  const { rows, plan, saved } = await persistUidMap(tab.id, tab.url || '', collected.merged.elements);
  // 同名标注只影响回执展示（dupIndex/dupTotal），不参与落盘：在写队列之外给行补标。
  return {
    merged: collected.merged,
    rows: L.markDuplicateNames(rows),
    plan,
    saved,
    scopeFound: collected.scopeFound,
  };
}

async function cmdSnapshot(params) {
  const scope = scopeOf(params);
  const tab = await resolveTargetTab(params);
  if (currentTask && !currentTask.tabId) currentTask.tabId = tab.id;
  const state = await buildSnapshotState(tab, {});
  const merged = state.merged;
  const window = L.snapshotPageWindow(state.rows, {
    offset: params.offset,
    limit: params.limit,
    budgetChars: L.SNAPSHOT_CHAR_BUDGET,
  });
  // 只列本对话作用域组内的页：别的对话的组绝不写进快照（否则模型会拿到别人的 tabId）。
  const tabs = await listScopeTabs(scope, tab);
  const consoleErrors = await readConsoleErrors(tab.id);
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
    ...takeoverWarningFields(tab),
  };
}

function parseClickCoords(params) {
  const hasX = params && params.x !== undefined && params.x !== null;
  const hasY = params && params.y !== undefined && params.y !== null;
  if (!hasX && !hasY) return { provided: false, valid: false, x: NaN, y: NaN };
  if (
    hasX &&
    hasY &&
    typeof params.x === 'number' &&
    Number.isFinite(params.x) &&
    typeof params.y === 'number' &&
    Number.isFinite(params.y)
  ) {
    return { provided: true, valid: true, x: params.x, y: params.y };
  }
  return { provided: true, valid: false, x: NaN, y: NaN };
}

async function clickAtPoint(tab, x, y) {
  const before = await runInPage(tab.id, pibextSummaryPage, null, 0);
  const probe = await runInPage(tab.id, pibextProbePointPage, { x, y }, 0);
  if (!probe) throw extError('script_failed', '坐标点击探测失败：页面未返回结果。');
  if (probe.outOfViewport) {
    const vw = probe.viewport ? probe.viewport.width : '?';
    const vh = probe.viewport ? probe.viewport.height : '?';
    throw extError(
      'out_of_viewport',
      `坐标 (${x}, ${y}) 超出当前视口（${vw}×${vh} CSS 像素）：请传视口范围内的坐标，或先滚动页面后再点。`,
    );
  }
  const label = `${x}, ${y}`;
  if (probe.fileChooserTrigger) {
    return L.buildFileChooserBlockedResult({ uid: `(${label})`, hit: probe.fileChooserTrigger, urlBefore: before.url });
  }
  if (probe.covered === true) {
    throw extError('covered', describeCoveredError(label, { ...probe, atPoint: true }));
  }
  if (!tab.active) {
    try {
      await chrome.tabs.update(tab.id, { active: true });
    } catch {
      // ignore
    }
  }
  await moveCursorFx(tab.id, 0, { x, y, viewport: probe.viewport });
  const armedFrames = await armFileChooserGuardForTab(tab.id, 0, tab.url || '');
  let disarmRes = null;
  try {
    await dispatchClick(tab.id, x, y);
    await sleepCancellable(45);
  } catch (err) {
    await runInPage(tab.id, pibextCursorCleanupPage, { mode: 'all' }, 0).catch(() => {});
    throw err;
  } finally {
    disarmRes = await disarmFileChooserGuardForTab(tab.id, armedFrames);
  }
  if (disarmRes && disarmRes.intercepted) {
    await runInPage(tab.id, pibextCursorCleanupPage, { mode: 'all' }, 0).catch(() => {});
    return buildInterceptedFileChooserResult(tab, `(${label})`, '', disarmRes, before.url);
  }
  await highlightFx(tab.id, 0, { x, y, viewport: probe.viewport });
  const after = await waitForChange(tab.id, before, undefined, 0);
  const urlChanged = after.url !== before.url;
  const textChanged = after.snippet !== before.snippet || after.textLength !== before.textLength;
  const hitStr = probe.hit || '';
  const hitIframe = probe.hitIsIframe === true || /^<?iframe(?:[#.\s>]|$)/i.test(hitStr);
  return {
    uid: '',
    x,
    y,
    hit: hitStr,
    ...(hitIframe ? { hitIframe: true, note: '命中了 <iframe>（未探测内部遮挡或文件选择口）。' } : {}),
    reanchored: false,
    reanchoredBy: '',
    scrolledIntoView: false,
    changed: {
      urlBefore: before.url,
      urlAfter: after.url,
      urlChanged,
      textChanged,
    },
    newTextSnippet: textChanged ? String(after.snippet || '').slice(0, 300) : '',
    errorClass: urlChanged ? L.classifyBrowserError({ navigated: true }).errorClass : '',
    ...takeoverWarningFields(tab),
  };
}

async function cmdClick(params) {
  const uid = typeof params.uid === 'string' ? params.uid.trim() : '';
  const coords = parseClickCoords(params);
  if (uid && coords.provided) {
    throw extError('bad_coords', 'browser_click 的 uid 和 x/y 只能二选一：有 uid 就只传 uid，按坐标点就只传 x 和 y。');
  }
  if (coords.provided && !coords.valid) {
    throw extError('bad_coords', '按坐标点击需要同时提供有限数字 x 和 y（视口 CSS 像素）。');
  }
  if (!uid && !coords.provided) {
    throw extError('missing_uid', 'uid 必填：先取快照拿到元素 uid 再操作（也可传视口坐标 x 和 y）。');
  }
  const tab = await resolveTargetTab(params);
  if (!uid && coords.valid) {
    return clickAtPoint(tab, coords.x, coords.y);
  }
  let locator = await resolveLocator(tab, uid);
  const before = await runInPage(tab.id, pibextSummaryPage, null, locator.frameId);
  const at = await locateWithReanchor(tab, uid, locator);
  locator = at.locator;
  const reanchored = locator.reanchored === true;
  let loc = at.loc;
  if (!loc || !loc.found) throw staleUidError(uid, at.re);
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
  // 中心点被别的元素盖住：点下去只会点到遮挡物，直接说清是谁挡着，别让 Bot 以为点成功了。
  if (loc.covered === true) {
    throw extError('covered', describeCoveredError(uid, loc));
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
    return buildInterceptedFileChooserResult(tab, uid, uid, disarmRes, before.url);
  }
  await highlightFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
  const after = await waitForChange(tab.id, before, undefined, locator.frameId);
  const urlChanged = after.url !== before.url;
  const textChanged = after.snippet !== before.snippet || after.textLength !== before.textLength;
  return {
    uid,
    reanchored,
    reanchoredBy: reanchored ? String(locator.matchedBy || '') : '',
    scrolledIntoView,
    changed: {
      urlBefore: before.url,
      urlAfter: after.url,
      urlChanged,
      textChanged,
    },
    newTextSnippet: textChanged ? String(after.snippet || '').slice(0, 300) : '',
    errorClass: urlChanged ? L.classifyBrowserError({ navigated: true }).errorClass : '',
    ...takeoverWarningFields(tab),
  };
}

/**
 * 填写回读：核验值取探针的完整值 `valueFull`（老内容脚本没有它就退回预览 `value`）。
 * 预览 `value` 只用来回显——拿它当完整值比对，长文本会被误判成「实际只有 200 字符」（#849）。
 */
function fillReadbackOf(probe) {
  const p = probe || {};
  if (typeof p.valueFull === 'string') return p.valueFull;
  return typeof p.value === 'string' ? p.value : '';
}

/** 回执里回显的实际值：截断预览，避免把整段长文本刷进上下文。 */
function fillPreviewOf(probe) {
  return probe && typeof probe.value === 'string' ? probe.value : '';
}

async function cmdFill(params) {
  const tab = await resolveTargetTab(params);
  const uid = params.uid;
  let locator = await resolveLocator(tab, uid);
  const at = await locateWithReanchor(tab, uid, locator);
  locator = at.locator;
  const reanchored = locator.reanchored === true;
  let loc = at.loc;
  if (!loc || !loc.found) throw staleUidError(uid, at.re);
  if (L.isSensitiveField(loc.fieldMeta)) {
    return {
      uid,
      skipped: true,
      skippedSensitive: 1,
      message: `目标是敏感字段（密码/验证码/银行卡/证件号等），已跳过 1 个敏感字段：未填写、未回显；${SENSITIVE_SKIPPED_CONSEQUENCE}`,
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
      message: `目标是敏感字段（密码/验证码/银行卡/证件号等），已跳过 1 个敏感字段：未填写、未回显；${SENSITIVE_SKIPPED_CONSEQUENCE}`,
    };
  }
  if (!focused.isValueSettable) {
    throw extError(
      'not_settable',
      `元素 ${uid} 不可填写：它不是可填写的输入框，或已禁用/只读。请重新取快照，找带「可填」标记的元素。`,
    );
  }
  const text = typeof params.text === 'string' ? params.text : '';
  const expectedLength = Array.from(text).length;
  const focusedType = String(focused.type || '').toLowerCase();
  const isInputOrTextarea = focused.tag === 'input' || focused.tag === 'textarea';
  // number/email/date/time/color 等不支持 setSelectionRange 的输入类型（以及日期/时间控件）：
  // 走直接赋值 + input/change 替换路径，避免 insertText 插在光标处变成追加（contenteditable 无 .value，不走此路）。
  const preferDirectSet =
    isInputOrTextarea &&
    (focused.selectionSupported === false ||
      focusedType === 'number' ||
      focusedType === 'email' ||
      focusedType === 'color' ||
      !!L.FILL_VALUE_FORMATS[focusedType]);
  if (preferDirectSet) {
    const setRes = await runInPage(tab.id, pibextSetValuePage, { ...locator, value: text }, locator.frameId);
    if (!setRes || setRes.found === false) {
      throw extError('stale_uid', `元素 ${uid} 在填写时已从页面消失（可能已变更），请重新取快照。`);
    }
    if (setRes.blocked === true) {
      if (setRes.reason === 'sensitive') {
        return {
          uid,
          skipped: true,
          skippedSensitive: 1,
          name: '',
          valueLength: 0,
          message: `目标是敏感字段（密码/验证码/银行卡/证件号等），已跳过 1 个敏感字段：未填写、未回显；${SENSITIVE_SKIPPED_CONSEQUENCE}`,
        };
      }
      throw extError('not_settable', `元素 ${uid} 不可填写（${setRes.error || setRes.reason}）。`);
    }
    if (setRes.applied === false && setRes.error) {
      throw extError('fill_mismatch', `元素 ${uid} 填写失败：${setRes.error}`);
    }
    if (focusedType === 'number' && setRes.validity && setRes.validity.valid === false) {
      const reasons = [];
      if (setRes.validity.badInput) reasons.push('非有效数字');
      if (setRes.validity.rangeOverflow) reasons.push(`超过最大值${setRes.max != null ? ` ${setRes.max}` : ''}`);
      if (setRes.validity.rangeUnderflow) reasons.push(`低于最小值${setRes.min != null ? ` ${setRes.min}` : ''}`);
      if (setRes.validity.stepMismatch) reasons.push(`不符合步长${setRes.step != null ? ` ${setRes.step}` : ''}`);
      if (reasons.length > 0) {
        const msgHint = setRes.validationMessage ? `（${setRes.validationMessage}）` : '';
        throw extError(
          'fill_mismatch',
          `元素 ${uid} 数值校验未通过：${reasons.join('、')}${msgHint}。当前页面值：${JSON.stringify(setRes.value ?? '')}。请按控件约束重新填写。`,
        );
      }
    }
  } else {
    await insertText(tab.id, text);
  }
  await highlightFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
  // 回读比对：`Input.insertText` 与直接赋值都不会因为「格式不对」或「超长」抛错（后者会被静默截断/置空），
  // 只有把页面上的实际值读回来，才知道这次到底填进去了多少——不然「已填写 N 字符」就是假成功。
  const after = await runInPage(tab.id, pibextLocatePage, locator, locator.frameId);
  const readback = fillReadbackOf(after);
  const verdict = L.compareFillValue({
    expected: text,
    actual: readback,
    preview: fillPreviewOf(after),
    type: focused.type || '',
  });
  const valueLength =
    after && typeof after.valueLength === 'number' ? after.valueLength : Array.from(readback).length;
  const elementName = after && typeof after.name === 'string' ? after.name : '';
  if (!verdict.ok) {
    throw extError(
      'fill_mismatch',
      `元素 ${uid}${elementName ? `「${elementName}」` : ''}填写没生效：${verdict.message}` +
        '。可以按正确格式重填，或先用 browser_read 看该字段的当前值。',
    );
  }
  return {
    uid,
    name: elementName,
    reanchored,
    reanchoredBy: reanchored ? String(locator.matchedBy || '') : '',
    scrolledIntoView,
    tag: focused.tag,
    type: focused.type,
    expectedLength,
    valueLength,
  };
}

// 一个可见选项都没读到，是另一种情况：无论传 label 还是 index 都选不中，重复调 browser_select 只会白跑。
// 自定义下拉（Google / antd 这类）收起时本来就读不到 role=option。这里只说「可能不是原生 select」并给出去处，
// 不猜控件类型，也不自动改走点击——下一步由模型自己决定。
const SELECT_NO_VISIBLE_OPTIONS_HINT =
  '该控件可能不是原生 select；可以点开后再用 browser_find 定位选项、browser_click 选择。';

function selectChoiceError(uid, options, choice) {
  const list = L.formatSelectOptions(options, 20).text;
  const emptyNote = (Array.isArray(options) ? options : []).length === 0 ? `。${SELECT_NO_VISIBLE_OPTIONS_HINT}` : '';
  if (choice.code === 'option_disabled') {
    return extError(
      'option_disabled',
      `选项「${choice.option.label}」已禁用，未选中。当前可见选项：${list}${emptyNote}`,
    );
  }
  if (choice.code === 'option_out_of_range') {
    return extError(
      'option_out_of_range',
      `index=${choice.index} 超出范围（共 ${(options || []).length} 个选项），未选中。当前可见选项：${list}${emptyNote}`,
    );
  }
  const wanted = choice.field === 'value' ? `value=${choice.wanted}` : `标签「${choice.wanted}」`;
  return extError('option_not_found', `没有找到 ${wanted} 对应的选项，未选中。当前可见选项：${list}${emptyNote}`);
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
  let result = L.matchFindRows(rows, criteria, params.limit);
  const suggestions = result.totalMatched === 0 ? L.suggestFindRows(state.rows, criteria, 3) : [];
  let fallback = false;
  let fallbackTruncated = false;
  let fallbackTotalElements = 0;
  let generation = state.plan.generation;
  const hasOnlyText =
    !!criteria.text.trim() &&
    !criteria.role.trim() &&
    !criteria.label.trim() &&
    !criteria.placeholder.trim() &&
    !criteria.testid.trim();
  // 常规可交互元素零命中且仅按 text 查找时，退回可见文本扫描（捕捉 Vue div + cursor:pointer 等无语义标记可点元素）。
  if (result.totalMatched === 0 && hasOnlyText) {
    const fbCollected = await collectTextFallback(tab, criteria.text, scopeLocator);
    const existingKeys = new Set(state.merged.elements.map((el) => `${el.frameId}::${el.locatorPath}`));
    const dedupedFrames = fbCollected.frames.map((fr) => {
      let removed = 0;
      const elements = fr.elements.filter((spec) => {
        const key = `${fr.frameId}::${L.locatorCssPathForElement(spec)}`;
        if (existingKeys.has(key)) {
          removed += 1;
          return false;
        }
        existingKeys.add(key);
        return true;
      });
      const baseTotal = typeof fr.totalElements === 'number' ? fr.totalElements : fr.elements.length;
      return {
        ...fr,
        elements,
        totalElements: Math.max(elements.length, baseTotal - removed),
      };
    });
    const fbMerged = L.mergeFrameSnapshots(dedupedFrames, 50, state.merged.elements.length);
    if (fbMerged.truncated === true) fallbackTruncated = true;
    if (fbMerged.elements.length > 0) {
      // 先预匹配，确认真的有命中再落盘兜底 uid，避免 0 命中写入多余映射。
      const fbPreview = L.matchFindRows(L.markDuplicateNames(fbMerged.elements), { text: criteria.text }, params.limit);
      if (fbPreview.totalMatched > 0) {
        // 在同代 uid 表内追加兜底元素（不推进 generation、不改常规快照指纹），保证先前 uid 仍可操作。
        const combined = state.merged.elements.concat(fbMerged.elements);
        const persisted = await appendFallbackUidMap(
          tab.id,
          tab.url || '',
          state.plan.generation,
          combined,
          state.merged.elements.length,
        );
        generation = persisted.plan.generation;
        const fbRows = L.markDuplicateNames(persisted.rows).slice(state.merged.elements.length);
        const fbResult = L.matchFindRows(fbRows, { text: criteria.text }, params.limit);
        if (fbResult.totalMatched > 0) {
          result = fbResult;
          fallback = true;
          fallbackTotalElements = fbMerged.totalElements;
        }
      }
    }
  }
  return {
    url: tab.url || '',
    matches: result.matches,
    totalMatched: result.totalMatched,
    limited: result.limited,
    scanned: rows.length,
    suggestions,
    generation,
    ...(fallback ? { fallback: true } : {}),
    ...(fallbackTruncated ? { fallbackTruncated: true } : {}),
    ...(fallback && fallbackTotalElements > result.totalMatched ? { fallbackTotalElements } : {}),
    ...takeoverWarningFields(tab),
  };
}

async function collectTextFallback(tab, text, scopeLocator) {
  const framesList = await listTabFrames(tab.id, tab.url || '');
  const targets = scopeLocator
    ? framesList.filter((fr) => fr.frameId === scopeLocator.frameId)
    : framesList.slice(0, 12);
  const frameResults = [];
  for (const fr of targets) {
    throwIfCancelled(currentTask);
    const frameOpts = {
      text,
      maxElements: 50,
      ...(scopeLocator ? { scopeCssPath: scopeLocator.cssPath } : {}),
    };
    let res = null;
    try {
      res = await runInPage(tab.id, pibextFindTextFallbackPage, frameOpts, fr.frameId);
    } catch {
      res = null;
    }
    if (res && Array.isArray(res.elements)) {
      frameResults.push({
        frameId: fr.frameId,
        url: fr.url || '',
        reachable: true,
        elements: res.elements,
        totalElements: res.totalElements,
        truncated: res.truncated === true,
      });
    }
  }
  return { frames: frameResults };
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
  let locator = await resolveLocator(tab, uid);
  const at = await locateWithReanchor(tab, uid, locator, pibextSelectInfoPage);
  locator = at.locator;
  const reanchored = locator.reanchored === true;
  const info = at.loc;
  if (!info || !info.found) throw staleUidError(uid, at.re);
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
    if (!loc || !loc.found) throw staleUidError(uid, at.re);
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
      reanchored,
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
  if (!loc || !loc.found) throw staleUidError(uid, at.re);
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
    reanchored,
    mode: 'custom',
    committed: verdict.committed,
    highlighted: verdict.committed !== true,
    errorClass: verdict.committed === true ? '' : 'not_committed',
    advice: verdict.committed === true ? '' : L.classifyBrowserError({ code: 'not_committed' }).advice,
    reason: verdict.reason,
    selected: choice.option,
    matchedBy: choice.matchedBy,
    previousValue: info.displayValue,
    readback: { display: readback },
  };
}

async function buildInterceptedFileChooserResult(tab, displayUid, triggerUid, disarmRes, urlBefore) {
  const hit = disarmRes && disarmRes.hit && typeof disarmRes.hit === 'object' ? disarmRes.hit : {};
  const captureId = typeof hit.captureId === 'string' ? hit.captureId : '';
  if (captureId) {
    const uploadUid = await saveCapturedFileInput(tab.id, {
      captureId,
      frameId: typeof disarmRes.frameId === 'number' ? disarmRes.frameId : 0,
      world: hit.captureWorld === 'ISOLATED' ? 'ISOLATED' : 'MAIN',
      trigger: hit.trigger || '',
      accept: hit.accept || '',
      inputId: hit.inputId || '',
      disabled: hit.disabled === true,
      triggerUid: typeof triggerUid === 'string' ? triggerUid : '',
    });
    if (uploadUid) {
      return L.buildFileChooserBlockedResult({ uid: displayUid, hit, urlBefore, uploadUid, capturedInput: true });
    }
  }
  return L.buildFileChooserBlockedResult({ uid: displayUid, hit, urlBefore });
}

function finishFileInputUploadResult(uid, res, extra) {
  const files = L.summarizeFileSelection(res.files);
  const assignedFiles = L.summarizeFileSelection(res.assignedFiles);
  const clearedAfterDispatch =
    !files.length && (Array.isArray(res.assignedFiles) ? assignedFiles.length > 0 : res.clearedAfterDispatch === true);
  if (!files.length && !clearedAfterDispatch) {
    if (res.error) {
      throw extError('upload_failed', `向文件控件赋值失败（${String(res.error).slice(0, 120)}）。`);
    }
    throw extError(
      'upload_failed',
      '赋值后、派发事件前文件控件仍为空：赋值未生效，页面脚本可能拦截了 files 赋值。请确认控件是原生文件输入，或改用页面上可见的上传方式。',
    );
  }
  return {
    uid,
    mode: 'input',
    files,
    ...(clearedAfterDispatch ? { clearedAfterDispatch: true, assignedFiles } : {}),
    ...(res.resolvedFromLabel ? { resolvedFromLabel: true } : {}),
    ...extra,
  };
}

async function runCapturedUpload(tab, requestedUid, fileData, captured) {
  const entry = captured.entry;
  const res = await uploadToCapturedFileInput(tab.id, entry.frameId, entry.captureId, entry.world, fileData);
  if (!res || !res.found) {
    // 只有明确过期且没有传输/守卫错误时才删捕获记录；MAIN 守卫不可用或超时保留记录并提示直接重试。
    if (res && res.expired === true && !res.error) {
      await removeCapturedFileInput(tab.id, captured.uploadUid);
      throw extError('stale_uid', `捕获的文件控件 ${captured.uploadUid} 已失效或已过期，请重新点击触发元素捕获后再上传。`);
    }
    const reason = res && typeof res.error === 'string' && res.error ? res.error : 'no_response';
    throw extError(
      'upload_failed',
      `未能把文件送到已捕获的文件控件 ${captured.uploadUid}（${reason}），捕获记录已保留，可直接再试一次 browser_upload。`,
    );
  }
  return finishFileInputUploadResult(requestedUid, res, { captured: true, uploadUid: captured.uploadUid });
}

async function waitForDropObservation(tabId, before, frameId) {
  if (!before) return null;
  const deadline = Date.now() + 600;
  let last = before;
  for (;;) {
    throwIfCancelled(currentTask);
    try {
      const next = await runInPage(tabId, pibextDropObservePage, null, frameId);
      if (!next) break;
      last = next;
      if (
        last.url !== before.url ||
        last.textLength !== before.textLength ||
        last.snippet !== before.snippet ||
        last.mediaSig !== before.mediaSig
      ) {
        break;
      }
    } catch {
      break;
    }
    if (Date.now() >= deadline) break;
    await sleepCancellable(120);
  }
  return last;
}

async function cmdUpload(params) {
  const tab = await resolveTargetTab(params);
  const uid = typeof params.uid === 'string' ? params.uid.trim() : '';
  if (!uid) throw extError('missing_uid', 'uid 必填：先取快照拿到元素 uid 再操作。');
  const fileData = params.fileData;
  if (!fileData || typeof fileData.dataBase64 !== 'string' || !fileData.dataBase64) {
    throw extError('bad_file_data', '缺少文件数据：平台侧应先读好文件字节再下发，扩展无法直接读平台文件。');
  }
  const directCapture = await lookupCapturedFileInputByUid(tab.id, uid);
  if (directCapture) {
    return runCapturedUpload(tab, uid, fileData, directCapture);
  }
  if (/^fc\d+$/.test(uid)) {
    throw extError('stale_uid', `捕获的文件控件 ${uid} 已失效或已过期，请重新点击触发元素捕获后再上传。`);
  }
  // 触发元素可能在点击后被页面卸载/重渲染或快照 uid 已更新；先查触发别名，命中则直接走已捕获的文件控件。
  const triggerCapture = await lookupCapturedFileInputByTrigger(tab.id, uid);
  if (triggerCapture) {
    return runCapturedUpload(tab, uid, fileData, triggerCapture);
  }
  const locator = await getLocator(tab.id, uid);
  const res = await runInPage(tab.id, pibextUploadPage, { cssPath: locator.cssPath, fileData }, locator.frameId);
  if (!res || !res.found) {
    throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
  }
  if (!res.isFile) {
    // 非文件控件目标：走拖放分派（仅派发 dragenter/dragover/drop，不伪造文件回读）。
    const before = await runInPage(tab.id, pibextDropObservePage, null, locator.frameId).catch(() => null);
    const dropped = await runInPage(tab.id, pibextDropPage, { cssPath: locator.cssPath, fileData }, locator.frameId);
    if (!dropped || !dropped.found) {
      throw extError('stale_uid', `元素 ${uid} 在当前页面找不到（可能已变更），请重新取快照。`);
    }
    const after = await waitForDropObservation(tab.id, before, locator.frameId);
    const defaultPrevented =
      dropped.defaultPrevented && typeof dropped.defaultPrevented === 'object' ? dropped.defaultPrevented : null;
    const dropHandled =
      dropped.dropHandled === true ||
      !!(defaultPrevented && (defaultPrevented.dragover === true || defaultPrevented.drop === true));
    return {
      uid,
      mode: 'drop',
      dispatched: typeof dropped.dispatched === 'number' ? dropped.dispatched : 3,
      events: ['dragenter', 'dragover', 'drop'],
      ...(defaultPrevented ? { defaultPrevented } : {}),
      dropHandled,
      files: [],
      ...(before && after
        ? {
            changed: {
              urlChanged: after.url !== before.url,
              textChanged: after.snippet !== before.snippet || after.textLength !== before.textLength,
              mediaChanged: after.mediaSig !== before.mediaSig,
            },
          }
        : {}),
    };
  }
  return finishFileInputUploadResult(uid, res, {});
}

async function cmdRead(params) {
  const tab = await resolveTargetTab(params);
  let arg = {};
  let pre = null;
  if (params.uid) {
    const locator = await resolveLocator(tab, params.uid);
    const at = await locateWithReanchor(tab, params.uid, locator, pibextReadPage);
    arg = at.locator;
    pre = at.loc;
    if (!pre || !pre.found) throw staleUidError(params.uid, at.re);
  }
  const res =
    pre || (await runInPage(tab.id, pibextReadPage, arg, arg && typeof arg.frameId === 'number' ? arg.frameId : undefined));
  if (L.isSensitiveField(res.fieldMeta)) {
    throw extError('sensitive_refused', '目标是敏感字段（密码/验证码/银行卡/证件号等），内容不读出。');
  }
  const clipped = L.truncateText(typeof res.text === 'string' ? res.text : '', 20000);
  return { text: clipped.text, truncated: clipped.truncated, url: tab.url || '', ...takeoverWarningFields(tab) };
}

async function cmdScroll(params) {
  const tab = await resolveTargetTab(params);
  if (params.uid) {
    const locator = await resolveLocator(tab, params.uid);
    const at = await locateWithReanchor(tab, params.uid, locator, pibextScrollPage);
    const res = at.loc;
    if (!res || !res.found) throw staleUidError(params.uid, at.re);
    return { message: `已把元素 ${params.uid} 滚动到视口中央。` };
  }
  const direction = params.direction === 'up' ? 'up' : 'down';
  const amount = typeof params.amount === 'number' && params.amount > 0 ? params.amount : 600;
  await runInPage(tab.id, pibextScrollPage, { direction, amount });
  return { message: `已向${direction === 'up' ? '上' : '下'}滚动 ${amount} 像素。` };
}

// 导航的「提交」事实：webNavigation 的 onCommitted（只认主框架）告诉我们「新文档已经到了」。
// 必须在发起 create/update **之前**挂监听，否则提交可能先发生；返回的 off 一定要在结束后摘掉。
function watchTabCommit(tabId) {
  let committedUrl = '';
  const listener = (details) => {
    if (!details || details.tabId !== tabId || details.frameId !== 0) return;
    committedUrl = typeof details.url === 'string' ? details.url : '';
  };
  let attached = false;
  try {
    chrome.webNavigation.onCommitted.addListener(listener);
    attached = true;
  } catch {
    attached = false;
  }
  return {
    url: () => committedUrl,
    off: () => {
      if (!attached) return;
      try {
        chrome.webNavigation.onCommitted.removeListener(listener);
      } catch {
        // ignore
      }
    },
  };
}

// 页面里探测「渲染出东西了没」：初始 about:blank 不允许注入（也不该注入），按「探不到」交给状态机继续等。
async function probeNavDocument(tabId, tab) {
  const tabUrl = tab && typeof tab.url === 'string' ? tab.url : '';
  if (!tabUrl || navIsBlankUrl(tabUrl)) return null;
  try {
    return await runInPage(tabId, pibextNavProbePage, null);
  } catch {
    return null;
  }
}

// 有界等待导航就绪（判据在 sw/nav-wait.js 的纯函数里，浏览器侧只负责取事实）。
function waitForNavReady(tabId, targetUrl, commit) {
  return navWaitReady(
    {
      now: () => Date.now(),
      sleep: (ms) => sleepCancellable(ms),
      getTab: () => chrome.tabs.get(tabId).catch(() => null),
      getCommitUrl: () => commit.url(),
      probe: (tab) => probeNavDocument(tabId, tab),
    },
    { targetUrl },
  );
}

// 导航结果里带上的事实：就绪与否、是不是空白页、等了多久（平台侧格式化用不到也不碍事）。
function navReadyFields(ready) {
  return {
    ready: ready.ready === true,
    blankPage: ready.blank === true,
    emptyPage: ready.empty === true,
    probeUnavailable: ready.probeUnavailable === true,
    waitedMs: Math.round(Number(ready.waitedMs) || 0),
    polls: Number(ready.polls) || 0,
  };
}

// 导航失败/超时时，「旧快照 uid 到底作废了没」这条事实不能被超时盖住：成功回执由平台按 uidInvalidation
// 字段渲染（formatNavigateResult），失败路径只有 message 会到模型眼前，所以存储写不进去时必须在正文里说清，
// 否则模型只看到超时，不知道旧 uid 可能还能定位到新页元素。
const NAV_UID_NOT_INVALIDATED_HINT =
  '另外：旧快照的 uid 没能作废（扩展存储写入失败），不要复用导航前的 uid，请重新取快照再操作。';

// 超时：如实报「还没渲染出任何元素」+ 建议，不静默返回空成功（#829）。
function navTimeoutError(ready, url, uidInvalidation) {
  const reasons = {
    initial_document: '当前文档还是初始空白页（新文档还没提交）',
    waiting_blank_navigation: '标签页还没切到空白页',
    document_loading: '目标文档还在加载',
    not_committed: '新文档还没提交（地址还没换过来）',
    probe_pending: '页面里探测不到（可能还不允许注入）',
    no_content: '文档已加载但页面上还没有任何可见内容',
    still_rendering: '页面到点了还在持续变化，没能稳定下来',
  };
  const waited = Math.round(Number(ready.waitedMs) || 0);
  const why = reasons[ready.reason] || `导航后等待超时（${String(ready.reason || 'unknown')}）`;
  return extError(
    'timeout',
    `页面还没渲染出任何元素：${why}（等了 ${waited}ms，地址 ${url}）。` +
      '可能还在加载或渲染：稍等后重新 browser_snapshot，或用 browser_wait（condition=domSettled）等页面稳定后再取快照。' +
      (uidInvalidation === 'failed' ? NAV_UID_NOT_INVALIDATED_HINT : ''),
  );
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
    // 先把提交监听挂上，再发起导航：新建时带 url 的页可能「创建即提交」（快重定向），后挂监听会漏听，
    // 而最终 URL 又不等目标，只能空等满窗口报超时。所以先开 about:blank，挂好监听再 update。
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    const commit = watchTabCommit(tab.id);
    let ready = null;
    let groupId = null;
    try {
      groupId = await ensureTabInWorkGroup(tab, scope, params.botLabel);
      await setWorkTabRecord(scope, tab.id, groupId, params.botLabel);
      await chrome.tabs.update(tab.id, { url });
      ready = await waitForNavReady(tab.id, url, commit);
    } finally {
      commit.off();
    }
    if (!ready || ready.ready !== true) throw navTimeoutError(ready || {}, url);
    const afterTab = await chrome.tabs.get(tab.id).catch(() => null);
    return {
      created: true,
      scope,
      tabId: tab.id,
      groupId: typeof groupId === 'number' && groupId >= 0 ? groupId : null,
      urlBefore: '',
      urlAfter: afterTab && afterTab.url ? afterTab.url : url,
      ...navReadyFields(ready),
    };
  }
  const tab = workTab;
  const before = tab.url || '';
  // 始终发起导航（同 URL 也是重新加载：模型用 navigate(当前地址) 表达「刷新/重取数据」）。
  const commit = watchTabCommit(tab.id);
  let ready;
  try {
    await chrome.tabs.update(tab.id, { url });
    ready = await waitForNavReady(tab.id, url, commit);
  } finally {
    commit.off();
  }
  if (params.botLabel != null) {
    const gid = await ensureTabInWorkGroup(tab, scope, params.botLabel).catch(() => null);
    if (gid != null) await setWorkTabRecord(scope, tab.id, gid, params.botLabel);
  }
  // 导航后旧页面的 uid 映射作废：删表 + 推进世代计数器（同一把键队列），新页第一次快照从下一代起，
  // 旧 uid 必然 stale（#842）。队列顺序也保证不会和进行中的快照写交错（删完又被写回）。
  // 返回 false = 存储写不进去：重试一次，仍失败就如实回执（uidInvalidation: 'failed'），不再无条件宣称旧 uid 已失效。
  let invalidated = await invalidateUidMapForNavigation(tab.id);
  if (!invalidated) invalidated = await invalidateUidMapForNavigation(tab.id);
  if (ready.ready !== true) throw navTimeoutError(ready, url, invalidated ? 'ok' : 'failed');
  const afterTab = await chrome.tabs.get(tab.id).catch(() => null);
  return {
    created: false,
    scope,
    tabId: tab.id,
    groupId: typeof tab.groupId === 'number' && tab.groupId >= 0 ? tab.groupId : null,
    urlBefore: before,
    urlAfter: afterTab && afterTab.url ? afterTab.url : url,
    uidInvalidation: invalidated ? 'ok' : 'failed',
    ...navReadyFields(ready),
  };
}

async function cmdScreenshot(params) {
  const tab = await resolveTargetTab(params);
  const fullPage = !!(params && params.fullPage === true);
  await attachDebugger(tab.id);
  let data;
  let plan = null;
  let png = null;
  try {
    const capture = async (extra) => {
      const res = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        ...extra,
      });
      return res && res.data;
    };
    if (fullPage) {
      // 整页：先量 CSS 内容尺寸，再按它取景（captureBeyondViewport 才能拍到视口外的部分）。
      const metrics = await chrome.debugger
        .sendCommand({ tabId: tab.id }, 'Page.getLayoutMetrics', {})
        .catch(() => null);
      const content = (metrics && (metrics.cssContentSize || metrics.contentSize)) || {};
      plan = L.planFullPageCapture({ width: content.width, height: content.height });
      data = await capture({ clip: plan.clip, captureBeyondViewport: true });
      png = L.pngSizeFromBase64(data || '');
      // 输出像素可能被 devicePixelRatio 放大（模拟成手机时 dpr 3）：实际超过上限就叠一层缩放重拍。
      if (png && Math.max(png.width, png.height) > L.FULL_PAGE_MAX_SIDE) {
        const fit = L.planFullPageCapture({ width: png.width, height: png.height });
        const scale = Math.round(plan.clip.scale * fit.clip.scale * 10000) / 10000;
        plan = { ...plan, clip: { ...plan.clip, scale }, scaled: true };
        data = await capture({ clip: plan.clip, captureBeyondViewport: true });
        png = L.pngSizeFromBase64(data || '');
      }
    } else {
      data = await capture({});
      png = L.pngSizeFromBase64(data || '');
    }
  } finally {
    await detachDebugger(tab.id);
  }
  if (!data) throw extError('screenshot_failed', '截图没有返回数据。');
  const vp =
    typeof runInPage === 'function'
      ? await runInPage(
          tab.id,
          () => ({
            width: typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : null,
            height: typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : null,
            devicePixelRatio:
              typeof window.devicePixelRatio === 'number' &&
              Number.isFinite(window.devicePixelRatio) &&
              window.devicePixelRatio > 0
                ? window.devicePixelRatio
                : null,
          }),
          null,
          0,
        ).catch(() => null)
      : null;
  return {
    data,
    mimeType: 'image/png',
    fullPage,
    width: png ? png.width : null,
    height: png ? png.height : null,
    viewportWidth: vp && typeof vp.width === 'number' ? vp.width : null,
    viewportHeight: vp && typeof vp.height === 'number' ? vp.height : null,
    devicePixelRatio: vp && typeof vp.devicePixelRatio === 'number' ? vp.devicePixelRatio : null,
    contentWidth: plan ? plan.width : null,
    contentHeight: plan ? plan.height : null,
    clipScale: plan ? plan.clip.scale : 1,
    scaled: plan ? plan.scaled === true : false,
  };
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

  const boundUngrouped = !!(rec && rec.groupId == null && rec.tabId === targetTabId);
  const scopeGroupId = await getScopeGroupId(scope);
  const target = L.classifyCloseTarget({ tabGroupId: tab.groupId, scopeGroupId, boundUngrouped });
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

  // 关闭前再取一次，缩小「用户刚好把标签页拖出分组或移入他组」的竞态窗口。
  tab = await readTab();
  if (!tab) return alreadyClosed();
  const confirmTarget = L.classifyCloseTarget({ tabGroupId: tab.groupId, scopeGroupId, boundUngrouped });
  if (confirmTarget !== 'in_scope_group' && confirmTarget !== 'in_scope_ungrouped') {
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
  const takeoverWarning =
    boundUngrouped && rec && rec.takeoverUngrouped === true
      ? {
          ungroupedTakeover: true,
          warning:
            typeof UNGROUPED_TAKEOVER_WARNING === 'string'
              ? UNGROUPED_TAKEOVER_WARNING
              : '当前窗口不支持分组，已无分组接管活动页，关闭前请确认。',
        }
      : {};
  return { closed: true, tabId: targetTabId, scope, unbound, ...takeoverWarning };
}

// ------------------------------------------------------------------ 引用失效重锚
// uid 失效不再直接报错：记录里存了 role + 可访问名 + DOM 路径，先按它在当前页面重新找一次，
// 唯一命中就继续操作（结果标注「已按名称重新定位」），零命中/多命中才报过期。

function staleUidError(uid, re) {
  if (re && re.code === 'ambiguous') {
    return extError(
      'stale_uid',
      `uid ${uid} 已失效，按名称重新定位时页面上有 ${re.count} 个同名元素，无法确定是哪一个：请重新取快照后再操作。`,
    );
  }
  if (re && re.anchor && re.anchor.name) {
    return extError(
      'stale_uid',
      `uid ${uid} 已失效，页面上的「${String(re.anchor.name).slice(0, 40)}」也找不到了（可能已删除或换页）：请重新取快照。`,
    );
  }
  return extError('stale_uid', `uid ${uid} 已失效或不存在（页面可能已导航），请重新取快照。`);
}

// 只快照某一个框架（重锚用）：不落盘、不推进世代，避免把同批其它步骤的 uid 弄失效。
async function snapshotSingleFrame(tab, frameId) {
  const fid = typeof frameId === 'number' ? frameId : 0;
  let res = null;
  try {
    res = await requestContentSnapshot(tab.id, fid, {});
  } catch {
    res = null;
  }
  if (!res) {
    try {
      res = await runInPage(tab.id, pibextSnapshotPage, {}, fid);
    } catch {
      res = null;
    }
  }
  const merged = L.mergeFrameSnapshots([
    {
      frameId: fid,
      url: tab.url || '',
      reachable: !!res,
      elements: res && Array.isArray(res.elements) ? res.elements : [],
      totalElements: res && typeof res.totalElements === 'number' ? res.totalElements : undefined,
    },
  ]);
  return merged.elements;
}

async function reanchorLocator(tab, uid) {
  const record = await readUidMapRecord(tab.id);
  const anchors = record && record.anchors && typeof record.anchors === 'object' ? record.anchors : null;
  const anchor = anchors && anchors[uid] && typeof anchors[uid] === 'object' ? anchors[uid] : null;
  if (!anchor) return { ok: false, code: 'no_anchor', anchor: null };
  const frameId = typeof anchor.frameId === 'number' ? anchor.frameId : 0;
  const rows = await snapshotSingleFrame(tab, frameId);
  const decision = L.reanchorDecision(anchor, rows);
  if (!decision.ok) {
    return { ok: false, code: decision.code, count: decision.candidateCount, anchor };
  }
  return {
    ok: true,
    anchor,
    locator: {
      cssPath: decision.row.locatorPath,
      frameId: typeof decision.row.frameId === 'number' ? decision.row.frameId : frameId,
      reanchored: true,
      matchedBy: decision.matchedBy,
    },
  };
}

// 所有按 uid 操作的命令统一走这里：先查映射，失效了再试一次重锚。
async function resolveLocator(tab, uid) {
  let locator;
  try {
    locator = await getLocator(tab.id, uid);
  } catch (err) {
    const code = err && err.extCode;
    if (code !== 'stale_uid' && code !== 'stale_generation') throw err;
    const re = await reanchorLocator(tab, uid).catch(() => null);
    if (re && re.ok) return re.locator;
    if (code === 'stale_generation' && (!re || re.code === 'no_anchor')) {
      throw extError('stale_generation', `页面已更新，uid ${uid} 来自上一版快照，请重新取快照后再操作。`);
    }
    throw staleUidError(uid, re);
  }
  return { ...locator, reanchored: false };
}

// 定位 + 「同代 uid 但节点已被换掉」时的重锚：React 式重渲染后 uid 世代没变，
// 旧 cssPath 已指向不存在的节点；按 role + 名称再找一次，唯一命中就继续（结果标「已按名称重新定位」）。
async function locateWithReanchor(tab, uid, locator, probe) {
  const call = (loc) => runInPage(tab.id, probe || pibextLocatePage, loc, loc.frameId);
  const first = await call(locator);
  if (first && first.found) return { loc: first, locator, re: null };
  const re = await reanchorLocator(tab, uid).catch(() => null);
  if (re && re.ok) {
    const retry = await call(re.locator);
    if (retry && retry.found) return { loc: retry, locator: re.locator, re };
  }
  return { loc: first || { found: false }, locator, re };
}

function describeCoveredError(uid, loc) {
  const name = loc && loc.name ? `「${String(loc.name).slice(0, 40)}」` : ` ${uid}`;
  const by = loc && loc.coveredBy ? loc.coveredBy : '其他元素';
  const subject = loc && loc.atPoint ? `坐标 (${uid})` : `元素${name}的中心点`;
  return (
    `${subject}被 ${by} 挡住，点下去只会点到它上面。` +
    '先关掉浮层/弹窗，或把元素滚到可见位置再试；也可以先用 browser_read 看看挡着的是什么。'
  );
}

// ------------------------------------------------------------------ 等待收敛（browser_wait）

// 等待是只读操作：不 attach 调试通道、不派发输入，只采样页面事实。
async function runInMainPage(tabId, func, arg, frameId) {
  const target = typeof frameId === 'number' ? { tabId, frameIds: [frameId] } : { tabId };
  let results;
  try {
    results = await chrome.scripting.executeScript({ target, func, args: [arg], world: 'MAIN' });
  } catch {
    return null;
  }
  const injected = results && results[0];
  if (injected && injected.exceptionDetails) return null;
  return injected ? injected.result : undefined;
}

async function sampleWaitState(tab, condition, opts) {
  if (condition === 'load') {
    return (await runInPage(tab.id, pibextWaitLoadPage, { budgetMs: opts.budgetMs })) || { readyState: '' };
  }
  if (condition === 'networkIdle') {
    const res = await runInMainPage(tab.id, pibextWaitNetIdlePage, { budgetMs: opts.budgetMs, idleMs: opts.idleMs });
    if (!res) return { available: false, inflight: 0, quietMs: 0, pending: [] };
    return res;
  }
  if (condition === 'domSettled') {
    return (await runInPage(tab.id, pibextWaitDomSettledPage, { budgetMs: opts.budgetMs, idleMs: opts.idleMs })) || {
      quietMs: 0,
      mutations: 0,
    };
  }
  const loc = opts.locator;
  const frameId = loc && typeof loc.frameId === 'number' ? loc.frameId : undefined;
  const res = await runInPage(
    tab.id,
    pibextWaitElementPage,
    { locator: { cssPath: loc ? loc.cssPath : '', noScroll: true }, budgetMs: opts.budgetMs },
    frameId,
  );
  return res || { found: false };
}

// 结构化「当前状态」：超时回执与详情字段都用它，别只给一句「超时」。
function waitStateFacts(condition, sample) {
  const s = sample && typeof sample === 'object' ? sample : {};
  if (condition === 'load') return { readyState: String(s.readyState || '') };
  if (condition === 'networkIdle') {
    return {
      trackingAvailable: s.available !== false,
      inflight: Number(s.inflight) || 0,
      quietMs: Math.round(Number(s.quietMs) || 0),
      pending: Array.isArray(s.pending) ? s.pending.slice(0, 5) : [],
    };
  }
  if (condition === 'domSettled') {
    return { quietMs: Math.round(Number(s.quietMs) || 0), mutations: Number(s.mutations) || 0 };
  }
  const verdict = L.elementReadyVerdict(s);
  return {
    ready: verdict.ready,
    blocked: L.describeElementBlock(verdict),
    found: s.found === true,
    visible: s.visible === true,
    disabled: s.disabled === true,
    covered: s.covered === true,
    coveredBy: String(s.coveredBy || ''),
    name: String(s.name || ''),
  };
}

async function cmdWait(params) {
  const tab = await resolveTargetTab(params);
  if (currentTask && !currentTask.tabId) currentTask.tabId = tab.id;
  const condition = L.normalizeWaitCondition(params.condition);
  if (!condition) {
    throw extError(
      'bad_condition',
      `condition 只能是 load / networkIdle / domSettled / elementReady（收到「${String(params.condition || '空')}」）。`,
    );
  }
  const timeoutMs = L.clampWaitTimeout(params.timeoutMs);
  const idleMs = L.waitQuietMs(condition, params.idleMs);
  let locator = null;
  let reanchored = false;
  if (condition === 'elementReady') {
    if (!params.uid) throw extError('missing_uid', 'elementReady 需要 uid：先取快照拿到元素 uid。');
    locator = await resolveLocator(tab, params.uid);
    reanchored = locator.reanchored === true;
  }
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let sample = null;
  let verdict = null;
  for (;;) {
    throwIfCancelled(currentTask);
    const left = deadline - Date.now();
    const budgetMs = Math.max(0, Math.min(1000, left));
    sample = await sampleWaitState(tab, condition, { budgetMs, idleMs, locator });
    verdict = L.waitVerdict(condition, condition === 'elementReady' ? { facts: sample } : sample, { idleMs });
    if (verdict.done) break;
    if (Date.now() >= deadline) break;
    await sleepCancellable(40);
  }
  const elapsedMs = Date.now() - startedAt;
  const timedOut = !verdict || verdict.done !== true;
  return {
    condition,
    reason: timedOut ? 'timeout' : verdict.reason,
    elapsedMs,
    timeoutMs,
    idleMs,
    detail: timedOut ? String((verdict && verdict.detail) || '') : String((verdict && verdict.detail) || ''),
    state: waitStateFacts(condition, sample),
    uid: params.uid || '',
    reanchored,
    url: (await chrome.tabs.get(tab.id).catch(() => null) || {}).url || tab.url || '',
  };
}

// ------------------------------------------------------------------ 批量操作（browser_act）

const KEY_SPECS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
};

function keySpecFor(key) {
  const raw = String(key || '').trim();
  if (!raw) return null;
  if (KEY_SPECS[raw]) return KEY_SPECS[raw];
  const upper = raw.length === 1 ? raw.toUpperCase() : raw;
  if (KEY_SPECS[upper]) return KEY_SPECS[upper];
  if (raw.length === 1) {
    const code = /[a-zA-Z]/.test(raw) ? `Key${raw.toUpperCase()}` : /[0-9]/.test(raw) ? `Digit${raw}` : '';
    return { key: raw, code, vk: upper.charCodeAt(0), text: raw };
  }
  return null;
}

async function dispatchKey(tab, spec) {
  await attachDebugger(tab.id);
  try {
    const base = { key: spec.key, code: spec.code || '', windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk };
    await chrome.debugger.sendCommand({ tabId: tab.id }, 'Input.dispatchKeyEvent', {
      type: spec.text ? 'keyDown' : 'rawKeyDown',
      ...base,
      ...(spec.text ? { text: spec.text } : {}),
    });
    await chrome.debugger.sendCommand({ tabId: tab.id }, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  } finally {
    await detachDebugger(tab.id);
  }
}

async function dispatchHover(tabId, x, y) {
  await attachDebugger(tabId);
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    });
  } finally {
    await detachDebugger(tabId);
  }
}

async function cmdPress(params) {
  const tab = await resolveTargetTab(params);
  const key = String(params.key || '').trim();
  if (!key) throw extError('missing_key', 'press 需要 key：例如 Enter / Tab / Escape。');
  const spec = keySpecFor(key);
  if (!spec) {
    throw extError(
      'bad_key',
      `不支持的按键「${key}」：支持 Enter / Tab / Escape / Backspace / Delete / Space / 方向键 / Home / End，或单个字符。`,
    );
  }
  let reanchored = false;
  if (params.uid) {
    const locator = await resolveLocator(tab, params.uid);
    const at = await locateWithReanchor(tab, params.uid, locator, pibextFocusPage);
    reanchored = at.locator.reanchored === true;
    const focused = at.loc;
    if (!focused || !focused.found) throw staleUidError(params.uid, at.re);
  }
  await dispatchKey(tab, spec);
  return { key: spec.key, uid: params.uid || '', reanchored };
}

async function cmdHover(params) {
  const tab = await resolveTargetTab(params);
  const uid = params.uid;
  let locator = await resolveLocator(tab, uid);
  const at = await locateWithReanchor(tab, uid, locator);
  locator = at.locator;
  const reanchored = locator.reanchored === true;
  const loc = at.loc;
  if (!loc || !loc.found) throw staleUidError(uid, at.re);
  if (loc.covered === true) throw extError('covered', describeCoveredError(uid, loc));
  if (!tab.active) {
    try {
      await chrome.tabs.update(tab.id, { active: true });
    } catch {
      // ignore
    }
  }
  await moveCursorFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
  await dispatchHover(tab.id, loc.x, loc.y);
  await highlightFx(tab.id, locator.frameId, { x: loc.frameX ?? loc.x, y: loc.frameY ?? loc.y, viewport: loc.viewport });
  return { uid, reanchored, hovered: true };
}

async function runActStep(tab, step, shared) {
  const base = { ...shared };
  if (step.action === 'click') return cmdClick({ ...base, uid: step.uid });
  if (step.action === 'fill') return cmdFill({ ...base, uid: step.uid, text: step.text });
  if (step.action === 'select') {
    const result = await cmdSelect({ ...base, uid: step.uid, label: step.label, value: step.value, index: step.index });
    if (result && result.committed === false) {
      const label = result.selected && typeof result.selected === 'object' ? String(result.selected.label || '') : '';
      throw extError(
        'not_committed',
        `「${label}」只高亮未提交：触发器显示值没有变化。` + L.classifyBrowserError({ code: 'not_committed' }).advice,
      );
    }
    return result;
  }
  if (step.action === 'press') return cmdPress({ ...base, uid: step.uid, key: step.key });
  if (step.action === 'hover') return cmdHover({ ...base, uid: step.uid });
  if (step.action === 'scroll') {
    return cmdScroll({ ...base, uid: step.uid, direction: step.direction, amount: step.amount });
  }
  if (step.action === 'wait') {
    const res = await cmdWait({
      ...base,
      condition: step.condition,
      uid: step.uid,
      timeoutMs: step.timeoutMs,
      idleMs: step.idleMs,
    });
    if (res.reason === 'timeout') {
      throw extError('timeout', `等待 ${res.condition} 超时（${res.timeoutMs}ms）：${res.detail || '条件没有在限定时间内满足'}。`);
    }
    return res;
  }
  throw extError('bad_step', `不支持的步骤动作：${step.action}`);
}

async function cmdAct(params) {
  const tab = await resolveTargetTab(params);
  if (currentTask && !currentTask.tabId) currentTask.tabId = tab.id;
  const plan = L.normalizeActSteps(params.steps);
  if (!plan.ok) throw extError(plan.code || 'bad_steps', plan.message);
  const stopOnError = params.stopOnError !== false;
  const shared = { scope: params.scope, botLabel: params.botLabel, tabId: tab.id, assetId: params.assetId };
  const results = [];
  let navigatedUrl = '';
  const readUrl = async () => {
    const t = await chrome.tabs.get(tab.id).catch(() => null);
    return t && t.url ? t.url : '';
  };
  for (let i = 0; i < plan.steps.length; i += 1) {
    throwIfCancelled(currentTask);
    const step = plan.steps[i];
    const beforeUrl = await readUrl();
    try {
      const result = await runActStep(tab, step, shared);
      const afterUrl = await readUrl();
      const navigated = !!navigatedUrl || (!!afterUrl && !!beforeUrl && afterUrl !== beforeUrl);
      if (navigated) navigatedUrl = afterUrl || navigatedUrl;
      results.push({
        index: i + 1,
        action: step.action,
        uid: step.uid || '',
        ok: true,
        navigated,
        summary: L.actStepSummary(step.action, result),
        result: result || {},
      });
    } catch (err) {
      if (err && err.extCode === 'cancelled') throw err;
      const afterUrl = await readUrl();
      const navigated = !!navigatedUrl || (!!afterUrl && !!beforeUrl && afterUrl !== beforeUrl);
      if (navigated) navigatedUrl = afterUrl || navigatedUrl;
      const classified = L.classifyBrowserError({ code: err && err.extCode, navigated });
      results.push({
        index: i + 1,
        action: step.action,
        uid: step.uid || '',
        ok: false,
        code: (err && err.extCode) || 'error',
        errorClass: classified.errorClass,
        message: String((err && err.message) || err),
        advice: classified.advice,
        navigated,
      });
      if (stopOnError) break;
    }
  }
  const completed = results.filter((r) => r.ok === true).length;
  const failed = results.filter((r) => r.ok !== true)[0] || null;
  const out = {
    steps: results,
    planned: plan.steps.length,
    completed,
    failed,
    stopOnError,
    navigatedUrl,
    url: await readUrl(),
  };
  if (params.includeSnapshot === true) {
    try {
      out.snapshot = await cmdSnapshot({ scope: params.scope, botLabel: params.botLabel, tabId: tab.id });
    } catch {
      out.snapshot = null;
    }
  }
  return out;
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [cmdFind, cmdUpload, cmdRead, cmdNavigate, cmdScreenshot, cmdClose, cmdAct];
