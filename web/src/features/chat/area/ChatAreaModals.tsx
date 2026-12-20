import React, { lazy, Suspense, useEffect, useState } from 'react';
import type {
  BoardTask,
  BotConfig,
  QueuedSubmission,
  ScheduledTask,
  ThreadEntry,
  Topic,
} from '../../../types';
import { api, type ScheduleDraftPayload } from '../../../lib/api';
import { entryContentPath } from '../../../lib/entryThinking';
import { patchEntryText } from '../../../app/appStore';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { ModalSkeleton } from '../../../ui/ModalSkeleton';
import { ErrorBoundary } from '../../../components/ErrorBoundary';
import { usePresence, usePresenceValue } from '../../../lib/usePresence';
import { closeWork } from '../../../store/state';
import { describeBotMessageTitle } from './chatTitles';
import type { LightboxImage } from '../../dialogs/ImageLightbox';
import { t as translate, useI18n } from '../../../lib/i18n';

/*
 * 拆包（W-b，07-web-perf F3）：重弹窗按需加载。约束同 App.tsx —— **只在 `open` 时挂载**
 *（`React.lazy` 是“首次渲染时才下载”），每次挂载包一层 `<Suspense>` + `ModalSkeleton` 兜底。
 * 挂载点外面再包一层 `<ErrorBoundary>`（D221，chunk 404 / 断网不许整页白）—— 本单只补了「全部停止」，
 * 其余几个弹窗的兜底见 PR #301 的跟进清单。
 */
const BotHandoffDialog = lazy(() =>
  import('../BotHandoffDialog').then((m) => ({ default: m.BotHandoffDialog })),
);
const TopicHistoryDialog = lazy(() =>
  import('../../sidebar/TopicHistoryDialog').then((m) => ({ default: m.TopicHistoryDialog })),
);
const TextPreviewDialog = lazy(() =>
  import('../../dialogs/TextPreviewDialog').then((m) => ({ default: m.TextPreviewDialog })),
);
const MessageDialog = lazy(() =>
  import('../../dialogs/MessageDialog').then((m) => ({ default: m.MessageDialog })),
);
const ImageLightbox = lazy(() =>
  import('../../dialogs/ImageLightbox').then((m) => ({ default: m.ImageLightbox })),
);
const ScheduleTaskModal = lazy(() =>
  import('../../board/ScheduleTaskModal').then((m) => ({ default: m.ScheduleTaskModal })),
);
const ScheduleDetailModal = lazy(() =>
  import('../../board/ScheduleDetailModal').then((m) => ({ default: m.ScheduleDetailModal })),
);
const ScheduleRunsDialog = lazy(() =>
  import('../../board/ScheduleRunsDialog').then((m) => ({ default: m.ScheduleRunsDialog })),
);
const StopAllDialog = lazy(() =>
  import('../StopAllDialog').then((m) => ({ default: m.StopAllDialog })),
);
const QueueEditIdleDialog = lazy(() =>
  import('../../dialogs/QueueEditIdleDialog').then((m) => ({ default: m.QueueEditIdleDialog })),
);

export interface ChatAreaModalsProps {
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  botById: (id?: string) => BotConfig | undefined;
  conversationId: string | null;
  stopAllConversationId: string;
  showTools: boolean;
  showThinking: boolean;
  defaultTimezone?: string;
  currentHandoffTask: BoardTask | null;
  openTopic: Topic | null;
  historyEntryId?: string;
  onCloseHistoryEntry?: () => void;
  onHighlightHistoryEntry?: (el: HTMLElement) => void;
  openTopicNextId: string | null;
  onCloseTopic: () => void;
  previewQueueItem: QueuedSubmission | null;
  onClosePreviewQueue: () => void;
  previewBotMessage: ThreadEntry | null;
  onClosePreviewBotMessage: () => void;
  previewCompaction: ThreadEntry | null;
  onClosePreviewCompaction: () => void;
  scheduleModalOpen: boolean;
  onScheduleModalOpenChange: (open: boolean) => void;
  editingSchedule: ScheduledTask | null;
  onSaveSchedule?: (payload: ScheduleDraftPayload, existingId?: string) => Promise<void>;
  detailSchedule?: ScheduledTask | null;
  onCloseDetailSchedule?: () => void;
  onEditFromDetail?: (schedule: ScheduledTask) => void;
  onOpenRunsFromDetail?: (schedule: ScheduledTask) => void;
  onToggleScheduleEnabled?: (schedule: ScheduledTask, enabled: boolean) => Promise<void>;
  onCancelScheduleRun?: (scheduleId: string) => Promise<void>;
  runsDialogSchedule: ScheduledTask | null;
  runsDialogRunId: string | null;
  onCloseRunsDialog: () => void;
  onRunScheduleNow?: (scheduleId: string) => Promise<void>;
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
  lightbox: { entryId?: string; images?: LightboxImage[]; index: number } | null;
  lightboxImages: LightboxImage[];
  onLightboxIndexChange: (nextIndex: number | null) => void;
  onSelectBot: (botId: string) => void;
}

