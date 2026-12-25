import type { ToolExecutionResult } from '@earendil-works/pi-durable';
import { browserExtVersionState, parseVersionTriple } from '../runtime/version-compare.js';
import { wrapExternal } from '../security/external-content.js';

/**
 * 浏览器扩展回执的格式化：把扩展回来的 JSON 变成给人看的短文本。
 * 与工具定义分开：这里是纯函数（无 IO、无服务依赖），改文案/排版不必翻工具表。
 */

export const MAX_PAGE_TEXT_CHARS = 20_000;

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function oneLine(text: string, max = 120): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed;
}

export function errorResult(message: string): ToolExecutionResult {
  return { output: [{ type: 'text' as const, text: message }], isError: true };
}

/**
 * 扩展失败回执：保留扩展回传的 code（covered / stale_uid / fill_mismatch …）。
 * 只给中文 message 模型会丢掉错误分类，得重新猜该不该重试；code 为空或已写在正文里时退化为原文。
 */
export function formatExtensionError(code: string, message: string, isExtensionError: boolean): string {
  if (isExtensionError) return `浏览器扩展执行失败：${message}`;
  const trimmed = code.trim();
  return trimmed && !message.includes(trimmed) ? `${message}（code=${trimmed}）` : message;
}

/**
 * 扩展版本旧于平台内置时的尾部提示行（纯函数；非 outdated 一律返回空串）。
 * 仅在工具调用失败时追加，让模型能区分「老扩展缺功能」与「平台 bug」。
 */
export function formatBrowserExtOutdatedHint(
  reported: string | null | undefined,
  builtin: string | null | undefined,
): string {
  if (browserExtVersionState(reported, builtin) !== 'outdated') return '';
  const current = parseVersionTriple(reported)!;
  const latest = parseVersionTriple(builtin)!;
  return `（提示：当前浏览器扩展 v${current.join('.')} 旧于平台内置 v${latest.join('.')}，部分新功能不可用；请让用户在 设置 → 浏览器 更新扩展。）`;
}


function tabLine(tab: Record<string, unknown>): string {
  const title = oneLine(asString(tab.title), 80);
  const url = oneLine(asString(tab.url), 200);
  return `- tabId=${String(tab.tabId ?? '?')}「${title}」${url}${tab.active === true ? '（当前）' : ''}`;
}

// 快照标记字面量单点：与扩展侧带出的 kind/isValueSettable/readOnly/fileHidden 字段对应，改文案只改这里（逻辑测试有对齐守卫）。
const SNAPSHOT_FILE_MARKER = '[文件控件';
const SNAPSHOT_HIDDEN_MARKER = ' [隐藏]';
const SNAPSHOT_SENSITIVE_MARKER = ' [敏感]';
const SNAPSHOT_SETTABLE_MARKER = ' [可填]';
const SNAPSHOT_READONLY_MARKER = ' [只读]';

function elementLine(el: Record<string, unknown>): string {
  const name = oneLine(asString(el.name), 120);
  const type = asString(el.type);
  const fileNote =
    asString(el.kind) === 'file'
      ? ` ${SNAPSHOT_FILE_MARKER}${asString(el.accept) ? ` accept=${oneLine(asString(el.accept), 80)}` : ''}]`
      : '';
  const settableNote =
    el.isValueSettable === true ? SNAPSHOT_SETTABLE_MARKER : el.readOnly === true ? SNAPSHOT_READONLY_MARKER : '';
  const hiddenNote = asString(el.kind) === 'file' && el.fileHidden === true ? SNAPSHOT_HIDDEN_MARKER : '';
  const sensitiveNote = el.sensitive === true ? SNAPSHOT_SENSITIVE_MARKER : '';
  const frameNote = typeof el.frameId === 'number' && el.frameId !== 0 ? ` frame=${el.frameId}` : '';
  // 同名控件（列表每行的「编辑」）只回 uid+名称分不清是哪一条，行尾标出同名序号。
  const dupNote =
    typeof el.dupIndex === 'number' && typeof el.dupTotal === 'number' && el.dupTotal > 1
      ? `（同名第 ${el.dupIndex}/${el.dupTotal} 个）`
      : '';
  // 只写偏离默认值的标记：每行都跟 disabled=false viewport=true 会白吃 9000 字符预算。
  const flagNote = `${el.disabled === true ? ' disabled=true' : ''}${el.inViewport === false ? ' viewport=false' : ''}`;
  return (
    `- ${asString(el.uid)} ${asString(el.role) || asString(el.tag)}` +
    `${name ? `「${name}」` : ''}${type ? ` type=${type}` : ''}${fileNote}${hiddenNote}${sensitiveNote}${settableNote}${frameNote}${dupNote}${flagNote}`
  );
}

