import React, { useMemo, useState } from 'react';
import {
  ApprovalRequest,
  BoardTask,
  BotConfig,
  LiveStateView,
  ScheduledTask,
  ThreadAttachment,
  ThreadEntry,
} from '../types';
import { BotAvatarIcon } from './BotAvatarIcon';
import { BotHandoffBanner } from './BotHandoffBanner';
import { ToolExecutionCard } from './ToolExecutionCard';
import { SafetyApprovalCard } from './SafetyApprovalCard';
import { MessageRenderer } from './MessageRenderer';
import { MessageCopyButton } from './MessageCopyButton';
import { Hint, clipHint } from './Tooltip';
import {
  collapsesIntoDispatchCard,
  isDispatchFailure,
  isDispatchToolEntry,
} from '../lib/dispatchCollapse';
import {
  AlertCircle,
  AlertTriangle,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  FileText,
  Maximize2,
  MessageSquareText,
  Send,
  X,
  Zap,
} from 'lucide-react';

export function describeBotMessage(
  entry: ThreadEntry,
  activeBotId?: string | null,
  getBot?: (id?: string) => BotConfig | undefined,
) {
  const isOutgoing = Boolean(activeBotId && entry.from === activeBotId);
  const peerId = isOutgoing ? entry.to : entry.from;
  const isTaskReply = Boolean(entry.taskId) && entry.direction === 'reply';
  const peerBot = getBot ? getBot(peerId) : undefined;
  const peerName = peerBot?.name ?? peerId ?? '';

  if (isTaskReply) {
    return {
      isOutgoing,
      peerBot,
      peerName,
      lead: isOutgoing ? '已向' : '收到来自',
      tail: isOutgoing ? '交付任务成果' : '的任务回执',
    };
  }

  return {
    isOutgoing,
    peerBot,
    peerName,
    lead: isOutgoing ? '已发消息给' : '收到来自',
    tail: isOutgoing ? '' : '的消息',
  };
}

const KNOWN_TASK_STATUSES: BoardTask['status'][] = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timeout',
];

/**
 * 剥离用户消息中的系统提示词前缀、附件引导词以及历史遗留追加的「图片：xxx」行
 */
export function cleanDisplayMessage(text: string): string {
  if (!text) return '';
  let cleaned = text.replace(/^\[来自系统真实用户本人\]：\s*/, '');
  const markIdx = cleaned.indexOf('\n\n这些文件已经在磁盘上。');
  if (markIdx !== -1) {
    cleaned = cleaned.slice(0, markIdx);
  } else {
    const rawGuideIdx = cleaned.indexOf('这些文件已经在磁盘上。');
    if (rawGuideIdx !== -1) {
      cleaned = cleaned.slice(0, rawGuideIdx);
    }
  }
  const lines = cleaned.split(/\r?\n/);
  let i = lines.length - 1;
  while (i >= 0) {
    const line = lines[i].trim();
    if (line === '') {
      i--;
      continue;
    }
    if (/^(?:图片|文件)：/.test(line)) {
      i--;
      continue;
    }
    break;
  }
  return lines.slice(0, i + 1).join('\n').trim();
}

/**
 * 校验消息条目是否应当在外层渲染消息行。
 * 若无文本、无可见思考、无附件、无错误，则直接返回 false，彻底避免外层孤立渲染头像与时间戳。
 */
export function shouldRenderChatEntry(
  entry: ThreadEntry,
  options: { showThinking?: boolean } = {},
): boolean {
  const isUser = entry.role === 'user';
  const isAssistantError = !isUser && Boolean(entry.error);
  const displayText = isUser ? cleanDisplayMessage(entry.text) : (entry.text ?? '');
  const hasThinking = !isUser && Boolean(options.showThinking && entry.thinking);
  const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
  const hasError = isAssistantError;

  return Boolean(displayText || hasThinking || hasAttachments || hasError);
}
const asTaskStatus = (value?: string): BoardTask['status'] =>
  KNOWN_TASK_STATUSES.includes(value as BoardTask['status'])
    ? (value as BoardTask['status'])
    : 'queued';

