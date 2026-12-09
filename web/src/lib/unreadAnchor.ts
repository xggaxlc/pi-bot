import { t } from './i18n';
/**
 * 页内未读锚点、分割线落点、滚动规划与多端活跃度门控（纯函数）。
 *
 * 所有判定不依赖 DOM / React / 真实时钟，根测试可直接调用验证：
 * 1. 未读条目口径与后端完全一致，直接复用 `src/contracts/thread.ts` 的 `countsAsUnread()`；
 * 2. 折叠行（`workCard` / `reportStack` / `processGroup`）下的分割线映射：
 *    - 含思考/工具过程组的助手回合将分割线对齐到 `showTurnHeader` 头部行正上方，避免拦腰截断；
 *    - 优先按真实时间顺序命中新未读行，旧 `workCard` 仅在无更新未读行时作为兜底；
 * 3. 多端防乱（电脑 + 手机）：只有「页面可见 + 窗口聚焦 + 近期有真人交互 + 视口在底 + 初始定位完成 + 不在唤醒补拉保护窗」
 *    才允许自动推进共享已读水线，彻底杜绝后台 / 失焦 / 挂机端误吞另一台设备的红点。
 */

import { countsAsUnread, type ThreadEntry } from '../../../src/contracts/thread.js';

/** 无任何真人交互超过此时长，判定为挂机闲置：暂停自动贴底与自动推服务端已读。 */
export const USER_IDLE_TIMEOUT_MS = 30_000;

/** 从后台回到前台后的补拉保护窗（移动端唤醒后 `catchUpTranscript` 通常晚 100~800ms 到达）。 */
export const RESUME_CATCHUP_GRACE_MS = 3_000;

/** 定位到未读分割线时，在滚动容器顶部保留的呼吸留白（px）。 */
export const UNREAD_DIVIDER_TOP_PADDING = 16;

export interface AttentionSnapshot {
  visible: boolean;
  focused: boolean;
  lastInteractionAt: number;
  now: number;
  idleTimeoutMs?: number;
}

export interface ResumeGraceWindow {
  anchorSeq: number;
  until: number;
  /** 离开前是否原本处于贴底跟随态；若离开前就在上滑翻历史，回前台后只画分割线、绝不强制滚动。 */
  allowAutoPosition: boolean;
}

export interface UnreadAnchorRowLike {
  entry: ThreadEntry;
  rowKey: string;
  index: number;
  hidden: boolean;
  showTurnHeader?: boolean;
  hideBubbleHeader?: boolean;
  processGroup?: unknown;
  workCard?: {
    taskId: string;
    stages: ReadonlyArray<{ entryId: string }>;
  };
  reportStack?: {
    head: ThreadEntry;
    older: readonly ThreadEntry[];
  };
}

export interface UnreadDividerTarget {
  /** 分割线要插在这一行（`ChatEntryRow`）正上方。 */
  rowKey: string;
  /** 这一行及之后第一条有效未读消息的 seq。 */
  firstUnreadSeq: number;
  /** 当前加载窗口被截断且更早还有未读消息。 */
  truncatedBeforeWindow: boolean;
}

export interface UnreadScrollPlan {
  /**
   * `'anchor'`：未读内容超过一屏，停在未读分割线顶部（脱离自动跟随，显示底部胶囊）；
   * `'bottom'`：从分割线到最底部一屏就能完整看完，直接贴底并可立即标已读（保留分割线防抖动）。
   */
  mode: 'anchor' | 'bottom';
  targetTop: number;
}

/** 合法的已落库 entry seq（排除乐观发送占位条的 `Number.MAX_SAFE_INTEGER`）。 */
export function isValidEntrySeq(seq: unknown): seq is number {
  return typeof seq === 'number' && Number.isFinite(seq) && seq > 0 && seq < Number.MAX_SAFE_INTEGER;
}

/** 返回消息列表中「有效未读口径」的最大 seq；没有则返回 0。 */
export function maxUnreadEntrySeq(entries: readonly ThreadEntry[]): number {
  let max = 0;
  for (const entry of entries) {
    if (isValidEntrySeq(entry.seq) && countsAsUnread(entry) && entry.seq > max) {
      max = entry.seq;
    }
  }
  return max;
}

/**
 * 返回当前已加载且可展示的消息列表中最大落库 entry seq；空窗口或仅含乐观占位条时返回 0。
 *
 * - 未读口径条目须同时满足 `isRenderableUnreadEntry`（防空壳行越界）；
 * - 普通已落库条目（如用户消息、`/reset` 后的 `pi.reset` 分隔线）也计入已加载位置，用于区分
 *   「正文尚未加载」与「新话题已加载但确实无未读条目」（#467）。
 */
