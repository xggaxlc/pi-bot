import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronLeft, ChevronRight, Download, ExternalLink, X } from 'lucide-react';
import { Hint } from '../../components/Tooltip';
import { attachmentDownloadHref, isDirectDownloadable } from '../../lib/attachments';
import { usePresence, usePresenceValue } from '../../lib/usePresence';
import { cn } from '../../lib/utils';
import { useI18n } from '../../lib/i18n';

export interface LightboxImage {
  url: string;
  name?: string;
  /**
   * 可选的高清文件对象（如待发附件区的已处理图片）：缩略图仍用小图 URL 省内存，
   * 仅在弹窗展示该张图时按需生成 Object URL，切换或关闭后立即回收。
   */
  fullBlob?: Blob;
}

interface ImageLightboxProps {
  images: LightboxImage[];
  /** `null` 关闭；否则是 `images` 里的下标。 */
  index: number | null;
  onIndexChange: (index: number | null) => void;
}

/**
 * 图片大图查看：Radix Dialog 负责 Esc、焦点陷阱与 portal，左右翻页自己实现（不引第三方库）。
 * 遮罩整屏当内容区，点空白处关闭；点图片/按钮不会冒泡成关闭。
 */
export const ImageLightbox: React.FC<ImageLightboxProps> = ({ images, index, onIndexChange }) => {
  const { t } = useI18n();
  const open = index !== null && images.length > 0;
  const { present, visible } = usePresence(open, 150);
  const currentTarget = index !== null && images[index] ? { image: images[index], index } : null;
  const currentPresence = usePresenceValue(currentTarget, 150);
  const current = open ? currentTarget?.image : currentPresence.value?.image;
  const displayIndex = open ? index : (currentPresence.value?.index ?? null);
  const multiple = images.length > 1;
  const activeBlob = present && current?.fullBlob instanceof Blob ? current.fullBlob : null;
  const [fullPreview, setFullPreview] = useState<{ blob: Blob; url: string } | null>(null);

  useEffect(() => {
    if (!activeBlob || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      setFullPreview(null);
      return;
    }
    let created: string | null = null;
    try {
      created = URL.createObjectURL(activeBlob);
      setFullPreview({ blob: activeBlob, url: created });
    } catch {
      setFullPreview(null);
    }
    return () => {
      if (created && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(created);
      }
    };
  }, [activeBlob]);

  if (!present) return null;

  const displayUrl = current
    ? (fullPreview && fullPreview.blob === activeBlob ? fullPreview.url : current.url)
    : '';

  const move = (step: number) => {
    if (index === null || !multiple) return;
    onIndexChange((index + step + images.length) % images.length);
  };

  return (
    <Dialog.Root open={visible} onOpenChange={(next) => onIndexChange(next ? index : null)}>
      <Dialog.Portal forceMount>
        <Dialog.Content
          forceMount
          aria-describedby={undefined}
          className="fixed inset-0 z-[100] bg-black/90 backdrop-blur-sm flex items-center justify-center outline-none data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
          onClick={(event) => {
            if (event.target === event.currentTarget) onIndexChange(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') {
              event.preventDefault();
              move(-1);
            } else if (event.key === 'ArrowRight') {
              event.preventDefault();
              move(1);
            }
          }}
        >
          <Dialog.Title className="sr-only">{current?.name || t('dialogs.lightbox.aria')}</Dialog.Title>

          {/* 右上角：原图 / 下载 / 关闭 */}
          <div className="absolute top-3 right-3 flex items-center gap-1.5 z-10 pt-safe pr-safe">
            {current && (
              <Hint label={t('dialogs.lightbox.openNewTab')}>
                <a
                  href={attachmentDownloadHref(displayUrl, current.name)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 h-8 rounded-full border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md hover:bg-black/85 transition-colors text-[11px] font-medium"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{t('dialogs.lightbox.original')}</span>
                </a>
              </Hint>
            )}
            {/* 跨域图片的 `download` 会被浏览器忽略并改成当前页导航，只保留「原图」新标签入口。 */}
            {current && isDirectDownloadable(displayUrl) && (
              <Hint label={t('dialogs.lightbox.downloadAria')}>
                <a
                  href={attachmentDownloadHref(displayUrl, current.name)}
                  download={current.name || ''}
                  aria-label={t('dialogs.lightbox.downloadAria')}
                  className="w-8 h-8 rounded-full flex items-center justify-center border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md hover:bg-black/85 transition-colors cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                </a>
              </Hint>
            )}
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label={t('common.close')}
                className="w-8 h-8 rounded-full flex items-center justify-center border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md hover:bg-black/85 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {multiple && (
            <button
              type="button"
              aria-label={t('dialogs.lightbox.prev')}
              onClick={() => move(-1)}
              className="absolute left-2 sm:left-4 z-10 w-10 h-10 rounded-full flex items-center justify-center border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md hover:bg-black/85 transition-colors cursor-pointer"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}

          {current && (
            <img
              key={current.url}
              src={displayUrl}
              alt={current.name ?? ''}
              className={cn(
                'object-contain max-h-[88vh] max-w-[92vw] rounded-[var(--radius-md)] select-none',
                visible ? 'animate-dialog-in' : 'animate-dialog-out',
              )}
            />
          )}

          {multiple && (
            <button
              type="button"
              aria-label={t('dialogs.lightbox.next')}
              onClick={() => move(1)}
              className="absolute right-2 sm:right-4 z-10 w-10 h-10 rounded-full flex items-center justify-center border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md hover:bg-black/85 transition-colors cursor-pointer"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          )}

          {multiple && (
            <div className="absolute bottom-4 left-1/2 -translate-x-1/2 px-3 h-7 inline-flex items-center rounded-full border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md text-[11px] tabular-nums select-none pb-safe">
              {(displayIndex ?? 0) + 1} / {images.length}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
