import { useEffect } from 'react';
import type {
  BoardTask,
  FollowUpEventPayload,
  FollowUpView,
  LiveStateView,
  ModelRef,
  QueuedSubmission,
  SubagentRun,
  ThinkingLevel,
  ThreadEntry,
} from '../../../../types';
import type { ExecutionTarget } from '../../../../lib/taskExecutionView';
import {
  type HandoffTask,
  subagentAsTask,
  TERMINAL_STATUSES,
} from '../handoffDescribe';
import { applyExecutionPoll, applyExecutionWindow, maxEntrySeq } from './apply.js';

export function useHandoffEventSource(input: {
  open: boolean;
  task: HandoffTask | null;
  executionConvId: string | null;
  target: ExecutionTarget;
  loadedKey: string | null;
  targetKey: string | null;
  status: HandoffTask['status'] | undefined;
  subagent: boolean;
  fetchEntries: (convId: string, taskId: string, allowQueue: boolean) => Promise<void>;
  refreshTaskSnapshot: (taskId: string) => Promise<void>;
  entriesRef: { current: ThreadEntry[] };
  olderCursorRef: { current: string | null };
  specEntryRef: { current: ThreadEntry | null };
  topicSeqRef: { current: number | null };
  liveRunningRef: { current: boolean };
  activeTargetRef: { current: string | null };
  activeOpenTaskRef: { current: string | null };
  setEntries: (value: ThreadEntry[]) => void;
  setOlderCursor: (value: string | null) => void;
  setTopicSeq: (value: number | null) => void;
  setLiveState: (value: LiveStateView | null | ((prev: LiveStateView | null) => LiveStateView | null)) => void;
  setQueue: (value: QueuedSubmission[]) => void;
  setFollowUps: (value: FollowUpView[] | ((prev: FollowUpView[]) => FollowUpView[])) => void;
  setSessionRuntime: (
    value:
      | {
          model?: ModelRef;
          thinkingLevel?: ThinkingLevel;
          contextTokens?: number;
          contextWindow?: number;
        }
      | null
      | ((
          prev: {
            model?: ModelRef;
            thinkingLevel?: ThinkingLevel;
            contextTokens?: number;
            contextWindow?: number;
          } | null,
        ) => {
          model?: ModelRef;
          thinkingLevel?: ThinkingLevel;
          contextTokens?: number;
          contextWindow?: number;
        } | null),
  ) => void;
  setLiveTask: (value: HandoffTask | null) => void;
  setSseConnected: (value: boolean) => void;
}): void {
  const {
    open,
    task,
    executionConvId,
    target,
    loadedKey,
    targetKey,
    status,
    subagent,
    fetchEntries,
    refreshTaskSnapshot,
    entriesRef,
    olderCursorRef,
    specEntryRef,
    topicSeqRef,
    liveRunningRef,
    activeTargetRef,
    activeOpenTaskRef,
    setEntries,
    setOlderCursor,
    setTopicSeq,
    setLiveState,
    setQueue,
    setFollowUps,
    setSessionRuntime,
    setLiveTask,
    setSseConnected,
  } = input;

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
}