export function maxLoadedEntrySeq(entries: readonly ThreadEntry[]): number {
  let max = 0;
  for (const entry of entries) {
    if (!isValidEntrySeq(entry.seq)) continue;
    if (countsAsUnread(entry) && !isRenderableUnreadEntry(entry)) continue;
    if (entry.seq > max) {
      max = entry.seq;
    }
  }
  return max;
}

/**
 * 计算当前已加载正文最多允许确认已读到的 seq（绝不越过已加载、可展示的正文，#467）：
 * - 若窗口内已有可渲染未读条目，至少可确认到 `maxUnreadEntrySeq(entries)`；
 * - 若窗口内还有序号更大的已落库非未读条目（例如 `/reset` 后的 `pi.reset` 或新用户消息），
 *   允许把水线推进到 `min(maxLoadedEntrySeq(entries), knownLatestUnreadSeq)`（清掉旧话题未读，但不越过服务端尚未拉取到的更新回复）；
 * - 若正文尚未加载（`entries` 为空），返回 0（保持原有未读水线不动）。
 */
export function resolveConfirmableReadSeq(
  entries: readonly ThreadEntry[],
  knownLatestUnreadSeq = 0,
): number {
  const maxUnread = maxUnreadEntrySeq(entries);
  const maxLoaded = maxLoadedEntrySeq(entries);
  const safeLatest =
    typeof knownLatestUnreadSeq === 'number' && Number.isFinite(knownLatestUnreadSeq) && knownLatestUnreadSeq > 0
      ? Math.trunc(knownLatestUnreadSeq)
      : 0;
  // 只有当本地已加载最大 seq 已追平或越过已知最新未读 seq（例如 /reset 后已加载 seq=19 的 pi.reset，
  // 越过旧话题最新未读 seq=18）时，才允许推进到 safeLatest 清掉旧话题未读；
  // 若服务端最新未读已到 seq=20 而本地仍停在 seq=19，则保持在已加载的未读条目上（#467）。
  const caughtUpLatest = safeLatest > 0 && maxLoaded >= safeLatest ? safeLatest : 0;
  return Math.max(maxUnread, caughtUpLatest);
}

/** 当前已加载正文是否仍落后于服务端已知的最新未读序号（含正在加载或空窗口尚未补拉完成）。 */
export function isTranscriptBehindUnread(
  entries: readonly ThreadEntry[],
  knownLatestUnreadSeq = 0,
  transcriptLoading = false,
): boolean {
  if (transcriptLoading) return true;
  const safeLatest =
    typeof knownLatestUnreadSeq === 'number' && Number.isFinite(knownLatestUnreadSeq) && knownLatestUnreadSeq > 0
      ? Math.trunc(knownLatestUnreadSeq)
      : 0;
  if (safeLatest <= 0) return false;
  return maxLoadedEntrySeq(entries) < safeLatest;
}

/**
 * 统计当前对话窗口内大于 `watermarkSeq` 的有效未读条数（与后端 `countsAsUnread` 同口径）。
 * `fallbackCount` 用于截断窗口或活动行先到达时的下限兜底。
 */
export function countUnreadEntries(
  entries: readonly ThreadEntry[],
  watermarkSeq: number | undefined,
  fallbackCount = 0,
): number {
  const safeFallback = Number.isFinite(fallbackCount) ? Math.max(0, Math.floor(fallbackCount)) : 0;
  if (typeof watermarkSeq !== 'number' || !Number.isFinite(watermarkSeq) || watermarkSeq < 0) {
    return safeFallback;
  }
  let inWindow = 0;
  for (const entry of entries) {
    if (isValidEntrySeq(entry.seq) && entry.seq > watermarkSeq && countsAsUnread(entry)) {
      inWindow += 1;
    }
  }
  return Math.max(inWindow, safeFallback);
}

/** 用户是否已进入挂机闲置态（注入 `now`，单测不依赖真实时钟）。 */
export function isUserIdle(
  lastInteractionAt: number,
  now: number,
  idleTimeoutMs = USER_IDLE_TIMEOUT_MS,
): boolean {
  if (!Number.isFinite(lastInteractionAt) || !Number.isFinite(now)) return false;
  return now - lastInteractionAt >= idleTimeoutMs;
}

/**
 * 当前是否仍处于后台唤醒后的补拉保护窗内：
 * - 在 `grace.until` 到期前恒为 `true`；
 * - 若服务端已知存在更新未读消息而本地正文补拉尚未追上（`transcriptLagging === true`），即使超时也继续保持保护窗，
 *   直到正文补拉完成或用户主动交互确认（#467）。
 */
