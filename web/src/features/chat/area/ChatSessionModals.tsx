import React, { lazy, Suspense } from 'react';
import type { BotConfig } from '../../../types';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { ModalSkeleton } from '../../../ui/ModalSkeleton';
import { ErrorBoundary } from '../../../components/ErrorBoundary';
import { DIALOG_HOST_EXIT_MS, usePresenceValue } from '../../../lib/usePresence';
import { useI18n } from '../../../lib/i18n';

/*
 * 会话生命周期确认弹窗（「全部停止」与队列编辑去留确认按需懒加载）。
 */
const StopAllDialog = lazy(() =>
  import('../StopAllDialog').then((m) => ({ default: m.StopAllDialog })),
);
const QueueEditIdleDialog = lazy(() =>
  import('../../dialogs/QueueEditIdleDialog').then((m) => ({ default: m.QueueEditIdleDialog })),
);

export interface ChatSessionModalsState {
  stopAllConversationId: string;
  confirmResetOpen: boolean;
  resetHasActiveSwarm?: boolean;
  resetCanCancelSwarm?: boolean;
  resetSwarmAction?: 'pause' | 'cancel';
  onResetSwarmActionChange?: (action: 'pause' | 'cancel') => void;
  onConfirmResetOpenChange: (open: boolean) => void;
  resetError: string;
  onClearResetError: () => void;
  resetting: boolean;
  onConfirmReset: () => Promise<void>;
  stopAllOpen: boolean;
  onStopAllOpenChange: (open: boolean) => void;
  onStopAllStopped?: () => void;
  queueEditIdlePrompt?: {
    open: boolean;
    previewText: string;
    attachmentCount: number;
    hasSavedDraft: boolean;
  } | null;
  onQueueEditIdleOpenChange?: (open: boolean) => void;
  onQueueEditIdleKeep?: () => void;
  onQueueEditIdleDiscard?: () => void;
}

export interface ChatSessionModalsProps {
  activeBot: BotConfig | null;
  botById: (id?: string) => BotConfig | undefined;
  session: ChatSessionModalsState;
}

