import React, { lazy, Suspense, useEffect, useState } from 'react';
import type { BoardTask, BotConfig, QueuedSubmission, ThreadEntry, Topic } from '../../../types';
import { api } from '../../../lib/api';
import { entryContentPath } from '../../../lib/entryThinking';
import { patchEntryText } from '../../../app/appStore';
import { ModalSkeleton } from '../../../ui/ModalSkeleton';
import { DIALOG_HOST_EXIT_MS, usePresenceValue } from '../../../lib/usePresence';
import { closeWork } from '../../../store/state';
import { describeBotMessageTitle } from './chatTitles';
import type { LightboxImage } from '../../dialogs/ImageLightbox';
import { t as translate, useI18n } from '../../../lib/i18n';
import { useChatActions } from './ChatActionsContext';

/*
 * 预览、历史与灯箱类重弹窗（按需懒加载，只在打开时挂载）。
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

export interface ChatPreviewModalsState {
  currentHandoffTask: BoardTask | null;
  openTopic: Topic | null;
  openTopicNextId: string | null;
  onCloseTopic: () => void;
  historyEntryId?: string;
  onCloseHistoryEntry?: () => void;
  onHighlightHistoryEntry?: (el: HTMLElement) => void;
  queueItem: QueuedSubmission | null;
  onCloseQueueItem: () => void;
  botMessage: ThreadEntry | null;
  onCloseBotMessage: () => void;
  compaction: ThreadEntry | null;
  onCloseCompaction: () => void;
}

export interface ChatLightboxModalState {
  active: { entryId?: string; images?: LightboxImage[]; index: number } | null;
  images: LightboxImage[];
  onIndexChange: (nextIndex: number | null) => void;
}

export interface ChatPreviewModalsProps {
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  botById: (id?: string) => BotConfig | undefined;
  conversationId: string | null;
  showTools: boolean;
  showThinking: boolean;
  onSelectBot?: (botId: string) => void;
  preview: ChatPreviewModalsState;
  lightbox: ChatLightboxModalState;
}

/** 跨智能体交接、历史话题、队列/消息/压缩摘要全文预览与图片灯箱弹窗宿主。 */
export const ChatPreviewModals: React.FC<ChatPreviewModalsProps> = ({
  activeBot,
  allBots,
  botById,
  conversationId,
  showTools,
  showThinking,
  onSelectBot: onSelectBotProp,
  preview,
  lightbox,
}) => {
  const { t } = useI18n();
  const actions = useChatActions();
  const onSelectBot = onSelectBotProp ?? actions.onSelectBot ?? (() => {});
  const [handoffPreviewQueueItem, setHandoffPreviewQueueItem] = useState<QueuedSubmission | null>(null);

  const handoffPresence = usePresenceValue(preview.currentHandoffTask, DIALOG_HOST_EXIT_MS);
  const handoffTask = handoffPresence.value ?? null;
  const topicTarget =
    preview.openTopic || preview.historyEntryId
      ? {
          topic: preview.historyEntryId ? null : preview.openTopic,
          anchorEntryId: preview.historyEntryId,
          nextTopicId: preview.historyEntryId ? undefined : preview.openTopicNextId,
        }
      : null;
  const topicPresence = usePresenceValue(topicTarget, DIALOG_HOST_EXIT_MS);
  const activeTopicTarget = topicPresence.value;
  const activePreviewQueueItem = preview.queueItem ?? handoffPreviewQueueItem;
  const previewQueuePresence = usePresenceValue(activePreviewQueueItem, DIALOG_HOST_EXIT_MS);
  const retainedPreviewQueueItem = previewQueuePresence.value;
  const previewBotMsgPresence = usePresenceValue(preview.botMessage, DIALOG_HOST_EXIT_MS);
  const retainedPreviewBotMessage = previewBotMsgPresence.value;
  const previewCompactionPresence = usePresenceValue(preview.compaction, DIALOG_HOST_EXIT_MS);
  const retainedPreviewCompaction = previewCompactionPresence.value ?? null;
  const compactionSummaryContent = useCompactionSummaryContent(retainedPreviewCompaction);
  const lightboxTarget = lightbox.active ? { images: lightbox.images, index: lightbox.active.index } : null;
  const lightboxPresence = usePresenceValue(lightboxTarget, DIALOG_HOST_EXIT_MS);
  const retainedLightbox = lightboxPresence.value;

  return (
    <>
      {/* 跨智能体消息往来弹窗 */}
      {handoffPresence.present && handoffTask ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingWork')} variant="sheet" />}>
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
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingTopic')} variant="fullscreen" />}>
          <TopicHistoryDialog
            open={topicPresence.visible}
            onOpenChange={(next) => {
              if (!next) {
                if (preview.historyEntryId || activeTopicTarget.anchorEntryId) preview.onCloseHistoryEntry?.();
                else preview.onCloseTopic();
              }
            }}
            conversationId={conversationId}
            activeBot={activeBot}
            topic={activeTopicTarget.topic}
            anchorEntryId={activeTopicTarget.anchorEntryId}
            onHighlightEntry={preview.onHighlightHistoryEntry}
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
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingMessage')} variant="sheet" />}>
          <TextPreviewDialog
            open={previewQueuePresence.visible}
            onOpenChange={(next) => {
              if (!next) {
                preview.onCloseQueueItem();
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
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingMessage')} variant="sheet" />}>
          <MessageDialog
            open={previewBotMsgPresence.visible}
            onOpenChange={(open) => {
              if (!open) preview.onCloseBotMessage();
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
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingCompaction')} variant="sheet" />}>
          <MessageDialog
            open={previewCompactionPresence.visible}
            onOpenChange={(open) => {
              if (!open) preview.onCloseCompaction();
            }}
            title={t('chat.modals.compactionTitle')}
            content={compactionSummaryContent}
            allBots={allBots}
            onSelectBot={onSelectBot}
          />
        </Suspense>
      ) : null}

      {/* 图片放大预览 */}
      {lightboxPresence.present && retainedLightbox ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingImage')} />}>
          <ImageLightbox
            images={retainedLightbox.images}
            index={lightboxPresence.visible ? retainedLightbox.index : null}
            onIndexChange={lightbox.onIndexChange}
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
