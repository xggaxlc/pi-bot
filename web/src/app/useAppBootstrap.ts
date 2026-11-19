import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { isUnauthorizedError, markAuthAuthenticated, markAuthRequired } from '../lib/auth';
import { actions, pruneUnreadBots, store } from '../store/state';
import type { ApprovalRequest, BoardTask, BootstrapData, TopicsPayload } from '../types';
import {
  setAvailableModels,
  setBotStatuses,
  setBots,
  setCompaction,
  setExtensions,
  setGlobalSettingsValues,
  setGroups,
  setSystemVersion,
  setTemplates,
  setTopics,
  setTopicsError,
  setTopicsLoading,
  setTopicsTruncated,
  writeApprovals,
  writeSchedules,
  writeTasks,
  writeTasksError,
} from './appStore';

export async function refreshTasksAndApprovals(): Promise<void> {
  const [tasksResult, approvalsResult] = await Promise.allSettled([
    api<BoardTask[]>('/api/tasks'),
    api<ApprovalRequest[]>('/api/approvals'),
  ]);
  // 删光 Bot 之后，在途请求的响应不再写回（状态已被 handleDeleteBot 清空）。
  if (store.get().session.bots.length === 0) return;

  if (tasksResult.status === 'fulfilled') {
    writeTasks(tasksResult.value);
    writeTasksError(null);
  } else if (isUnauthorizedError(tasksResult.reason)) {
    markAuthRequired();
  } else {
    console.error('Failed to load tasks:', tasksResult.reason);
    const message = tasksResult.reason instanceof Error ? tasksResult.reason.message : '看板读取失败';
    writeTasksError(message || '看板读取失败');
  }

  if (approvalsResult.status === 'fulfilled') {
    writeApprovals(approvalsResult.value);
  } else if (isUnauthorizedError(approvalsResult.reason)) {
    markAuthRequired();
  } else {
    console.error('Failed to load approvals:', approvalsResult.reason);
  }
}

export function useAppBootstrap(conversationId: string | null) {
  const [bootstrapping, setBootstrapping] = useState(true);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  const loadBootstrap = useCallback(async () => {
    try {
      const data = await api<BootstrapData>('/api/bootstrap');
      markAuthAuthenticated(Boolean(data.auth?.enabled));
      setBootstrapError(null);
      if (data.version) setSystemVersion(data.version);
      const nextBots = data.bots || [];
      setBots(nextBots);
      // 别的窗口删了 Bot：把它的未读行与水线一起丢掉（残留会让侧栏徽标与标题栏总数挂着幽灵数字）。
      pruneUnreadBots(nextBots.map((bot) => bot.id));
      setGroups(data.groups || []);
      setTemplates(data.templates || []);
      setAvailableModels(data.models || []);
      setBotStatuses(data.statuses || {});
      if (Array.isArray(data.schedules)) writeSchedules(data.schedules);
      if (data.defaultTimezone) {
        actions.board((board) => ({ ...board, defaultTimezone: data.defaultTimezone as string }));
      }
      if (data.settings?.compaction) setCompaction(data.settings.compaction);
      if (data.settings?.values) setGlobalSettingsValues(data.settings.values);
      if (Array.isArray(data.extensions)) setExtensions(data.extensions);
    } catch (err) {
      if (isUnauthorizedError(err)) {
        markAuthRequired();
        setBootstrapError(null);
        return;
      }
      console.error('Failed to load bootstrap data:', err);
      setBootstrapError(err instanceof Error ? err.message : '连接工作区失败');
    } finally {
      setBootstrapping(false);
    }
  }, []);

  // bootstrap 的身份是稳定的（`useCallback([])`），ref 仅供 SSE effect 读取而不触发重连。
  const loadBootstrapRef = useRef(loadBootstrap);
  useEffect(() => {
    loadBootstrapRef.current = loadBootstrap;
  }, [loadBootstrap]);

  const loadTasksAndApprovals = useCallback(refreshTasksAndApprovals, []);

  useEffect(() => {
    loadBootstrap();
    loadTasksAndApprovals();
  }, [loadBootstrap, loadTasksAndApprovals]);

  /** 话题列表只有 App 拉：Sidebar 渲染它，查看器用同一个对象，避免两处各 fetch 一份。 */
  const loadTopics = useCallback(async () => {
    if (!conversationId) {
      setTopics([]);
      setTopicsTruncated(false);
      setTopicsError('');
      return;
    }
    setTopicsLoading(true);
    setTopicsError('');
    try {
      const data = await api<TopicsPayload>(`/api/threads/${encodeURIComponent(conversationId)}/topics`);
      setTopics(data.topics ?? []);
      setTopicsTruncated(Boolean(data.truncated));
    } catch (err) {
      setTopics([]);
      setTopicsError(err instanceof Error ? err.message : '话题列表加载失败');
    } finally {
      setTopicsLoading(false);
    }
  }, [conversationId]);

  useEffect(() => {
    void loadTopics();
  }, [loadTopics]);

  return {
    loadBootstrap,
    loadBootstrapRef,
    loadTasksAndApprovals,
    loadTopics,
    bootstrapping,
    bootstrapError,
  };
}
