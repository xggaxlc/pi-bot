import React, { useMemo } from 'react';
import { FileText, Image as ImageIcon, Loader2, RotateCcw, X } from 'lucide-react';
import { Hint } from '../../components/Tooltip';
import type { LightboxImage } from '../dialogs/ImageLightbox';
import { MAX_IMAGE_EDGE } from '../../lib/attachments';
import { type PendingAttachment } from '../../lib/attachmentQueue';
import { useI18n } from '../../lib/i18n';

export interface PendingAttachmentListProps {
  items: readonly PendingAttachment[];
  /** `<img>` 加载失败过的条目（缩略图换成图标，别留裂图）。 */
  brokenPreviews: Record<string, true>;
  onPreviewBroken: (id: string) => void;
  onRemove: (id: string) => void;
  onRetryUpload: (id: string) => void;
  onOpenLightbox?: (images: LightboxImage[], index: number) => void;
}

/** 待发列表点开大图时附带真实待传文件对象（处理中阶段预览本身已是原图），由 Lightbox 按需建链并回收。 */
export function buildPendingLightboxImages(items: readonly PendingAttachment[]): LightboxImage[] {
  return items
    .filter((item) => Boolean(item.previewUrl))
    .map((item) => ({
      name: item.file.name,
      url: item.previewUrl!,
      ...(item.preparing || item.existingAttachment ? {} : { fullBlob: item.file }),
    }));
}

/**
 * 待发附件那一排小卡片。
 *
 * 单独成组件（而不是塞在 `ChatInputBar` 的 `useMemo` 里）有两个好处：
 * 1. 「处理中」这种**纯展示**状态能直接 SSR 渲染出来断言（`renderToStaticMarkup` 不跑 effect、
 *    点不了按钮，塞在输入框内部状态里就测不到）；
 * 2. 输入框那边只管桶与上传，卡片的长相只有这一处。
 *
 * 处理中的视觉：缩略图/图标上盖一层半透明遮罩 + 转圈，文件名旁再挂一个「处理中」角标。
 * 小图或者准备得很快时也不至于「什么都没发生」——遮罩出现得比压缩完成早得多。
 */
export const PendingAttachmentList: React.FC<PendingAttachmentListProps> = React.memo(({
  items,
  brokenPreviews,
  onPreviewBroken,
  onRemove,
  onRetryUpload,
  onOpenLightbox,
}) => {
  const { t } = useI18n();
  const previewable = useMemo(
    () => items.filter((item) => item.kind === 'image' && item.previewUrl && !brokenPreviews[item.id]),
    [items, brokenPreviews],
  );

  return (
    <ul className="flex flex-wrap gap-1.5 px-1 pb-2">
      {items.map((item) => {
        const hasPreview = Boolean(item.previewUrl && !brokenPreviews[item.id]);
        const imageIndex = item.kind === 'image' && hasPreview
          ? previewable.findIndex((f) => f.id === item.id)
          : -1;
        const preparing = item.preparing === true;

        return (
          <li
            key={item.id}
            className="flex items-center gap-1.5 max-w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] pl-1 pr-1.5 py-1"
          >
            <span className="relative inline-flex flex-shrink-0" data-preparing={preparing ? 'true' : undefined}>
              {hasPreview ? (
                <Hint label={t('chat.attach.zoomTitle')}>
                  <button
                    type="button"
                    onClick={() => {
                      if (imageIndex >= 0 && onOpenLightbox) {
                        onOpenLightbox(buildPendingLightboxImages(previewable), imageIndex);
                      }
                    }}
                    className="cursor-zoom-in block flex-shrink-0"
                    aria-label={t('chat.attach.viewImageAria', { name: item.file.name })}
                  >
                    <img
                      src={item.previewUrl}
                      alt=""
                      onError={() => onPreviewBroken(item.id)}
                      className="w-8 h-8 rounded-[var(--radius-sm)] object-cover hover:opacity-90 transition-opacity"
                    />
                  </button>
                </Hint>
              ) : (
                <span className="w-8 h-8 rounded-[var(--radius-sm)] bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center">
                  {item.kind === 'image' ? <ImageIcon className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />}
                </span>
              )}
              {preparing && (
                <span
                  className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[var(--radius-sm)] bg-black/40"
                  aria-hidden="true"
                >
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-white" />
                </span>
              )}
            </span>
            <span className="truncate max-w-[160px] text-[11px] text-[var(--text-primary)]">{item.file.name}</span>
            {preparing && (
              <span
                className="shrink-0 rounded-full bg-[var(--bg-hover)] px-1.5 text-[10px] leading-4 text-[var(--text-muted)]"
                role="status"
              >
                {t('chat.attach.preparing')}
              </span>
            )}
            {!preparing && item.shrunk && (
              <Hint label={t('chat.attach.shrunkTooltip', { edge: MAX_IMAGE_EDGE })}>
                <span className="shrink-0 rounded-full bg-[var(--accent-brand-soft)] px-1.5 text-[10px] leading-4 font-medium text-[var(--accent-brand-fill,var(--accent-brand))]">
                  {t('chat.attach.shrunkBadge')}
                </span>
              </Hint>
            )}
            {!preparing && item.uploadStatus === 'uploading' && (
              <span className="shrink-0 rounded-full bg-[var(--bg-hover)] px-1.5 text-[10px] leading-4 tabular-nums text-[var(--text-muted)]">
                {item.progress}%
              </span>
            )}
            {!preparing && item.uploadStatus === 'error' && (
              <>
                <Hint label={item.uploadError || t('chat.attach.uploadFailed')}>
                  <span className="shrink-0 rounded-full bg-rose-500/12 px-1.5 text-[10px] leading-4 text-rose-600 dark:text-rose-400">
                    {t('chat.attach.failedBadge')}
                  </span>
                </Hint>
                <Hint label={t('chat.attach.retryUpload')}>
                  <button
                    type="button"
                    onClick={() => onRetryUpload(item.id)}
                    className="w-5 h-5 rounded-full flex items-center justify-center text-rose-600 dark:text-rose-400 hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                    aria-label={t('chat.attach.retryUploadAria', { name: item.file.name })}
                  >
                    <RotateCcw className="w-3 h-3" />
                  </button>
                </Hint>
              </>
            )}
            <button
              type="button"
              onClick={() => onRemove(item.id)}
              className="w-5 h-5 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              aria-label={t('chat.attach.removeAria', { name: item.file.name })}
            >
              <X className="w-3 h-3" />
            </button>
          </li>
        );
      })}
    </ul>
  );
});