/** `ChatArea` 挂载的懒加载弹窗集合（除 `ConfirmDialog` 外均按条件挂载，不进首屏包）。 */
export const ChatAreaModals: React.FC<ChatAreaModalsProps> = ({
  activeBot,
  allBots,
  botById,
  conversationId,
  stopAllConversationId,
  showTools,
  showThinking,
  defaultTimezone,
  currentHandoffTask,
  openTopic,
  historyEntryId,
  onCloseHistoryEntry,
  onHighlightHistoryEntry,
  openTopicNextId,
  onCloseTopic,
  previewQueueItem,
  onClosePreviewQueue,
  previewBotMessage,
  onClosePreviewBotMessage,
  previewCompaction,
  onClosePreviewCompaction,
  scheduleModalOpen,
  onScheduleModalOpenChange,
  editingSchedule,
  onSaveSchedule,
  detailSchedule = null,
  onCloseDetailSchedule,
  onEditFromDetail,
  onOpenRunsFromDetail,
  onToggleScheduleEnabled,
  onCancelScheduleRun,
  runsDialogSchedule,
  runsDialogRunId,
  onCloseRunsDialog,
  onRunScheduleNow,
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
  lightbox,
  lightboxImages,
  onLightboxIndexChange,
  onSelectBot,
}) => {
  const { t } = useI18n();
  const [handoffPreviewQueueItem, setHandoffPreviewQueueItem] = useState<QueuedSubmission | null>(null);
  const handoffPresence = usePresenceValue(currentHandoffTask, 160);
  const handoffTask = handoffPresence.value ?? null;
  const topicTarget =
    openTopic || historyEntryId
      ? {
          topic: historyEntryId ? null : openTopic,
          anchorEntryId: historyEntryId,
          nextTopicId: historyEntryId ? undefined : openTopicNextId,
        }
      : null;
  const topicPresence = usePresenceValue(topicTarget, 160);
  const activeTopicTarget = topicPresence.value;
  const activePreviewQueueItem = previewQueueItem ?? handoffPreviewQueueItem;
  const previewQueuePresence = usePresenceValue(activePreviewQueueItem, 160);
  const retainedPreviewQueueItem = previewQueuePresence.value;
  const previewBotMsgPresence = usePresenceValue(previewBotMessage, 160);
  const retainedPreviewBotMessage = previewBotMsgPresence.value;
  const previewCompactionPresence = usePresenceValue(previewCompaction, 160);
  const retainedPreviewCompaction = previewCompactionPresence.value ?? null;
  const compactionSummaryContent = useCompactionSummaryContent(retainedPreviewCompaction);
  const scheduleModalPresence = usePresence(scheduleModalOpen, 160);
  const editingSchedulePresence = usePresenceValue(editingSchedule, 160);
  const retainedEditingSchedule = scheduleModalOpen ? editingSchedule : (editingSchedulePresence.value ?? null);
  const detailSchedulePresence = usePresenceValue(detailSchedule, 160);
  const retainedDetailSchedule = detailSchedulePresence.value ?? null;
  const runsDialogTarget = runsDialogSchedule ? { schedule: runsDialogSchedule, runId: runsDialogRunId } : null;
  const runsDialogPresence = usePresenceValue(runsDialogTarget, 160);
  const retainedRunsTarget = runsDialogPresence.value;
  const queueEditIdleTarget = queueEditIdlePrompt?.open ? queueEditIdlePrompt : null;
  const queueEditIdlePresence = usePresenceValue(queueEditIdleTarget, 160);
  const retainedQueueEditIdle = queueEditIdlePresence.value ?? null;
  const stopAllTarget = activeBot && stopAllOpen ? { bot: activeBot, conversationId: stopAllConversationId } : null;
  const stopAllPresence = usePresenceValue(stopAllTarget, 160);
  const stopAllDialogOpen = stopAllPresence.present && stopAllPresence.value !== null;
  const retainedStopAll = stopAllPresence.value;
  const lightboxTarget = lightbox ? { images: lightboxImages, index: lightbox.index } : null;
  const lightboxPresence = usePresenceValue(lightboxTarget, 160);
  const retainedLightbox = lightboxPresence.value;

  return (
    <>
      {/* 跨智能体消息往来弹窗 */}
      {handoffPresence.present && handoffTask ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingWork')} />}>
          <BotHandoffDialog
            open={handoffPresence.visible}
            onOpenChange={(next) => {
              // 关掉 = 清 store；DOM 里 hash 的 `work/:id` 部分由 App 的同步 effect 跟着写回去。
              if (!next) {
                setHandoffPreviewQueueItem(null);
                closeWork();
              }
            }}
            task={handoffTask}
            fromBot={allBots.find((b) => b.id === handoffTask.fromBotId) || null}
            toBot={allBots.find((b) => b.id === handoffTask.toBotId) || null}
            allBots={allBots}
            showTools={showTools}
            showThinking={showThinking}
            onOpenBot={onSelectBot}
            onPreviewQueueItem={setHandoffPreviewQueueItem}
          />
        </Suspense>
      ) : null}

      {/* 历史话题详情查看器 */}
      {topicPresence.present && activeTopicTarget ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingTopic')} />}>
          <TopicHistoryDialog
            open={topicPresence.visible}
            onOpenChange={(next) => {
              if (!next) {
                if (historyEntryId || activeTopicTarget.anchorEntryId) onCloseHistoryEntry?.();
                else onCloseTopic();
              }
            }}
            conversationId={conversationId}
            activeBot={activeBot}
            topic={activeTopicTarget.topic}
            anchorEntryId={activeTopicTarget.anchorEntryId}
            onHighlightEntry={onHighlightHistoryEntry}
            nextTopicId={activeTopicTarget.nextTopicId}
            allBots={allBots}
            showTools={showTools}
            showThinking={showThinking}
            onSelectBot={onSelectBot}
          />
        </Suspense>
      ) : null}

      {/* 队列消息全文预览弹窗 */}
      {previewQueuePresence.present && retainedPreviewQueueItem ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingMessage')} />}>
          <TextPreviewDialog
            open={previewQueuePresence.visible}
            onOpenChange={(next) => {
              if (!next) {
                onClosePreviewQueue();
                setHandoffPreviewQueueItem(null);
              }
            }}
            title={retainedPreviewQueueItem.mode === 'steer' ? t('chat.modals.queuedSteer') : t('chat.modals.queuedNormal')}
            content={retainedPreviewQueueItem.text ?? ''}
          />
        </Suspense>
      ) : null}

      {/* Bot 间结构化消息全文弹窗 */}
      {previewBotMsgPresence.present && retainedPreviewBotMessage ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingMessage')} />}>
          <MessageDialog
            open={previewBotMsgPresence.visible}
            onOpenChange={(open) => {
              if (!open) onClosePreviewBotMessage();
            }}
            title={describeBotMessageTitle(retainedPreviewBotMessage, activeBot?.id, botById)}
            content={retainedPreviewBotMessage.text ?? ''}
            allBots={allBots}
            onSelectBot={onSelectBot}
          />
        </Suspense>
      ) : null}

      {/* 压缩摘要全文弹窗 */}
      {previewCompactionPresence.present && retainedPreviewCompaction ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingCompaction')} />}>
          <MessageDialog
            open={previewCompactionPresence.visible}
            onOpenChange={(open) => {
              if (!open) onClosePreviewCompaction();
            }}
            title={t('chat.modals.compactionTitle')}
            content={compactionSummaryContent}
            allBots={allBots}
            onSelectBot={onSelectBot}
          />
        </Suspense>
      ) : null}

      {/* 新建 / 编辑定时任务弹窗 */}
      {scheduleModalPresence.present ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingScheduleForm')} />}>
          <ScheduleTaskModal
            open={scheduleModalPresence.visible}
            onOpenChange={onScheduleModalOpenChange}
            bot={activeBot}
            editingSchedule={retainedEditingSchedule}
            defaultTimezone={defaultTimezone}
            onSave={async (payload, existingId) => {
              await onSaveSchedule?.(payload, existingId);
            }}
          />
        </Suspense>
      ) : null}

      {/* 定时任务只读详情弹窗 */}
      {detailSchedulePresence.present && retainedDetailSchedule ? (
        <ErrorBoundary title="dialogs.eb.scheduleDetail">
          <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingScheduleDetail')} />}>
            <ScheduleDetailModal
              open={detailSchedulePresence.visible}
              onOpenChange={(next) => {
                if (!next) onCloseDetailSchedule?.();
              }}
              schedule={retainedDetailSchedule}
              bot={botById(retainedDetailSchedule.botId) ?? activeBot}
              onEdit={onEditFromDetail}
              onOpenRuns={onOpenRunsFromDetail}
              onToggleEnabled={onToggleScheduleEnabled}
              onRunNow={onRunScheduleNow}
              onCancelRun={onCancelScheduleRun}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {/* 定时任务历史运行记录与后台日志弹窗 */}
      {runsDialogPresence.present && retainedRunsTarget ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingRuns')} />}>
          <ScheduleRunsDialog
            open={runsDialogPresence.visible}
            onOpenChange={(next) => {
              if (!next) onCloseRunsDialog();
            }}
            schedule={retainedRunsTarget.schedule}
            initialRunId={retainedRunsTarget.runId}
            allBots={allBots}
            showThinking={showThinking}
            onSelectBot={onSelectBot}
            onRunNow={onRunScheduleNow}
          />
        </Suspense>
      ) : null}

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
          <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingStopAll')} />}>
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
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingPrompt')} />}>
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

      {/* 图片放大预览 */}
      {lightboxPresence.present && retainedLightbox ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingImage')} />}>
          <ImageLightbox
            images={retainedLightbox.images}
            index={lightboxPresence.visible ? retainedLightbox.index : null}
            onIndexChange={onLightboxIndexChange}
          />
        </Suspense>
      ) : null}
    </>
  );
};

