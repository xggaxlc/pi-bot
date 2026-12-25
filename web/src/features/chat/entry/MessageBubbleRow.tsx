import React from 'react';
import type { BotConfig, ExtensionView, ThreadAttachment, ThreadEntry } from '../../../types';
import { BotAvatarIcon } from '../../../components/BotAvatarIcon';
import { MessageRenderer } from '../MessageRenderer';
import { AttachmentList } from '../AttachmentList';
import { MessageCopyButton } from '../MessageCopyButton';
import { AlertCircle, Bot, Reply, Sparkles } from 'lucide-react';
import { Hint } from '../../../components/Tooltip';
import { EntryTimestamp } from '../../../components/EntryTimestamp';
import { MessageFooterSlot } from '../../extensions/MessageFooterSlot';
import {
  isSlotEntryEnabledForBot,
  ListSlot,
  slotRegistry,
  useListSlot,
  type MessageFooterSlotMeta,
  type MessageFooterSlotPluginProps,
  type SlotEntry,
} from '../../../plugins';
import { evaluateMessageFooterBadges } from '../../../lib/extExpr';
import { entryHasThinking } from '../../../lib/entryThinking';
import { userCopyText } from './rowModel';
import { CollapsibleTextBubble } from './CollapsibleTextBubble';
import { useI18n } from '../../../lib/i18n';

export function hasVisibleAssistantFooter(
  entry: Pick<ThreadEntry, 'role' | 'error' | 'telemetry'>,
  extensions: readonly ExtensionView[] | undefined,
  botId: string | undefined,
  kernelFooterEntries?: readonly SlotEntry<MessageFooterSlotPluginProps, MessageFooterSlotMeta>[],
): boolean {
  if (entry.role !== 'assistant' || entry.error) return false;
  if (entry.telemetry && evaluateMessageFooterBadges(extensions, botId, entry.telemetry).length > 0) {
    return true;
  }
  const entries =
    kernelFooterEntries ??
    slotRegistry
      .getList('message.footer')
      .filter((slotEntry) => isSlotEntryEnabledForBot(slotEntry, botId));
  return entries.some((slotEntry) => {
    try {
      return slotEntry.meta?.hasContent
        ? slotEntry.meta.hasContent(entry.telemetry, entry as ThreadEntry)
        : true;
    } catch {
      return false;
    }
  });
}

export interface MessageBubbleRowProps {
  entry: ThreadEntry;
  displayTs: number;
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  showThinking: boolean;
  hideHeader?: boolean;
  extensions?: readonly ExtensionView[];
  onReply?: (entry: ThreadEntry) => void;
  onLocateReply?: (entryId: string) => void;
  onSelectBot: (botId: string) => void;
  onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
}

