import React, { lazy, Suspense, useEffect, useState } from 'react';
import type {
  BoardTask,
  BotConfig,
  QueuedSubmission,
  ScheduledTask,
  ThreadAttachment,
  ThreadEntry,
  Topic,
} from '../../../types';
import { api, type ScheduleDraftPayload } from '../../../lib/api';
import { entryContentPath } from '../../../lib/entryThinking';
import { patchEntryText } from '../../../app/appStore';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { ModalSkeleton } from '../../../ui/ModalSkeleton';
import { ErrorBoundary } from '../../../components/ErrorBoundary';
import { closeWork } from '../../../store/state';
import { describeBotMessageTitle } from './chatTitles';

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
  onConfirmResetOpenChange: (open: boolean) => void;
  resetError: string;
  onClearResetError: () => void;
  resetting: boolean;
  onConfirmReset: () => Promise<void>;
  stopAllOpen: boolean;
  onStopAllOpenChange: (open: boolean) => void;
  lightbox: { entryId?: string; images?: ThreadAttachment[]; index: number } | null;
  lightboxImages: ThreadAttachment[];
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
  onConfirmResetOpenChange,
  resetError,
  onClearResetError,
  resetting,
  onConfirmReset,
  stopAllOpen,
  onStopAllOpenChange,
  lightbox,
  lightboxImages,
  onLightboxIndexChange,
  onSelectBot,
}) => {
  const [handoffPreviewQueueItem, setHandoffPreviewQueueItem] = useState<QueuedSubmission | null>(null);
  const handoffOpen = currentHandoffTask !== null;
  const stopAllDialogOpen = Boolean(activeBot && stopAllOpen);
  const activePreviewQueueItem = previewQueueItem ?? handoffPreviewQueueItem;
  const compactionSummaryContent = useCompactionSummaryContent(previewCompaction);

  return (
    <>
      {/* 跨智能体消息往来弹窗 */}
      {handoffOpen ? (
        <Suspense fallback={<ModalSkeleton label="正在加载工作详情…" />}>
          <BotHandoffDialog
            open={handoffOpen}
            onOpenChange={(next) => {
              // 关掉 = 清 store；DOM 里 hash 的 `work/:id` 部分由 App 的同步 effect 跟着写回去。
              if (!next) {
                setHandoffPreviewQueueItem(null);
                closeWork();
              }
            }}
            task={currentHandoffTask}
            fromBot={allBots.find((b) => b.id === currentHandoffTask?.fromBotId) || null}
            toBot={allBots.find((b) => b.id === currentHandoffTask?.toBotId) || null}
            allBots={allBots}
            showTools={showTools}
            showThinking={showThinking}
            onOpenBot={onSelectBot}
            onPreviewQueueItem={setHandoffPreviewQueueItem}
          />
        </Suspense>
      ) : null}

      {/* 历史话题详情查看器 */}
      {openTopic || historyEntryId ? (
        <Suspense fallback={<ModalSkeleton label="正在加载话题…" />}>
          <TopicHistoryDialog
            open
            onOpenChange={(next) => {
              if (!next) {
                if (historyEntryId) onCloseHistoryEntry?.();
                else onCloseTopic();
              }
            }}
            conversationId={conversationId}
            activeBot={activeBot}
            topic={historyEntryId ? null : openTopic}
            anchorEntryId={historyEntryId}
            onHighlightEntry={onHighlightHistoryEntry}
            nextTopicId={historyEntryId ? undefined : openTopicNextId}
            allBots={allBots}
            showTools={showTools}
            showThinking={showThinking}
            onSelectBot={onSelectBot}
          />
        </Suspense>
      ) : null}

      {/* 队列消息全文预览弹窗 */}
      {activePreviewQueueItem ? (
        <Suspense fallback={<ModalSkeleton label="正在加载消息…" />}>
          <TextPreviewDialog
            open
            onOpenChange={(next) => {
              if (!next) {
                onClosePreviewQueue();
                setHandoffPreviewQueueItem(null);
              }
            }}
            title={activePreviewQueueItem.mode === 'steer' ? '干预中消息' : '排队中消息'}
            content={activePreviewQueueItem.text ?? ''}
          />
        </Suspense>
      ) : null}

      {/* Bot 间结构化消息全文弹窗 */}
      {previewBotMessage ? (
        <Suspense fallback={<ModalSkeleton label="正在加载消息…" />}>
          <MessageDialog
            open
            onOpenChange={(open) => {
              if (!open) onClosePreviewBotMessage();
            }}
            title={describeBotMessageTitle(previewBotMessage, activeBot?.id, botById)}
            content={previewBotMessage.text ?? ''}
            allBots={allBots}
            onSelectBot={onSelectBot}
          />
        </Suspense>
      ) : null}

      {/* 压缩摘要全文弹窗 */}
      {previewCompaction ? (
        <Suspense fallback={<ModalSkeleton label="正在加载压缩摘要…" />}>
          <MessageDialog
            open
            onOpenChange={(open) => {
              if (!open) onClosePreviewCompaction();
            }}
            title="压缩摘要"
            content={compactionSummaryContent}
            allBots={allBots}
            onSelectBot={onSelectBot}
          />
        </Suspense>
      ) : null}

      {/* 新建 / 编辑定时任务弹窗 */}
      {scheduleModalOpen ? (
        <Suspense fallback={<ModalSkeleton label="正在加载定时任务…" />}>
          <ScheduleTaskModal
            open={scheduleModalOpen}
            onOpenChange={onScheduleModalOpenChange}
            bot={activeBot}
            editingSchedule={editingSchedule}
            defaultTimezone={defaultTimezone}
            onSave={async (payload, existingId) => {
              await onSaveSchedule?.(payload, existingId);
            }}
          />
        </Suspense>
      ) : null}

      {/* 定时任务只读详情弹窗 */}
      {detailSchedule ? (
        <ErrorBoundary title="定时任务详情加载异常">
          <Suspense fallback={<ModalSkeleton label="正在加载定时任务详情…" />}>
            <ScheduleDetailModal
              open={detailSchedule !== null}
              onOpenChange={(next) => {
                if (!next) onCloseDetailSchedule?.();
              }}
              schedule={detailSchedule}
              bot={botById(detailSchedule.botId) ?? activeBot}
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
      {runsDialogSchedule ? (
        <Suspense fallback={<ModalSkeleton label="正在加载运行记录…" />}>
          <ScheduleRunsDialog
            open={runsDialogSchedule !== null}
            onOpenChange={(next) => {
              if (!next) onCloseRunsDialog();
            }}
            schedule={runsDialogSchedule}
            initialRunId={runsDialogRunId}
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
          if (!open) onClearResetError();
        }}
        title="开启新话题"
        description={
          <>
            <span className="block mb-2">确定要开启新话题吗？</span>
            <span className="block text-[var(--text-secondary)]">· 当前上下文将被清空，智能体将开始新的对话。</span>
            <span className="block text-[var(--text-secondary)]">· 历史消息仍保存在当前话题中，可随时在左侧查看。</span>
            <span className="block">· 记忆不受影响。</span>
            {resetError && (
              <span role="alert" className="block mt-2 text-rose-600 dark:text-rose-400 break-words">
                {resetError}
              </span>
            )}
          </>
        }
        confirmText="开启新话题"
        cancelText="取消"
        loading={resetting}
        onConfirm={onConfirmReset}
      />

      {/* 全部停止（C1-c）：先列清单再确认，按需懒加载 */}
      {stopAllDialogOpen ? (
        <ErrorBoundary title="停止确认弹窗加载异常">
          <Suspense fallback={<ModalSkeleton label="正在加载停止确认…" />}>
            <StopAllDialog
              open={stopAllOpen}
              onOpenChange={onStopAllOpenChange}
              botId={activeBot!.id}
              botName={activeBot!.name}
              botNameById={(id) => botById(id)?.name}
              conversationId={stopAllConversationId}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {/* 图片放大预览 */}
      {lightbox ? (
        <Suspense fallback={<ModalSkeleton label="正在加载图片…" />}>
          <ImageLightbox
            images={lightboxImages}
            index={lightbox.index}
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
        if (!cancelled) setError('压缩摘要加载失败，请稍后重试。');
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
  return loading ? '正在加载压缩摘要…' : entryText;
}
