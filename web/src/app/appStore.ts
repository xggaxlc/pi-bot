import { actions } from '../store/state';
import { reduceMemoryRev } from '../store/reducers';
import type { SettingsTab } from '../store/route';
import type { TranscriptState } from '../lib/transcriptLoad';
import { extStateCacheKey } from '../lib/extExpr';
import type {
  AcpAgentStatus,
  ApprovalRequest,
  BoardTask,
  BotConfig,
  BotGroup,
  BotTemplateSummary,
  CompactionPolicy,
  ExtCardView,
  ExtensionView,
  LiveStateView,
  ModelInfo,
  ScheduledTask,
  ThreadEntry,
  Topic,
} from '../types';

export type Setter<T> = T | ((prev: T) => T);

export function releaseTempMedia(item: ThreadEntry): void {
  for (const attachment of item.attachments ?? []) {
    if (attachment.url.startsWith('blob:')) URL.revokeObjectURL(attachment.url);
  }
}

export const setBots = (next: Setter<BotConfig[]>) =>
  actions.session((session) => ({ ...session, bots: typeof next === 'function' ? next(session.bots) : next }));

export const setGroups = (next: Setter<BotGroup[]>) =>
  actions.session((session) => ({ ...session, groups: typeof next === 'function' ? next(session.groups) : next }));

export const setAvailableModels = (next: Setter<ModelInfo[]>) =>
  actions.session((session) => ({ ...session, models: typeof next === 'function' ? next(session.models) : next }));

export const setBotStatuses = (next: Record<string, string>) =>
  actions.session((session) => ({ ...session, statuses: next }));

export const patchBotStatus = (botId: string, status: string) =>
  actions.session((session) =>
    session.statuses[botId] === status
      ? session
      : { ...session, statuses: { ...session.statuses, [botId]: status } },
  );

export const setActiveBotId = (next: string | null) =>
  actions.session((session) => (session.activeBotId === next ? session : { ...session, activeBotId: next }));

export const setSystemVersion = (next: string) =>
  actions.session((session) => ({ ...session, version: next }));

export const setCompaction = (next: CompactionPolicy) =>
  actions.session((session) => ({ ...session, compaction: next }));

export const setGlobalSettingsValues = (next: Record<string, unknown>) =>
  actions.session((session) => ({ ...session, globalSettings: next }));

export const setTemplates = (next: BotTemplateSummary[]) =>
  actions.session((session) => ({ ...session, templates: next }));

const MAX_EXT_STATE_KEYS = 200;

/**
 * 收到一条 `memory` 事件：把对应 Bot（或共享记忆的全局键）的版本号 +1。
 * 只有面板自己在看时才发请求 —— 这里只记账，不取数。
 */
export const noteMemoryWrite = (payload: unknown) =>
  actions.session((session) => {
    const next = reduceMemoryRev(session.memoryRev, payload);
    return next === session.memoryRev ? session : { ...session, memoryRev: next };
  });

export const bumpSseReconnectSeq = () =>
  actions.session((session) => ({ ...session, sseReconnectSeq: session.sseReconnectSeq + 1 }));

export const setExtensions = (next: ExtensionView[]) =>
  actions.session((session) => {
    if (
      session.extensions.length === next.length &&
      JSON.stringify(session.extensions) === JSON.stringify(next)
    ) {
      return session;
    }
    return { ...session, extensions: next };
  });

export const setAcpAgents = (next: AcpAgentStatus[]) =>
  actions.session((session) => {
    if (
      session.acpAgents.length === next.length &&
      JSON.stringify(session.acpAgents) === JSON.stringify(next)
    ) {
      return session;
    }
    return { ...session, acpAgents: next };
  });

export const upsertAcpAgentStatus = (status: AcpAgentStatus) =>
  actions.session((session) => {
    const idx = session.acpAgents.findIndex((item) => item.id === status.id);
    if (idx === -1) {
      return { ...session, acpAgents: [...session.acpAgents, status] };
    }
    if (JSON.stringify(session.acpAgents[idx]) === JSON.stringify(status)) {
      return session;
    }
    const next = [...session.acpAgents];
    next[idx] = status;
    return { ...session, acpAgents: next };
  });

