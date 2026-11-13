import React from 'react';
import type { BoardTask, BotConfig, ThreadEntry } from '../../../types';
import type { DecisionAnswerInput } from '../../../lib/decisionAnswer';
import { toDecisionView } from '../../../lib/workDecision';
import { BotAvatarIcon } from '../../../components/BotAvatarIcon';
import { DecisionCard } from '../../board/DecisionCard';
import { StatusBadge } from '../../../ui/StatusBadge';
import { MessageRenderer } from '../MessageRenderer';
import { Hint, clipHint } from '../../../components/Tooltip';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Maximize2,
  MessageSquareText,
  Send,
} from 'lucide-react';
import { isSystemNoticeKind } from '../../../lib/botMessageKind';
import {
  asTaskStatus,
  describeBotMessage,
  findBot,
  PROGRESS_LABEL,
} from './rowModel';

/** 没折进卡里的进展 / 决定卡（主会话里的 `dm:<id>` 决定就是这样，没有工作卡可挂）。 */
export const WorkProgressEntryRow: React.FC<{
  entry: ThreadEntry;
  showTools: boolean;
  decisionPending?: Record<string, boolean>;
  decisionNotices?: Record<string, string>;
  onAnswerDecision: (workId: string, progressId: string, answer: DecisionAnswerInput) => void;
}> = ({ entry, showTools, decisionPending, decisionNotices, onAnswerDecision }) => {
  const decision = toDecisionView(entry);
  if (decision) {
    return (
      <DecisionCard
        decision={decision}
        onAnswer={(progressId, answer) =>
          onAnswerDecision(entry.workId ?? `dm:${entry.conversationId}`, progressId, answer)
        }
        pending={decisionPending?.[decision.progressId] ?? false}
        notice={decisionNotices?.[decision.progressId]}
        showId={showTools}
      />
    );
  }
  return (
    <div className="my-1.5 pl-10 flex justify-start max-w-full min-w-0" data-work-progress="">
      <p className="text-[11.5px] text-zinc-500 whitespace-pre-wrap break-words max-w-xl">
        <span className="text-zinc-400 mr-1">{PROGRESS_LABEL[entry.progressKind ?? 'progress'] ?? '进展'}</span>
        {entry.text}
      </p>
    </div>
  );
};

/** Bot 间结构化往来 / 后台回合结束回执条目。 */
export const BotMessageEntryRow: React.FC<{
  entry: ThreadEntry;
  activeBotId?: string | null;
  allBots: BotConfig[];
  onOpenBotMessage?: (entry: ThreadEntry) => void;
}> = ({ entry, activeBotId, allBots, onOpenBotMessage }) => {
  const { kind, isOutgoing, peerBot, peerName, lead, tail } = describeBotMessage(
    entry,
    activeBotId,
    (id?: string) => findBot(allBots, id),
  );

  return (
    <div className="my-2 pl-10 flex justify-start max-w-full min-w-0">
      <div className="border border-zinc-200 bg-white shadow-2xs overflow-hidden max-w-xl max-w-full min-w-0 rounded-2xl">
        <Hint
          label={
            kind === 'work-batch' ? '查看这几份回执' : isSystemNoticeKind(kind) ? '查看这一轮的回执' : '查看消息全文'
          }
        >
          <button
            type="button"
            onClick={() => onOpenBotMessage?.(entry)}
            aria-haspopup="dialog"
            className="group w-full flex flex-wrap items-center gap-x-1.5 gap-y-1 px-3.5 py-1.5 text-xs text-zinc-500 hover:bg-zinc-50 transition-colors select-none cursor-pointer text-left"
          >
            {isSystemNoticeKind(kind) ? (
              // A system notice (round end / merged receipts): neither a send nor an incoming message.
              <Bot className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 transition-colors shrink-0" />
            ) : isOutgoing ? (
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
};

/** 未折叠进 WorkCard 的独立工单卡片条目。 */
export const TaskCardEntryRow: React.FC<{
  entry: ThreadEntry;
  task?: BoardTask;
  allBots: BotConfig[];
  onSelectTask?: (task: BoardTask) => void;
  onOpenHandoff?: (entry: ThreadEntry, targetBot?: BotConfig) => void;
}> = ({ entry, task, allBots, onSelectTask, onOpenHandoff }) => {
  const taskId = entry.taskId || task?.id;
  const inbound = entry.cardDirection === 'inbound';
  const peerId = inbound ? entry.from || task?.fromBotId : entry.to || task?.toBotId;
  const targetBot = findBot(allBots, peerId);
  const targetName = targetBot?.name || peerId || '智能体';
  // 没有名字就叫它一项工作，不编「未命名任务」（D189）。
  const title = entry.title || entry.text || task?.title || '一项工作';
  const delivered = entry.phase === 'delivered';
  const lead = inbound
    ? delivered
      ? '已完成来自'
      : '正在处理来自'
    : '派发任务给';
  const badge = task?.status ?? asTaskStatus(entry.status);

  return (
    <div className="my-2 pl-10 flex justify-start max-w-full min-w-0">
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
                <span className="text-[11px] font-medium text-zinc-400 flex-shrink-0">{lead}</span>
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-zinc-700 truncate">
                  <BotAvatarIcon avatar={targetBot?.avatar} name={targetName} size="xs" />
                  <span>{targetName}</span>
                </span>
              </div>
              <StatusBadge status={badge} />
            </div>

            <div className="text-xs font-medium text-zinc-900 truncate mb-1">
              {title}
            </div>
            {entry.summary ? (
              <p className="text-[11px] text-zinc-500 line-clamp-2 mb-1">{entry.summary}</p>
            ) : null}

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
};

/** 上下文自动压缩分隔线条目。 */
export const CompactionDividerRow: React.FC<{
  entry: ThreadEntry;
  onOpenCompaction?: (entry: ThreadEntry) => void;
}> = ({ entry, onOpenCompaction }) => {
  const firstLine = entry.text.split('\n').find((l) => l.trim().length > 0) || '上下文已自动压缩';
  // Keep clipHint invocation parity if needed for preview formatting consistency.
  void clipHint(firstLine.replace(/^#+\s*/, ''), 80);

  return (
    <Hint label="查看压缩摘要">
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
};

/** 历史兼容：无 `taskId` 的旧任务报告折叠块。 */
export const LegacyTaskReportRow: React.FC<{
  entry: ThreadEntry;
  rowKey: string;
  task?: BoardTask;
  allBots: BotConfig[];
  showThinking: boolean;
  expanded: boolean;
  onToggleReport: (rowKey: string) => void;
  onSelectBot: (botId: string) => void;
  onSelectTask?: (task: BoardTask) => void;
}> = ({
  entry,
  rowKey,
  task,
  allBots,
  showThinking,
  expanded,
  onToggleReport,
  onSelectBot,
  onSelectTask,
}) => {
  const titleLine = entry.text.split('\n')[0] || '后台协作任务已完成';

  return (
    <div className="my-1.5 pl-10 max-w-xl">
      <div className="border border-zinc-200 bg-white rounded-xl shadow-2xs overflow-hidden">
        <div
          onClick={() => onToggleReport(rowKey)}
          className="flex items-center justify-between p-2.5 bg-zinc-50/50 hover:bg-zinc-50 cursor-pointer select-none transition-colors"
        >
          <div className="flex items-center gap-2 overflow-hidden pr-2">
            {expanded ? (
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

        {expanded && (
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
};
