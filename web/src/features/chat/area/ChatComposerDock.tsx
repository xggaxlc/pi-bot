import React, { type RefObject } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';
import type { SettingsTab } from '../../../store/route';
import type {
  BotConfig,
  EditableQueuedMessage,
  LiveStateView,
  MessageReply,
  ModelInfo,
  SendMode,
  ThreadAttachment,
} from '../../../types';
import type { LightboxImage } from '../../dialogs/ImageLightbox';
import { ChatInputBar, type ChatInputBarHandle } from '../ChatInputBar';
import { QueueEditBanner } from './QueueEditBanner';
import { QueuedMessagesPanel } from './QueuedMessagesPanel';
import type { QueueEditSession } from './useQueueEditSession';

export interface ChatComposerDockProps {
  activeBot: BotConfig | null;
  activeConversationId: string | null;
  allBots: BotConfig[];
  availableModels: ModelInfo[];
  liveState?: LiveStateView | null;
  queueExpanded: boolean;
  onQueueExpandedChange: (expanded: boolean) => void;
  canSteerQueue: boolean;
  onSteerQueue?: (submissionId: string) => Promise<void>;
  onInterruptQueue?: (submissionId: string) => Promise<void>;
  onCancelQueue?: (submissionId: string) => Promise<void>;
  onBeginEditQueue?: (submissionId: string) => Promise<EditableQueuedMessage>;
  onStartEditQueue: (submissionId: string) => Promise<void>;
  onEditQueue?: (
    submissionId: string,
    text: string,
    options?: { keepImageUrls?: string[]; removeImageUrls?: string[]; removeImageNames?: string[] },
  ) => Promise<void>;
  onOpenLightbox: (images: LightboxImage[], index: number) => void;
  onPreviewQueueItem: (item: { id: string }) => void;
  activeEditSession: QueueEditSession | null;
  cancellingQueueEdit: boolean;
  queueEditError: string | null;
  queueEditRestored: boolean;
  onCancelQueueEdit: () => void;
  onDismissQueueEditError: () => void;
  onDismissQueueEditNotice: () => void;
  reply?: MessageReply;
  replyPresencePresent: boolean;
  replyPresenceVisible: boolean;
  replyPresenceValue?: MessageReply | null;
  onLocateReply: (entryId: string) => void;
  onClearReply: () => void;
  onUpdateBot: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  onSendMessage: (
    text: string,
    mode?: SendMode,
    files?: File[],
    reply?: MessageReply,
    stagedUploads?: string[],
    existingAttachments?: ThreadAttachment[],
  ) => Promise<void>;
  composerInputRef: RefObject<HTMLTextAreaElement>;
  inputBarHandleRef: RefObject<ChatInputBarHandle | null>;
  onAbort?: () => Promise<void>;
  onOpenProviders?: () => void;
  onOpenSettings?: (tab?: SettingsTab) => void;
  onBeforeSend: () => void;
  onSlashNewTopic?: (opts: { consume: () => void }) => void;
  onSlashStopAll?: (opts: { consume: () => void }) => void;
  onSlashSchedule?: () => void;
}

/**
 * 聊天底部输入坞：依次呈现排队消息面板、队列编辑提示条、引用回复预览条以及 `ChatInputBar`。
 */
