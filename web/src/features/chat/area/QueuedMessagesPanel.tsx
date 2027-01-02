import React, { lazy, Suspense } from 'react';
import type { BotConfig, QueuedSubmission, ThreadAttachment } from '../../../types';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';
import { COLLAPSE_EXIT_MS, usePresence } from '../../../lib/usePresence';
import { SmoothCollapse } from '../../../ui/SmoothCollapse';

/*
 * 排队行是「有排队消息才出现」的，所以同样搬出首屏。它比弹窗敏感：用户刚敲完回车就要看到自己的
 * 消息进了队列，所以 fallback 必须是**同高同形的占位行**（见 `QueuedRowSkeleton`），不能拿一块白代。
 */
const QueuedMessageRow = lazy(() =>
  import('../QueuedMessageRow').then((m) => ({ default: m.QueuedMessageRow })),
);

/**
 * 排队行 chunk 没到时占位：与 `QueuedMessageRow` 根节点同形（`py-1.5` + 一行文字 +「排队中」胶囊），
 * **必须带上截断原文**——弱网下 chunk 久不到时用户仍能看见自己刚发出的内容，避免空白灰条诱发重发。
 */
export const QueuedRowSkeleton: React.FC<{ text?: string }> = ({ text }) => {
  const { t } = useI18n();
  return (
  <div
    className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 py-1.5 shadow-xs flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs sm:flex-nowrap animate-pulse"
    aria-hidden="true"
  >
    <div className="flex-1 min-w-0 px-1 py-0.5 text-xs text-[var(--text-primary)] leading-relaxed truncate">
      {text?.trim() ? text : '\u00a0'}
    </div>
    <div className="flex w-full items-center justify-end ml-auto sm:w-auto sm:shrink-0">
      <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[var(--bg-elevated)] text-[var(--text-muted)] rounded-full text-[11px] whitespace-nowrap shrink-0">
        {t('chat.queue.queuedTag')}
      </span>
    </div>
  </div>
);
};

export interface QueuedMessagesPanelProps {
  queue: QueuedSubmission[];
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  allBots: BotConfig[];
  onSteerQueue?: (submissionId: string) => Promise<void>;
  onInterruptQueue?: (submissionId: string) => Promise<void>;
  onCancelQueue?: (submissionId: string) => Promise<void>;
  onStartEditQueue?: (submissionId: string) => Promise<void>;
  editQueueDisabled?: boolean;
  onEditQueue?: (
    submissionId: string,
    text: string,
    options?: { keepImageUrls?: string[]; removeImageUrls?: string[]; removeImageNames?: string[] }
  ) => Promise<void>;
  onOpenLightbox?: (images: ThreadAttachment[], index: number) => void;
  onPreviewFullText?: (item: QueuedSubmission) => void;
  allowBotQueueActions?: boolean;
}

/** 输入框上方的排队消息区域（超过 2 条时折叠，懒加载 `QueuedMessageRow`）。 */
export const QueuedMessagesPanel: React.FC<QueuedMessagesPanelProps> = ({
  queue,
  expanded,
  onExpandedChange,
  allBots,
  onSteerQueue,
  onInterruptQueue,
  onCancelQueue,
  onStartEditQueue,
  editQueueDisabled = false,
  onEditQueue,
  onOpenLightbox,
  onPreviewFullText,
  allowBotQueueActions = false,
}) => {
  const { t } = useI18n();
  // 收起后 SmoothCollapse 仍会保留折叠区消息 COLLAPSE_EXIT_MS 做退场（网格 1fr → 0fr），
  // 这段窗口里要继续锁住高度上限与滚动：否则整列会按自然全高渲染，收起首帧反而把聊天区撑高（#1296）。
  const collapsePresence = usePresence(expanded, COLLAPSE_EXIT_MS);
  if (!queue || queue.length === 0) return null;
  const hasMultiQueue = queue.length > 2;
  const holdHeightCap = expanded || collapsePresence.present;
  const overflowQueue = hasMultiQueue ? queue.slice(0, -2) : [];
  const alwaysVisibleQueue = hasMultiQueue ? queue.slice(-2) : queue;
  const hiddenCount = queue.length - 2;

  const queueRowProps = {
    allBots,
    onSteerQueue,
    onInterruptQueue,
    onCancelQueue,
    onStartEdit: onStartEditQueue,
    editDisabled: editQueueDisabled,
    onSaveEdit: onEditQueue,
    onOpenLightbox,
    onPreviewFullText,
    allowBotQueueActions,
  };

  return (
    <div className="mb-2 space-y-1.5">
      {hasMultiQueue && expanded && (
        <div className="flex items-center justify-between px-1 text-[11px] text-[var(--text-secondary)] font-medium select-none animate-banner-in">
          <span className="flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
            <span>{t('chat.queue.panelHeader', { count: queue.length })}</span>
          </span>
          <button
            type="button"
            onClick={() => onExpandedChange(false)}
            className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-2 py-0.5 rounded-[var(--radius-xs)] transition-colors cursor-pointer shrink-0 whitespace-nowrap"
          >
            <span>{t('chat.queue.collapse')}</span>
            <ChevronUp className="w-3 h-3 shrink-0" />
          </button>
        </div>
      )}

      {hasMultiQueue && !expanded && (
        <button
          type="button"
          onClick={() => onExpandedChange(true)}
          className="w-full py-1.5 px-3 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-active)] text-[var(--text-secondary)] border border-[var(--border-subtle)] text-[11px] font-medium flex items-center justify-between transition-colors cursor-pointer shadow-xs select-none"
        >
          <span className="flex items-center gap-1.5 whitespace-nowrap shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse shrink-0" />
            <span>{t('chat.queue.collapsedMore', { count: hiddenCount })}</span>
          </span>
          <span className="inline-flex items-center gap-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] whitespace-nowrap shrink-0">
            <span>{t('chat.queue.clickExpand')}</span>
            <ChevronDown className="w-3 h-3 shrink-0" />
          </span>
        </button>
      )}

      <div
        data-queue-list=""
        className={`space-y-1.5 overscroll-contain ${
          holdHeightCap ? 'max-h-36 sm:max-h-48 overflow-y-auto pr-0.5' : ''
        }`}
      >
        {hasMultiQueue && (
          <SmoothCollapse open={expanded}>
            <div className="space-y-1.5">
              <Suspense
                fallback={overflowQueue.map((item) => (
                  <QueuedRowSkeleton key={item.id} text={item.text} />
                ))}
              >
                {overflowQueue.map((item) => (
                  <QueuedMessageRow key={item.id} item={item} {...queueRowProps} />
                ))}
              </Suspense>
            </div>
          </SmoothCollapse>
        )}
        <Suspense
          fallback={alwaysVisibleQueue.map((item) => (
            <QueuedRowSkeleton key={item.id} text={item.text} />
          ))}
        >
          {alwaysVisibleQueue.map((item) => (
            <QueuedMessageRow key={item.id} item={item} {...queueRowProps} />
          ))}
        </Suspense>
      </div>
    </div>
  );
};