export function isResumeGraceActive(
  grace: ResumeGraceWindow | null,
  now: number,
  options?: { transcriptLagging?: boolean },
): boolean {
  if (!grace) return false;
  if (options?.transcriptLagging) return true;
  return Number.isFinite(now) && now < grace.until;
}

/**
 * 是否允许自动推进当前活跃 Bot 的共享已读水线：
 * 必须同时满足「页面可见 + 窗口聚焦 + 非挂机闲置 + 视口在底 + 初始定位完成 + 不在唤醒补拉保护窗内 + 正文未落后于服务端未读」。
 */
export function canAutoMarkRead(
  params: AttentionSnapshot & {
    atBottom: boolean;
    initialized: boolean;
    resumeGraceActive?: boolean;
    transcriptLagging?: boolean;
  },
): boolean {
  if (!params.initialized || !params.atBottom || params.resumeGraceActive || params.transcriptLagging) return false;
  if (!params.visible || !params.focused) return false;
  if (isUserIdle(params.lastInteractionAt, params.now, params.idleTimeoutMs)) return false;
  return true;
}

/**
 * 是否应该冻结自动贴底：
 * - 页面在后台（`!visible`）：绝对冻结；
 * - 挂机闲置（超过 `idleTimeoutMs` 未交互）：冻结贴底，防止人走开期间长回复滚到末尾找不到开头；
 * - 桌面左右分屏（`visible && !focused && !idle`）：不冻结贴底，保证盯着流式输出时不会卡住。
 */
export function shouldFreezeAutoScroll(params: {
  visible: boolean;
  lastInteractionAt: number;
  now: number;
  idleTimeoutMs?: number;
}): boolean {
  if (!params.visible) return true;
  return isUserIdle(params.lastInteractionAt, params.now, params.idleTimeoutMs);
}

/**
 * 计算退后台或进入挂机态时的未读锚点基线：
 * 若此前已关闭自动已读（如桌面分屏失焦期间新到了尚未确认的消息），必须保留 `currentMark`，
 * 绝不能用 `max(prevMaxUnreadSeq, currentMark)` 把未确认的消息提前算成已读。
 */
export function resolveAwayAnchorSeq(params: {
  currentMark: number | undefined;
  prevMaxUnreadSeq: number;
  autoReadAllowed: boolean;
}): number {
  const { currentMark, prevMaxUnreadSeq, autoReadAllowed } = params;
  const hasMark = typeof currentMark === 'number' && Number.isFinite(currentMark) && currentMark >= 0;
  if (!autoReadAllowed && hasMark) {
    return currentMark;
  }
  return Math.max(prevMaxUnreadSeq, hasMark ? currentMark : 0);
}

/**
 * 切 Bot 首帧判断：子组件 effect 早于父组件 `loadConversation` 执行，
 * 当 `botChanged` 且 `conversationId` 与 `entries` 仍停留在上一个 Bot（含空/报错 Bot 的 `null`）时，
 * 必须判定为过期首帧并等待切载启动，避免用上一个 Bot 的数据误标目标 Bot 已读。
 */
export function isStaleBotSwitchFrame(params: {
  botChanged: boolean;
  botId: string | null;
  transcriptLoading: boolean;
  conversationId: string | null;
  prevConversationId: string | null | undefined;
  entriesChanged: boolean;
}): boolean {
  const { botChanged, botId, transcriptLoading, conversationId, prevConversationId, entriesChanged } = params;
  if (!botChanged || !botId || transcriptLoading) return false;
  return conversationId === prevConversationId && !entriesChanged;
}

/**
 * 另一台设备通过 SSE `read` 推进水线时，同步清理或前移本端残留的未读分割线：
 * - 若本端自己刚确认已读（`activeReadMark <= lastSelfConfirmedMark`），保留分割线避免页面跳动；
 * - 若是远端设备把未读全部看完（`activeReadMark > lastSelfConfirmedMark && activeReadMark >= maxSeq`），清空过期红线；
 * - 若远端设备读了部分（`activeReadMark > unreadAnchorSeq && activeReadMark < maxSeq`），前移锚点。
 */