/** 开启新话题确认、全部停止与队列编辑去留确认弹窗宿主。 */
export const ChatSessionModals: React.FC<ChatSessionModalsProps> = ({
  activeBot,
  botById,
  session,
}) => {
  const { t } = useI18n();
  const {
    stopAllConversationId,
    confirmResetOpen,
    resetHasActiveSwarm,
    resetCanCancelSwarm = false,
    resetSwarmAction = 'pause',
    onResetSwarmActionChange,
    onConfirmResetOpenChange,
    resetError,
    onClearResetError,
    resetting,
    onConfirmReset,
    stopAllOpen,
    onStopAllOpenChange,
    onStopAllStopped,
    queueEditIdlePrompt = null,
    onQueueEditIdleOpenChange,
    onQueueEditIdleKeep,
    onQueueEditIdleDiscard,
  } = session;

  const queueEditIdleTarget = queueEditIdlePrompt?.open ? queueEditIdlePrompt : null;
  const queueEditIdlePresence = usePresenceValue(queueEditIdleTarget, DIALOG_HOST_EXIT_MS);
  const retainedQueueEditIdle = queueEditIdlePresence.value ?? null;
  const stopAllTarget = activeBot && stopAllOpen ? { bot: activeBot, conversationId: stopAllConversationId } : null;
  const stopAllPresence = usePresenceValue(stopAllTarget, DIALOG_HOST_EXIT_MS);
  const stopAllDialogOpen = stopAllPresence.present && stopAllPresence.value !== null;
  const retainedStopAll = stopAllPresence.value;

  return (
    <>
      {/* 开启新话题（重置上下文）二次确认 */}
      <ConfirmDialog
        open={confirmResetOpen}
        onOpenChange={(open) => {
          onConfirmResetOpenChange(open);
          if (!open) {
            onClearResetError();
            onResetSwarmActionChange?.('pause');
          }
        }}
        title={t('chat.modals.resetTitle')}
        description={
          <>
            <span className="block mb-2">{t('chat.modals.resetQuestion')}</span>
            <span className="block text-[var(--text-secondary)]">{t('chat.modals.resetPoint1')}</span>
            <span className="block text-[var(--text-secondary)]">{t('chat.modals.resetPoint2')}</span>
            <span className="block">{t('chat.modals.resetPoint3')}</span>
            {resetHasActiveSwarm && (
              <div className="mt-2 rounded-[var(--radius-sm)] border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11.5px] text-amber-800 dark:text-amber-200 space-y-1.5">
                <p>
                  {t(resetCanCancelSwarm && onResetSwarmActionChange ? 'chat.modals.resetSwarmPrompt' : 'chat.modals.resetSwarmWarning')}
                </p>
                {resetCanCancelSwarm && onResetSwarmActionChange && (
                  <div role="radiogroup" aria-label={t('chat.modals.resetSwarmPrompt')} className="space-y-1">
                    <label className="flex items-start gap-2 cursor-pointer text-[var(--text-primary)]">
                      <input
                        type="radio"
                        name="reset-swarm-action"
                        value="pause"
                        checked={resetSwarmAction === 'pause'}
                        onChange={() => onResetSwarmActionChange('pause')}
                        disabled={resetting}
                        data-testid="reset-swarm-action-pause"
                        className="mt-0.5 accent-[var(--accent-brand)]"
                      />
                      <span>{t('chat.modals.resetSwarmPauseOption')}</span>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer text-[var(--text-primary)]">
                      <input
                        type="radio"
                        name="reset-swarm-action"
                        value="cancel"
                        checked={resetSwarmAction === 'cancel'}
                        onChange={() => onResetSwarmActionChange('cancel')}
                        disabled={resetting}
                        data-testid="reset-swarm-action-cancel"
                        className="mt-0.5 accent-[var(--accent-brand)]"
                      />
                      <span>{t('chat.modals.resetSwarmCancelOption')}</span>
                    </label>
                  </div>
                )}
              </div>
            )}
            {resetError && (
              <span role="alert" className="block mt-2 text-rose-600 dark:text-rose-400 break-words">
                {resetError}
              </span>
            )}
          </>
        }
        confirmText={t('chat.modals.resetConfirm')}
        cancelText={t('common.cancel')}
        loading={resetting}
        onConfirm={onConfirmReset}
      />

      {/* 全部停止（C1-c）：先列清单再确认，按需懒加载 */}
      {stopAllDialogOpen ? (
        <ErrorBoundary title="dialogs.eb.stopAll">
          <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingStopAll')} variant="sheet" />}>
            <StopAllDialog
              open={stopAllPresence.visible}
              onOpenChange={onStopAllOpenChange}
              onStopped={onStopAllStopped}
              botId={retainedStopAll!.bot.id}
              botName={retainedStopAll!.bot.name}
              botNameById={(id) => botById(id)?.name}
              conversationId={retainedStopAll!.conversationId}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {/* 编辑排队消息期间智能体空闲、用户点取消时的去留确认弹窗 */}
      {queueEditIdlePresence.present && retainedQueueEditIdle && onQueueEditIdleOpenChange && onQueueEditIdleKeep && onQueueEditIdleDiscard ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingPrompt')} variant="sheet" />}>
          <QueueEditIdleDialog
            open={queueEditIdlePresence.visible}
            onOpenChange={onQueueEditIdleOpenChange}
            previewText={retainedQueueEditIdle.previewText}
            attachmentCount={retainedQueueEditIdle.attachmentCount}
            hasSavedDraft={retainedQueueEditIdle.hasSavedDraft}
            onKeepInComposer={onQueueEditIdleKeep}
            onDiscard={onQueueEditIdleDiscard}
          />
        </Suspense>
      ) : null}
    </>
  );
};
