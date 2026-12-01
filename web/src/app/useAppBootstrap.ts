import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { getAuthState, isUnauthorizedError, markAuthAuthenticated, markAuthRequired } from '../lib/auth';
import { seedDmConversationIds } from '../lib/dmThreadCache';
import { actions, pruneUnreadBots, store } from '../store/state';
import type { ApprovalRequest, BoardTask, BootstrapData, TopicsPayload } from '../types';
import {
  setAcpAgents,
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
  const [topicsLoaded, setTopicsLoaded] = useState(false);
  const topicsLoadedCidRef = useRef<string | null>(null);
  const topicsLoadingCidRef = useRef<string | null>(null);
  const topicsReqSeqRef = useRef(0);

  const loadBootstrap = useCallback(async () => {
    try {
      const data = await api<BootstrapData>('/api/bootstrap');
      markAuthAuthenticated(Boolean(data.auth?.enabled));
      setBootstrapError(null);
      if (data.version) setSystemVersion(data.version);
      if (data.dmConversationIds && typeof data.dmConversationIds === 'object') {
        seedDmConversationIds(data.dmConversationIds);
      }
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
      if (Array.isArray(data.acpAgents)) setAcpAgents(data.acpAgents);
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

  // 先完成 bootstrap（并让出首屏连接槽给聊天记录），再拉看板任务与审批，避免外网 HTTP/1.1 并发争抢。
  useEffect(() => {
    void loadBootstrap().finally(() => {
      if (!getAuthState().required) {
        void loadTasksAndApprovals();
      }
    });
  }, [loadBootstrap, loadTasksAndApprovals]);

  /** 话题列表只在展开「历史话题」或手动刷新时按需拉取，不在每次切 Bot 时全表扫描（最高 5 万条记录）。 */
  const loadTopics = useCallback(async () => {
    const cid = conversationId;
    const seq = ++topicsReqSeqRef.current;
    if (!cid) {
      topicsLoadedCidRef.current = null;
      topicsLoadingCidRef.current = null;
      setTopicsLoaded(false);
      setTopics([]);
      setTopicsTruncated(false);
      setTopicsError('');
      setTopicsLoading(false);
      return;
    }
    topicsLoadingCidRef.current = cid;
    setTopicsLoading(true);
    setTopicsError('');
    try {
      const data = await api<TopicsPayload>(`/api/threads/${encodeURIComponent(cid)}/topics`);
      if (seq !== topicsReqSeqRef.current || store.get().threads.conversationId !== cid) return;
      setTopics(data.topics ?? []);
      setTopicsTruncated(Boolean(data.truncated));
      topicsLoadedCidRef.current = cid;
      setTopicsLoaded(true);
    } catch (err) {
      if (seq !== topicsReqSeqRef.current || store.get().threads.conversationId !== cid) return;
      setTopics([]);
      setTopicsError(err instanceof Error ? err.message : '话题列表加载失败');
    } finally {
      if (seq === topicsReqSeqRef.current) {
        if (topicsLoadingCidRef.current === cid) topicsLoadingCidRef.current = null;
        setTopicsLoading(false);
      }
    }
  }, [conversationId]);

  const ensureTopicsLoaded = useCallback(() => {
    if (!conversationId) return;
    if (topicsLoadedCidRef.current === conversationId) return;
    // 用 conversationId 精确防重，避免子组件 effect 先于父级 conversationId 复位 effect 时误读旧的 topicsLoading=true。
    if (topicsLoadingCidRef.current === conversationId) return;
    void loadTopics();
  }, [conversationId, loadTopics]);

  const refreshTopicsIfLoaded = useCallback(async () => {
    if (!conversationId) return;
    if (topicsLoadedCidRef.current !== conversationId) return;
    await loadTopics();
  }, [conversationId, loadTopics]);

  useEffect(() => {
    topicsReqSeqRef.current += 1;
    topicsLoadedCidRef.current = null;
    topicsLoadingCidRef.current = null;
    setTopicsLoaded(false);
    setTopics([]);
    setTopicsTruncated(false);
    setTopicsError('');
    setTopicsLoading(false);
  }, [conversationId]);

  return {
    loadBootstrap,
    loadBootstrapRef,
    loadTasksAndApprovals,
    loadTopics,
    ensureTopicsLoaded,
    refreshTopicsIfLoaded,
    topicsLoaded,
    bootstrapping,
    bootstrapError,
  };
}