export function formatSnapshot(result: Record<string, unknown>): ToolExecutionResult {
  const elements = Array.isArray(result.elements) ? result.elements.map(asRecord) : [];
  const tabs = Array.isArray(result.tabs) ? result.tabs.map(asRecord) : [];
  const consoleErrors = Array.isArray(result.consoleErrors) ? result.consoleErrors.map(asRecord) : [];
  const url = asString(result.url);
  const lines: string[] = [
    `页面：${oneLine(asString(result.title), 120)} ${oneLine(url, 300)}`,
    `当前标签页 tabId=${String(result.currentTabId ?? '?')}`,
  ];
  if (asString(result._assetLabel)) {
    lines.push(`浏览器名称：${asString(result._assetLabel)}`);
  }
  const revision = asString(result.revision);
  const unreachableFrames = (Array.isArray(result.frames) ? result.frames.map(asRecord) : []).filter(
    (f) => f.reachable === false,
  );
  if (unreachableFrames.length) {
    lines.push(
      `不可达框架 ${unreachableFrames.length} 个（已跳过，不影响其余元素）：${unreachableFrames
        .map((f) => oneLine(asString(f.url) || `frame ${String(f.frameId ?? '?')}`, 120))
        .join('、')}`,
    );
  }
  if (tabs.length > 0) {
    lines.push('标签组内标签页：', ...tabs.map(tabLine));
  }
  const listTotal = typeof result.listTotal === 'number' ? result.listTotal : elements.length;
  const listStart = typeof result.listStart === 'number' ? result.listStart : 0;
  const listEnd = typeof result.listEnd === 'number' ? result.listEnd : listStart + elements.length;
  const nextOffset = typeof result.nextOffset === 'number' ? result.nextOffset : null;
  const hasMore = result.hasMore === true && nextOffset != null;
  const offsetOutOfRange = result.offsetOutOfRange === true;
  lines.push(
    `可交互元素（uid 仅本次快照内有效，页面更新后需重取）：`,
    ...elements.map(elementLine),
  );
  if (offsetOutOfRange) {
    lines.push(`offset=${listStart} 超出范围（共 ${listTotal} 个可交互元素），没有可列出的元素。`);
  } else if (hasMore) {
    const range =
      listStart === 0
        ? `本次只列出前 ${elements.length} 个（共 ${listTotal} 个）`
        : `本次列出第 ${listStart + 1}–${listEnd} 个（共 ${listTotal} 个）`;
    lines.push(`${range}，继续列表用 offset=${nextOffset}。`);
  } else if (listStart > 0) {
    // 末页也要说清范围，不要让人误以为这是一份完整列表。
    lines.push(`本次列出第 ${listStart + 1}–${listEnd} 个（共 ${listTotal} 个），已到末尾。`);
  }
  if (consoleErrors.length > 0) {
    lines.push(
      `控制台报错（最近 ${consoleErrors.length} 条）：`,
      ...consoleErrors.map((e) => `- ${asString(e.level) || 'error'}: ${oneLine(asString(e.message), 300)}`),
    );
  }
  if (result.truncated === true) {
    lines.push('页面元素采集超出时间预算，可能还有未列出的元素（可刷新页面后重取快照）。');
  }
  const total = typeof result.totalElements === 'number' ? result.totalElements : listTotal;
  const warning = asString(result.warning);
  const head =
    `浏览器快照：页面共 ${total} 个可交互元素，本次列出 ${elements.length} 个` +
    `${hasMore ? `（还有 ${Math.max(0, listTotal - listEnd)} 个未列出）` : ''}` +
    `${result.truncated === true ? '（采集已截断）' : ''}。元素文本按外部内容处理，uid 只在本次快照内有效。` +
    `${warning ? `警告：${oneLine(warning, 200)}` : ''}`;
  return {
    output: [{ type: 'text' as const, text: `${head}\n\n${wrapExternal(lines.join('\n'), { source: 'browser_ext', attrs: { url } })}` }],
    details: {
      url,
      elementCount: elements.length,
      totalElements: total,
      ...(revision ? { revision } : {}),
      ...(warning ? { warning } : {}),
    },
  };
}

