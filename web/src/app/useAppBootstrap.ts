import type { McpElicitationRequest } from '../../../src/contracts/mcp';
import { beginMcpElicitationSnapshot, discardMcpElicitationSnapshot, mergeMcpElicitationSnapshot } from './mcpElicitationStore';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { getAuthState, isUnauthorizedError, markAuthAuthenticated, markAuthRequired, redirectPendingOAuthReturn } from '../lib/auth';
import { seedDmConversationIds } from '../lib/dmThreadCache';
import { actions, pruneUnreadBots, store } from '../store/state';
import type { ApprovalRequest, BoardTask, BootstrapData, TopicsPage } from '../types';
import {
  appendTopics,
  setAcpAgents,
  setAvailableModels,
  setBotStatuses,
  setBots,
  setCompaction,
  setGlobalSecurityPolicy,
  setGlobalSettingsValues,
  setGroups,
  setSystemVersion,
  setTemplates,
  setTopics,
  setTopicsError,
  setTopicsLoading,
  setTopicsLoadingMore,
  setTopicsPage,
  setTopicsQuery,
  setTopicsTruncated,
  writeApprovals,
  writeSchedules,
  writeTasks,
  writeTasksError,
} from './appStore';
import { beginBoardSnapshot, endBoardSnapshot, mergeApprovalSnapshot, mergeTaskSnapshot } from './boardSnapshot';

/**
 * 「历史话题」每页多少条。与服务端 `TOPIC_LIST_DEFAULT` 对齐：客户端显式传，服务端仍会在 `TOPIC_LIST_MAX`
 * 处封顶，所以两边不同步也只会被截到上限，不会失败。
 */
export const TOPIC_PAGE_SIZE = 50;

/**
 * 看板刷新的「只认最新一发」序号。
 *
 * 为什么必须是**模块级**而不是调用方的 `useRef`：`refreshTasksAndApprovals()` 的调用方横跨好几个互不相干的
 * hook 实例 —— `useAppBootstrap` 的挂载 effect、`useAppEvents` 的 `connected`、以及切回标签页时的
 * `action === 'sync'` 路径。组件级 ref 只能管住自己那个实例，**管不住两发之间的先后**。
 *
 * 后果：`writeTasks` / `writeApprovals` 是**无条件整表替换**（`appStore.ts`），谁后到谁赢。
 * 首连（#649 的修法）现在**必然**双发 —— 挂载 effect 与 `connected` 各一发 —— 而 HTTP/1.1 下两发走
 * 不同连接、完成顺序不保证。慢的那发后到时会把「已经含新审批的列表」盖回「窗口期之前的旧列表」，
 * #649 的症状原样复发，看起来像没修好。
 *
 * 与 `features/chat/area/useLoadEarlierMessages.ts` 的 `requestSeqRef` 同一模式，只是提升到模块级。
 *
 * 这个序号只管「**多份 HTTP 快照**之间谁是最新」这一个维度。另一个维度 —— 「快照 vs 请求在途期间 SSE 已经
 * 写进 store 的增量」—— 由 `boardSnapshot.ts` 的重放缓冲管（#657）。两者是不同的问题，都得在。
 */
let boardRefreshSeq = 0;