export const ChatComposerDock: React.FC<ChatComposerDockProps> = ({
  activeBot,
  activeConversationId,
  allBots,
  availableModels,
  liveState,
  queueExpanded,
  onQueueExpandedChange,
  canSteerQueue,
  onSteerQueue,
  onInterruptQueue,
  onCancelQueue,
  onBeginEditQueue,
  onStartEditQueue,
  onEditQueue,
  onOpenLightbox,
  onPreviewQueueItem,
  activeEditSession,
  cancellingQueueEdit,
  queueEditError,
  queueEditRestored,
  onCancelQueueEdit,
  onDismissQueueEditError,
  onDismissQueueEditNotice,
  reply,
  replyPresencePresent,
  replyPresenceVisible,
  replyPresenceValue,
  onLocateReply,
  onClearReply,
  onUpdateBot,
  onSendMessage,
  composerInputRef,
  inputBarHandleRef,
  onAbort,
  onOpenProviders,
  onOpenSettings,
  onBeforeSend,
  onSlashNewTopic,
  onSlashStopAll,
  onSlashSchedule,
}) => {
  const { t } = useI18n();

  return (
    <div className="px-3 sm:px-6 lg:px-10 pt-2 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] bg-gradient-to-t from-[var(--bg-surface)] via-[color-mix(in_srgb,var(--bg-surface)_95%,transparent)] to-transparent">
      <div className="max-w-[780px] mx-auto w-full">
        {liveState?.queue && liveState.queue.length > 0 && (
          <QueuedMessagesPanel
            queue={liveState.queue}
            expanded={queueExpanded}
            onExpandedChange={onQueueExpandedChange}
            allBots={allBots}
            onSteerQueue={canSteerQueue ? onSteerQueue : undefined}
            onInterruptQueue={onInterruptQueue}
            onCancelQueue={onCancelQueue}
            onStartEditQueue={onBeginEditQueue ? onStartEditQueue : undefined}
            editQueueDisabled={Boolean(activeEditSession)}
            onEditQueue={onBeginEditQueue ? undefined : onEditQueue}
            onOpenLightbox={onOpenLightbox}
            onPreviewFullText={onPreviewQueueItem}
          />
        )}

        {activeEditSession && (
          <QueueEditBanner
            mode={activeEditSession.mode}
            busy={Boolean(liveState?.running)}
            waitingForUser={Boolean(liveState?.waitingForUser)}
            cancelling={cancellingQueueEdit}
            error={queueEditError}
            notice={queueEditRestored ? t('chat.area.queueEditRestored') : null}
            onCancel={onCancelQueueEdit}
            onDismissError={onDismissQueueEditError}
            onDismissNotice={onDismissQueueEditNotice}
          />
        )}

        {replyPresencePresent && replyPresenceValue && (
          <div
            aria-hidden={!replyPresenceVisible || undefined}
            className={`mb-1.5 flex items-center gap-1 rounded-md border-l-2 border-[var(--border-strong)] bg-[var(--bg-surface-2)] py-0.5 pl-3 pr-2.5 text-xs text-[var(--text-secondary)] ${
              replyPresenceVisible ? 'animate-banner-in' : 'animate-banner-out pointer-events-none'
            }`}
          >
            <button
              type="button"
              onClick={() => onLocateReply(replyPresenceValue.entryId)}
              className="min-w-0 flex-1 truncate py-1.5 text-left cursor-pointer hover:text-[var(--text-primary)]"
            >
              {t('chat.area.replyPrefix')}{replyPresenceValue.preview}
            </button>
            <button
              type="button"
              aria-label={t('chat.area.cancelReply')}
              onClick={onClearReply}
              className="shrink-0 rounded p-1 hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <ChatInputBar
          activeBot={activeBot}
          availableModels={availableModels}
          onUpdateBot={onUpdateBot}
          conversationId={activeConversationId}
          runtimeModel={liveState?.model}
          runtimeThinkingLevel={liveState?.thinkingLevel}
          onSendMessage={onSendMessage}
          inputRef={composerInputRef}
          reply={reply}
          running={Boolean(liveState?.running && !liveState.waitingForUser)}
          onAbort={liveState?.waitingForUser ? undefined : onAbort}
          onOpenLightbox={onOpenLightbox}
          onOpenProviders={onOpenProviders}
          onOpenAcpSettings={onOpenSettings ? () => onOpenSettings('acp') : undefined}
          onBeforeSend={onBeforeSend}
          onSlashNewTopic={onSlashNewTopic}
          onSlashStopAll={onSlashStopAll}
          onSlashSchedule={onSlashSchedule}
          onSlashSettings={onOpenSettings ? () => onOpenSettings('general') : onOpenProviders}
          inputBarHandleRef={inputBarHandleRef}
          queueEditMode={
            activeEditSession
              ? { busy: Boolean(liveState?.running), busyAction: cancellingQueueEdit }
              : null
          }
        />
      </div>
    </div>
  );
};