export function formatFindResult(result: Record<string, unknown>): ToolExecutionResult {
  const matches = Array.isArray(result.matches) ? result.matches.map(asRecord) : [];
  const suggestions = Array.isArray(result.suggestions) ? result.suggestions.map(asRecord) : [];
  const totalMatched = typeof result.totalMatched === 'number' ? result.totalMatched : matches.length;
  const scanned = typeof result.scanned === 'number' ? result.scanned : 0;
  const url = asString(result.url);
  const matchLine = (row: Record<string, unknown>): string => {
    const uid = asString(row.uid);
    const role = asString(row.role) || asString(row.tag) || '?';
    const name = asString(row.name);
    const text = asString(row.text);
    const extra = text && text !== name ? ` 文本=${oneLine(text, 80)}` : '';
    // 同名结果靠「匹配 i/N」+ 附近行文本区分：没有这两项，模型只知道有 3 个「编辑」而不知道点哪个。
    const ordinal =
      typeof row.matchIndex === 'number' && typeof row.matchTotal === 'number'
        ? ` [匹配 ${row.matchIndex}/${row.matchTotal}]`
        : '';
    const nearby = oneLine(asString(row.nearby), 40);
    const nearbyNote = nearby && nearby !== name ? ` 附近=「${nearby}」` : '';
    const fallbackMatch = asString(row.fallbackMatch);
    const fallbackNote =
      asString(row.via) === 'text-fallback' ? (fallbackMatch ? ` [文本兜底·${fallbackMatch}]` : ' [文本兜底]') : '';
    return `- ${uid} ${role}${name ? `「${oneLine(name, 80)}」` : ''}${extra}${row.disabled === true ? '（已禁用）' : ''}${ordinal}${nearbyNote}${fallbackNote}`;
  };
  const isFallback = result.fallback === true || matches.some((m) => asString(m.via) === 'text-fallback');
  const fallbackTruncated = result.fallbackTruncated === true;
  const fallbackTotal =
    typeof result.fallbackTotalElements === 'number' && result.fallbackTotalElements > totalMatched
      ? result.fallbackTotalElements
      : null;
  const lines: string[] = [];
  if (matches.length === 0) {
    lines.push(
      `没有找到匹配元素（已扫描 ${scanned} 个可交互元素${fallbackTruncated ? '；文本兜底扫描已达上限或超时截断，可能漏掉了部分候选' : ''}）。`,
    );
    if (suggestions.length > 0) {
      lines.push('相近候选：', ...suggestions.map(matchLine));
      lines.push('可换一个 text / role / label / placeholder / testid 再试，或先用 browser_snapshot 看页面结构。');
    } else {
      lines.push('也没有相近候选，可先用 browser_snapshot 看页面结构，或换一个关键词。');
    }
  } else if (isFallback) {
    const notes: string[] = ['无语义标记'];
    if (fallbackTotal != null) notes.push(`共约 ${fallbackTotal} 个候选，本次仅取前 ${totalMatched} 个`);
    if (result.limited === true) notes.push(`本次列出前 ${matches.length} 个`);
    if (fallbackTruncated) notes.push('兜底扫描已达上限或超时截断，可能还有未列出的候选');
    lines.push(
      `常规可交互元素（已扫描 ${scanned} 个）里未命中，以下 ${totalMatched} 个结果是按可见文字兜底找到的（${notes.join('；')}）：`,
      ...matches.map(matchLine),
      '可直接用上面的 uid 调 browser_click（点前请确认目标正确）；若仍点不准，可用 browser_screenshot 确认位置后传视口坐标 x/y 调 browser_click。',
    );
  } else {
    lines.push(
      `找到 ${totalMatched} 个匹配元素${result.limited === true ? `（本次列出前 ${matches.length} 个）` : ''}，已扫描 ${scanned} 个：`,
      ...matches.map(matchLine),
      '可直接用上面的 uid 调 browser_click / browser_fill / browser_select。',
    );
  }
  const warning = asString(result.warning);
  const body = wrapExternal(lines.join('\n'), { source: 'browser_ext', attrs: { url } });
  return {
    output: [
      {
        type: 'text' as const,
        text: warning ? `警告：${oneLine(warning, 200)}\n\n${body}` : body,
      },
    ],
    details: {
      url,
      totalMatched,
      returned: matches.length,
      uids: matches.map((m) => asString(m.uid)),
      ...(isFallback ? { fallback: true } : {}),
      ...(fallbackTruncated ? { fallbackTruncated: true } : {}),
      ...(fallbackTotal != null ? { fallbackTotalElements: fallbackTotal } : {}),
      ...(warning ? { warning } : {}),
    },
  };
}