export function resolveRemoteReadDividerAnchor(params: {
  currentAnchorSeq: number | null;
  activeReadMark: number | undefined;
  lastSelfConfirmedMark: number;
  maxUnreadSeq: number;
}): number | null {
  const { currentAnchorSeq, activeReadMark, lastSelfConfirmedMark, maxUnreadSeq } = params;
  if (currentAnchorSeq === null) return null;
  if (typeof activeReadMark !== 'number' || !Number.isFinite(activeReadMark)) return currentAnchorSeq;
  if (activeReadMark <= lastSelfConfirmedMark) return currentAnchorSeq;
  if (activeReadMark >= maxUnreadSeq) return null;
  if (activeReadMark > currentAnchorSeq) return activeReadMark;
  return currentAnchorSeq;
}

/** 条目本身是否真的会在 `ChatEntryRow` 中渲染出可见内容（防落在空壳行上）。 */
function isRenderableUnreadEntry(entry: ThreadEntry): boolean {
  if (!countsAsUnread(entry)) return false;
  if (entry.role === 'secret-request') return Boolean(entry.secretRequest);
  if (entry.role === 'ext-card') return Boolean(entry.extCard);
  if (entry.role === 'bot-file') return Boolean(entry.text.trim() || entry.attachments?.length);
  // 半截 entry（旧数据 / 投影缺字段）画不出卡片，就不该占一个未读锚点。
  if (entry.role === 'workspace-card') return Boolean(entry.workspace);
  return true;
}

function isTransparentTurnBridgeRow(row: UnreadAnchorRowLike): boolean {
  if (row.processGroup || row.workCard || row.reportStack) return false;
  if (row.entry.role === 'tool' && !row.entry.isDispatch) return true;
  if (row.entry.role === 'divider' && row.entry.kind !== 'app.compaction') return true;
  if (
    row.entry.role === 'assistant' &&
    !row.entry.text.trim() &&
    !row.entry.error &&
    !row.entry.attachments?.length
  ) {
    return true;
  }
  return false;
}

/**
 * 若命中的未读正文行属于「无头续行」（`hideBubbleHeader === true`，即紧跟在思考/工具过程组后面），
 * 向前寻找同轮可见的 `showTurnHeader` 头部行，把分割线挂到整轮 Bot 回复最上方，避免拦腰截断头像与正文。
 */
function resolveTurnHeaderRowKey(
  rows: readonly UnreadAnchorRowLike[],
  matchedIdx: number,
  anchorSeq: number,
  trailingProcessIdx: number | null,
): string {
  const matched = rows[matchedIdx];
  if (!matched.hideBubbleHeader) return matched.rowKey;

  let chosenRowKey = matched.rowKey;
  for (let j = matchedIdx - 1; j >= 0; j -= 1) {
    const prev = rows[j];
    if (prev.hidden || j === trailingProcessIdx || isTransparentTurnBridgeRow(prev)) continue;
    const prevSeqValid = isValidEntrySeq(prev.entry.seq) && prev.entry.seq > anchorSeq;
    const isSameTurnPart = Boolean(prev.showTurnHeader || prev.processGroup || prev.hideBubbleHeader);
    if (!prevSeqValid || !isSameTurnPart) break;
    chosenRowKey = prev.rowKey;
    if (prev.showTurnHeader) break;
  }
  return chosenRowKey;
}

/**
 * 在渲染行模型中找出第一条承载「`seq > anchorSeq` 的有效未读回复」的可见行。
 *
 * 兼容工作卡（`workCard`）、定时汇报叠（`reportStack`）与过程组回合（`processGroup`）：
 * - 若一条未读正文紧跟同轮过程组（`hideBubbleHeader`），分割线对齐到该轮 `showTurnHeader` 正上方；
 * - 若一个更早发出的旧 `workCard`（锚点 `seq <= anchorSeq`）在后来收到了回执，不会把分割线倒挂到几十条已读消息之前——
 *   优先命中更早/真实的未读新行，仅在不存在新未读行时才兜底指向该旧工作卡。
 */
