import React, { useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  FileText,
  Paperclip,
  StickyNote,
} from 'lucide-react';
import type { BotConfig, ThreadEntry } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import {
  buildRunTranscriptView,
  formatRunClock,
  isLongTriggerPrompt,
} from '../../lib/scheduleRunsView';
import { describeMessageBody } from '../../lib/taskExecutionView';
import { AttachmentList } from '../chat/AttachmentList';
import { MessageRenderer } from '../chat/MessageRenderer';
import { ProcessStepGroup } from '../chat/ProcessStepGroup';
import { ToolExecutionCard } from '../chat/ToolExecutionCard';
import { useI18n } from '../../lib/i18n';
import { useToolLabelsVersion } from '../../plugins';

export interface ScheduleRunTranscriptProps {
  entries: readonly ThreadEntry[];
  ownerBot?: BotConfig | null;
  allBots: BotConfig[];
  timezone?: string | null;
  showThinking?: boolean;
  /** 可选的任务原始指令摘要，折叠态时作为单行预览，不解析模型正文。 */
  promptPreview?: string;
  onSelectBot?: (botId: string) => void;
}

const TriggerPromptCard: React.FC<{
  entry: ThreadEntry;
  timezone?: string | null;
  promptPreview?: string;
}> = ({ entry, timezone, promptPreview }) => {
  const text = (entry.text ?? '').trim();
  const attachments = entry.attachments ?? [];
  const collapsible = isLongTriggerPrompt(text);
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const clock = formatRunClock(entry.ts, timezone);
  const preview = (promptPreview || text).replace(/\s+/g, ' ').trim();

  if (!text && attachments.length === 0) return null;

  if (!collapsible) {
    return (
      <div
        data-schedule-prompt=""
        className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-xs text-[var(--text-secondary)] space-y-2 min-w-0"
      >
        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
            <FileText className="w-3.5 h-3.5 shrink-0" />
            <span>{t('ws.sched.triggerPrompt')}</span>
          </span>
          {clock && <span className="tabular-nums shrink-0">{clock}</span>}
        </div>
        {text && (
          <div className="whitespace-pre-wrap break-words leading-relaxed text-[var(--text-primary)] select-text">
            {text}
          </div>
        )}
        {attachments.length > 0 && (
          <AttachmentList
            attachments={attachments}
            align="start"
            entryId={entry.id}
            conversationId={entry.conversationId}
            deletable={false}
          />
        )}
      </div>
    );
  }

  return (
    <div
      data-schedule-prompt=""
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden min-w-0"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer min-w-0"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <FileText className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          <span className="text-[11.5px] font-medium text-[var(--text-secondary)] shrink-0">
            {t('ws.sched.triggerPrompt')}
          </span>
          {clock && (
            <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums shrink-0">
              {clock}
            </span>
          )}
          {!expanded && preview && (
            <span className="text-[11px] text-[var(--text-muted)] truncate min-w-0">
              · {preview}
            </span>
          )}
          {!expanded && attachments.length > 0 && (
            <span className="inline-flex items-center gap-0.5 text-[10.5px] text-[var(--text-muted)] shrink-0">
              <Paperclip className="w-3 h-3" />
              <span className="tabular-nums">{attachments.length}</span>
            </span>
          )}
        </div>
        <span className="inline-flex items-center gap-0.5 text-[11px] text-[var(--text-muted)] shrink-0">
          <span>{expanded ? t('ws.sched.collapse') : t('ws.sched.expand')}</span>
          {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-elevated)_65%,transparent)] px-3.5 py-2.5 space-y-2 min-w-0">
          {text && (
            <div className="text-xs text-[var(--text-secondary)] whitespace-pre-wrap break-words leading-relaxed max-h-64 overflow-y-auto overscroll-contain select-text">
              {text}
            </div>
          )}
          {attachments.length > 0 && (
            <AttachmentList
              attachments={attachments}
              align="start"
              entryId={entry.id}
              conversationId={entry.conversationId}
              deletable={false}
            />
          )}
        </div>
      )}
    </div>
  );
};

const BotTurnHeader: React.FC<{
  ownerBot?: BotConfig | null;
  clock: string;
}> = ({ ownerBot, clock }) => {
  const { t } = useI18n();
  const botName = ownerBot?.name || t('ws.sched.agentFallback');
  return (
    <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)] select-none min-w-0">
      <BotAvatarIcon avatar={ownerBot?.avatar} name={botName} size="xs" />
      <span className="font-semibold text-[var(--text-secondary)] truncate">{botName}</span>
      {clock && (
        <>
          <span className="text-[10px]">·</span>
          <span className="tabular-nums shrink-0">{clock}</span>
        </>
      )}
    </div>
  );
};

export interface ScheduleRunMessageCardProps {
  entry: ThreadEntry;
  ownerBot?: BotConfig | null;
  allBots: BotConfig[];
  timezone?: string | null;
  showThinking?: boolean;
  hideHeader?: boolean;
  onSelectBot?: (botId: string) => void;
}

/**
 * 单条助手产出 / 投递文件卡片：与 `describeMessageBody` 同一判据，
 * 没正文、没可见思考、没附件、没错误时返回 `null`，绝不画空框。
 */