export function formatSelectResult(result: Record<string, unknown>): ToolExecutionResult {
  const selected = asRecord(result.selected);
  const label = asString(selected.label) || asString(selected.value) || '（空选项）';
  const value = asString(selected.value);
  // 原值优先用可读的选项文本（原生 select 带回 previousLabel），没有才退回原始 value。
  const previousLabel = asString(result.previousLabel);
  const previousValue = previousLabel || asString(result.previousValue);
  const mode = asString(result.mode);
  const readback = asRecord(result.readback);
  if (result.committed !== true) {
    const display = asString(readback.display);
    return errorResult(
      `已在自定义下拉里高亮「${label}」，但触发器显示值没有变化${display ? `（仍是「${oneLine(display, 80)}」）` : ''}，` +
        '可能只高亮未提交。可改用键盘方向键/回车确认，或先用 browser_click 展开下拉再处理。',
    );
  }
  if (mode === 'native') {
    return {
      output: [
        {
          type: 'text' as const,
          text:
            `已选中「${label}」（value=${value}）。页面回读 selectedIndex=${String(readback.index ?? '?')}，` +
            `value=${asString(readback.value)}${previousValue ? `；原值：${oneLine(previousValue, 80)}` : ''}。`,
        },
      ],
      details: {
        uid: asString(result.uid),
        mode,
        selected: { label, value },
        previousValue,
      },
    };
  }
  const display = asString(readback.display);
  return {
    output: [
      {
        type: 'text' as const,
        text:
          `已选中「${label}」。触发器当前显示：${display ? oneLine(display, 80) : '（空）'}` +
          `${previousValue ? `；原值：${oneLine(previousValue, 80)}` : ''}。`,
      },
    ],
    details: {
      uid: asString(result.uid),
      mode,
      selected: { label, value },
      previousValue,
      display,
    },
  };
}

/**
 * 导航事实（新建标签页 / 等了多久 / 有没有只拿到空白页）：browser_navigate 与 browser_act 共用一套措辞，
 * 免得两条路各写一份、改一处漏一处。只印扩展真的报了的事实，没报就不加噪音。
 */
function navigationFacts(result: Record<string, unknown>): string[] {
  const waitedMs = typeof result.waitedMs === 'number' ? Math.round(result.waitedMs) : null;
  const tabId = typeof result.tabId === 'number' ? String(result.tabId) : '';
  return [
    result.created === true ? `新建工作标签页${tabId ? ` tabId=${tabId}` : ''}` : '',
    waitedMs != null && waitedMs > 0 ? `等了 ${waitedMs}ms` : '',
    result.blankPage === true
      ? '只拿到空白页，可能还没加载完'
      : result.emptyPage === true
        ? '页面还是空的，可能还没渲染完'
        : '',
  ].filter(Boolean);
}

/**
 * browser_navigate 的回执：目标 URL + 导航事实 + 旧 uid 作废状态。
 * 事实必须来自扩展上报的 created/waitedMs/blankPage/emptyPage——固定文案等于把眼睛蒙上，
 * 读的人既判断不了这次导航成没成，也不知道该不该再等等。
 */
