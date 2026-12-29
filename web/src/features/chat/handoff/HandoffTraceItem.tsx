import React from 'react';
import { AlertCircle } from 'lucide-react';
import { BotConfig, ThreadEntry } from '../../../types';
import { BotAvatarIcon } from '../../../components/BotAvatarIcon';
import { MessageRenderer } from '../MessageRenderer';
import { AttachmentList } from '../AttachmentList';
import { ToolExecutionCard } from '../ToolExecutionCard';
import { describeMessageBody, describeTraceKind } from '../../../lib/taskExecutionView';
import { HandoffDelegatorMessage } from './HandoffDelegatorMessage';
import { formatTime } from './handoffDescribe';
import type { OpenAttachmentLightbox, OpenLightboxImage } from '../useAttachmentLightbox';
import { useI18n } from '../../../lib/i18n';

/**
 * 执行控制台里的一条执行者输出（助手正文 / 思考 / 投递文件 / 报错）。
 *
 * 与主对话 `MessageBubbleRow` 保持同一视觉语言：Bot 头像 + 真实执行者名 + 无边框编辑流；
 * 同一助手回合内的后续块隐藏重复头像与名字，并用 `pl-11` 对齐正文列。
 */
export interface HandoffTraceMessageProps {
  entry: ThreadEntry;
  /** `ui.showThinking`：关掉时 thinking-only 回合整条不画（`isTraceEntry` 已经不把它放进轨迹）。 */
  showThinking?: boolean;
  /** 同一助手回合前面已有带头像的块（如过程组或上一段正文）时隐藏重复头部。 */
  hideHeader?: boolean;
  /** 是否为私有分身：头部展示「<Bot名> · 分身」，避免与主对话混淆。 */
  subagent?: boolean;
  executorBot?: BotConfig | null;
  executorName: string;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
  /** 弹窗内的图片放大：附件缩略图与 Markdown 正文图片共用同一份灯箱。 */
  onOpenLightbox?: OpenAttachmentLightbox;
  onOpenImage?: OpenLightboxImage;
}