export const ScheduleRunMessageCard: React.FC<ScheduleRunMessageCardProps> = ({
  entry,
  ownerBot,
  allBots,
  timezone,
  showThinking = true,
  hideHeader = false,
  onSelectBot,
}) => {
  const body = describeMessageBody(entry, { showThinking });
  const attachments = entry.attachments ?? [];
  const hasAttachments = attachments.length > 0;
  if (!body.renderer && !body.error && !hasAttachments) return null;

  const { t } = useI18n();
  const clock = formatRunClock(entry.ts, timezone);
  const botName = ownerBot?.name || t('ws.sched.agentFallback');

  return (
    <div className="space-y-1.5 min-w-0">
      {!hideHeader && (
        <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)] select-none min-w-0">
          <BotAvatarIcon avatar={ownerBot?.avatar} name={botName} size="xs" />
          <span className="font-semibold text-[var(--text-secondary)] truncate">
            {entry.role === 'bot-file' ? `${botName}${t('ws.sched.fileTag')}` : botName}
          </span>
          {clock && (
            <>
              <span className="text-[10px]">·</span>
              <span className="tabular-nums shrink-0">{clock}</span>
            </>
          )}
        </div>
      )}

      <div
        data-schedule-run-bubble={entry.role}
        className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-xs text-[var(--text-primary)] shadow-2xs min-w-0 break-words space-y-2"
      >
        {hasAttachments && (
          <AttachmentList
            attachments={attachments}
            align="start"
            variant={entry.role === 'bot-file' ? 'bot' : 'default'}
            entryId={entry.id}
            conversationId={entry.conversationId}
            deletable={entry.role === 'bot-file'}
          />
        )}
        {body.error && (
          <div className="flex items-start gap-1.5 text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-[var(--radius-md)] px-2.5 py-2 min-w-0 break-words [overflow-wrap:anywhere]">
            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span className="min-w-0">{body.error}</span>
          </div>
        )}
        {body.renderer && (
          <MessageRenderer
            content={body.content}
            thinking={body.thinking}
            allBots={allBots}
            showThinking={showThinking}
            onSelectBot={onSelectBot}
          />
        )}
      </div>
    </div>
  );
};

export const ScheduleRunTranscript: React.FC<ScheduleRunTranscriptProps> = ({
  entries,
  ownerBot,
  allBots,
  timezone,
  showThinking = true,
  promptPreview,
  onSelectBot,
}) => {
  const { visibleEntries, processLayout } = buildRunTranscriptView(entries, { showThinking });

  const { t } = useI18n();
  // Rebuild the transcript layout when a late-loaded plugin registers tool labels.
  useToolLabelsVersion();
  if (visibleEntries.length === 0) {
    return (
      <div className="py-6 text-center text-xs text-[var(--text-muted)] rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-elevated)_50%,transparent)]">
        {t('ws.sched.noTranscriptSteps')}
      </div>
    );
  }

  let inBotTurn = false;
  let seenFirstUser = false;

  return (
    <div className="space-y-2.5 min-w-0">
      {visibleEntries.map((entry, index) => {
        if (processLayout.hidden.has(index)) return null;

        const processGroup = processLayout.anchors.get(index);
        if (processGroup) {
          const showHeader = !inBotTurn;
          inBotTurn = true;
          const clock = formatRunClock(entry.ts, timezone);
          return (
            <div key={processGroup.id} className="space-y-1 min-w-0">
              {showHeader && <BotTurnHeader ownerBot={ownerBot} clock={clock} />}
              <ProcessStepGroup group={processGroup} flush />
            </div>
          );
        }

        if (entry.role === 'tool') {
          inBotTurn = true;
          return (
            <div key={entry.id || `tool-${index}`} className="min-w-0">
              <ToolExecutionCard
                toolName={entry.toolName}
                text={entry.text}
                textChars={entry.textChars}
                toolArgs={entry.toolArgs}
                toolArgsPreview={entry.toolArgsPreview}
                toolArgsChars={entry.toolArgsChars}
                toolArgsTruncated={entry.toolArgsTruncated}
                durationMs={entry.durationMs}
                entryId={entry.id}
                conversationId={entry.conversationId}
                status={entry.failed ? 'error' : 'success'}
              />
            </div>
          );
        }

        if (entry.role === 'user') {
          inBotTurn = false;
          const preview = !seenFirstUser ? promptPreview : undefined;
          seenFirstUser = true;
          return (
            <TriggerPromptCard
              key={entry.id || `user-${index}`}
              entry={entry}
              timezone={timezone}
              promptPreview={preview}
            />
          );
        }

        if (entry.role === 'assistant' || entry.role === 'bot-file') {
          const hideHeader = inBotTurn;
          inBotTurn = true;
          return (
            <ScheduleRunMessageCard
              key={entry.id || `msg-${index}`}
              entry={entry}
              ownerBot={ownerBot}
              allBots={allBots}
              timezone={timezone}
              showThinking={showThinking && !processLayout.thinkingFolded.has(index)}
              hideHeader={hideHeader}
              onSelectBot={onSelectBot}
            />
          );
        }

        inBotTurn = false;
        const clock = formatRunClock(entry.ts, timezone);
        const text = (entry.text || entry.title || '').trim();
        if (!text) return null;
        return (
          <div
            key={entry.id || `meta-${index}`}
            className="flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)] min-w-0"
          >
            <StickyNote className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
            <span className="min-w-0 flex-1 truncate">{text}</span>
            {clock && <span className="text-[10px] text-[var(--text-muted)] tabular-nums shrink-0">{clock}</span>}
          </div>
        );
      })}
    </div>
  );
};
