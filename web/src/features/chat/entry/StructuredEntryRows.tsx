import React from 'react';
import type { BoardTask, BotConfig, ThreadEntry } from '../../../types';
import type { DecisionAnswerInput } from '../../../lib/decisionAnswer';
import { toDecisionView } from '../../../lib/workDecision';
import { BotAvatarIcon } from '../../../components/BotAvatarIcon';
import { DecisionCard } from '../../board/DecisionCard';
import { StatusBadge } from '../../../ui/StatusBadge';
import { MessageRenderer } from '../MessageRenderer';
import { InlineMarkdown } from '../../../components/InlineMarkdown';
import { Hint, clipHint } from '../../../components/Tooltip';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Globe,
  Maximize2,
  MessageSquareText,
  Send,
} from 'lucide-react';
import {
  isSystemNoticeKind,
} from '../../../lib/botMessageKind';
import {
  asTaskStatus,
  describeBotMessage,
  findBot,
  getProgressLabel,
} from './rowModel';
import { useI18n } from '../../../lib/i18n';
import { isExternalMcpSourceId } from '../../../lib/externalSource';

/** 系统通知 / 跟进唤醒 / Webhook 等只读便签条目（不伪装成可点击的协作任务横幅）。 */
export const SystemNoteRow: React.FC<{
  entry: ThreadEntry;
}> = ({ entry }) => {
  const noteText = (entry.text ?? '').trim();
  if (!noteText) return null;

  return (
    <div className="my-2 flex justify-center px-4" role="note" data-thread-note="">
      <span className="inline-block max-w-xl rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_70%,transparent)] px-3.5 py-1 text-center text-[11.5px] text-[var(--text-muted)] whitespace-pre-wrap break-words">
        {noteText}
      </span>
    </div>
  );
};

/**
 * 进展正文（历史记录或未折进工作卡的独立进展条目）：顶部类型胶囊 + 全宽 markdown 正文。
 *
 * `React.memo` 按 `text` + `progressKind` + `truncated` 比较：正文没变就不重解析 markdown。
 * 不在外层容器加 `whitespace-pre-wrap`（由 `InlineMarkdown` 在段落内部处理单换行），避免把列表序号顶到单独一行。
 */
const WorkProgressText = React.memo(
  ({ text, progressKind, truncated }: { text: string; progressKind?: string; truncated?: boolean }) => {
    const { t } = useI18n();
    return (
    <div className="min-w-0 max-w-[760px] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_45%,transparent)] px-3 py-2 text-xs leading-[1.6] text-[var(--text-secondary)]">
      <div className="mb-1 flex items-center gap-1.5">
        <span className="inline-flex items-center rounded-[var(--radius-xs)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--text-muted)]">
          {getProgressLabel(progressKind ?? 'progress')}
        </span>
        {truncated ? (
          <span
            className="inline-flex items-center rounded-[var(--radius-xs)] border border-[var(--border-subtle)] px-1 py-0.5 text-[10px] leading-none text-[var(--text-muted)]"
            data-truncated=""
          >
            {t('chat.row.truncated')}
          </span>
        ) : null}
      </div>
      <div className="min-w-0 break-words [overflow-wrap:anywhere] space-y-1">
        <InlineMarkdown text={text} />
      </div>
    </div>
    );
  },
  (prev, next) =>
    prev.text === next.text && prev.progressKind === next.progressKind && prev.truncated === next.truncated,
);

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
    <div className="my-1.5 pl-11 flex justify-start max-w-full min-w-0" data-work-progress="">
      <WorkProgressText text={entry.text} progressKind={entry.progressKind} truncated={entry.truncated} />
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
  const { t } = useI18n();
  const { kind, isOutgoing, peerBot, peerName, lead, tail } = describeBotMessage(
    entry,
    activeBotId,
    (id?: string) => findBot(allBots, id),
  );
  const peerIsExternal = isExternalMcpSourceId(entry.from) || isExternalMcpSourceId(entry.to);

  return (
    <div className="my-2 pl-11 flex justify-start max-w-full min-w-0">
      <div className="border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-xs overflow-hidden max-w-xl max-w-full min-w-0 rounded-[var(--radius-lg)]">
        <Hint
          label={
            kind === 'work-batch' ? t('chat.row.viewBatchReceipts') : isSystemNoticeKind(kind) ? t('chat.row.viewRoundReceipt') : t('chat.row.viewFullMsg')
          }
        >
          <button
            type="button"
            onClick={() => onOpenBotMessage?.(entry)}
            aria-haspopup="dialog"
            className="group w-full flex flex-wrap items-center gap-x-1.5 gap-y-1 px-3.5 py-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors select-none cursor-pointer text-left"
          >
            {isSystemNoticeKind(kind) ? (
              // A system notice (round end / merged receipts): neither a send nor an incoming message.
              <Bot className="w-3.5 h-3.5 text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors shrink-0" />
            ) : isOutgoing ? (
              <Send className="w-3.5 h-3.5 text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors shrink-0" />
            ) : (
              <MessageSquareText className="w-3.5 h-3.5 text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors shrink-0" />
            )}

            <span className="font-normal text-[11.5px] text-[var(--text-muted)] whitespace-nowrap">{lead}</span>

            {peerName && (
              <span className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)] text-xs shrink-0 whitespace-nowrap">
                {peerIsExternal ? (
                  <Globe className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                ) : (
                  <BotAvatarIcon
                    avatar={peerBot?.avatar}
                    name={peerName}
                    size="xs"
                  />
                )}
                <span>{peerName}</span>
              </span>
            )}

            {tail && <span className="font-normal text-[11.5px] text-[var(--text-muted)] whitespace-nowrap">{tail}</span>}

            <span className="ml-1 text-[11px] text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors whitespace-nowrap shrink-0">
              {t('chat.row.viewBtn')}
            </span>
          </button>
        </Hint>
      </div>
    </div>
  );
};