export function findUnreadDividerTarget(params: {
  rows: readonly UnreadAnchorRowLike[];
  entries: readonly ThreadEntry[];
  anchorSeq: number | null;
  truncated?: boolean;
  trailingProcessIdx?: number | null;
}): UnreadDividerTarget | null {
  const { rows, entries, anchorSeq, truncated = false, trailingProcessIdx = null } = params;
  if (anchorSeq === null || typeof anchorSeq !== 'number' || !Number.isFinite(anchorSeq) || anchorSeq < 0) {
    return null;
  }

  let entryById: Map<string, ThreadEntry> | null = null;
  const resolveEntryById = (id: string): ThreadEntry | undefined => {
    if (!entryById) {
      entryById = new Map<string, ThreadEntry>();
      for (const item of entries) {
        if (item.id) entryById.set(item.id, item);
      }
    }
    return entryById.get(id);
  };

  let earliestValidSeq = Number.POSITIVE_INFINITY;
  for (const item of entries) {
    if (isValidEntrySeq(item.seq) && item.seq < earliestValidSeq) {
      earliestValidSeq = item.seq;
    }
  }
  const truncatedBeforeWindow =
    Boolean(truncated) && Number.isFinite(earliestValidSeq) && earliestValidSeq > anchorSeq;

  let bestNewRow: UnreadDividerTarget | null = null;
  let bestOldWorkCardFallback: UnreadDividerTarget | null = null;

  const consider = (
    bucket: 'new' | 'oldWorkCard',
    candidate: UnreadDividerTarget,
  ): void => {
    if (bucket === 'new') {
      if (!bestNewRow || candidate.firstUnreadSeq < bestNewRow.firstUnreadSeq) {
        bestNewRow = candidate;
      }
    } else if (!bestOldWorkCardFallback || candidate.firstUnreadSeq < bestOldWorkCardFallback.firstUnreadSeq) {
      bestOldWorkCardFallback = candidate;
    }
  };

  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx];

    if (row.workCard) {
      let minUnreadSeq = Number.POSITIVE_INFINITY;
      if (isValidEntrySeq(row.entry.seq) && row.entry.seq > anchorSeq && countsAsUnread(row.entry)) {
        minUnreadSeq = Math.min(minUnreadSeq, row.entry.seq);
      }
      for (const stage of row.workCard.stages) {
        const underlying = resolveEntryById(stage.entryId);
        if (underlying && isValidEntrySeq(underlying.seq) && underlying.seq > anchorSeq && countsAsUnread(underlying)) {
          minUnreadSeq = Math.min(minUnreadSeq, underlying.seq);
        }
      }
      if (Number.isFinite(minUnreadSeq)) {
        const anchorIsNew = isValidEntrySeq(row.entry.seq) && row.entry.seq > anchorSeq;
        consider(anchorIsNew ? 'new' : 'oldWorkCard', {
          rowKey: row.rowKey,
          firstUnreadSeq: minUnreadSeq,
          truncatedBeforeWindow,
        });
      }
      continue;
    }

    if (row.hidden || idx === trailingProcessIdx) continue;

    if (row.reportStack) {
      let minUnreadSeq = Number.POSITIVE_INFINITY;
      const stacked = [...row.reportStack.older, row.reportStack.head];
      for (const item of stacked) {
        if (isValidEntrySeq(item.seq) && item.seq > anchorSeq && countsAsUnread(item)) {
          minUnreadSeq = Math.min(minUnreadSeq, item.seq);
        }
      }
      if (Number.isFinite(minUnreadSeq)) {
        consider('new', {
          rowKey: row.rowKey,
          firstUnreadSeq: minUnreadSeq,
          truncatedBeforeWindow,
        });
      }
      continue;
    }

    if (isValidEntrySeq(row.entry.seq) && row.entry.seq > anchorSeq && isRenderableUnreadEntry(row.entry)) {
      consider('new', {
        rowKey: resolveTurnHeaderRowKey(rows, idx, anchorSeq, trailingProcessIdx),
        firstUnreadSeq: row.entry.seq,
        truncatedBeforeWindow,
      });
    }
  }

  return bestNewRow ?? bestOldWorkCardFallback;
}

/**
 * 根据未读分割线在滚动容器中的位置，决定是停在分割线顶部（超一屏）还是直接贴底（一屏看完）。
 */
export function computeUnreadScrollPlan(params: {
  dividerOffsetTop: number;
  scrollHeight: number;
  clientHeight: number;
  followThreshold: number;
  topPadding?: number;
}): UnreadScrollPlan {
  const {
    dividerOffsetTop,
    scrollHeight,
    clientHeight,
    followThreshold,
    topPadding = UNREAD_DIVIDER_TOP_PADDING,
  } = params;
  const desiredTop = Math.max(0, Math.round(dividerOffsetTop - topPadding));
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  if (maxScrollTop - desiredTop <= followThreshold) {
    return { mode: 'bottom', targetTop: scrollHeight };
  }
  return { mode: 'anchor', targetTop: desiredTop };
}

/** 底部悬浮胶囊文案。 */
export function formatScrollBottomLabel(unreadCount: number, liveRunning: boolean): string {
  if (unreadCount > 0) {
    return t('chat.area.unreadBanner', { count: unreadCount > 99 ? '99+' : unreadCount });
  }
  if (liveRunning) {
    return t('chat.area.newReplyStreaming');
  }
  return t('chat.area.scrollBottom');
}
