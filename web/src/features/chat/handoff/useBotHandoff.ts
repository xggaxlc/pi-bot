import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BoardTask, FollowUpView, ModelRef, QueuedSubmission, SubagentRun, ThinkingLevel, ThreadEntry } from '../../../types';
import { api, cancelThreadFollowUp } from '../../../lib/api';
import { mergeEntries } from '../../../lib/entryOrder';
import { resolveExecutionTarget } from '../../../lib/taskExecutionView';
import {
  HandoffTask,
  isSubagentId,
  POLL_INTERVAL_MS,
  subagentAsTask,
  TERMINAL_STATUSES,
} from './handoffDescribe';

/** 一页「更早的步骤」拉多少条（与服务端 `/entries` 的上限 HISTORY_PAGE_MAX 一致）。 */
export const EARLIER_PAGE_SIZE = 200;

interface ThreadDetailResponse {
  entries?: ThreadEntry[];
  live?: { queue?: QueuedSubmission[]; followUps?: FollowUpView[]; model?: ModelRef; thinkingLevel?: ThinkingLevel };
  /** 这条执行收到的首条指令，与窗口大小无关（`?taskId=` 才有）；Spec 卡用它，不靠在窗口里找。 */
  specEntry?: ThreadEntry | null;
  /** 比 `entries` 最老一条更早一页的游标；`null` = 窗口已经到这条执行的第一条记录。 */
  entriesCursor?: string | null;
}

interface EntriesPageResponse {
  entries?: ThreadEntry[];
  nextCursor?: string | null;
}

/**
 * 首屏 / 轮询拿到的窗口怎么落到本地 entries：**并集**，绝不替换。
 *
 * 这不是风格问题：弹窗会翻更早的步骤，轮询每 POLL_INTERVAL_MS 一次都拿「最新一页」回来，一旦替换，已翻到的
 * 前几步全部消失（`test/web-handoff-earlier-pages.test.ts` 的负对照就是这个形状）。
 */
export function applyExecutionWindow(loaded: ThreadEntry[], incoming: ThreadEntry[]): ThreadEntry[] {
  return mergeEntries(loaded, incoming);
}

/**
 * 「加载更早」一页落地：并集 + 服务端给的新游标（`null` = 已经翻到这条执行的第一条记录）。
 */