export const HandoffTraceMessage: React.FC<HandoffTraceMessageProps> = ({
  entry,
  showThinking = true,
  hideHeader = false,
  subagent = false,
  executorBot,
  executorName,
  allBots,
  onOpenBot,
  onOpenLightbox,
  onOpenImage,
}) => {
  const { t } = useI18n();
  const body = describeMessageBody(entry, { showThinking });
  const attachments = entry.attachments ?? [];
  const hasAttachments = attachments.length > 0;
  // 没正文、没附件、也没错误：不画空行（空框 bug 防护）。
  if (!body.renderer && !body.error && !hasAttachments) return null;

  const isError = Boolean(body.error);
  const displayName = subagent ? `${executorName}${t('chat.handoff.subagentSuffix')}` : executorName;
  const roleTag =
    entry.role === 'bot-file' ? t('chat.handoff.deliverFile') : entry.role !== 'assistant' ? t('chat.handoff.feedbackMsg') : '';

  return (
    <div
      data-assistant-row=""
      data-turn-continuation={hideHeader ? 'true' : undefined}
      className={`flex items-start min-w-0 ${hideHeader ? 'pl-11' : 'gap-3'}`}
    >
      {!hideHeader && (
        <div data-assistant-avatar="" className="mt-0.5 select-none shrink-0">
          <BotAvatarIcon avatar={executorBot?.avatar} name={executorName} size="md" />
        </div>
      )}

      <div data-assistant-body="" className="flex-1 min-w-0 max-w-[760px] space-y-1">
        {!hideHeader && (
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] select-none min-w-0">
            <span className="font-semibold text-[var(--text-primary)] truncate">{displayName}</span>
            {roleTag ? <span className="shrink-0">· {roleTag}</span> : null}
            {entry.ts > 0 ? (
              <>
                <span className="text-[10px] shrink-0">·</span>
                <span className="tabular-nums shrink-0">{formatTime(entry.ts)}</span>
              </>
            ) : null}
          </div>
        )}

        <div
          data-handoff-bubble={entry.role}
          className="min-w-0 break-words overflow-hidden space-y-2"
        >
          {hasAttachments && (
            <AttachmentList
              attachments={attachments}
              align="start"
              variant={entry.role === 'bot-file' ? 'bot' : 'default'}
              entryId={entry.id}
              conversationId={entry.conversationId}
              deletable={entry.role === 'bot-file'}
              onOpenLightbox={onOpenLightbox}
            />
          )}

          {isError && (
            <div className="min-w-0 max-w-full p-3.5 rounded-[var(--radius-lg)] bg-rose-500/10 border border-rose-500/25 text-rose-900 dark:text-rose-200 space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-rose-700 dark:text-rose-300">
                <AlertCircle className="w-4 h-4 text-rose-500 shrink-0" />
                <span>{t('chat.row.modelFailed')}</span>
              </div>
              <div className="text-xs text-rose-800 dark:text-rose-200 font-mono whitespace-pre-wrap break-words bg-rose-500/10 p-2.5 rounded-[var(--radius-md)] border border-rose-500/20">
                {body.error}
              </div>
            </div>
          )}

          {body.renderer && (
            <div className="w-full min-w-0 text-[14.5px] leading-[1.65] text-[var(--text-primary)]">
              <MessageRenderer
                content={body.content}
                thinking={body.thinking}
                thinkingChars={body.thinkingChars}
                thinkingEntryId={entry.id}
                thinkingConversationId={entry.conversationId}
                thinkingDurationMs={showThinking ? entry.telemetry?.thinkingDurationMs : undefined}
                allBots={allBots}
                showThinking={showThinking}
                onSelectBot={onOpenBot}
                onOpenImage={onOpenImage}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

interface HandoffTraceItemProps {
  entry: ThreadEntry;
  showThinking: boolean;
  hideHeader?: boolean;
  subagent?: boolean;
  /** 这一条是本轮的首条指令：画「本轮开始」分隔线与「执行目标」标记（见 `HandoffDelegatorMessage`）。 */
  roundStart?: boolean;
  /** 委派方显示名（上级 Bot 的名字 / 「你」）。 */
  delegatorName?: string;
  executorBot?: BotConfig | null;
  executorName: string;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
  onOpenLightbox?: OpenAttachmentLightbox;
  onOpenImage?: OpenLightboxImage;
}

/** 渲染时间线里的一条（工具调用 / 委派方消息 / 执行者输出）。 */
export const HandoffTraceItem: React.FC<HandoffTraceItemProps> = ({
  entry,
  showThinking,
  hideHeader = false,
  subagent = false,
  roundStart = false,
  delegatorName,
  executorBot,
  executorName,
  allBots,
  onOpenBot,
  onOpenLightbox,
  onOpenImage,
}) => {
  const traceKind = describeTraceKind(entry);

  // A. 工具调用步骤折叠轨迹
  if (traceKind === 'tool') {
    return (
      <div className="space-y-1 min-w-0">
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

  // B. 委派方消息：本轮 Spec 与后续纠偏/人工插话，均按发送者区分「你」或真实委派 Bot 名。
  if (traceKind === 'delegator') {
    return (
      <HandoffDelegatorMessage
        entry={entry}
        roundStart={roundStart}
        // 只有本轮的 Spec 需要折叠；中途纠偏通常很短，硬夹一个高度上限反而会让用户看不到全文。
        collapsible={roundStart}
        delegatorName={delegatorName}
        allBots={allBots}
        onOpenBot={onOpenBot}
        onOpenLightbox={onOpenLightbox}
        onOpenImage={onOpenImage}
      />
    );
  }

  // C. 执行者输出与深度思考 (Assistant / Bot File)
  return (
    <HandoffTraceMessage
      entry={entry}
      showThinking={showThinking}
      hideHeader={hideHeader}
      subagent={subagent}
      executorBot={executorBot}
      executorName={executorName}
      allBots={allBots}
      onOpenBot={onOpenBot}
      onOpenLightbox={onOpenLightbox}
      onOpenImage={onOpenImage}
    />
  );
};