export function formatNavigateResult(result: Record<string, unknown>, requestedUrl: string): ToolExecutionResult {
  const url = asString(result.urlAfter) || requestedUrl;
  const facts = navigationFacts(result);
  const uidInvalidation = asString(result.uidInvalidation) === 'failed' ? 'failed' : 'ok';
  const head = `已导航到 ${oneLine(url, 300)}${facts.length ? `（${facts.join('；')}）` : ''}`;
  // uidInvalidation='failed'：旧 uid 没作废掉（存储写不进去），不能说「旧快照 uid 已失效」。
  const text =
    uidInvalidation === 'failed'
      ? `${head}，但旧快照的 uid **没能作废**（扩展存储写入失败）：` +
        '旧 uid 可能仍能定位到新页元素，不要复用导航前的 uid，重新取一次快照再操作。'
      : `${head}。旧快照 uid 已失效，请重新取快照再操作。`;
  return {
    output: [{ type: 'text' as const, text }],
    details: {
      url,
      uidInvalidation,
      created: result.created === true,
      waitedMs: typeof result.waitedMs === 'number' ? Math.round(result.waitedMs) : null,
      blankPage: result.blankPage === true,
      emptyPage: result.emptyPage === true,
    },
  };
}

export function formatChangeSummary(verb: string, result: Record<string, unknown>): ToolExecutionResult {
  const changed = asRecord(result.changed);
  const urlChanged = changed.urlChanged === true;
  const textChanged = changed.textChanged === true;
  const urlAfter = asString(changed.urlAfter);
  const snippet = asString(result.newTextSnippet);
  const hit = asString(result.hit);
  const hitIframe = result.hitIframe === true || /^<?iframe(?:[#.\s>]|$)/i.test(hit);
  const warning = asString(result.warning);
  const facts = navigationFacts(result);
  const hitNote = hit
    ? `命中 ${oneLine(hit, 120)}${hitIframe ? '（命中了 iframe，未探测内部遮挡或文件选择口）' : ''}。`
    : hitIframe
      ? '命中了 iframe（未探测内部遮挡或文件选择口）。'
      : '';
  const base =
    `${verb}。` +
    hitNote +
    (result.scrolledIntoView === true ? '元素不在视口内，已自动滚动后操作。' : '') +
    (urlChanged
      ? `页面已导航到 ${oneLine(urlAfter, 300)}${facts.length ? `（${facts.join('；')}）` : ''}，旧 uid 已失效，请重新取快照。`
      : `URL 未变${facts.length ? `，${facts.join('；')}` : ''}。`) +
    (textChanged ? '可见文本有变化。' : '未检测到可见文本变化。') +
    (warning ? `警告：${oneLine(warning, 200)}` : '');
  const text = snippet
    ? `${base}\n\n变化摘要（新增文本片段）：\n${wrapExternal(oneLine(snippet, MAX_PAGE_TEXT_CHARS), { source: 'browser_ext', attrs: { url: urlAfter } })}`
    : base;
  return { output: [{ type: 'text' as const, text }] };
}

const WAIT_CONDITION_LABELS: Record<string, string> = {
  load: '页面加载完成',
  networkIdle: '网络空闲',
  domSettled: '页面稳定',
  elementReady: '元素可用',
};

const ACT_ACTION_LABELS: Record<string, string> = {
  click: '点击',
  fill: '填写',
  select: '选择',
  press: '按键',
  hover: '悬停',
  scroll: '滚动',
  wait: '等待',
};

const ERROR_CLASS_LABELS: Record<string, string> = {
  covered: '被遮挡',
  not_committed: '只高亮未提交',
  timeout: '等待超时',
  navigated: '页面已导航',
  stale_uid: '引用已失效',
  fill_mismatch: '填入未生效',
  bad_coords: '坐标参数无效',
  out_of_viewport: '坐标超出视口',
};

export function formatWaitResult(result: Record<string, unknown>): ToolExecutionResult {
  const condition = asString(result.condition);
  const label = WAIT_CONDITION_LABELS[condition] || condition;
  const reason = asString(result.reason);
  const elapsed = typeof result.elapsedMs === 'number' ? Math.round(result.elapsedMs) : 0;
  const timeoutMs = typeof result.timeoutMs === 'number' ? Math.round(result.timeoutMs) : 0;
  const detail = asString(result.detail);
  const state = asRecord(result.state);
  const stateDetails = {
    ...(typeof state.readyState === 'string' && state.readyState ? { readyState: state.readyState } : {}),
    ...(typeof state.inflight === 'number' ? { inflight: state.inflight } : {}),
    ...(typeof state.quietMs === 'number' ? { quietMs: state.quietMs } : {}),
    ...(typeof state.mutations === 'number' ? { mutations: state.mutations } : {}),
    ...(state.trackingAvailable === false ? { trackingAvailable: false } : {}),
    ...(typeof state.blocked === 'string' && state.blocked ? { blocked: state.blocked } : {}),
  };
  const reanchorNote = result.reanchored === true ? '（元素已按名称重新定位）' : '';
  if (reason === 'timeout') {
    // 超时不是「再试一次」就能糊过去的事：把当前状态一起给出去，Bot 才知道下一步该干什么。
    return {
      output: [
        {
          type: 'text' as const,
          text:
            `等待超时（${label}，等了 ${timeoutMs}ms）：${detail || '条件没有在限定时间内满足'}。` +
            `可以调大 timeoutMs 再等，或先用 browser_snapshot 看看页面当前状态。${reanchorNote}`,
        },
      ],
      isError: true,
      details: { condition, reason, elapsedMs: elapsed, ...stateDetails },
    };
  }
  const stateNote =
    condition === 'networkIdle' && state.trackingAvailable === false
      ? '该页面没有请求计数（扩展装好前就打开的页面），按「没有在飞请求」处理。'
      : '';
  return {
    output: [
      {
        type: 'text' as const,
        text:
          `已等待：${label}（${condition}），耗时 ${elapsed}ms。` +
          `${detail ? `${detail}。` : ''}${stateNote}${reanchorNote}`,
      },
    ],
    details: { condition, reason, elapsedMs: elapsed, ...stateDetails },
  };
}

export function formatActResult(result: Record<string, unknown>): ToolExecutionResult {
  const steps = Array.isArray(result.steps) ? result.steps.map(asRecord) : [];
  const planned = typeof result.planned === 'number' ? result.planned : steps.length;
  const completed = typeof result.completed === 'number' ? result.completed : steps.filter((s) => s.ok === true).length;
  const failed = asRecord(result.failed);
  const failedIndex = typeof failed.index === 'number' ? failed.index : null;
  const url = asString(result.url);
  const lines = steps.map((step) => {
    const index = typeof step.index === 'number' ? step.index : 0;
    const action = asString(step.action);
    const label = ACT_ACTION_LABELS[action] || action;
    if (step.ok === true) {
      const base = asString(step.summary) || `${label}完成`;
      const stepResult = asRecord(step.result);
      const uploadUid = stepResult.capturedInput === true ? asString(stepResult.uploadUid) : '';
      const escapedUid = uploadUid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const hasUploadUid = Boolean(uploadUid) && new RegExp(`uid=${escapedUid}(?![a-zA-Z0-9_])`).test(base);
      return uploadUid && !hasUploadUid
        ? `${index}. ${base}（已捕获控件 uid=${uploadUid}，可直接对 uid=${uploadUid} 调用 browser_upload）`
        : `${index}. ${base}`;
    }
    return `${index}. 失败（${label}）：${oneLine(asString(step.message), 300)}`;
  });
  const failedLabel = failedIndex != null ? ACT_ACTION_LABELS[asString(failed.action)] || asString(failed.action) : '';
  const head =
    failedIndex != null
      ? `批量操作 ${planned} 步：完成 ${completed} 步，第 ${failedIndex} 步（${failedLabel}）失败。`
      : `批量操作 ${planned} 步：全部完成（${completed} 步）。`;
  const tail: string[] = [];
  if (failedIndex != null) {
    const errorClass = asString(failed.errorClass);
    if (errorClass) tail.push(`错误分类：${ERROR_CLASS_LABELS[errorClass] || errorClass}。`);
    const advice = asString(failed.advice);
    if (advice) tail.push(`建议：${advice}`);
  }
  const navigatedUrl = asString(result.navigatedUrl);
  if (navigatedUrl) {
    tail.push(`操作期间页面已导航到 ${oneLine(navigatedUrl, 300)}：旧的 uid 已失效，继续操作前先重新取快照。`);
  }
  const body = wrapExternal([...lines, ...tail].join('\n'), { source: 'browser_ext', attrs: { url } });
  let text = `${head}\n\n${body}`;
  const snapshot = asRecord(result.snapshot);
  if (Object.keys(snapshot).length > 0) {
    const formatted = formatSnapshot(snapshot);
    const snapshotText = (formatted.output ?? [])
      .filter((block) => block.type === 'text')
      .map((block) => (block as { text?: string }).text ?? '')
      .join('\n');
    if (snapshotText) text += `\n\n操作后的页面快照：\n${snapshotText}`;
  }
  return {
    output: [{ type: 'text' as const, text }],
    ...(failedIndex != null ? { isError: true } : {}),
    details: {
      planned,
      completed,
      ...(failedIndex != null
        ? { failedIndex, failedAction: asString(failed.action), errorClass: asString(failed.errorClass) }
        : {}),
      ...(navigatedUrl ? { navigatedUrl } : {}),
    },
  };
}

export function formatCloseResult(result: Record<string, unknown>): ToolExecutionResult {
  const tabId = typeof result.tabId === 'number' ? String(result.tabId) : '';
  const unbound = result.unbound === true;
  if (result.noWorkTab === true) {
    return {
      output: [{ type: 'text' as const, text: '当前没有可关闭的工作标签页。' }],
      details: { closed: false, noWorkTab: true },
    };
  }
  if (result.alreadyClosed === true) {
    return {
      output: [
        {
          type: 'text' as const,
          text: `标签页${tabId ? ` tabId=${tabId} ` : ''}已经关闭，无需再关。${unbound ? '本对话的工作页绑定已解除。' : ''}`,
        },
      ],
      details: { closed: false, alreadyClosed: true, ...(tabId ? { tabId: Number(tabId) } : {}), unbound },
    };
  }
  if (result.closed === true) {
    const warning = asString(result.warning);
    return {
      output: [
        {
          type: 'text' as const,
          text:
            `已关闭标签页${tabId ? ` tabId=${tabId}` : ''}。` +
            (unbound
              ? '本对话的工作页绑定已解除，下次 browser_navigate 会新建工作标签页。'
              : '本对话的工作页绑定保持不变。') +
            (warning ? `警告：${oneLine(warning, 200)}` : ''),
        },
      ],
      details: {
        closed: true,
        ...(tabId ? { tabId: Number(tabId) } : {}),
        unbound,
        ...(warning ? { warning } : {}),
      },
    };
  }
  return errorResult('浏览器扩展没有返回关闭结果。');
}

export function formatUploadResult(
  uid: string,
  fileData: { filename: string; size: number },
  result: Record<string, unknown>,
): ToolExecutionResult {
  const mode = asString(result.mode);
  if (mode === 'drop') {
    const dispatched = typeof result.dispatched === 'number' ? result.dispatched : 3;
    const defaultPreventedRaw = result.defaultPrevented;
    const defaultPreventedRec = defaultPreventedRaw && typeof defaultPreventedRaw === 'object' ? asRecord(defaultPreventedRaw) : null;
    const defaultPrevented = defaultPreventedRec
      ? {
          dragenter: defaultPreventedRec.dragenter === true,
          dragover: defaultPreventedRec.dragover === true,
          drop: defaultPreventedRec.drop === true,
        }
      : null;
    const dropHandled =
      typeof result.dropHandled === 'boolean'
        ? result.dropHandled
        : defaultPrevented
          ? defaultPrevented.dragover === true || defaultPrevented.drop === true
          : null;
    const changedRaw = result.changed;
    const changed = changedRaw && typeof changedRaw === 'object' ? asRecord(changedRaw) : null;
    const notes: string[] = [];
    if (dropHandled === true) {
      notes.push(
        defaultPrevented
          ? `事件默认行为被阻止（dragover=${String(defaultPrevented.dragover === true)}、drop=${String(defaultPrevented.drop === true)}），页面可能已响应`
          : '事件默认行为被阻止，页面可能已响应',
      );
    } else if (dropHandled === false) {
      notes.push('dragover/drop 均未被 preventDefault，该元素可能不是拖放上传区');
    }
    if (changed) {
      const diffs = [
        changed.urlChanged === true ? 'URL 有变化' : '',
        changed.textChanged === true ? '可见文本有变化' : '',
        changed.mediaChanged === true ? '图片/画布有变化' : '',
      ].filter(Boolean);
      notes.push(diffs.length ? `短时内观察到：${diffs.join('、')}` : '短时内未观察到 URL、可见文本或图片变化');
    }
    const detailNote = notes.length ? `${notes.join('；')}。` : '';
    return {
      output: [
        {
          type: 'text' as const,
          text: `已向元素 ${uid} 派发 dragenter/dragover/drop 事件（携带 ${fileData.filename}，${fileData.size} 字节）；页面是否接收未知。${detailNote}请用 browser_snapshot 或 browser_screenshot 核对是否上传成功。文件内容未回显。`,
        },
      ],
      details: {
        uid,
        mode: 'drop',
        dispatched,
        ...(dropHandled !== null ? { dropHandled } : {}),
        ...(defaultPrevented ? { defaultPrevented } : {}),
        ...(changed
          ? {
              changed: {
                urlChanged: changed.urlChanged === true,
                textChanged: changed.textChanged === true,
                mediaChanged: changed.mediaChanged === true,
              },
            }
          : {}),
      },
    };
  }
  const toFileSummary = (raw: unknown) => {
    const f = asRecord(raw);
    return {
      name: asString(f.name),
      size: typeof f.size === 'number' && Number.isFinite(f.size) ? f.size : 0,
      type: asString(f.type),
    };
  };
  const files = Array.isArray(result.files) ? result.files.map(toFileSummary) : [];
  const assignedFiles = Array.isArray(result.assignedFiles) ? result.assignedFiles.map(toFileSummary) : [];
  const clearedAfterDispatch = result.clearedAfterDispatch === true;
  const captured = result.captured === true;
  const uploadUid = asString(result.uploadUid);
  const resolvedFromLabel = result.resolvedFromLabel === true;
  const targetLabel =
    captured && uploadUid && uploadUid !== uid
      ? `触发元素 ${uid} 对应的已捕获文件控件 ${uploadUid}`
      : captured
        ? `已捕获的文件控件 ${uid}`
        : resolvedFromLabel
          ? `元素 ${uid} 关联的文件控件`
          : `文件控件 ${uid}`;
  if (clearedAfterDispatch) {
    return {
      output: [
        {
          type: 'text' as const,
          text: `已把 ${fileData.filename}（${fileData.size} 字节）塞进${targetLabel}，派发 input/change 事件后控件被页面清空（常见原因：页面脚本已取走文件并重置控件以允许重复选择）；请用 browser_snapshot 或 browser_screenshot 确认是否上传成功。文件内容未回显。`,
        },
      ],
      details: {
        uid,
        mode: 'input',
        clearedAfterDispatch: true,
        ...(captured ? { captured: true } : {}),
        ...(uploadUid ? { uploadUid } : {}),
        ...(resolvedFromLabel ? { resolvedFromLabel: true } : {}),
        ...(assignedFiles.length ? { assignedFiles } : {}),
      },
    };
  }
  const readback = files
    .map((f) => `${oneLine(asString(f.name), 120) || '?'}（${String(f.size ?? '?')} 字节）`)
    .join('、');
  return {
    output: [
      {
        type: 'text' as const,
        text: `已把 ${fileData.filename}（${fileData.size} 字节）塞进${targetLabel}${readback ? `，页面回读：${readback}` : ''}。文件内容未回显。`,
      },
    ],
    ...(captured || resolvedFromLabel || uploadUid
      ? {
          details: {
            uid,
            mode: 'input',
            ...(captured ? { captured: true } : {}),
            ...(uploadUid ? { uploadUid } : {}),
            ...(resolvedFromLabel ? { resolvedFromLabel: true } : {}),
            ...(files.length ? { files } : {}),
          },
        }
      : {}),
  };
}