export interface ChatMessageListProps {
  entries: ThreadEntry[];
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  tasks: BoardTask[];
  schedules?: ScheduledTask[];
  approvals?: ApprovalRequest[];
  liveState: LiveStateView | null;
  transcriptTruncated?: boolean;
  showThinking?: boolean;
  showTools?: boolean;
  onSelectBot: (botId: string) => void;
  onSelectTask?: (task: BoardTask) => void;
  onOpenHandoff?: (entry: ThreadEntry, targetBot?: BotConfig) => void;
  onOpenRunsDialog?: (scheduleId: string, runId?: string | null) => void;
  onDecideApproval?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
  onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
  onOpenBotMessage?: (entry: ThreadEntry) => void;
  onOpenCompaction?: (entry: ThreadEntry) => void;
  dismissedCompactionError?: string | null;
  onDismissCompactionError?: (err: string) => void;
}

export const ChatMessageList: React.FC<ChatMessageListProps> = React.memo(({
  entries,
  activeBot,
  allBots,
  tasks,
  schedules = [],
  approvals = [],
  liveState,
  transcriptTruncated = false,
  showThinking = true,
  showTools = false,
  onSelectBot,
  onSelectTask,
  onOpenHandoff,
  onOpenRunsDialog,
  onDecideApproval,
  onOpenLightbox,
  onOpenBotMessage,
  onOpenCompaction,
  dismissedCompactionError,
  onDismissCompactionError,
}) => {
  const [expandedReports, setExpandedReports] = useState<Record<string, boolean>>({});

  const toggleReport = (id: string) => {
    setExpandedReports((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const botMap = useMemo(() => new Map(allBots.map((b) => [b.id, b])), [allBots]);
  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const activeBotPendingApprovals = approvals.filter(
    (a) => a.botId === activeBot?.id && a.status === 'pending'
  );

  const recentBotTasks = useMemo(() => {
    if (!activeBot || entries.length > 0) return [];
    return tasks
      .filter((t) => t.toBotId === activeBot.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 5);
  }, [activeBot, entries.length, tasks]);

  const compactTaskStatus = (status: BoardTask['status']) => {
    switch (status) {
      case 'completed':
        return { label: '已完成', tone: 'text-emerald-600 bg-emerald-50 border-emerald-200/60', dot: 'bg-emerald-500' };
      case 'running':
        return { label: '执行中', tone: 'text-blue-600 bg-blue-50 border-blue-200/60', dot: 'bg-blue-500 animate-pulse' };
      case 'failed':
        return { label: '失败', tone: 'text-rose-600 bg-rose-50 border-rose-200/60', dot: 'bg-rose-500' };
      case 'queued':
        return { label: '排队中', tone: 'text-zinc-500 bg-zinc-50 border-zinc-200/70', dot: 'bg-zinc-400' };
      case 'cancelled':
        return { label: '已取消', tone: 'text-zinc-400 bg-zinc-50 border-zinc-200/60', dot: 'bg-zinc-300' };
      case 'timeout':
      default:
        return { label: '超时', tone: 'text-zinc-400 bg-zinc-50 border-zinc-200/60', dot: 'bg-zinc-300' };
    }
  };

  const formatTimestamp = (ts: number) => {
    if (!ts || ts <= 0) return '';
    const date = new Date(ts);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    // 只有真正 60 秒以内发出的消息才显示「刚刚」
    if (diffMs >= 0 && diffMs < 60_000) return '刚刚';
    const isToday =
      date.getDate() === now.getDate() &&
      date.getMonth() === now.getMonth() &&
      date.getFullYear() === now.getFullYear();

    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');

    return isToday ? `今天 ${hours}:${minutes}` : `${date.getMonth() + 1}月${date.getDate()}日 ${hours}:${minutes}`;
  };

  const botById = (id?: string) => (id ? botMap.get(id) : undefined);

  const findTaskForEntry = (entry: ThreadEntry): BoardTask | undefined => {
    if (entry.taskId) {
      const direct = taskMap.get(entry.taskId);
      if (direct) return direct;
    }
    const match = entry.text.match(/^\[任务 #([a-zA-Z0-9_-]+)\]/);
    const taskId = match ? match[1] : null;
    if (!taskId) return undefined;
    return taskMap.get(taskId);
  };

  const resolveHandoffTarget = (entry: ThreadEntry, task?: BoardTask | null) => {
    const candidateIds = [task?.toBotId, entry.to, entry.from];
    for (const id of candidateIds) {
      const bot = botById(id);
      if (bot) return bot;
    }
    return null;
  };

  const compactions = liveState?.compactions ?? [];
  const compaction =
    compactions.find((item) => item.blocking === true) ?? (liveState?.running ? undefined : compactions[0]);
  const compactionFailure = liveState?.compactionFailure ?? null;
  const compactionFailed = compaction !== undefined && compactionFailure != null;
  const failureDismissed = compactionFailure !== null && compactionFailure.error === dismissedCompactionError;
  const failureText = compactionFailure
    ? `${
        compactionFailure.trigger === 'threshold'
          ? '上下文达到阈值，压缩失败'
          : compactionFailure.trigger === 'overflow'
            ? '上下文溢出，压缩失败'
            : compactionFailure.trigger === 'manual'
              ? '手动压缩失败'
              : '上下文压缩失败'
      }：${compactionFailure.error.length > 80 ? `${compactionFailure.error.slice(0, 80)}…` : compactionFailure.error}`
    : '';
  const compactionText = compaction
    ? compactionFailed
      ? '压缩失败，正在重试…'
      : compaction.trigger === 'threshold'
        ? '上下文达到阈值，正在压缩…'
        : compaction.trigger === 'overflow'
          ? '上下文溢出，正在压缩…'
          : '正在压缩上下文…'
    : '';

  if (entries.length === 0 && (!liveState || !liveState.running)) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-center p-8 select-none">
        {activeBot && (
          <div className="mb-4">
            <BotAvatarIcon
              avatar={activeBot.avatar}
              name={activeBot.name}
              size="xl"
            />
          </div>
        )}
        <h3 className="font-semibold text-zinc-800 text-sm mb-1">
          {allBots.length === 0 ? '还没有 Bot' : `向 ${activeBot?.name || '智能体'} 发起对话`}
        </h3>
        <p className="text-xs text-zinc-400 max-w-sm leading-relaxed">
          {allBots.length === 0
            ? '先在左侧创建一个 Bot，再开始对话。'
            : `这是与 ${activeBot?.name || '智能体'} 的对话，还没有消息。它执行的协作任务会记录在下方。`}
        </p>
        {recentBotTasks.length > 0 && (
          <div className="max-w-md w-full mt-6 space-y-1.5 text-left">
            <div className="text-[11px] font-medium text-zinc-400 px-1">最近协作任务</div>
            {recentBotTasks.map((task) => {
              const badge = compactTaskStatus(task.status);
              return (
                <Hint key={task.id} label={task.title}>
                  <button
                    aria-label={task.title}
                    type="button"
                    onClick={() => onSelectTask?.(task)}
                    className="w-full flex items-center gap-2 rounded-xl border border-zinc-200/70 bg-white hover:bg-zinc-50 px-3 py-2 text-xs transition-colors cursor-pointer"
                  >
                    <span
                      className={`flex items-center gap-1 flex-shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${badge.tone}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${badge.dot}`} />
                      <span>{badge.label}</span>
                    </span>
                    <span className="flex-1 min-w-0 truncate text-zinc-700">{task.title}</span>
                    <span className="flex-shrink-0 text-[10px] text-zinc-400 tabular-nums">
                      {formatTimestamp(task.createdAt)}
                    </span>
                  </button>
                </Hint>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      {transcriptTruncated && (
        <div className="text-center text-[11px] text-zinc-400 select-none" role="note">
          更早的消息未加载（只显示当前话题最近的消息）
        </div>
      )}
      {entries.map((entry, index) => {
        const isTool = entry.role === 'tool';
        const isNote = entry.role === 'note';
        const isTaskReport =
          entry.role === 'user' && entry.text.trim().startsWith('[任务 #');
        const isDispatchTool = isDispatchToolEntry(entry);
        const isTaskDispatch = isNote || isDispatchTool;

        if (entry.role === 'bot-message') {
          const messageKey = entry.id || String(index);
          const { isOutgoing, peerBot, peerName, lead, tail } = describeBotMessage(
            entry,
            activeBot?.id,
            botById,
          );

          return (
            <div key={messageKey} className="my-2 pl-10 flex justify-start max-w-full min-w-0">
              <div className="border border-zinc-200 bg-white shadow-2xs overflow-hidden max-w-xl max-w-full min-w-0 rounded-2xl">
                <Hint label="查看消息全文">
                  <button
                    type="button"
                    onClick={() => onOpenBotMessage?.(entry)}
                    aria-haspopup="dialog"
                    className="group w-full flex flex-wrap items-center gap-x-1.5 gap-y-1 px-3.5 py-1.5 text-xs text-zinc-500 hover:bg-zinc-50 transition-colors select-none cursor-pointer text-left"
                  >
                    {isOutgoing ? (
                      <Send className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 transition-colors shrink-0" />
                    ) : (
                      <MessageSquareText className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 transition-colors shrink-0" />
                    )}

                    <span className="font-normal text-[11.5px] text-zinc-400 whitespace-nowrap">{lead}</span>

                    {peerName && (
                      <span className="inline-flex items-center gap-1 font-medium text-zinc-700 text-xs shrink-0 whitespace-nowrap">
                        <BotAvatarIcon
                          avatar={peerBot?.avatar}
                          name={peerName}
                          size="xs"
                        />
                        <span>{peerName}</span>
                      </span>
                    )}

                    {tail && <span className="font-normal text-[11.5px] text-zinc-400 whitespace-nowrap">{tail}</span>}

                    <span className="ml-1 text-[11px] text-zinc-400 group-hover:text-zinc-600 transition-colors whitespace-nowrap shrink-0">
                      查看 →
                    </span>
                  </button>
                </Hint>
              </div>
            </div>
          );
        }

        if (entry.role === 'task-card') {
          const cardKey = entry.id || String(index);
          const task = findTaskForEntry(entry);
          const taskId = entry.taskId || task?.id;
          const targetBot = task ? botById(task.toBotId) : botById(entry.to);
          const targetName = targetBot?.name || entry.to || '智能体';
          const title = entry.title || entry.text || task?.title || '未命名任务';
          const badge = compactTaskStatus(task?.status ?? asTaskStatus(entry.status));

          return (
            <div key={cardKey} className="my-2 pl-10 flex justify-start max-w-full min-w-0">
              <div className="border border-zinc-200 bg-white shadow-2xs overflow-hidden max-w-xl max-w-full min-w-0 rounded-2xl w-full">
                <Hint label={taskId ? `查看协作任务 #${taskId}` : '查看协作任务详情'}>
                  <button
                    type="button"
                    onClick={() => {
                      if (task) {
                        onSelectTask?.(task);
                      } else if (taskId) {
                        onSelectTask?.({
                          id: taskId,
                          title,
                          spec: '',
                          priority: 'normal',
                          status: asTaskStatus(entry.status),
                          fromBotId: entry.from || '',
                          fromConversationId: entry.conversationId,
                          toBotId: entry.to || targetBot?.id || '',
                          conversationId: null,
                          runtimeTaskId: null,
                          depth: 0,
                          progress: '',
                          result: '',
                          error: '',
                          createdAt: entry.ts || Date.now(),
                          updatedAt: entry.ts || Date.now(),
                          completedAt: null,
                        });
                      } else {
                        onOpenHandoff?.(entry, targetBot);
                      }
                    }}
                    className="w-full text-left p-3 hover:bg-zinc-50/70 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[11px] font-medium text-zinc-400 flex-shrink-0">派发任务给</span>
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-zinc-700 truncate">
                          <BotAvatarIcon avatar={targetBot?.avatar} name={targetName} size="xs" />
                          <span>{targetName}</span>
                        </span>
                      </div>
                      <span
                        className={`flex items-center gap-1 shrink-0 whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${badge.tone}`}
                      >
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${badge.dot}`} />
                        <span>{badge.label}</span>
                      </span>
                    </div>

                    <div className="text-xs font-medium text-zinc-900 truncate mb-1">
                      {title}
                    </div>

                    <div className="flex items-center justify-between text-[11px] text-zinc-400">
                      <span className="truncate">
                        {taskId ? `#${taskId}` : ''}
                      </span>
                      <span className="text-zinc-300 group-hover:text-zinc-500 transition-colors flex-shrink-0">
                        打开详情 →
                      </span>
                    </div>
                  </button>
                </Hint>
              </div>
            </div>
          );
        }

        // Structured scheduled task completion notification (`app.scheduled-report`):
        if (entry.role === 'scheduled-report') {
          const reportKey = entry.id || String(index);
          const isExpanded = expandedReports[reportKey] ?? false;
          const isFailed = entry.status === 'failed' || entry.status === 'timeout';
          const statusBadge =
            entry.status === 'completed'
              ? { label: '已完成', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200/80' }
              : entry.status === 'timeout'
                ? { label: '执行超时', cls: 'bg-amber-50 text-amber-700 border-amber-200/80' }
                : entry.status === 'cancelled'
                  ? { label: '已取消', cls: 'bg-zinc-100 text-zinc-600 border-zinc-200' }
                  : { label: '执行失败', cls: 'bg-rose-50 text-rose-700 border-rose-200/80' };
          const linkedSchedule = entry.scheduleId
            ? schedules.find((s) => s.id === entry.scheduleId)
            : undefined;

          return (
            <div key={reportKey} className="my-2 pl-10 max-w-xl">
              <div
                className={`rounded-xl border overflow-hidden text-xs shadow-2xs ${
                  isFailed
                    ? 'border-rose-200/80 bg-rose-50/40'
                    : 'border-zinc-200/90 bg-white'
                }`}
              >
                <div className="flex items-center justify-between gap-2 px-3 py-2">
                  <button
                    type="button"
                    onClick={() => toggleReport(reportKey)}
                    className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    {isFailed ? (
                      <AlertCircle className="w-3.5 h-3.5 text-rose-600 flex-shrink-0" />
                    ) : (
                      <CalendarClock className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
                    )}
                    <span className="font-medium text-zinc-900 truncate">
                      定时任务：{entry.title || '未命名计划'}
                    </span>
                    <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium border shrink-0 whitespace-nowrap ${statusBadge.cls}`}>
                      {statusBadge.label}
                    </span>
                    {entry.scheduleSummary && (
                      <span className="hidden sm:inline text-[10.5px] text-zinc-400 truncate">
                        · {entry.scheduleSummary}
                      </span>
                    )}
                  </button>

                  <div className="flex items-center gap-2 text-[11px] text-zinc-400 flex-shrink-0">
                    {linkedSchedule && onOpenRunsDialog && (
                      <button
                        type="button"
                        onClick={() => onOpenRunsDialog(linkedSchedule.id, entry.runId)}
                        className="text-zinc-600 hover:text-zinc-900 hover:underline font-medium cursor-pointer"
                      >
                        执行记录
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => toggleReport(reportKey)}
                      className="flex items-center gap-0.5 hover:text-zinc-700 cursor-pointer"
                    >
                      <span>{isExpanded ? '收起' : '展开'}</span>
                      {isExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="p-3 bg-zinc-50/60 border-t border-zinc-100 text-zinc-800 text-xs max-h-64 overflow-y-auto">
                    <MessageRenderer
                      content={entry.text}
                      allBots={allBots}
                      onSelectBot={onSelectBot}
                      showThinking={showThinking}
                    />
                  </div>
                )}
              </div>
            </div>
          );
        }

        if (entry.kind === 'app.compaction' || (entry.role === 'divider' && entry.kind === 'app.compaction')) {
          const compactionKey = entry.id || String(index);
          const firstLine = entry.text.split('\n').find((l) => l.trim().length > 0) || '上下文已自动压缩';
          const summaryPreview = clipHint(firstLine.replace(/^#+\s*/, ''), 80);

          return (
            <Hint key={compactionKey} label="查看压缩摘要">
              <button
                type="button"
                onClick={() => onOpenCompaction?.(entry)}
                className="group w-full flex items-center gap-3 py-2 my-2 select-none cursor-pointer rounded-lg hover:bg-zinc-50/80 transition-colors"
              >
                <div className="flex-1 h-px bg-zinc-200 group-hover:bg-zinc-300 transition-colors" />
                <span className="flex-shrink-0 text-center text-[11px] text-zinc-400 group-hover:text-zinc-600 transition-colors">
                  上下文已压缩 · 查看摘要
                </span>
                <div className="flex-1 h-px bg-zinc-200 group-hover:bg-zinc-300 transition-colors" />
              </button>
            </Hint>
          );
        }

        if (entry.role === 'divider') {
          return null;
        }

        if (isTaskDispatch) {
          const prev = entries[index - 1];
          if (collapsesIntoDispatchCard(entry, prev)) {
            return null;
          }

          const task = findTaskForEntry(entry);
          if (isDispatchTool && isDispatchFailure(entry, task)) {
            return (
              <div key={entry.id || index} className="pl-10 flex justify-start">
                <ToolExecutionCard
                  toolName={entry.toolName}
                  text={entry.text}
                  status="error"
                />
              </div>
            );
          }

          const targetBot = resolveHandoffTarget(entry, task);

          return (
            <div key={entry.id || index} className="my-2">
              <BotHandoffBanner
                targetBot={targetBot || undefined}
                onClick={() => onOpenHandoff?.(entry, targetBot || undefined)}
              />
            </div>
          );
        }

        if (isTool) {
          if (!showTools) {
            return null;
          }
          return (
            <div key={entry.id || index} className="pl-10 flex justify-start">
              <ToolExecutionCard
                toolName={entry.toolName}
                text={entry.text}
                status={entry.failed ? 'error' : 'success'}
              />
            </div>
          );
        }

        if (isTaskReport) {
          const isExpanded = expandedReports[entry.id || index];
          const titleLine = entry.text.split('\n')[0] || '后台协作任务已完成';
          const task = findTaskForEntry(entry);

          return (
            <div key={entry.id || index} className="my-1.5 pl-10 max-w-xl">
              <div className="border border-zinc-200 bg-white rounded-xl shadow-2xs overflow-hidden">
                <div
                  onClick={() => toggleReport(entry.id || String(index))}
                  className="flex items-center justify-between p-2.5 bg-zinc-50/50 hover:bg-zinc-50 cursor-pointer select-none transition-colors"
                >
                  <div className="flex items-center gap-2 overflow-hidden pr-2">
                    {isExpanded ? (
                      <ChevronDown className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />
                    )}
                    <span className="text-xs font-semibold text-zinc-700 truncate">
                      {titleLine}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    {task && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectTask?.(task);
                        }}
                        className="text-[11px] text-zinc-400 hover:text-zinc-600 flex items-center gap-1"
                      >
                        <Maximize2 className="w-3 h-3" />
                        详情
                      </button>
                    )}
                  </div>
                </div>

                {isExpanded && (
                  <div className="p-3 bg-white border-t border-zinc-100 text-zinc-700 text-xs max-h-60 overflow-y-auto">
                    <MessageRenderer
                      content={entry.text}
                      allBots={allBots}
                      onSelectBot={onSelectBot}
                      showThinking={showThinking}
                    />
                  </div>
                )}
              </div>
            </div>
          );
        }

        if (!shouldRenderChatEntry(entry, { showThinking })) {
          return null;
        }

        const isUser = entry.role === 'user';
        const displayTs = (() => {
          if (entry.ts && entry.ts > 0) return entry.ts;
          // 向前追溯同轮次或最近一条带有有效时间的条目（Bot 回复紧随用户消息之后）
          for (let i = index - 1; i >= 0; i--) {
            const prev = entries[i];
            if (prev?.ts && prev.ts > 0) return prev.ts;
          }
          for (let i = index + 1; i < entries.length; i++) {
            const next = entries[i];
            if (next?.ts && next.ts > 0) return next.ts;
          }
          return 0;
        })();

        return (
          <div
            key={entry.id || index}
            className={`group flex items-start gap-3 ${isUser ? 'flex-row-reverse' : 'flex-row'}`}
          >
            <div className="mt-1 select-none">
              {isUser ? (
                <div className="w-8 h-8 rounded-full bg-zinc-900 text-white flex items-center justify-center font-bold text-xs shadow-2xs">
                  U
                </div>
              ) : (
                <BotAvatarIcon
                  avatar={activeBot?.avatar}
                  name={activeBot?.name || 'Bot'}
                  size="md"
                />
              )}
            </div>

            <div
              className={`flex-1 min-w-0 max-w-[92%] sm:max-w-[85%] space-y-1 ${
                isUser ? 'items-end' : 'items-start'
              }`}
            >
              <div
                className={`flex items-center gap-1.5 text-[11px] text-zinc-400 select-none ${
                  isUser ? 'justify-end pr-1' : 'justify-start pl-1'
                }`}
              >
                <span className="font-semibold text-zinc-700">
                  {isUser ? '你' : activeBot?.name || '智能体'}
                </span>
                <span className="text-[10px]">·</span>
                <span className="tabular-nums">
                  {displayTs > 0 ? formatTimestamp(displayTs) : '刚刚'}
                </span>
              </div>

              {entry.attachments && entry.attachments.length > 0 && (
                <ul
                  className={`flex flex-wrap gap-2 mb-1.5 ${
                    isUser ? 'justify-end' : 'justify-start'
                  }`}
                >
                  {entry.attachments.map((att, attIdx) => {
                    const isImg = att.kind === 'image' && att.url;
                    const imageAttachments = (entry.attachments ?? []).filter(
                      (item) => item.kind === 'image' && item.url
                    );
                    const imageIndex = isImg
                      ? imageAttachments.findIndex((item) => item === att)
                      : -1;

                    return (
                      <li key={attIdx} className="max-w-[280px]">
                        {isImg ? (
                          <Hint label="点击查看大图">
                            <button
                              type="button"
                              onClick={() => {
                                if (imageIndex >= 0 && onOpenLightbox) {
                                  onOpenLightbox({
                                    entryId: entry.id,
                                    images: imageAttachments,
                                    index: imageIndex,
                                  });
                                }
                              }}
                              className="cursor-zoom-in block"
                              aria-label={`查看图片 ${att.name}`}
                            >
                              <img
                                src={att.url}
                                alt={att.name}
                                className="max-h-48 max-w-full rounded-xl border border-zinc-200/80 object-cover shadow-2xs hover:opacity-95 transition-opacity"
                                loading="lazy"
                              />
                            </button>
                          </Hint>
                        ) : (
                          <div className="flex items-center gap-1.5 rounded-xl border border-zinc-200/80 bg-white/90 px-2.5 py-1 text-xs text-zinc-700 shadow-2xs">
                            <FileText className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />
                            <span className="truncate">{att.name}</span>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {(() => {
                const isAssistantError = !isUser && Boolean(entry.error);
                if (isAssistantError) {
                  return (
                    <div className="flex flex-col items-start w-full">
                      <div className="min-w-0 max-w-full p-3.5 rounded-2xl bg-rose-50/90 border border-rose-200/80 text-rose-950 rounded-tl-xs shadow-2xs space-y-2">
                        <div className="flex items-center gap-2 text-xs font-semibold text-rose-800">
                          <AlertCircle className="w-4 h-4 text-rose-500 shrink-0" />
                          <span>模型调用失败</span>
                        </div>
                        <div className="text-xs text-rose-700/90 font-mono whitespace-pre-wrap break-words bg-rose-100/50 p-2.5 rounded-xl border border-rose-200/50">
                          {entry.error || entry.text || '模型响应异常，未返回有效输出'}
                        </div>
                      </div>
                      <div className="flex items-center pt-0.5 px-0.5 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity justify-start">
                        <MessageCopyButton text={entry.error || entry.text} isBot={true} />
                      </div>
                    </div>
                  );
                }

                const displayText = isUser ? cleanDisplayMessage(entry.text) : entry.text;
                // 只推理、正文为空（或只有 toolCall）的 assistant 条目也要出气泡：否则思考卡片没处渲染，
                // 这正是结构化 thinking 在 UI 里完全消失的原因。showThinking=false 时不为此破例。
                const hasThinking = !isUser && showThinking && Boolean(entry.thinking);
                if (!displayText && !hasThinking) return null;
                return (
                  <div className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
                    <div
                      className={`min-w-0 max-w-full p-4 rounded-2xl ${
                        isUser
                          ? 'bg-zinc-900 text-white rounded-tr-xs shadow-2xs whitespace-pre-wrap text-sm leading-relaxed break-words font-sans select-text selection:bg-blue-600/50 selection:text-white'
                          : 'bg-[#f4f4f6] text-zinc-900 rounded-tl-xs shadow-2xs'
                      }`}
                    >
                      {isUser ? (
                        displayText
                      ) : (
                        <MessageRenderer
                          content={entry.text}
                          thinking={entry.thinking}
                          allBots={allBots}
                          onSelectBot={onSelectBot}
                          showThinking={showThinking}
                        />
                      )}
                    </div>

                    {displayText && (
                      <div
                        className={`flex items-center pt-0.5 px-0.5 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity ${
                          isUser ? 'justify-end' : 'justify-start'
                        }`}
                      >
                        <MessageCopyButton text={displayText} isBot={!isUser} />
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
        );
      })}

      {compaction && !failureDismissed && (
        <Hint
          label={
            compactionFailed
              ? `压缩失败：${liveState?.compactionFailure?.error || compaction.error || '未知原因'}${
                  compaction.attempt && compaction.attempt > 1 ? `（第 ${compaction.attempt} 次重试）` : ''
                }`
              : compactionText
          }
        >
          <div
            className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs select-none ${
              compactionFailed
                ? 'border-red-200 bg-red-50 text-red-700'
                : 'border-amber-200 bg-amber-50 text-amber-700'
            }`}
          >
            {compactionFailed ? (
              <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
            ) : (
              <Zap className="w-3.5 h-3.5 flex-shrink-0 animate-pulse" />
            )}
            <span className="truncate">{compactionText}</span>
            {compaction.attempt && compaction.attempt > 1 && (
              <span className="flex-shrink-0 opacity-70">第 {compaction.attempt} 次</span>
            )}
            {compactionFailed && onDismissCompactionError && compactionFailure && (
              <button
                type="button"
                onClick={() => onDismissCompactionError(compactionFailure.error)}
                aria-label="忽略这条压缩失败"
                className="ml-auto flex-shrink-0 rounded p-0.5 text-red-400 hover:text-red-700 hover:bg-red-100 transition-colors cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </Hint>
      )}

      {liveState && liveState.running && !compaction && (
        <div className="flex items-start gap-3">
          <div className="mt-1 select-none">
            <BotAvatarIcon
              avatar={activeBot?.avatar}
              name={activeBot?.name || 'Bot'}
              size="md"
            />
          </div>

          <div className="flex-1 min-w-0 max-w-[92%] sm:max-w-[85%] space-y-2">
            <div className="min-w-0 max-w-full bg-[#f4f4f6] text-zinc-900 p-4 rounded-2xl rounded-tl-xs shadow-2xs">
              <MessageRenderer
                content={liveState.partial}
                thinking={liveState.partialThinking}
                isStreaming={true}
                allBots={allBots}
                onSelectBot={onSelectBot}
                showThinking={showThinking}
              />

              {showTools && liveState.tools && liveState.tools.length > 0 && (
                <div className="mt-2 space-y-1">
                  {liveState.tools.map((t) => (
                    <ToolExecutionCard
                      key={t.callId}
                      toolName={t.name}
                      text={t.output || '正在运行中…'}
                      status={t.status === 'running' ? 'running' : 'success'}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {activeBotPendingApprovals.length > 0 && (
        <div className="space-y-2 pt-1">
          {activeBotPendingApprovals.map((approval) => (
            <SafetyApprovalCard
              key={approval.id}
              approval={approval}
              onDecide={onDecideApproval || (async () => {})}
            />
          ))}
        </div>
      )}
    </>
  );
});