/** 未折叠进 WorkCard 的独立协作任务卡片条目。 */
export const TaskCardEntryRow: React.FC<{
  entry: ThreadEntry;
  task?: BoardTask;
  allBots: BotConfig[];
  onSelectTask?: (task: BoardTask) => void;
  onOpenHandoff?: (entry: ThreadEntry, targetBot?: BotConfig) => void;
}> = ({ entry, task, allBots, onSelectTask, onOpenHandoff }) => {
  const { t } = useI18n();
  const taskId = entry.taskId || task?.id;
  const inbound = entry.cardDirection === 'inbound';
  const peerId = inbound ? entry.from || task?.fromBotId : entry.to || task?.toBotId;
  const peerIsExternal = isExternalMcpSourceId(peerId);
  const targetBot = findBot(allBots, peerId);
  const targetName = peerIsExternal
    ? t('common.externalAccess')
    : targetBot?.name || peerId || t('chat.live.agentFallback');
  // 没有名字就叫它一项工作，不编「未命名任务」（D189）。
  const title = entry.title || entry.text || task?.title || t('chat.row.unnamedWork');
  const delivered = entry.phase === 'delivered';
  const lead = inbound
    ? delivered
      ? t('chat.row.inboundDoneLead')
      : t('chat.row.inboundRunLead')
    : t('chat.row.outboundLead');
  const badge = task?.status ?? asTaskStatus(entry.status);
  const accentBar =
    badge === 'completed'
      ? 'border-l-emerald-500'
      : badge === 'failed'
        ? 'border-l-rose-500'
        : badge === 'running'
          ? 'border-l-sky-500'
          : 'border-l-[var(--border-strong)]';

  return (
    <div className="my-2 pl-11 flex justify-start max-w-full min-w-0">
      <div className={`border border-[var(--border-subtle)] border-l-[3px] ${accentBar} bg-[var(--bg-elevated)] shadow-xs overflow-hidden max-w-xl max-w-full min-w-0 rounded-[var(--radius-lg)] w-full`}>
        <Hint label={taskId ? t('chat.row.viewTaskHint', { id: taskId }) : t('chat.row.viewTaskDetail')}>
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
                  // 状态可能未知：如实留空，详情会按 id 自己取（D189）。
                  status: asTaskStatus(entry.status) as BoardTask['status'],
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
            className="group w-full text-left p-3 hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[11px] font-medium text-[var(--text-muted)] flex-shrink-0">{lead}</span>
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--text-primary)] truncate">
                  {peerIsExternal ? (
                    <Globe className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                  ) : (
                    <BotAvatarIcon avatar={targetBot?.avatar} name={targetName} size="xs" />
                  )}
                  <span>{targetName}</span>
                </span>
              </div>
              <StatusBadge status={badge} />
            </div>

            <div className="text-[12.5px] font-medium text-[var(--text-primary)] truncate mb-1">
              {title}
            </div>
            {entry.summary ? (
              <p className="text-[11.5px] text-[var(--text-secondary)] line-clamp-2 mb-1">{entry.summary}</p>
            ) : null}

            <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
              <span className="truncate font-mono">
                {taskId ? `#${taskId}` : ''}
              </span>
              <span className="text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors flex-shrink-0">
                {t('chat.row.openDetail')}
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
  const { t } = useI18n();
  const firstLine = entry.text.split('\n').find((l) => l.trim().length > 0) || t('chat.row.compactionFallback');
  // Keep clipHint invocation parity if needed for preview formatting consistency.
  void clipHint(firstLine.replace(/^#+\s*/, ''), 80);

  return (
    <Hint label={t('chat.row.compactionHint')}>
      <button
        type="button"
        onClick={() => onOpenCompaction?.(entry)}
        className="group w-full flex items-center gap-3 py-2 my-2 select-none cursor-pointer rounded-[var(--radius-md)] hover:bg-[var(--bg-hover)] px-2 transition-colors"
      >
        <div className="flex-1 h-px bg-[var(--border-subtle)] group-hover:bg-[var(--border-strong)] transition-colors" />
        <span className="flex-shrink-0 text-center text-[11px] text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors">
          {t('chat.row.compactionLine')}
        </span>
        <div className="flex-1 h-px bg-[var(--border-subtle)] group-hover:bg-[var(--border-strong)] transition-colors" />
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
  const { t } = useI18n();
  const titleLine = entry.text.split('\n')[0] || t('chat.row.legacyDoneFallback');

  return (
    <div className="my-1.5 pl-11 max-w-xl">
      <div className="border border-[var(--border-subtle)] bg-[var(--bg-elevated)] rounded-[var(--radius-lg)] shadow-xs overflow-hidden">
        <div
          onClick={() => onToggleReport(rowKey)}
          className="flex items-center justify-between p-2.5 bg-[color-mix(in_srgb,var(--bg-surface-2)_50%,transparent)] hover:bg-[var(--bg-hover)] cursor-pointer select-none transition-colors"
        >
          <div className="flex items-center gap-2 overflow-hidden pr-2">
            {expanded ? (
              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />
            )}
            <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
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
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] flex items-center gap-1 cursor-pointer"
              >
                <Maximize2 className="w-3 h-3" />
                {t('chat.row.detailBtn')}
              </button>
            )}
          </div>
        </div>

        {expanded && (
          <div className="p-3 bg-[var(--bg-elevated)] border-t border-[var(--border-subtle)] text-[var(--text-primary)] text-xs max-h-60 overflow-y-auto">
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