/** 常规用户（暖调右侧胶囊） / Bot（无框编辑流）消息行。 */
export const MessageBubbleRow: React.FC<MessageBubbleRowProps> = ({
  entry,
  displayTs,
  activeBot,
  allBots,
  showThinking,
  hideHeader = false,
  extensions,
  onReply,
  onLocateReply,
  onSelectBot,
  onOpenLightbox,
}) => {
  const { t } = useI18n();
  const isUser = entry.role === 'user';
  const isAssistantError = !isUser && Boolean(entry.error);
  const displayText = entry.text;
  // 只推理、正文为空（或只有 toolCall）的 assistant 条目也要出内容：否则思考卡片没处渲染。
  // showThinking=false 时不为此破例。
  const hasThinking = !isUser && showThinking && entryHasThinking(entry);
  const hasLegacyFooterBadges = React.useMemo(
    () => (!isUser && !isAssistantError ? evaluateMessageFooterBadges(extensions, activeBot?.id, entry.telemetry).length > 0 : false),
    [isUser, isAssistantError, extensions, activeBot?.id, entry.telemetry],
  );
  const kernelFooterEntries = useListSlot('message.footer', undefined, activeBot?.id);
  const hasKernelFooterBadges = React.useMemo(() => {
    if (isUser || isAssistantError || kernelFooterEntries.length === 0) return false;
    return kernelFooterEntries.some((slotEntry) => {
      try {
        return slotEntry.meta?.hasContent ? slotEntry.meta.hasContent(entry.telemetry, entry) : true;
      } catch {
        return false;
      }
    });
  }, [isUser, isAssistantError, kernelFooterEntries, entry]);
  const hasFooterBadges = hasLegacyFooterBadges || hasKernelFooterBadges;
  const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
  const isMetadataOnly =
    !isUser && !isAssistantError && !displayText.trim() && !hasThinking && !hasAttachments;

  if (isMetadataOnly) {
    if (!hasFooterBadges) return null;
    return (
      <div
        data-entry-id={entry.id}
        data-telemetry-only="true"
        className="ml-9 -mr-2 px-2 py-0.5"
      >
        <div className="max-w-[760px]">
          {hasKernelFooterBadges ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-1 select-none" data-ext-message-footer="">
              {hasLegacyFooterBadges && (
                <MessageFooterSlot
                  bare
                  extensions={extensions}
                  botId={activeBot?.id}
                  telemetry={entry.telemetry}
                />
              )}
              <ListSlot
                name="message.footer"
                botId={activeBot?.id}
                slotProps={{ entry, botId: activeBot?.id ?? null, telemetry: entry.telemetry }}
              />
            </div>
          ) : (
            <MessageFooterSlot
              extensions={extensions}
              botId={activeBot?.id}
              telemetry={entry.telemetry}
            />
          )}
        </div>
      </div>
    );
  }

  if (isUser) {
    const slashCommand = entry.slashCommand;
    // 「复制全文」复制的是一条**能直接重新提交**的输入：指令 + 正文。带正文的分支以前只复制正文，前缀丢了（#639）。
    const copyText = userCopyText(entry);
    const slashBadge = slashCommand ? (
      <span
        data-user-slash-command={slashCommand.kind}
        title={slashCommand.kind === 'acp' ? t('chat.row.extDelegatePrefix') + slashCommand.raw : t('chat.row.skillPrefix') + slashCommand.raw}
        className={
          displayText
            ? 'inline-flex items-center gap-1 max-w-full align-middle mr-1.5 rounded-full border border-[color-mix(in_srgb,var(--accent-brand)_28%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand)_12%,transparent)] px-2 py-px text-[12px] font-medium leading-[1.35] text-[var(--text-user-bubble,var(--text-primary))] select-none'
            : 'inline-flex items-center gap-1.5 max-w-[min(85%,600px)] rounded-full border border-[var(--border-user-bubble,var(--border-subtle))] bg-[var(--bg-surface-2)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--text-secondary)] select-none'
        }
      >
        {slashCommand.kind === 'acp' ? (
          <Bot className="w-3 h-3 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
        ) : (
          <Sparkles className="w-3 h-3 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
        )}
        <span className="truncate">{slashCommand.label || slashCommand.name}</span>
      </span>
    ) : null;

    return (
      <div className="group flex flex-col items-end gap-1.5 min-w-0 max-w-full">
        <div className="flex items-center gap-1.5 pr-1 text-[11px] text-[var(--text-muted)] select-none">
          <span className="font-medium text-[var(--text-secondary)]">{t('chat.row.you')}</span>
          <span className="text-[10px]">·</span>
          <span className="tabular-nums">
            <EntryTimestamp ts={displayTs} fallback={t('chat.row.justNow')} />
          </span>
        </div>

        {entry.reply && (
          <button type="button" disabled={!onLocateReply} onClick={() => onLocateReply?.(entry.reply!.entryId)}
            className="max-w-[min(85%,600px)] truncate border-l-2 border-[var(--border-strong)] bg-[var(--bg-surface-2)] rounded px-2 py-1 text-xs text-[var(--text-secondary)] enabled:cursor-pointer enabled:hover:bg-[var(--bg-hover)]">
            {t('chat.row.replyLabel')}{entry.reply.preview}
          </button>
        )}

        {entry.attachments && entry.attachments.length > 0 && (
          <AttachmentList
            attachments={entry.attachments}
            align="end"
            entryId={entry.id}
            conversationId={entry.conversationId}
            deletable={false}
            onOpenLightbox={onOpenLightbox}
            className="max-w-[min(85%,600px)] min-w-0"
          />
        )}

        {slashBadge && !displayText ? (
          <div className="relative flex flex-col items-end max-w-[min(85%,600px)]">
            {slashBadge}
            <div className="msg-actions-float-user msg-actions-reveal transition-opacity">
              <MessageCopyButton text={copyText} isBot={false} />
            </div>
          </div>
        ) : displayText ? (
          <CollapsibleTextBubble
            text={displayText}
            copyText={copyText}
            leading={slashBadge}
          />
        ) : null}
      </div>
    );
  }

  const assistantActions = displayText ? (
    <>
      <MessageCopyButton text={displayText} isBot={true} />
      {entry.replyable && onReply && (
        <Hint label={t('chat.row.replyBtnAria')}>
          <button
            type="button"
            aria-label={t('chat.row.replyBtnAria')}
            onClick={() => onReply(entry)}
            className="min-w-6 min-h-6 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded-[var(--radius-xs)] p-1 transition-colors cursor-pointer inline-flex items-center justify-center"
          >
            <Reply aria-hidden="true" className="w-3.5 h-3.5" />
          </button>
        </Hint>
      )}
    </>
  ) : null;

  return (
    <div
      data-chat-entry={entry.id}
      data-turn-continuation={hideHeader ? 'true' : undefined}
      className={`group msg-row-hover relative flex items-start min-w-0 rounded-md transition-[box-shadow,background-color] duration-200 data-[located=true]:ring-2 data-[located=true]:ring-[color-mix(in_srgb,var(--accent-brand)_45%,transparent)] ${hideHeader ? 'ml-9 -mr-2 px-2 py-0.5' : '-mx-2 px-2 py-1 gap-3'}`}
    >
      {!hideHeader && (
        <div className="mt-0.5 select-none shrink-0">
          <BotAvatarIcon
            avatar={activeBot?.avatar}
            name={activeBot?.name || 'Bot'}
            size="md"
          />
        </div>
      )}

      <div className="flex-1 min-w-0 max-w-[760px] space-y-1">
        {!hideHeader && (
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] select-none">
            <span className="font-semibold text-[var(--text-primary)]">
              {activeBot?.name || t('chat.live.agentFallback')}
            </span>
            <span className="text-[10px]">·</span>
            <span className="tabular-nums">
              <EntryTimestamp ts={displayTs} fallback={t('chat.row.justNow')} />
            </span>
          </div>
        )}

        {entry.attachments && entry.attachments.length > 0 && (
          <AttachmentList
            attachments={entry.attachments}
            align="start"
            variant={entry.role === 'bot-file' ? 'bot' : 'default'}
            entryId={entry.id}
            conversationId={entry.conversationId}
            deletable={entry.role === 'bot-file'}
            onOpenLightbox={onOpenLightbox}
            className="mb-1.5"
          />
        )}

        {isAssistantError ? (
          <div className="flex flex-col items-start w-full">
            <div className="min-w-0 max-w-full p-3.5 rounded-[var(--radius-lg)] bg-rose-500/10 border border-rose-500/25 text-rose-900 dark:text-rose-200 space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-rose-700 dark:text-rose-300">
                <AlertCircle className="w-4 h-4 text-rose-500 shrink-0" />
                <span>{t('chat.row.modelFailed')}</span>
              </div>
              <div className="text-xs text-rose-800 dark:text-rose-200 font-mono whitespace-pre-wrap break-words bg-rose-500/10 p-2.5 rounded-[var(--radius-md)] border border-rose-500/20">
                {entry.error || entry.text || t('chat.row.modelErrorFallback')}
              </div>
            </div>
            <div className="msg-actions-float-bot msg-actions-reveal transition-opacity">
              <MessageCopyButton text={entry.error || entry.text} isBot={true} />
            </div>
          </div>
        ) : (displayText || hasThinking) ? (
          <div className="flex flex-col items-start w-full min-w-0">
            {/* Editorial borderless document stream */}
            <div className="w-full min-w-0 text-[14px] leading-[1.6] text-[var(--text-primary)]">
              <MessageRenderer
                content={entry.text}
                thinking={entry.thinking}
                thinkingChars={entry.thinkingChars}
                thinkingEntryId={entry.id}
                thinkingConversationId={entry.conversationId}
                thinkingDurationMs={showThinking ? entry.telemetry?.thinkingDurationMs : undefined}
                allBots={allBots}
                onSelectBot={onSelectBot}
                showThinking={showThinking}
              />
            </div>

            {hasKernelFooterBadges ? (
              <div className="flex flex-wrap items-center gap-1.5 pt-1 select-none" data-ext-message-footer="">
                {hasLegacyFooterBadges && (
                  <MessageFooterSlot
                    bare
                    extensions={extensions}
                    botId={activeBot?.id}
                    telemetry={entry.telemetry}
                  />
                )}
                <ListSlot
                  name="message.footer"
                  botId={activeBot?.id}
                  slotProps={{ entry, botId: activeBot?.id ?? null, telemetry: entry.telemetry }}
                />
                {assistantActions && (
                  <div className="msg-actions-reveal inline-flex items-center gap-0.5 ml-0.5 transition-opacity">
                    {assistantActions}
                  </div>
                )}
              </div>
            ) : (
              <MessageFooterSlot
                extensions={extensions}
                botId={activeBot?.id}
                telemetry={entry.telemetry}
                trailingActions={
                  assistantActions && hasFooterBadges ? (
                    <div className="msg-actions-reveal inline-flex items-center gap-0.5 ml-0.5 transition-opacity">
                      {assistantActions}
                    </div>
                  ) : undefined
                }
              />
            )}

            {assistantActions && !hasFooterBadges && (
              <div className="msg-actions-float-bot msg-actions-reveal transition-opacity">
                {assistantActions}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
};
