import type {
  FollowUpView,
  LiveStateView,
  ModelRef,
  QueuedSubmission,
  ThinkingLevel,
  ThreadEntry,
} from '../../../../types';
import { mergeEntries } from '../../../../lib/entryOrder';

export const EARLIER_PAGE_SIZE = 200;

export interface ThreadDetailResponse {
  entries?: ThreadEntry[];
  live?: Partial<LiveStateView> & {
    queue?: QueuedSubmission[];
    followUps?: FollowUpView[];
    model?: ModelRef;
    thinkingLevel?: ThinkingLevel;
    contextTokens?: number;
    contextWindow?: number;
  };
  /** 这条执行收到的首条指令，与窗口大小无关（`?taskId=` 才有）；Spec 卡用它，不靠在窗口里找。 */
  specEntry?: ThreadEntry | null;
  /** 比 `entries` 最老一条更早一页的游标；`null` = 窗口已经到这条执行的第一条记录。 */
  entriesCursor?: string | null;
  /**
   * 当前话题的**稳定标识**：这条话题起点那条 `pi.reset` 的 seq，`0` = 会话没有重置过，缺失/`null` = 未知。
   * 与可见窗口无关 —— 话题超过一屏之后分隔线就滑出窗口，它是唯一还能认出「换了话题」的依据（#485）。
   */
  topicSeq?: number | null;
}

export interface EntriesPageResponse {
  entries?: ThreadEntry[];
  nextCursor?: string | null;
  /** 这一页属于哪个话题，契约同 `ThreadDetailResponse.topicSeq`。 */
  topicSeq?: number | null;
}

function maxTopicResetSeq(entries: readonly ThreadEntry[]): number | null {
  let max: number | null = null;
  for (const entry of entries) {
    if (entry.kind === 'pi.reset' && typeof entry.seq === 'number' && Number.isFinite(entry.seq)) {
      if (max === null || entry.seq > max) max = entry.seq;
    }
  }
  return max;
}

function minEntrySeq(entries: readonly ThreadEntry[]): number | null {
  let min: number | null = null;
  for (const entry of entries) {
    if (typeof entry.seq === 'number' && Number.isFinite(entry.seq)) {
      if (min === null || entry.seq < min) min = entry.seq;
    }
  }
  return min;
}

export function maxEntrySeq(entries: readonly ThreadEntry[]): number | null {
  let max: number | null = null;
  for (const entry of entries) {
    if (typeof entry.seq === 'number' && Number.isFinite(entry.seq)) {
      if (max === null || entry.seq > max) max = entry.seq;
    }
  }
  return max;
}

/**
 * `topicSeq` 归一化：只有非负整数算「已知的话题标识」。`null` / 缺失 / 脏值一律当未知 —— 这时退回 #472 的
 * 启发式（宁可合并，也不能因为一个坏字段把整条执行的轨迹抹掉）。
 */
