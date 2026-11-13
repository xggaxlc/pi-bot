import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BoardTask, SubagentRun, ThreadEntry } from '../../../types';
import { api } from '../../../lib/api';
import {
  reconcileOptimistic,
  resolveExecutionTarget,
  type OptimisticInstruction,
} from '../../../lib/taskExecutionView';
import {
  isSubagentId,
  POLL_INTERVAL_MS,
  subagentAsTask,
  TERMINAL_STATUSES,
} from './handoffDescribe';

/** 管理任务执行控制台的条目拉取、轮询刷新、追加指示和中止操作。 */
export function useBotHandoff(open: boolean, task: BoardTask | null) {
  const [entries, setEntries] = useState<ThreadEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [liveTask, setLiveTask] = useState<BoardTask | null>(null);

  const [instructionText, setInstructionText] = useState('');
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [localInstructions, setLocalInstructions] = useState<OptimisticInstruction[]>([]);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const current = liveTask ?? task;
  // 会话目标：任务专用会话优先，否则执行方 dm。私有分身的会话写在 taskConversationId 上。`task.spec` 不读。
  const target = resolveExecutionTarget(current);
  const subagent = isSubagentId(current?.id);
  const executionConvId = target.conversationId;
  const isActive = current?.status === 'running' || current?.status === 'queued';

  // 打开时重置状态
  useEffect(() => {
    if (!open) return;
    setEntries([]);
    setLiveTask(null);
    setInstructionText('');
    setActionError(null);
    setLocalInstructions([]);
    setLoading(false);
  }, [open, task?.id]);

  // 拉取条目数据
  const fetchEntries = useCallback(async (convId: string, taskId: string) => {
    try {
      const res = await api<{ entries: ThreadEntry[] }>(
        `/api/threads/${encodeURIComponent(convId)}?taskId=${encodeURIComponent(taskId)}`,
      );
      if (res?.entries) {
        setEntries(res.entries);
        // 真实 entry 已到：撤掉对应的乐观卡片，别让同一条指示显示两遍。
        setLocalInstructions((prev) => reconcileOptimistic(prev, res.entries));
      }
    } catch {
      // 容错忽略
    }
  }, []);

  // 初始加载执行流数据
  useEffect(() => {
    if (!open || !task || !executionConvId) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    api<{ entries: ThreadEntry[] }>(
      `/api/threads/${encodeURIComponent(executionConvId)}?taskId=${encodeURIComponent(task.id)}`,
    )
      .then((res) => {
        if (!cancelled) setEntries(res?.entries ?? []);
      })
      .catch(() => {
        if (!cancelled) setEntries([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, task?.id, executionConvId]);

  // 轮询刷新任务状态与条目
  const status = current?.status;
  useEffect(() => {
    if (!open || !task || (status && TERMINAL_STATUSES.includes(status))) return;
    const fetchLatest = () => {
      const apply = (updated: BoardTask) => {
        setLiveTask(updated);
        const convId = resolveExecutionTarget(updated).conversationId;
        if (convId) void fetchEntries(convId, task.id);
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
    return () => clearInterval(timer);
  }, [open, task?.id, status, fetchEntries]);

  // 追加指示直接打进任务会话。私有分身不可寻址，这个入口对它们不开放。
  const handleSendInstruction = async () => {
    const text = instructionText.trim();
    if (!text || sending || !isActive || !current || isSubagentId(current.id)) return;
    setSending(true);
    setActionError(null);
    try {
      await api<{ ok: boolean; message: string }>(`/api/tasks/${encodeURIComponent(current.id)}/message`, {
        method: 'POST',
        body: { text, mode: 'steer' },
      });
      setInstructionText('');
      setLocalInstructions((prev) => [...prev, { id: `local-${Date.now()}`, text, ts: Date.now() }]);
      if (executionConvId) {
        await fetchEntries(executionConvId, current.id);
      }
      setTimeout(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTo({
            top: scrollContainerRef.current.scrollHeight,
            behavior: 'smooth',
          });
        }
      }, 100);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg || '追加指示发送失败');
    } finally {
      setSending(false);
    }
  };

  // 立即中止任务
  const handleCancelTask = async () => {
    if (cancelling || !isActive || !current) return;
    setCancelling(true);
    setActionError(null);
    try {
      const path = isSubagentId(current.id)
        ? `/api/subagents/${encodeURIComponent(current.id)}/cancel`
        : `/api/tasks/${encodeURIComponent(current.id)}/cancel`;
      await api<{ ok: boolean; message: string }>(path, {
        method: 'POST',
        body: { reason: '操作者手动中止' },
      });
      setLiveTask((prev) => (prev ? { ...prev, status: 'cancelled' } : null));
      if (executionConvId) {
        await fetchEntries(executionConvId, current.id);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg || '中止任务失败');
    } finally {
      setCancelling(false);
    }
  };

  // 键盘快捷键响应：Enter 发送，Shift+Enter 换行
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSendInstruction();
    }
  };

  return {
    entries,
    loading,
    current,
    target,
    subagent,
    executionConvId,
    isActive,
    instructionText,
    setInstructionText,
    sending,
    cancelling,
    actionError,
    localInstructions,
    scrollContainerRef,
    textareaRef,
    handleSendInstruction,
    handleCancelTask,
    handleKeyDown,
  };
}