export const patchExtState = (
  extId: string,
  scopeType: 'global' | 'bot' | 'conversation',
  scopeId: string,
  key: string,
  value: unknown,
  updatedAt: number,
) => {
  const cacheKey = extStateCacheKey(extId, scopeType, scopeId, key);
  actions.session((session) => {
    const existing = session.extStates[cacheKey];
    if (existing) {
      if (existing.updatedAt > updatedAt) return session;
      if (existing.updatedAt === updatedAt && JSON.stringify(existing.value) === JSON.stringify(value)) {
        return session;
      }
    }
    const nextStates: Record<string, { value: unknown; updatedAt: number }> = {
      ...session.extStates,
      [cacheKey]: { value, updatedAt },
    };
    const keys = Object.keys(nextStates);
    if (keys.length > MAX_EXT_STATE_KEYS) {
      keys.sort((a, b) => (nextStates[a]?.updatedAt ?? 0) - (nextStates[b]?.updatedAt ?? 0));
      const dropCount = keys.length - MAX_EXT_STATE_KEYS;
      for (let i = 0; i < dropCount; i += 1) {
        const victim = keys[i];
        if (victim && victim !== cacheKey) delete nextStates[victim];
      }
    }
    return {
      ...session,
      extStates: nextStates,
    };
  });
};

export const clearExtState = (
  extId: string,
  scopeType: 'global' | 'bot' | 'conversation',
  scopeId: string,
  key: string,
) => {
  const cacheKey = extStateCacheKey(extId, scopeType, scopeId, key);
  actions.session((session) => {
    if (!(cacheKey in session.extStates)) return session;
    const nextStates = { ...session.extStates };
    delete nextStates[cacheKey];
    return { ...session, extStates: nextStates };
  });
};

export const patchExtCardInEntries = (card: ExtCardView) =>
  actions.threads((threads) => {
    let changed = false;
    const nextEntries = threads.entries.map((entry) => {
      if (entry.role === 'ext-card' && entry.extCard?.cardId === card.cardId) {
        if (entry.extCard.updatedAt > card.updatedAt) return entry;
        changed = true;
        return { ...entry, extCard: card };
      }
      return entry;
    });
    return changed ? { ...threads, entries: nextEntries } : threads;
  });

export const setConversationId = (next: string | null) =>
  actions.threads((threads) => (threads.conversationId === next ? threads : { ...threads, conversationId: next }));

export const setEntries = (next: Setter<ThreadEntry[]>) =>
  actions.threads((threads) => {
    const value = typeof next === 'function' ? next(threads.entries) : next;
    return value === threads.entries ? threads : { ...threads, entries: value };
  });

export const setTranscriptTruncated = (next: boolean) =>
  actions.threads((threads) => (threads.truncated === next ? threads : { ...threads, truncated: next }));

export const setEntriesCursor = (next: string | null) =>
  actions.threads((threads) => (threads.entriesCursor === next ? threads : { ...threads, entriesCursor: next }));

export const setTopicSeq = (next: number | null) =>
  actions.threads((threads) => (threads.topicSeq === next ? threads : { ...threads, topicSeq: next }));

/** 按需把思考正文补回窗口里的那一条（D264），按会话隔离且不碰其它字段。 */
export const patchEntryThinking = (entryId: string, thinking: string, conversationId?: string) =>
  actions.threads((threads) => {
    if (conversationId && threads.conversationId !== conversationId) return threads;
    let changed = false;
    const entries = threads.entries.map((entry) => {
      if (entry.id !== entryId) return entry;
      if (entry.thinking === thinking && entry.thinkingChars === undefined) return entry;
      changed = true;
      const next: typeof entry = { ...entry, thinking };
      delete next.thinkingChars;
      return next;
    });
    return changed ? { ...threads, entries } : threads;
  });