function useCompactionSummaryContent(entry: ThreadEntry | null): string {
  const [fetchedText, setFetchedText] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entryId = entry?.id;
  const conversationId = entry?.conversationId;
  const entryText = entry?.text ?? '';
  const hasInline = Boolean(entryText.trim());
  const hasDeferred =
    typeof entry?.textChars === 'number' && Number.isFinite(entry.textChars) && entry.textChars > 0;

  useEffect(() => {
    setFetchedText(null);
    setError(null);
    setLoading(false);
  }, [conversationId, entryId]);

  useEffect(() => {
    if (!entry || hasInline || fetchedText !== null || !hasDeferred) return;
    if (!conversationId || !entryId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api<{ text?: string }>(entryContentPath(conversationId, entryId))
      .then((result) => {
        if (cancelled) return;
        const text = result?.text ?? '';
        setFetchedText(text);
        patchEntryText(entryId, text, conversationId);
      })
      .catch(() => {
        if (!cancelled) setError(translate('chat.modals.compactionFailed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [entry, hasInline, fetchedText, hasDeferred, conversationId, entryId]);

  if (!entry) return '';
  if (error) return error;
  if (hasInline) return entryText;
  if (fetchedText !== null) return fetchedText;
  return loading ? translate('chat.modals.loadingCompaction') : entryText;
}