export function normalizeTopicSeq(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * 首屏 / 轮询拿到的窗口怎么落到本地 entries：**同一话题内并集**，一旦跨过话题边界则清掉旧话题。
 *
 * - 同一话题内：弹窗会翻更早的步骤，轮询每 POLL_INTERVAL_MS 一次都拿「最新一页」回来，一旦整表替换，已翻到的前几步会消失；
 * - 换了话题（#472 / #485）：**优先按服务端给的稳定标识** `topicSeq` 裁 —— `seq < topicSeq` 的条目都属于上一个话题，
 *   分隔线在不在窗口里都一样；标识未知时才退回「窗口里有没有更新的 `pi.reset`」这条启发式（#472 的旧路径）。
 */
export function applyExecutionWindow(
  loaded: ThreadEntry[],
  incoming: ThreadEntry[],
  topicSeq?: number | null,
): ThreadEntry[] {
  const known = normalizeTopicSeq(topicSeq);
  if (known !== null && known > 0) {
    return mergeEntries(
      loaded.filter((entry) => entry.seq >= known),
      incoming.filter((entry) => entry.seq >= known),
    );
  }
  const loadedReset = maxTopicResetSeq(loaded);
  const incomingReset = maxTopicResetSeq(incoming);
  const topicStartSeq =
    loadedReset !== null && incomingReset !== null
      ? Math.max(loadedReset, incomingReset)
      : (incomingReset ?? loadedReset);
  if (topicStartSeq !== null) {
    return mergeEntries(
      loaded.filter((entry) => entry.seq >= topicStartSeq),
      incoming.filter((entry) => entry.seq >= topicStartSeq),
    );
  }
  return mergeEntries(loaded, incoming);
}

/**
 * 「加载更早」一页落地：同一话题内并集 + 服务端给的新游标（`null` = 已经翻到这条执行的第一条记录）。
 *
 * 服务端在这一页上带了 `topicSeq`（这一页属于哪个话题）：与本地不一致就说明请求是发在旧话题上的，**整份丢掉**
 * —— 条目与游标都不动，等下一次轮询把当前话题带回来（#485）。`/entries?taskId=` 会拒绝越过话题起点的游标，但那
 * 只能收口游标：已经把旧条目合进界面的画面，只能靠这一层挡在合并之前（#472 复审指出的边界）。
 *
 * 标识未知时，退回 #472 的两条启发式：出现更新的 `pi.reset` 起点就丢弃这一页并收口游标。
 */
export function applyEarlierPage(
  state: { entries: ThreadEntry[]; olderCursor: string | null; topicSeq?: number | null },
  page: { entries?: ThreadEntry[]; nextCursor?: string | null; topicSeq?: number | null },
): { entries: ThreadEntry[]; olderCursor: string | null; topicSeq: number | null } {
  const localTopic = normalizeTopicSeq(state.topicSeq);
  const pageTopic = normalizeTopicSeq(page.topicSeq);
  if (localTopic !== null && pageTopic !== null && pageTopic !== localTopic) {
    return { entries: state.entries, olderCursor: state.olderCursor, topicSeq: localTopic };
  }
  const incoming = page.entries ?? [];
  const loadedReset = maxTopicResetSeq(state.entries);
  if (loadedReset !== null && incoming.length > 0 && incoming.every((entry) => entry.seq < loadedReset)) {
    return { entries: state.entries, olderCursor: null, topicSeq: localTopic ?? pageTopic };
  }
  const topicSeq = localTopic ?? pageTopic;
  const entries = applyExecutionWindow(state.entries, incoming, topicSeq);
  const atTopicStart = maxTopicResetSeq(entries) !== null;
  return {
    entries,
    olderCursor: atTopicStart ? null : (page.nextCursor ?? null),
    topicSeq,
  };
}

/**
 * 轮询拿到的最新窗口 + 游标 + Spec 统一落地。判据按可靠性排序：
 *
 * 1. 这轮响应是**发给旧话题**的（`requestedTopicSeq` 与当前话题标识不一致 → 发出去之后话题变过）：整份丢弃，
 *    一个字段都不写 —— 否则迟到的旧响应会把当前窗口或 Spec 改回旧状态（#485）；
 * 2. 响应里的 `topicSeq` 与本地不一致：确实换了话题 —— 轨迹整份换成新话题的窗口，游标与 Spec 一起换掉，不合并；
 * 3. 同一话题（或标识未知）：保留已加载的更早分页，仅在尚未翻过更早页时跟随最新 `entriesCursor`；标识未知时
 *    退回 #472 的启发式（出现更新的 `pi.reset`、服务端声明已到话题起点但旧轨迹更早、既有 `specEntry` 失效）。
 */
export function applyExecutionPoll(
  state: {
    entries: ThreadEntry[];
    olderCursor: string | null;
    specEntry?: ThreadEntry | null;
    topicSeq?: number | null;
  },
  poll: {
    entries?: ThreadEntry[];
    entriesCursor?: string | null;
    specEntry?: ThreadEntry | null;
    topicSeq?: number | null;
  },
  options?: { requestedTopicSeq?: number | null },
): {
  entries: ThreadEntry[];
  olderCursor: string | null;
  specEntry: ThreadEntry | null;
  topicSeq: number | null;
} {
  const localTopic = normalizeTopicSeq(state.topicSeq);
  const unchanged = {
    entries: state.entries,
    olderCursor: state.olderCursor,
    specEntry: state.specEntry ?? null,
    topicSeq: localTopic,
  };
  if (options && 'requestedTopicSeq' in options && normalizeTopicSeq(options.requestedTopicSeq) !== localTopic) {
    return unchanged;
  }
  const incoming = poll.entries ?? [];
  const nextSpec = 'specEntry' in poll ? (poll.specEntry ?? null) : (state.specEntry ?? null);
  const incomingTopic = normalizeTopicSeq(poll.topicSeq);
  if (localTopic !== null && incomingTopic !== null && incomingTopic !== localTopic) {
    const entries = applyExecutionWindow([], incoming, incomingTopic);
    const atTopicStart = maxTopicResetSeq(entries) !== null;
    return {
      entries,
      olderCursor: atTopicStart ? null : (poll.entriesCursor ?? null),
      specEntry: nextSpec,
      topicSeq: incomingTopic,
    };
  }
  const topicSeq = localTopic ?? incomingTopic;
  const loadedReset = maxTopicResetSeq(state.entries);
  const incomingReset = maxTopicResetSeq(incoming);
  const loadedMin = minEntrySeq(state.entries);
  const loadedMax = maxEntrySeq(state.entries);
  const incomingMin = minEntrySeq(incoming);

  const resetMoved =
    incomingReset !== null &&
    (loadedReset === null ? loadedMin !== null && loadedMin < incomingReset : incomingReset > loadedReset);
  const windowStartsAfterLoaded =
    'entriesCursor' in poll &&
    (poll.entriesCursor === null || poll.entriesCursor === undefined) &&
    incomingMin !== null &&
    loadedMax !== null &&
    incomingMin > loadedMax;
  const specChanged =
    state.specEntry != null && 'specEntry' in poll && (nextSpec === null || nextSpec.id !== state.specEntry.id);

  if (resetMoved || windowStartsAfterLoaded || specChanged) {
    const entries = applyExecutionWindow([], incoming, topicSeq);
    const atTopicStart = maxTopicResetSeq(entries) !== null;
    return {
      entries,
      olderCursor: atTopicStart ? null : (poll.entriesCursor ?? null),
      specEntry: nextSpec,
      topicSeq,
    };
  }

  const entries = poll.entries ? applyExecutionWindow(state.entries, incoming, topicSeq) : state.entries;
  const atTopicStart = maxTopicResetSeq(entries) !== null;
  const nextMin = minEntrySeq(entries);
  const hasOlderLoaded = nextMin !== null && incomingMin !== null && nextMin < incomingMin;
  let olderCursor = state.olderCursor;
  if (atTopicStart) {
    olderCursor = null;
  } else if (!hasOlderLoaded && 'entriesCursor' in poll) {
    olderCursor = poll.entriesCursor ?? null;
  }
  return {
    entries,
    olderCursor,
    specEntry: nextSpec,
    topicSeq,
  };
}

/** 弹窗刚打开且首次条目落盘后，只自动跳一次到底部；后续轮询或重绘不打断用户回看上文。 */
export function shouldScrollHandoffToBottom(input: {
  open: boolean;
  targetKey: string | null;
  entriesReady: boolean;
  alreadyScrolledKey: string | null;
}): boolean {
  return Boolean(input.open && input.targetKey && input.entriesReady && input.alreadyScrolledKey !== input.targetKey);
}