export function applyEarlierPage(
  state: { entries: ThreadEntry[]; olderCursor: string | null },
  page: { entries?: ThreadEntry[]; nextCursor?: string | null },
): { entries: ThreadEntry[]; olderCursor: string | null } {
  return {
    entries: mergeEntries(state.entries, page.entries ?? []),
    olderCursor: page.nextCursor ?? null,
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
  const [liveTask, setLiveTask] = useState<HandoffTask | null>(null);
  const [subagentRuntime, setSubagentRuntime] = useState<{ model?: ModelRef; thinkingLevel?: ThinkingLevel } | null>(null);

  const [instructionText, setInstructionText] = useState('');
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const initialScrolledKeyRef = useRef<string | null>(null);

  const current = liveTask ?? task;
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
      setSending(false);
      setCancelling(false);
      initialScrolledKeyRef.current = null;
      return;
    }
    setEntries([]);
    setSpecEntry(null);
    setOlderCursor(null);
    setLoadingEarlier(false);
    setQueue([]);
    setFollowUps([]);
    setQueueExpanded(false);
    setLiveTask(null);
    setSubagentRuntime(null);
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
    try {
      const res = await api<ThreadDetailResponse>(
        `/api/threads/${encodeURIComponent(convId)}?taskId=${encodeURIComponent(taskId)}`,
      );
      if (activeTargetRef.current !== requestKey) return;
      if (res?.entries) {
        // 并集，不替换：轮询刷新不能把已经翻到的「更早的步骤」冲掉。
        setEntries((prev) => applyExecutionWindow(prev, res.entries ?? []));
      }
      // 与首屏（下面的 `?? null`）同口径：服务端说没有就是没有，不能只在有值时才写 —— 会话重置或切 target 后
      // 旧任务的指令会残留在 Spec 卡上。
      if (res && 'specEntry' in res) setSpecEntry(res.specEntry ?? null);
      if (allowQueue && isSubagentId(taskId) && (res?.live?.model || res?.live?.thinkingLevel)) {
        setSubagentRuntime((prev) => ({
          model: res.live?.model ?? prev?.model,
          thinkingLevel: res.live?.thinkingLevel ?? prev?.thinkingLevel,
        }));
      }
      if (allowQueue && res?.live) {
        setQueue(res.live.queue ?? []);
        setFollowUps(res.live.followUps ?? []);
      } else if (!allowQueue) {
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
        setEntries(res?.entries ?? []);
        setSpecEntry(res?.specEntry ?? null);
        setOlderCursor(res?.entriesCursor ?? null);
        setQueue(canReadTaskQueue ? res?.live?.queue ?? [] : []);
        setFollowUps(canReadTaskQueue ? res?.live?.followUps ?? [] : []);
        if (canReadTaskQueue && subagent && (res?.live?.model || res?.live?.thinkingLevel)) {
          setSubagentRuntime((prev) => ({
            model: res.live?.model ?? prev?.model,
            thinkingLevel: res.live?.thinkingLevel ?? prev?.thinkingLevel,
          }));
        }
      })
      .catch(() => {
        if (cancelled || activeTargetRef.current !== key) return;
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

  // 终态分身从时间线卡片打开且尚未携带模型/等级时，补查一次该轮分身元数据（避免被父会话或后续续用轮次覆盖）。
  useEffect(() => {
    if (!open || !task || !subagent || !TERMINAL_STATUSES.includes(task.status)) return;
    if (task.model) return;
    let cancelled = false;
    void api<SubagentRun>(`/api/subagents/${encodeURIComponent(task.id)}`)
      .then((run) => {
        if (!cancelled) setLiveTask(subagentAsTask(run));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, task?.id, task?.status, task?.model, subagent]);

  const entriesReady = Boolean(open && task && (!executionConvId || (loadedKey === targetKey && !loading)));

  // 弹窗打开且初次数据渲染完后，默认跳到底部
  useLayoutEffect(() => {
    if (!open || !targetKey) {
      initialScrolledKeyRef.current = null;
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
    el.scrollTop = el.scrollHeight;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
        }
      });
    }
  }, [open, targetKey, entriesReady, entries.length, queue.length]);

  // 轮询刷新任务状态、条目与排队消息
  const status = current?.status;
  useEffect(() => {
    if (!open || !task || (status && TERMINAL_STATUSES.includes(status))) return;
    let cancelled = false;
    const fetchLatest = () => {
      const apply = (updated: BoardTask) => {
        if (cancelled) return;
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
  }, [open, task?.id, status, fetchEntries]);

  // 「加载更早的步骤」：按游标往更早翻一页，与本地条目**并集**（不替换、不重复），翻到这条执行的第一条记录为止。
  const handleLoadEarlier = useCallback(async () => {
    const convId = executionConvId;
    const taskId = task?.id;
    if (!convId || !taskId || !olderCursor || loadingEarlier) return;
    const requestKey = `${taskId}:${convId}`;
    const cursor = olderCursor;
    setLoadingEarlier(true);
    try {
      const page: EntriesPageResponse = await api<EntriesPageResponse>(
        `/api/threads/${encodeURIComponent(convId)}/entries?taskId=${encodeURIComponent(taskId)}` +
          `&limit=${EARLIER_PAGE_SIZE}&cursor=${encodeURIComponent(cursor)}`,
      );
      if (activeTargetRef.current !== requestKey) return;
      setEntries((prev) => applyEarlierPage({ entries: prev, olderCursor: cursor }, page ?? {}).entries);
      // 游标只认服务端给的那一个：它已经是「比本页最老一条更早」的位置，自己拼一个会漏页或重页。
      setOlderCursor(page?.nextCursor ?? null);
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

  const subagentModel = subagent
    ? isActive
      ? (subagentRuntime?.model ?? current?.model)
      : (current?.model ?? subagentRuntime?.model)
    : undefined;
  const subagentThinking = subagent
    ? isActive
      ? (subagentRuntime?.thinkingLevel ?? current?.thinkingLevel)
      : (current?.thinkingLevel ?? subagentRuntime?.thinkingLevel)
    : undefined;

  return {
    entries,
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
    current,
    target,
    subagent,
    subagentModel,
    subagentThinking,
    executionConvId,
    isActive,
    canAppend,
    instructionText,
    setInstructionText,
    sending,
    cancelling,
    actionError,
    scrollContainerRef,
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