export async function refreshTasksAndApprovals(): Promise<void> {
  const seq = ++boardRefreshSeq;
  // 打开「在途窗口」：这一发落地之前 SSE 改过的行会被记账，写快照时重放上去（#657）。
  // 不能改成「有增量就丢快照」—— 首屏 store 是空的，丢掉快照就只剩 SSE 送来的那一条，其余要等下一次全量。
  const elicitationSnapshotId = beginMcpElicitationSnapshot();
  beginBoardSnapshot();
  try {
    const [tasksResult, approvalsResult, elicitationsResult] = await Promise.allSettled([
      api<BoardTask[]>('/api/tasks'),
      api<ApprovalRequest[]>('/api/approvals'),
      api<McpElicitationRequest[]>('/api/mcp/elicitations'),
    ]);
    // 删光 Bot 之后，在途请求的响应不再写回（状态已被 handleDeleteBot 清空）。
    if (store.get().session.bots.length === 0) return;
    // 守卫放在 `allSettled` 之后、任何 `write*` / `markAuthRequired` 之前：tasks 与 approvals 是同一次刷新的
    // 两份结果，必须一起丢（一个写一个不写会让看板与审批队列停在两个时刻）；过期那发的**失败**同样丢，
    // 否则它会把新结果的成功状态盖成 `tasksError`。
    if (seq !== boardRefreshSeq) return;

    if (tasksResult.status === 'fulfilled') {
      writeTasks(mergeTaskSnapshot(tasksResult.value));
      writeTasksError(null);
    } else if (isUnauthorizedError(tasksResult.reason)) {
      markAuthRequired();
    } else {
      console.error('Failed to load tasks:', tasksResult.reason);
      const message = tasksResult.reason instanceof Error ? tasksResult.reason.message : t('app.bootstrap.boardFailed');
      writeTasksError(message || t('app.bootstrap.boardFailed'));
    }

    if (approvalsResult.status === 'fulfilled') {
      writeApprovals(mergeApprovalSnapshot(approvalsResult.value));
    } else if (isUnauthorizedError(approvalsResult.reason)) {
      markAuthRequired();
    } else {
      console.error('Failed to load approvals:', approvalsResult.reason);
    }

    if (elicitationsResult.status === 'fulfilled') {
      mergeMcpElicitationSnapshot(elicitationsResult.value, elicitationSnapshotId);
    } else if (!isUnauthorizedError(elicitationsResult.reason)) {
      console.error('Failed to load MCP elicitations:', elicitationsResult.reason);
    }
  } finally {
    discardMcpElicitationSnapshot(elicitationSnapshotId);
    endBoardSnapshot();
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
      if (redirectPendingOAuthReturn()) return;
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
      if (data.settings?.security) setGlobalSecurityPolicy(data.settings.security);
      if (Array.isArray(data.acpAgents)) setAcpAgents(data.acpAgents);
    } catch (err) {
      if (isUnauthorizedError(err)) {
        markAuthRequired();
        setBootstrapError(null);
        return;
      }
      console.error('Failed to load bootstrap data:', err);
      setBootstrapError(err instanceof Error ? err.message : t('app.screen.connectFailed'));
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

  /**
   * 话题列表只在展开「历史话题」或手动刷新时按需拉取，而且**只拉第一页**（服务端 `paged=1`，默认 50 条）。
   *
   * 以前这里拉全量：一个 1.6 万条的会话要扫完才能切出十几个话题。现在服务端按新→旧分好页，首屏只取
   * `TOPIC_PAGE_SIZE` 条，剩下的由「加载更多」按游标接着取（`loadMoreTopics`）。
   */
  const loadTopics = useCallback(async (queryOverride?: string) => {
    const cid = conversationId;
    const seq = ++topicsReqSeqRef.current;
    if (!cid) {
      topicsLoadedCidRef.current = null;
      topicsLoadingCidRef.current = null;
      setTopicsLoaded(false);
      setTopics([]);
      setTopicsTruncated(false);
      setTopicsPage({ cursor: null, total: 0 });
      setTopicsError('');
      setTopicsLoading(false);
      return;
    }
    const q = (queryOverride ?? store.get().threads.topicsQuery).trim();
    topicsLoadingCidRef.current = cid;
    setTopicsLoading(true);
    setTopicsError('');
    try {
      const qParam = q ? `&q=${encodeURIComponent(q)}` : '';
      const data = await api<TopicsPage>(
        `/api/threads/${encodeURIComponent(cid)}/topics?paged=1&limit=${TOPIC_PAGE_SIZE}${qParam}`,
      );
      if (seq !== topicsReqSeqRef.current || store.get().threads.conversationId !== cid) return;
      setTopics(data.topics ?? []);
      setTopicsTruncated(Boolean(data.truncated));
      setTopicsPage({ cursor: data.nextCursor ?? null, total: data.total ?? data.topics?.length ?? 0 });
      topicsLoadedCidRef.current = cid;
      setTopicsLoaded(true);
    } catch (err) {
      if (seq !== topicsReqSeqRef.current || store.get().threads.conversationId !== cid) return;
      setTopics([]);
      setTopicsPage({ cursor: null, total: 0 });
      setTopicsError(err instanceof Error ? err.message : t('app.bootstrap.topicsFailed'));
    } finally {
      if (seq === topicsReqSeqRef.current) {
        if (topicsLoadingCidRef.current === cid) topicsLoadingCidRef.current = null;
        setTopicsLoading(false);
      }
    }
  }, [conversationId]);

  /**
   * 「加载更多」：按当前游标取下一页并**追加**。
   *
   * 三个防重入/防串台的条件：没有游标（已到最老一页）直接返回；同一会话正在加载更多时忽略重复点击；
   * 响应回来时如果会话已经切走（或首屏被重新拉过，`topicsReqSeqRef` 变了）就整页丢弃 —— 否则会把上一个
   * 会话的话题追加到当前列表里。
   */
  const loadMoreTopics = useCallback(async () => {
    const cid = conversationId;
    if (!cid) return;
    const current = store.get().threads;
    const cursor = current.topicsCursor;
    if (!cursor || current.topicsLoadingMore) return;
    const seq = topicsReqSeqRef.current;
    const q = current.topicsQuery.trim();
    const qParam = q ? `&q=${encodeURIComponent(q)}` : '';
    setTopicsLoadingMore(true);
    setTopicsError('');
    try {
      const data = await api<TopicsPage>(
        `/api/threads/${encodeURIComponent(cid)}/topics?paged=1&limit=${TOPIC_PAGE_SIZE}&cursor=${encodeURIComponent(cursor)}${qParam}`,
      );
      if (seq !== topicsReqSeqRef.current || store.get().threads.conversationId !== cid) return;
      appendTopics(data.topics ?? []);
      setTopicsPage({ cursor: data.nextCursor ?? null, total: data.total ?? store.get().threads.topicsTotal });
      setTopicsTruncated(Boolean(data.truncated));
    } catch (err) {
      if (seq !== topicsReqSeqRef.current || store.get().threads.conversationId !== cid) return;
      setTopicsError(err instanceof Error ? err.message : t('app.bootstrap.topicsFailed'));
    } finally {
      if (seq === topicsReqSeqRef.current) setTopicsLoadingMore(false);
    }
  }, [conversationId]);

  const searchTopics = useCallback(
    (nextQuery: string) => {
      setTopicsQuery(nextQuery);
      void loadTopics(nextQuery);
    },
    [loadTopics],
  );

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
    setTopicsPage({ cursor: null, total: 0 });
    setTopicsLoadingMore(false);
    setTopicsQuery('');
    setTopicsError('');
    setTopicsLoading(false);
  }, [conversationId]);

  return {
    loadBootstrap,
    loadBootstrapRef,
    loadTasksAndApprovals,
    loadTopics,
    loadMoreTopics,
    searchTopics,
    ensureTopicsLoaded,
    refreshTopicsIfLoaded,
    topicsLoaded,
    bootstrapping,
    bootstrapError,
  };
}