/** 按需把工具输出 / 入参 / 压缩摘要正文补回窗口里的那一条，按会话隔离。 */
export const patchEntryText = (
  entryId: string,
  text: string,
  conversationId?: string,
  toolArgs?: Record<string, unknown>,
) =>
  actions.threads((threads) => {
    if (conversationId && threads.conversationId !== conversationId) return threads;
    let changed = false;
    const entries = threads.entries.map((entry) => {
      if (entry.id !== entryId) return entry;
      const textAlreadyFresh = entry.text === text && entry.textChars === undefined;
      // 截断预览与「只剩长度」都算未补全，拿到真值后必须把两个标记都清掉。
      const argsPending = entry.toolArgsTruncated === true || entry.toolArgsChars !== undefined;
      const argsAlreadyFresh =
        toolArgs === undefined
          ? !argsPending || entry.toolArgs !== undefined
          : entry.toolArgs === toolArgs &&
            entry.toolArgsChars === undefined &&
            entry.toolArgsTruncated === undefined;
      if (textAlreadyFresh && argsAlreadyFresh) return entry;
      changed = true;
      const next: typeof entry = { ...entry, text };
      delete next.textChars;
      if (toolArgs !== undefined) {
        next.toolArgs = toolArgs;
        delete next.toolArgsChars;
        delete next.toolArgsTruncated;
        delete next.toolArgsPreview;
      }
      return next;
    });
    return changed ? { ...threads, entries } : threads;
  });

export const setTranscript = (next: Setter<TranscriptState>) =>
  actions.threads((threads) => ({ ...threads, transcript: typeof next === 'function' ? next(threads.transcript) : next }));

export const setLiveState = (next: Setter<LiveStateView | null>) =>
  actions.threads((threads) => {
    const value = typeof next === 'function' ? next(threads.live) : next;
    return value === threads.live ? threads : { ...threads, live: value };
  });

export const setTopics = (next: Topic[]) =>
  actions.threads((threads) => ({ ...threads, topics: next }));

export const setTopicsTruncated = (next: boolean) =>
  actions.threads((threads) => ({ ...threads, topicsTruncated: next }));

export const setTopicsLoading = (next: boolean) =>
  actions.threads((threads) => ({ ...threads, topicsLoading: next }));

export const setTopicsError = (next: string) =>
  actions.threads((threads) => ({ ...threads, topicsError: next }));

export const setTopicsPage = (next: { cursor: string | null; total: number }) =>
  actions.threads((threads) => ({ ...threads, topicsCursor: next.cursor, topicsTotal: next.total }));

export const setTopicsLoadingMore = (next: boolean) =>
  actions.threads((threads) => ({ ...threads, topicsLoadingMore: next }));

export const setTopicsQuery = (next: string) =>
  actions.threads((threads) => (threads.topicsQuery === next ? threads : { ...threads, topicsQuery: next }));

/**
 * 「加载更多」：把下一页**追加**到已加载列表的尾部（服务端已按新→旧排好，两页之间也是这个顺序）。
 *
 * 用 id 去重而不是整段替换：并发点两次「加载更多」、或翻页期间刚好有新话题写进来（`total` 变大、第一页
 * 被重新拉取）时，重复的话题不能被画两遍。
 */
export const appendTopics = (next: Topic[]) =>
  actions.threads((threads) => {
    const seen = new Set(threads.topics.map((topic) => topic.id));
    const appended = next.filter((topic) => !seen.has(topic.id));
    return appended.length === 0 ? threads : { ...threads, topics: [...threads.topics, ...appended] };
  });

export const setMobileMenuOpen = (next: boolean) =>
  actions.ui((ui) => (ui.mobileMenuOpen === next ? ui : { ...ui, mobileMenuOpen: next }));

export const setFocusSchedulesSeq = (next: Setter<number>) =>
  actions.ui((ui) => ({ ...ui, focusSchedulesSeq: typeof next === 'function' ? next(ui.focusSchedulesSeq) : next }));

export const setSettingsTab = (next: SettingsTab | null) =>
  actions.ui((ui) => (ui.settingsTab === next ? ui : { ...ui, settingsTab: next }));

export const setSettingsOpen = (next: boolean) => {
  if (!next) setSettingsTab(null);
};

export const writeTasks = (next: Setter<BoardTask[]>) =>
  actions.board((board) => ({ ...board, tasks: typeof next === 'function' ? next(board.tasks) : next }));

export const writeTasksError = (next: string | null) =>
  actions.board((board) => (board.tasksError === next ? board : { ...board, tasksError: next }));

export const writeSchedules = (next: Setter<ScheduledTask[]>) =>
  actions.board((board) => ({ ...board, schedules: typeof next === 'function' ? next(board.schedules) : next }));

export const writeApprovals = (next: Setter<ApprovalRequest[]>) =>
  actions.approvals((slice) => ({ ...slice, rows: typeof next === 'function' ? next(slice.rows) : next }));
