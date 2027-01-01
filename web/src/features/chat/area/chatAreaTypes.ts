import type { ScheduleDraftPayload, TodoMutationAction } from '../../../lib/api';
import type { SettingsTab } from '../../../store/route';
import type {
  ApprovalRequest,
  BoardTask,
  BotConfig,
  EditableQueuedMessage,
  LiveStateView,
  MessageReply,
  ModelInfo,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
  ScheduledTask,
  SendMode,
  ThreadAttachment,
  ThreadEntry,
} from '../../../types';
import type { TopicsPanelData } from '../../sidebar/TopicList';

export interface ChatAreaProps {
  activeBot: BotConfig | null;
  conversationId?: string | null;
  allBots: BotConfig[];
  availableModels: ModelInfo[];
  entries: ThreadEntry[];
  transcriptTruncated?: boolean;
  /** 正在拉当前 Bot 的聊天记录：消息区显示加载态，不能显示「还没有消息」。 */
  transcriptLoading?: boolean;
  /** 拉聊天记录失败的可读文案：消息区显示错误态 + 重试，也不能落空态。 */
  transcriptError?: string | null;
  /** 屏幕上已有旧消息、后台正在补拉：顶部一条提示，不动旧消息。 */
  transcriptSyncing?: boolean;
  /** 这一轮后台补拉开始的时刻（300ms 展示延迟由它算）。 */
  transcriptSyncStartedAt?: number | null;
  /** 后台补拉失败的短句：顶部原地提示 + 重试，不换成整屏错误态。 */
  transcriptSyncError?: string | null;
  /** 服务端 `/api/unread` 是否至少水合过一次，防止冷启动无本地缓存时提前覆盖远端水线。 */
  unreadHydrated?: boolean;
  onRetryTranscript?: () => void;
  liveState?: LiveStateView | null;
  tasks: BoardTask[];
  schedules?: ScheduledTask[];
  defaultTimezone?: string;
  focusSchedulesSeq?: number;
  openResetSeq?: number;
  openStopAllSeq?: number;
  approvals?: ApprovalRequest[];
  onOpenMobileMenu?: () => void;
  onSendMessage: (
    text: string,
    mode?: SendMode,
    files?: File[],
    reply?: MessageReply,
    stagedUploads?: string[],
    existingAttachments?: ThreadAttachment[],
  ) => Promise<void>;
  onResetThread: (options?: { swarmAction?: 'pause' | 'cancel' }) => Promise<void>;
  onAbortThread?: () => Promise<void>;
  onSelectBot: (botId: string) => void;
  onUpdateBot: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  onSaveSchedule?: (payload: ScheduleDraftPayload, existingId?: string) => Promise<void>;
  onToggleScheduleEnabled?: (schedule: ScheduledTask, enabled: boolean) => Promise<void>;
  onRunScheduleNow?: (scheduleId: string) => Promise<void>;
  onCancelScheduleRun?: (scheduleId: string) => Promise<void>;
  onDeleteSchedule?: (scheduleId: string) => Promise<void>;
  onSteerQueue?: (submissionId: string) => Promise<void>;
  onInterruptQueue?: (submissionId: string) => Promise<void>;
  onCancelQueue?: (submissionId: string) => Promise<void>;
  onBeginEditQueue?: (submissionId: string) => Promise<EditableQueuedMessage>;
  /**
   * 清掉服务端的「编辑中」留底（N1）：用户在「智能体已空闲」弹窗里选了保留在输入框 / 放弃之后，
   * 这条消息不再属于队列，下次打开会话不该再被恢复一次。
   */
  onClearQueueEditDraft?: (conversationId: string) => Promise<void>;
  onReinsertQueue?: (input: {
    conversationId?: string;
    text: string;
    mode?: 'steer' | 'followUp';
    existingAttachments?: ThreadAttachment[];
    stagedUploads?: string[];
    replyToEntryId?: string;
    anchor?: QueuedEditAnchor;
    onlyIfBusy?: boolean;
  }) => Promise<ReinsertQueueItemResult>;
  onEditQueue?: (
    submissionId: string,
    text: string,
    options?: { keepImageUrls?: string[]; removeImageUrls?: string[]; removeImageNames?: string[] }
  ) => Promise<void>;
  onDecideApproval?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
  onUpdateTodos?: (action: TodoMutationAction, id?: string) => Promise<void>;
  onCancelFollowUp?: (followUpId: string) => Promise<void>;
  /** 没配模型时打开设置的「模型厂商」页（G-14）。 */
  onOpenProviders?: () => void;
  /** 可选：打开全局设置弹窗。 */
  onOpenSettings?: (tab?: SettingsTab) => void;
  /** 可选：打开全局命令面板 (⌘K)。 */
  onOpenCommandPalette?: () => void;
  topicsPanel?: TopicsPanelData;
  showThinking?: boolean;
  showTools?: boolean;
}
