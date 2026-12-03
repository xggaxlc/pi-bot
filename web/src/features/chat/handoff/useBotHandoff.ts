import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  BoardTask,
  FollowUpEventPayload,
  FollowUpView,
  LiveStateView,
  ModelRef,
  QueuedSubmission,
  SubagentRun,
  ThinkingLevel,
  ThreadEntry,
} from '../../../types';
import { api, cancelThreadFollowUp } from '../../../lib/api';
import { mergeEntries } from '../../../lib/entryOrder';
import { resolveExecutionTarget } from '../../../lib/taskExecutionView';
import {
  HandoffTask,
  isSubagentId,
  POLL_INTERVAL_MS,
  resolveWorkRuntimeMeta,
  subagentAsTask,
  TERMINAL_STATUSES,
} from './handoffDescribe';

/** 一页「更早的步骤」拉多少条（与服务端 `/entries` 的上限 HISTORY_PAGE_MAX 一致）。 */
export const EARLIER_PAGE_SIZE = 200;

interface ThreadDetailResponse {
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

interface EntriesPageResponse {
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

function maxEntrySeq(entries: readonly ThreadEntry[]): number | null {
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
function normalizeTopicSeq(value: number | null | undefined): number | null {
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

/** 管理任务执行控制台的条目拉取、实时队列操作、首次到底部滚动与中止。 */
export function useBotHandoff(open: boolean, task: HandoffTask | null) {
  const [entries, setEntries] = useState<ThreadEntry[]>([]);
  /** Spec 卡的内容来源：后端单独查的首条指令，与 `entries` 窗口无关。 */
  const [specEntry, setSpecEntry] = useState<ThreadEntry | null>(null);
  /** 比已加载的最老一条更早一页的游标；`null` = 已翻到这条执行的第一条记录。 */
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [queue, setQueue] = useState<QueuedSubmission[]>([]);
  const [followUps, setFollowUps] = useState<FollowUpView[]>([]);
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  /** 当前话题的稳定标识（见 `applyExecutionPoll`）；`null` = 还没读到（首屏未回来或服务端没给）。 */
  const [topicSeq, setTopicSeq] = useState<number | null>(null);
  const [liveTask, setLiveTask] = useState<HandoffTask | null>(null);
  const [detailFetch, setDetailFetch] = useState<{ key: string | null; loading: boolean; error: boolean }>({
    key: null,
    loading: false,
    error: false,
  });
  const [detailRetry, setDetailRetry] = useState<{ taskId: string | undefined; nonce: number }>({
    taskId: undefined,
    nonce: 0,
  });
  const [liveState, setLiveState] = useState<LiveStateView | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [sessionRuntime, setSessionRuntime] = useState<{
    model?: ModelRef;
    thinkingLevel?: ThinkingLevel;
    contextTokens?: number;
    contextWindow?: number;
  } | null>(null);

  const [instructionText, setInstructionText] = useState('');
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const initialScrolledKeyRef = useRef<string | null>(null);
  const stickToBottomRef = useRef<boolean>(true);
  const fetchedDetailKeysRef = useRef<Set<string>>(new Set());
  const entriesRef = useRef<ThreadEntry[]>(entries);
  entriesRef.current = entries;
  const olderCursorRef = useRef<string | null>(olderCursor);
  olderCursorRef.current = olderCursor;
  const specEntryRef = useRef<ThreadEntry | null>(specEntry);
  specEntryRef.current = specEntry;
  const topicSeqRef = useRef<number | null>(topicSeq);
  topicSeqRef.current = topicSeq;
  const liveRunningRef = useRef<boolean>(false);
  liveRunningRef.current = Boolean(liveState?.running);

  const current = liveTask && liveTask.id === task?.id ? liveTask : task;
  // 会话目标：任务专用会话优先，否则执行方 dm。私有分身的会话写在 taskConversationId 上。`task.spec` 不读。
  const target = resolveExecutionTarget(current);
  const subagent = isSubagentId(current?.id);
  const executionConvId = target.conversationId;
  const isActive = current?.status === 'running' || current?.status === 'queued';
  // 私有分身在 queued 阶段主 spec 尚未提交，只允许在 running 且独立会话已就绪后追加，避免插话抢跑在主 spec 之前。
  const canAppend = subagent ? current?.status === 'running' && target.source === 'task-session' : isActive;
  const targetKey = task ? `${task.id}:${executionConvId ?? ''}` : null;
  // 只有独立任务/分身会话才展示并允许操作队列；回退到执行方 DM 或父会话的条目绝不挂在工单窗里。
  const canReadTaskQueue = target.source === 'task-session';
  const activeTargetRef = useRef<string | null>(open ? targetKey : null);
  activeTargetRef.current = open ? targetKey : null;
  const activeOpenTaskRef = useRef<string | null>(open && task ? task.id : null);
  activeOpenTaskRef.current = open && task ? task.id : null;

  // 打开或关闭时重置状态
  useEffect(() => {
    if (!open) {
      setLoadedKey(null);
      setLiveState(null);
      setSseConnected(false);
      setSessionRuntime(null);
      setSending(false);
      setCancelling(false);
      initialScrolledKeyRef.current = null;
      return;
    }
    setEntries([]);
    setSpecEntry(null);
    setOlderCursor(null);
    setTopicSeq(null);
    topicSeqRef.current = null;
    setLoadingEarlier(false);
    setQueue([]);
    setFollowUps([]);
    setQueueExpanded(false);
    setLiveTask(null);
    setLiveState(null);
    setSseConnected(false);
    fetchedDetailKeysRef.current.clear();
    setDetailFetch({ key: null, loading: false, error: false });
    setDetailRetry({ taskId: undefined, nonce: 0 });
    setSessionRuntime(null);
    setInstructionText('');
    setSending(false);
    setCancelling(false);
    setActionError(null);
    setLoading(false);
    setLoadedKey(null);
    initialScrolledKeyRef.current = null;
  }, [open, task?.id]);

  // 拉取条目与实时队列
  const fetchEntries = useCallback(async (convId: string, taskId: string, allowQueue: boolean) => {
    const requestKey = `${taskId}:${convId}`;
    // 这次请求是**发给哪个话题**的：回来时本地话题已经变了，就说明它过期了，整份丢掉（#485）。
    const requestedTopicSeq = topicSeqRef.current;
    try {
      const res = await api<ThreadDetailResponse>(
        `/api/threads/${encodeURIComponent(convId)}?taskId=${encodeURIComponent(taskId)}`,
      );
      if (activeTargetRef.current !== requestKey) return;
      if (res) {
        const next = applyExecutionPoll(
          {
            entries: entriesRef.current,
            olderCursor: olderCursorRef.current,
            specEntry: specEntryRef.current,
            topicSeq: topicSeqRef.current,
          },
          res,
          { requestedTopicSeq },
        );
        entriesRef.current = next.entries;
        olderCursorRef.current = next.olderCursor;
        specEntryRef.current = next.specEntry;
        topicSeqRef.current = next.topicSeq;
        setEntries(next.entries);
        setOlderCursor(next.olderCursor);
        setTopicSeq(next.topicSeq);
        // 与首屏（下面的 `?? null`）同口径：服务端说没有就是没有，不能只在有值时才写 —— 会话重置或切 target 后
        // 旧任务的指令会残留在 Spec 卡上。`applyExecutionPoll` 已经把「本次有没有 specEntry」算进去了（拿不准时
        // 保持本地值），这里只落它算出来的那一个，不再用 `res.specEntry` 重算一遍。
        if ('specEntry' in res) setSpecEntry(next.specEntry ?? null);
      }
      if (
        allowQueue &&
        res?.live &&
        (res.live.model ||
          res.live.thinkingLevel ||
          typeof res.live.contextTokens === 'number' ||
          typeof res.live.contextWindow === 'number')
      ) {
        setSessionRuntime((prev) => ({
          model: res.live?.model ?? prev?.model,
          thinkingLevel: res.live?.thinkingLevel ?? prev?.thinkingLevel,
          contextTokens:
            typeof res.live?.contextTokens === 'number' && Number.isFinite(res.live.contextTokens)
              ? res.live.contextTokens
              : prev?.contextTokens,
          contextWindow:
            typeof res.live?.contextWindow === 'number' && Number.isFinite(res.live.contextWindow)
              ? res.live.contextWindow
              : prev?.contextWindow,
        }));
      }
      if (allowQueue && res?.live) {
        setLiveState((prev) => ({
          conversationId: convId,
          running: Boolean(res.live?.running),
          partial: res.live?.partial ?? '',
          tools: res.live?.tools ?? [],
          ...res.live,
          followUps: res.live?.followUps ?? prev?.followUps,
        }));
        setQueue(res.live.queue ?? []);
        setFollowUps(res.live.followUps ?? []);
      } else if (!allowQueue) {
        setLiveState(null);
        setQueue([]);
        setFollowUps([]);
      }
    } catch {
      // 容错忽略
    }
  }, []);

  const refreshTaskSnapshot = useCallback(async (taskId: string) => {
    try {
      const updated = isSubagentId(taskId)
        ? subagentAsTask(await api<SubagentRun>(`/api/subagents/${encodeURIComponent(taskId)}`))
        : await api<BoardTask>(`/api/tasks/${encodeURIComponent(taskId)}`);
      if (activeOpenTaskRef.current !== taskId) return;
      setLiveTask(updated);
      const resolved = resolveExecutionTarget(updated);
      if (resolved.conversationId) {
        void fetchEntries(resolved.conversationId, taskId, resolved.source === 'task-session');
      }
    } catch {
      // 容错忽略
    }
  }, [fetchEntries]);

  // 初始加载执行流数据与实时队列
  useEffect(() => {
    if (!open || !task || !executionConvId) {
      setEntries([]);
      setQueue([]);
      setFollowUps([]);
      return;
    }
    let cancelled = false;
    const key = `${task.id}:${executionConvId}`;
    setLoading(true);
    api<ThreadDetailResponse>(
      `/api/threads/${encodeURIComponent(executionConvId)}?taskId=${encodeURIComponent(task.id)}`,
    )
      .then((res) => {
        if (cancelled || activeTargetRef.current !== key) return;
        const initialTopic = normalizeTopicSeq(res?.topicSeq);
        // 首屏也可能是过期的：轮询已经先一步认出新话题时，再用旧话题的首屏覆盖回去，等于把刚丢掉的旧轨迹装回来。
        if (topicSeqRef.current !== null && initialTopic !== null && initialTopic !== topicSeqRef.current) return;
        const initialEntries = res?.entries ?? [];
        const initialSpec = res?.specEntry ?? null;
        const initialCursor = res?.entriesCursor ?? null;
        entriesRef.current = initialEntries;
        specEntryRef.current = initialSpec;
        olderCursorRef.current = initialCursor;
        topicSeqRef.current = initialTopic ?? topicSeqRef.current;
        setEntries(initialEntries);
        setSpecEntry(res?.specEntry ?? null);
        setOlderCursor(initialCursor);
        setTopicSeq(topicSeqRef.current);
        if (canReadTaskQueue && res?.live) {
          setLiveState({
            conversationId: executionConvId,
            running: Boolean(res.live.running),
            partial: res.live.partial ?? '',
            tools: res.live.tools ?? [],
            ...res.live,
          });
          setQueue(res.live.queue ?? []);
          setFollowUps(res.live.followUps ?? []);
        } else {
          setLiveState(null);
          setQueue([]);
          setFollowUps([]);
        }
        if (
          canReadTaskQueue &&
          res?.live &&
          (res.live.model ||
            res.live.thinkingLevel ||
            typeof res.live.contextTokens === 'number' ||
            typeof res.live.contextWindow === 'number')
        ) {
          setSessionRuntime((prev) => ({
            model: res.live?.model ?? prev?.model,
            thinkingLevel: res.live?.thinkingLevel ?? prev?.thinkingLevel,
            contextTokens:
              typeof res.live?.contextTokens === 'number' && Number.isFinite(res.live.contextTokens)
                ? res.live.contextTokens
                : prev?.contextTokens,
            contextWindow:
              typeof res.live?.contextWindow === 'number' && Number.isFinite(res.live.contextWindow)
                ? res.live.contextWindow
                : prev?.contextWindow,
          }));
        }
      })
      .catch(() => {
        if (cancelled || activeTargetRef.current !== key) return;
        entriesRef.current = [];
        setEntries([]);
        setQueue([]);
        setFollowUps([]);
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
          setLoadedKey(key);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, task?.id, executionConvId, canReadTaskQueue, subagent]);

  // 终态分身/任务从精简列表或时间线卡片打开时，若缺少完整执行结论 `result` 或运行时元数据，向单条详情接口补查一次完整快照。
  const currentId = current?.id;
  const currentStatus = current?.status;
  const isSyntheticHandoff = currentId === 'handoff';
  const currentHasResult = Boolean(current?.result?.trim());
  const currentResultChars = current?.resultChars ?? 0;
  const needsDeferredResult = Boolean(
    current && !isSyntheticHandoff && !currentHasResult && Number.isFinite(currentResultChars) && currentResultChars > 0,
  );
  const needsRuntimeMeta = Boolean(
    current && !isSyntheticHandoff && !(current.model && current.contextTokens !== undefined),
  );
  const effectiveRetryNonce = detailRetry.taskId === currentId ? detailRetry.nonce : 0;
  const detailKey = currentId && currentStatus ? `${currentId}:${currentStatus}:${effectiveRetryNonce}` : null;

  useEffect(() => {
    if (!open || !currentId || !currentStatus || !detailKey || !TERMINAL_STATUSES.includes(currentStatus)) return;
    if (!needsDeferredResult && !needsRuntimeMeta) return;
    if (fetchedDetailKeysRef.current.has(detailKey)) return;
    fetchedDetailKeysRef.current.add(detailKey);
    let cancelled = false;
    if (needsDeferredResult) {
      setDetailFetch({ key: detailKey, loading: true, error: false });
    }
    const req = isSubagentId(currentId)
      ? api<SubagentRun>(`/api/subagents/${encodeURIComponent(currentId)}`).then(subagentAsTask)
      : api<BoardTask>(`/api/tasks/${encodeURIComponent(currentId)}`);
    void req
      .then((updated) => {
        if (cancelled) return;
        if (TERMINAL_STATUSES.includes(updated.status)) {
          fetchedDetailKeysRef.current.add(`${updated.id}:${updated.status}:${effectiveRetryNonce}`);
        }
        setLiveTask(updated);
        if (needsDeferredResult) {
          setDetailFetch({ key: detailKey, loading: false, error: false });
        }
      })
      .catch(() => {
        if (cancelled) return;
        if (needsDeferredResult) {
          setDetailFetch({ key: detailKey, loading: false, error: true });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, currentId, currentStatus, detailKey, effectiveRetryNonce, needsDeferredResult, needsRuntimeMeta]);

  const retryResult = useCallback(() => {
    if (!currentId) return;
    setDetailRetry((prev) => ({
      taskId: currentId,
      nonce: (prev.taskId === currentId ? prev.nonce : 0) + 1,
    }));
  }, [currentId]);

  const entriesReady = Boolean(open && task && (!executionConvId || (loadedKey === targetKey && !loading)));

  // 弹窗打开且初次数据渲染完后，默认跳到底部
  useLayoutEffect(() => {
    if (!open || !targetKey) {
      initialScrolledKeyRef.current = null;
      stickToBottomRef.current = true;
      return;
    }
    if (
      !shouldScrollHandoffToBottom({
        open,
        targetKey,
        entriesReady,
        alreadyScrolledKey: initialScrolledKeyRef.current,
      })
    ) {
      return;
    }
    const el = scrollContainerRef.current;
    if (!el) return;
    initialScrolledKeyRef.current = targetKey;
    stickToBottomRef.current = true;
    el.scrollTop = el.scrollHeight;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
        }
      });
    }
  }, [open, targetKey, entriesReady, entries.length, queue.length]);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 80;
  }, []);

  useLayoutEffect(() => {
    if (!open || !targetKey || initialScrolledKeyRef.current !== targetKey || !stickToBottomRef.current) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [
    open,
    targetKey,
    entries.length,
    liveState?.running,
    liveState?.partial,
    liveState?.partialThinking,
    liveState?.tools?.length,
  ]);

  // 独立会话运行中优先订阅 SSE 实时流（流式思考 / 工具进度 / 逐字正文 / 队列 / 终态事件）
  const status = current?.status;
  useEffect(() => {
    if (
      !open ||
      !task ||
      !executionConvId ||
      target.source !== 'task-session' ||
      loadedKey !== targetKey ||
      (status && TERMINAL_STATUSES.includes(status)) ||
      typeof EventSource === 'undefined'
    ) {
      setSseConnected(false);
      return;
    }

    let disposed = false;
    const requestKey = `${task.id}:${executionConvId}`;
    const maxSeq = maxEntrySeq(entriesRef.current) ?? 0;
    const sseUrl =
      maxSeq > 0
        ? `/api/events?conversationId=${encodeURIComponent(executionConvId)}&sinceSeq=${maxSeq}`
        : `/api/events?conversationId=${encodeURIComponent(executionConvId)}`;
    const es = new EventSource(sseUrl);

    const absorbLive = (incoming: LiveStateView) => {
      const wasRunning = liveRunningRef.current;
      setLiveState(incoming);
      setQueue(incoming.queue ?? []);
      if (incoming.followUps !== undefined) {
        setFollowUps(incoming.followUps);
      }
      if (
        incoming.model ||
        incoming.thinkingLevel ||
        typeof incoming.contextTokens === 'number' ||
        typeof incoming.contextWindow === 'number'
      ) {
        setSessionRuntime((prev) => ({
          model: incoming.model ?? prev?.model,
          thinkingLevel: incoming.thinkingLevel ?? prev?.thinkingLevel,
          contextTokens:
            typeof incoming.contextTokens === 'number' && Number.isFinite(incoming.contextTokens)
              ? incoming.contextTokens
              : prev?.contextTokens,
          contextWindow:
            typeof incoming.contextWindow === 'number' && Number.isFinite(incoming.contextWindow)
              ? incoming.contextWindow
              : prev?.contextWindow,
        }));
      }
      if (wasRunning && !incoming.running) {
        void refreshTaskSnapshot(task.id);
      }
    };

    es.addEventListener('open', () => {
      if (!disposed) setSseConnected(true);
    });
    es.addEventListener('connected', () => {
      if (!disposed) setSseConnected(true);
    });

    es.addEventListener('snapshot', (event: MessageEvent) => {
      if (disposed || activeTargetRef.current !== requestKey) return;
      try {
        const data = JSON.parse(event.data) as {
          conversationId?: string;
          entries?: ThreadEntry[];
          live?: LiveStateView;
          entriesCursor?: string | null;
          topicSeq?: number | null;
        };
        if (!data || data.conversationId !== executionConvId) return;
        const next = applyExecutionPoll(
          {
            entries: entriesRef.current,
            olderCursor: olderCursorRef.current,
            specEntry: specEntryRef.current,
            topicSeq: topicSeqRef.current,
          },
          data,
        );
        entriesRef.current = next.entries;
        olderCursorRef.current = next.olderCursor;
        specEntryRef.current = next.specEntry;
        topicSeqRef.current = next.topicSeq;
        setEntries(next.entries);
        setOlderCursor(next.olderCursor);
        setTopicSeq(next.topicSeq);
        if (data.live) absorbLive(data.live);
      } catch {
        // ignore malformed snapshot
      }
    });

    es.addEventListener('entries', (event: MessageEvent) => {
      if (disposed || activeTargetRef.current !== requestKey) return;
      try {
        const data = JSON.parse(event.data) as { conversationId?: string; entries?: ThreadEntry[] };
        if (!data || data.conversationId !== executionConvId || !Array.isArray(data.entries) || data.entries.length === 0) {
          return;
        }
        const merged = applyExecutionWindow(entriesRef.current, data.entries, topicSeqRef.current);
        entriesRef.current = merged;
        setEntries(merged);
      } catch {
        // ignore malformed entries
      }
    });

    es.addEventListener('live', (event: MessageEvent) => {
      if (disposed || activeTargetRef.current !== requestKey) return;
      try {
        const data = JSON.parse(event.data) as LiveStateView;
        if (!data || (data.conversationId && data.conversationId !== executionConvId)) return;
        absorbLive(data);
      } catch {
        // ignore malformed live event
      }
    });

    es.addEventListener('followup', (event: MessageEvent) => {
      if (disposed || activeTargetRef.current !== requestKey) return;
      try {
        const data = JSON.parse(event.data) as FollowUpEventPayload;
        if (!data || data.conversationId !== executionConvId) return;
        const nextFollowUps = Array.isArray(data.followUps) ? data.followUps : [];
        setFollowUps(nextFollowUps);
        setLiveState((prev) => (prev ? { ...prev, followUps: nextFollowUps } : prev));
      } catch {
        // ignore malformed followup event
      }
    });

    const workEventName = subagent ? 'subagent' : 'task';
    es.addEventListener(workEventName, (event: MessageEvent) => {
      if (disposed || activeOpenTaskRef.current !== task.id) return;
      try {
        const raw = JSON.parse(event.data) as BoardTask | SubagentRun;
        if (!raw || raw.id !== task.id) return;
        const mapped = subagent ? subagentAsTask(raw as SubagentRun) : (raw as BoardTask);
        setLiveTask(mapped);
        if (TERMINAL_STATUSES.includes(mapped.status)) {
          void fetchEntries(executionConvId, task.id, true);
        }
      } catch {
        // ignore malformed work event
      }
    });

    es.addEventListener('error', () => {
      if (!disposed) setSseConnected(false);
    });

    return () => {
      disposed = true;
      setSseConnected(false);
      es.close();
    };
  }, [open, task?.id, executionConvId, target.source, loadedKey, targetKey, status, subagent, fetchEntries, refreshTaskSnapshot]);

  // 兜底轮询：SSE 未建连 / 降级回退到执行方 DM / 测试环境无 EventSource 时启用
  useEffect(() => {
    if (!open || !task || sseConnected || (status && TERMINAL_STATUSES.includes(status))) return;
    let cancelled = false;
    const fetchLatest = () => {
      const apply = (updated: BoardTask) => {
        if (cancelled) return;
        if (TERMINAL_STATUSES.includes(updated.status)) {
          // 轮询已取回单条接口的终态完整快照，标记跳过重复补查（即使该记录不含 contextTokens）
          fetchedDetailKeysRef.current.add(`${updated.id}:${updated.status}:0`);
        }
        setLiveTask(updated);
        const resolved = resolveExecutionTarget(updated);
        if (resolved.conversationId) {
          void fetchEntries(resolved.conversationId, task.id, resolved.source === 'task-session');
        }
      };
      if (isSubagentId(task.id)) {
        void api<SubagentRun>(`/api/subagents/${encodeURIComponent(task.id)}`)
          .then((run) => apply(subagentAsTask(run)))
          .catch(() => {});
        return;
      }
      void api<BoardTask>(`/api/tasks/${encodeURIComponent(task.id)}`)
        .then(apply)
        .catch(() => {});
    };
    void fetchLatest();
    const timer = setInterval(fetchLatest, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open, task?.id, status, sseConnected, fetchEntries]);

  // 「加载更早的步骤」：按游标往更早翻一页，与本地条目**并集**（不替换、不重复），翻到这条执行的第一条记录为止。
  const handleLoadEarlier = useCallback(async () => {
    const convId = executionConvId;
    const taskId = task?.id;
    if (!convId || !taskId || !olderCursor || loadingEarlier) return;
    const requestKey = `${taskId}:${convId}`;
    const cursor = olderCursor;
    const requestTopicSeq = topicSeqRef.current;
    setLoadingEarlier(true);
    try {
      const page: EntriesPageResponse = await api<EntriesPageResponse>(
        `/api/threads/${encodeURIComponent(convId)}/entries?taskId=${encodeURIComponent(taskId)}` +
          `&limit=${EARLIER_PAGE_SIZE}&cursor=${encodeURIComponent(cursor)}`,
      );
      // 话题已经换过（轮询先一步认出新话题）：这一页属于旧话题，整份丢掉，别把游标和标识一起退回去。
      if (
        activeTargetRef.current !== requestKey ||
        olderCursorRef.current !== cursor ||
        topicSeqRef.current !== requestTopicSeq
      ) {
        return;
      }
      const next = applyEarlierPage(
        { entries: entriesRef.current, olderCursor: cursor, topicSeq: requestTopicSeq },
        page ?? {},
      );
      entriesRef.current = next.entries;
      olderCursorRef.current = next.olderCursor;
      topicSeqRef.current = next.topicSeq;
      setEntries(next.entries);
      // 游标只认服务端给的那一个：它已经是「比本页最老一条更早」的位置，自己拼一个会漏页或重页。
      setOlderCursor(next.olderCursor);
      setTopicSeq(next.topicSeq);
    } catch {
      // 容错忽略：游标未动，可以再点一次
    } finally {
      setLoadingEarlier(false);
    }
  }, [executionConvId, task?.id, olderCursor, loadingEarlier]);

  // 追加指示直接打进任务或分身会话，并立即回拉 live.queue（关闭再打开也从同一份服务端队列读回）。
  const handleSendInstruction = async () => {
    const text = instructionText.trim();
    if (!text || sending || !canAppend || !current) return;
    const requestTaskId = current.id;
    const requestConvId = executionConvId;
    const requestAllowQueue = canReadTaskQueue;
    setSending(true);
    setActionError(null);
    try {
      const endpoint = isSubagentId(requestTaskId)
        ? `/api/subagents/${encodeURIComponent(requestTaskId)}/message`
        : `/api/tasks/${encodeURIComponent(requestTaskId)}/message`;
      await api<{ ok: boolean; message: string }>(endpoint, {
        method: 'POST',
        body: { text, mode: 'steer' },
      });
      if (activeOpenTaskRef.current !== requestTaskId) return;
      setInstructionText('');
      if (requestConvId) {
        await fetchEntries(requestConvId, requestTaskId, requestAllowQueue);
      }
    } catch (err: unknown) {
      if (activeOpenTaskRef.current !== requestTaskId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg || '追加指示发送失败');
      void refreshTaskSnapshot(requestTaskId);
    } finally {
      if (activeOpenTaskRef.current === requestTaskId) {
        setSending(false);
      }
    }
  };

  const handleSteerQueue = async (submissionId: string) => {
    if (!executionConvId || !current || !canReadTaskQueue) return;
    const res = await api<{ ok: boolean }>(
      `/api/threads/${encodeURIComponent(executionConvId)}/queue/${encodeURIComponent(submissionId)}/steer`,
      { method: 'POST' },
    );
    if (!res?.ok) {
      throw new Error('切换干预失败，该消息可能已发出');
    }
    await fetchEntries(executionConvId, current.id, true);
  };

  const handleInterruptQueue = async (submissionId: string) => {
    if (!executionConvId || !current || !canReadTaskQueue) return;
    const res = await api<{ ok: boolean }>(
      `/api/threads/${encodeURIComponent(executionConvId)}/queue/${encodeURIComponent(submissionId)}/interrupt`,
      { method: 'POST' },
    );
    if (!res?.ok) {
      throw new Error('打断失败，该消息可能已在执行或已发出');
    }
    await fetchEntries(executionConvId, current.id, true);
  };

  const handleCancelQueue = async (submissionId: string) => {
    if (!executionConvId || !current || !canReadTaskQueue) return;
    const res = await api<{ ok: boolean }>(
      `/api/threads/${encodeURIComponent(executionConvId)}/queue/${encodeURIComponent(submissionId)}`,
      { method: 'DELETE' },
    );
    if (!res?.ok) {
      throw new Error('取消失败，该消息可能已发出');
    }
    await fetchEntries(executionConvId, current.id, true);
  };

  const handleCancelFollowUp = async (followUpId: string) => {
    if (!executionConvId || !current || !canReadTaskQueue) return;
    const requestKey = `${current.id}:${executionConvId}`;
    const res = await cancelThreadFollowUp(executionConvId, followUpId);
    if (activeTargetRef.current !== requestKey) return;
    setFollowUps(res.followUps);
  };

  // 立即中止任务
  const handleCancelTask = async () => {
    if (cancelling || !isActive || !current) return;
    const requestTaskId = current.id;
    const requestConvId = executionConvId;
    const requestAllowQueue = canReadTaskQueue;
    setCancelling(true);
    setActionError(null);
    try {
      const path = isSubagentId(requestTaskId)
        ? `/api/subagents/${encodeURIComponent(requestTaskId)}/cancel`
        : `/api/tasks/${encodeURIComponent(requestTaskId)}/cancel`;
      await api<{ ok: boolean; message: string }>(path, {
        method: 'POST',
        body: { reason: '操作者手动中止' },
      });
      if (activeOpenTaskRef.current !== requestTaskId) return;
      setLiveTask((prev) => ({ ...(prev ?? current), status: 'cancelled' }));
      if (requestConvId) {
        await fetchEntries(requestConvId, requestTaskId, requestAllowQueue);
      }
    } catch (err: unknown) {
      if (activeOpenTaskRef.current !== requestTaskId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg || '中止任务失败');
    } finally {
      if (activeOpenTaskRef.current === requestTaskId) {
        setCancelling(false);
      }
    }
  };

  // 键盘快捷键响应：Enter 发送，Shift+Enter 换行
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      void handleSendInstruction();
    }
  };

  // 模型 / 思考等级 / 上下文用量：运行中看会话实时值，终态只看这张卡自己的快照（#501：终态借会话当前值会把后续轮次的
  // 数字写在旧卡上 —— 共享会话会被继续分身复用）。口径集中在 `resolveWorkRuntimeMeta` 里，四个字段不再各写一遍。
  const runtimeMeta = resolveWorkRuntimeMeta(current, sessionRuntime, isActive);
  const workModel = runtimeMeta.model;
  const workThinking = runtimeMeta.thinkingLevel;
  const workContextTokens = runtimeMeta.contextTokens;
  const workContextWindow = runtimeMeta.contextWindow;

  return {
    entries,
    liveState,
    /** 后端单独查的首条指令（Spec 卡）；`entries` 窗口里可能已经没有它。 */
    specEntry,
    /** 还能往更早翻（`null` 游标 = 已到这条执行的第一条记录）。 */
    hasEarlier: Boolean(olderCursor),
    loadingEarlier,
    handleLoadEarlier,
    queue,
    followUps,
    queueExpanded,
    setQueueExpanded,
    loading,
    resultLoading: Boolean(detailKey && detailFetch.key === detailKey && detailFetch.loading),
    resultError: Boolean(detailKey && detailFetch.key === detailKey && detailFetch.error),
    retryResult,
    current,
    target,
    subagent,
    workModel,
    workThinking,
    workContextTokens,
    workContextWindow,
    executionConvId,
    isActive,
    canAppend,
    instructionText,
    setInstructionText,
    sending,
    cancelling,
    actionError,
    scrollContainerRef,
    handleScroll,
    textareaRef,
    handleSendInstruction,
    handleSteerQueue,
    handleInterruptQueue,
    handleCancelQueue,
    handleCancelFollowUp,
    handleCancelTask,
    handleKeyDown,
  };
}
