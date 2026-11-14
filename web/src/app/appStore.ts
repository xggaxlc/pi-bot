import { actions } from '../store/state';
import type { SettingsTab } from '../store/route';
import type { TranscriptState } from '../lib/transcriptLoad';
import type {
  ApprovalRequest,
  BoardTask,
  BotConfig,
  BotGroup,
  BotTemplateSummary,
  CompactionPolicy,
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

export const setConversationId = (next: string | null) =>
  actions.threads((threads) => (threads.conversationId === next ? threads : { ...threads, conversationId: next }));

export const setEntries = (next: Setter<ThreadEntry[]>) =>
  actions.threads((threads) => {
    const value = typeof next === 'function' ? next(threads.entries) : next;
    return value === threads.entries ? threads : { ...threads, entries: value };
  });

export const setTranscriptTruncated = (next: boolean) =>
  actions.threads((threads) => (threads.truncated === next ? threads : { ...threads, truncated: next }));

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
