import React, { type RefObject } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';
import type {
  BotConfig,
  LiveStateView,
  MessageReply,
  ModelInfo,
  SendMode,
  ThreadAttachment,
} from '../../../types';
import type { LightboxImage } from '../../dialogs/ImageLightbox';
import { ChatInputBar, type ChatInputBarHandle } from '../ChatInputBar';
import { useChatActions } from './ChatActionsContext';
import { QueueEditBanner } from './QueueEditBanner';
import { QueuedMessagesPanel } from './QueuedMessagesPanel';
import type { QueueEditSession } from './useQueueEditSession';

const NOOP_UPDATE_BOT = async (): Promise<void> => {};

export interface ChatComposerQueueState {
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  canSteer: boolean;
  onStartEdit: (submissionId: string) => Promise<void>;
  onOpenLightbox: (images: LightboxImage[], index: number) => void;
  onPreviewItem: (item: { id: string }) => void;
}

export interface ChatComposerQueueEditState {
  activeEditSession: QueueEditSession | null;
  cancelling: boolean;
  error: string | null;
  restored: boolean;
  onCancel: () => void;
  onDismissError: () => void;
  onDismissNotice: () => void;
}

export interface ChatComposerReplyState {
  current?: MessageReply;
  present: boolean;
  visible: boolean;
  value?: MessageReply | null;
  onLocate: (entryId: string) => void;
  onClear: () => void;
}

export interface ChatComposerInputState {
  inputRef: RefObject<HTMLTextAreaElement>;
  inputBarHandleRef: RefObject<ChatInputBarHandle | null>;
  onSendMessage: (
    text: string,
    mode?: SendMode,
    files?: File[],
    reply?: MessageReply,
    stagedUploads?: string[],
    existingAttachments?: ThreadAttachment[],
  ) => Promise<void>;
  onAbort?: () => Promise<void>;
  onBeforeSend: () => void;
}

export interface ChatComposerDockProps {
  activeBot: BotConfig | null;
  activeConversationId: string | null;
  allBots: BotConfig[];
  availableModels: ModelInfo[];
  liveState?: LiveStateView | null;
  queue: ChatComposerQueueState;
  queueEdit: ChatComposerQueueEditState;
  reply: ChatComposerReplyState;
  composer: ChatComposerInputState;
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
  queue,
  queueEdit,
  reply,
  composer,
  onSlashNewTopic,
  onSlashStopAll,
  onSlashSchedule,
}) => {
  const { t } = useI18n();
  const {
    onSteerQueue,
    onInterruptQueue,
    onCancelQueue,
    onBeginEditQueue,
    onEditQueue,
    onUpdateBot = NOOP_UPDATE_BOT,
    onOpenProviders,
    onOpenSettings,
  } = useChatActions();
  const canSteerQueue = queue.canSteer;

  return (
    <div className="px-3 sm:px-6 lg:px-10 pt-2 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] bg-gradient-to-t from-[var(--bg-surface)] via-[color-mix(in_srgb,var(--bg-surface)_95%,transparent)] to-transparent">
      <div className="max-w-[780px] mx-auto w-full">
        {liveState?.queue && liveState.queue.length > 0 && (
          <QueuedMessagesPanel
            queue={liveState.queue}
            expanded={queue.expanded}
            onExpandedChange={queue.onExpandedChange}
            allBots={allBots}
            onSteerQueue={canSteerQueue ? onSteerQueue : undefined}
            onInterruptQueue={onInterruptQueue}
            onCancelQueue={onCancelQueue}
            onStartEditQueue={onBeginEditQueue ? queue.onStartEdit : undefined}
            editQueueDisabled={Boolean(queueEdit.activeEditSession)}
            onEditQueue={onBeginEditQueue ? undefined : onEditQueue}
            onOpenLightbox={queue.onOpenLightbox}
            onPreviewFullText={queue.onPreviewItem}
          />
        )}

        {queueEdit.activeEditSession && (
          <QueueEditBanner
            mode={queueEdit.activeEditSession.mode}
            busy={Boolean(liveState?.running)}
            waitingForUser={Boolean(liveState?.waitingForUser)}
            cancelling={queueEdit.cancelling}
            error={queueEdit.error}
            notice={queueEdit.restored ? t('chat.area.queueEditRestored') : null}
            onCancel={queueEdit.onCancel}
            onDismissError={queueEdit.onDismissError}
            onDismissNotice={queueEdit.onDismissNotice}
          />
        )}

        {reply.present && reply.value && (
          <div
            aria-hidden={!reply.visible || undefined}
            className={`mb-1.5 flex items-center gap-1 rounded-md border-l-2 border-[var(--border-strong)] bg-[var(--bg-surface-2)] py-0.5 pl-3 pr-2.5 text-xs text-[var(--text-secondary)] ${
              reply.visible ? 'animate-banner-in' : 'animate-banner-out pointer-events-none'
            }`}
          >
            <button
              type="button"
              onClick={() => reply.onLocate(reply.value!.entryId)}
              className="min-w-0 flex-1 truncate py-1.5 text-left cursor-pointer hover:text-[var(--text-primary)]"
            >
              {t('chat.area.replyPrefix')}{reply.value.preview}
            </button>
            <button
              type="button"
              aria-label={t('chat.area.cancelReply')}
              onClick={reply.onClear}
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
          onSendMessage={composer.onSendMessage}
          inputRef={composer.inputRef}
          reply={reply.current}
          running={Boolean(liveState?.running && !liveState.waitingForUser)}
          onAbort={liveState?.waitingForUser ? undefined : composer.onAbort}
          onOpenLightbox={queue.onOpenLightbox}
          onOpenProviders={onOpenProviders}
          onOpenAcpSettings={onOpenSettings ? () => onOpenSettings('acp') : undefined}
          onBeforeSend={composer.onBeforeSend}
          onSlashNewTopic={onSlashNewTopic}
          onSlashStopAll={onSlashStopAll}
          onSlashSchedule={onSlashSchedule}
          onSlashSettings={onOpenSettings ? () => onOpenSettings('general') : onOpenProviders}
          inputBarHandleRef={composer.inputBarHandleRef}
          queueEditMode={
            queueEdit.activeEditSession
              ? { busy: Boolean(liveState?.running), busyAction: queueEdit.cancelling }
              : null
          }
        />
      </div>
    </div>
  );
};
