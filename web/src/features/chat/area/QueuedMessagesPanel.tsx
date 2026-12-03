import React, { lazy, Suspense } from 'react';
import type { BotConfig, QueuedSubmission, ThreadAttachment } from '../../../types';
import { ChevronDown, ChevronUp } from 'lucide-react';

/*
 * 排队行是「有排队消息才出现」的，所以同样搬出首屏。它比弹窗敏感：用户刚敲完回车就要看到自己的
 * 消息进了队列，所以 fallback 必须是**同高同形的占位行**（见 `QueuedRowSkeleton`），不能拿一块白代。
 */
const QueuedMessageRow = lazy(() =>
  import('../QueuedMessageRow').then((m) => ({ default: m.QueuedMessageRow })),
);

/** 排队行 chunk 没到时占位：与 `QueuedMessageRow` 的根节点同高（`py-1.5` + 一行文字），不跳版。 */
const QueuedRowSkeleton: React.FC = () => (
  <div
    className="h-8 animate-pulse rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]"
    aria-hidden="true"
  />
);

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
  if (!queue || queue.length === 0) return null;
  const hasMultiQueue = queue.length > 2;
  const displayedQueue = hasMultiQueue && !expanded ? queue.slice(-2) : queue;
  const hiddenCount = queue.length - 2;

  return (
    <div className="mb-2 space-y-1.5">
      {hasMultiQueue && expanded && (
        <div className="flex items-center justify-between px-1 text-[11px] text-[var(--text-secondary)] font-medium select-none">
          <span className="flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
            <span>待处理队列（共 {queue.length} 条）</span>
          </span>
          <button
            type="button"
            onClick={() => onExpandedChange(false)}
            className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-2 py-0.5 rounded-[var(--radius-xs)] transition-colors cursor-pointer shrink-0 whitespace-nowrap"
          >
            <span>收起</span>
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
            <span>↑ 还有 {hiddenCount} 条排队中</span>
          </span>
          <span className="inline-flex items-center gap-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] whitespace-nowrap shrink-0">
            <span>点击展开</span>
            <ChevronDown className="w-3 h-3 shrink-0" />
          </span>
        </button>
      )}

      <div
        className={`space-y-1.5 overscroll-contain ${
          expanded ? 'max-h-36 sm:max-h-48 overflow-y-auto pr-0.5' : ''
        }`}
      >
        <Suspense
          fallback={displayedQueue.map((item) => (
            <QueuedRowSkeleton key={item.id} />
          ))}
        >
          {displayedQueue.map((item) => (
            <QueuedMessageRow
              key={item.id}
              item={item}
              allBots={allBots}
              onSteerQueue={onSteerQueue}
              onInterruptQueue={onInterruptQueue}
              onCancelQueue={onCancelQueue}
              onStartEdit={onStartEditQueue}
              editDisabled={editQueueDisabled}
              onSaveEdit={onEditQueue}
              onOpenLightbox={onOpenLightbox}
              onPreviewFullText={onPreviewFullText}
              allowBotQueueActions={allowBotQueueActions}
            />
          ))}
        </Suspense>
      </div>
    </div>
  );
};
