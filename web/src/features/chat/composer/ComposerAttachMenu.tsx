import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Camera, FileText, Image as ImageIcon, Plus } from 'lucide-react';
import { Hint } from '../../../components/Tooltip';
import { IMAGE_ACCEPT } from '../../../lib/attachments';
import { useI18n } from '../../../lib/i18n';
import { POPOVER_EXIT_MS, usePresence } from '../../../lib/usePresence';
import { cn } from '../../../lib/utils';
import { pickFilesViaSystemOrInput, type OpenFilePickerHost } from './attachPicker';
import { shouldUseMobileAttachMenu } from './inputPolicy';

export interface ComposerAttachMenuProps {
  onFiles: (files: File[]) => void;
  /** 系统文件选择器读取文件失败（部分或全部）时回调给上层展示提示。 */
  onPickError?: (message: string) => void;
  /** Controlled open state for tests; uncontrolled when omitted. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Active conversation/draft key; changing it invalidates in-flight picker callbacks and releases `pickingRef`. */
  draftKey?: string;
  /** Override mobile menu detection for tests; defaults to `shouldUseMobileAttachMenu()`. */
  forceMobileMenu?: boolean;
}

const MENU_ROW =
  'w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--radius-sm)] text-[13px] cursor-pointer text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] active:bg-[var(--bg-active)] transition-colors duration-75';

/**
 * 输入区 `+` 附件入口：
 * - 桌面端保持单击直开系统文件对话框；
 * - 移动端 / 粗指针设备展开轻量浮层（选择文件 / 选择图片 / 拍照），
 *   避开 Android 14–16 Chrome / PWA 将通用 `<input type="file">` 映射成 `拍照 / 录像 / 照片和视频` 的 chooser。
 *
 * 采用非 Portal 的 `role="group"` 浮层（同 `ChatHeaderMoreMenu`），同时兼容静态 SSR 渲染测试与同步手势唤起。
 * 三个隐藏 `<input type="file">` 始终挂载在根容器内，绝不能放进 `{present && ...}`，否则收起菜单会销毁节点、丢失 `onChange`。
 */
export const ComposerAttachMenu: React.FC<ComposerAttachMenuProps> = ({
  onFiles,
  onPickError,
  open: controlledOpen,
  onOpenChange,
  draftKey,
  forceMobileMenu,
}) => {
  const { t } = useI18n();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const { present, visible } = usePresence(open, POPOVER_EXIT_MS);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const pickingRef = useRef(false);
  const pickGenRef = useRef(0);
  const prevDraftKeyRef = useRef(draftKey);

  // Switch bot/draft: invalidate any in-flight showOpenFilePicker promise and unlock picking immediately.
  useLayoutEffect(() => {
    if (prevDraftKeyRef.current === draftKey) return;
    prevDraftKeyRef.current = draftKey;
    pickGenRef.current += 1;
    pickingRef.current = false;
  }, [draftKey]);

  useEffect(
    () => () => {
      pickGenRef.current += 1;
      pickingRef.current = false;
    },
    [],
  );

  const useMobileMenu = forceMobileMenu ?? shouldUseMobileAttachMenu();

  const setOpen = useCallback(
    (next: boolean) => {
      setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  useEffect(() => {
    if (!open) return;
    // capture 阶段先于外部按钮自己的 onClick：点面板外顺手收起，不会再被弹回来。
    const handlePointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, setOpen]);

  const handleBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!open) return;
    const next = event.relatedTarget;
    if (!(next instanceof Node)) return;
    if (rootRef.current?.contains(next)) return;
    setOpen(false);
  };

  const handleInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? []);
    // 先快照再立刻清空 value，避免 onFiles 同步抛错时残留旧值导致下次选同一文件不触发 change。
    event.target.value = '';
    if (selected.length > 0) {
      onFiles(selected);
    }
  };

  const handleTriggerClick = () => {
    if (!useMobileMenu) {
      fileInputRef.current?.click();
      return;
    }
    setOpen(!open);
  };

  const formatPartialReadError = (count: number) =>
    count === 1
      ? t('chat.composer.attachReadPartialOne')
      : t('chat.composer.attachReadPartial', { count });

  const handlePickFile = () => {
    if (pickingRef.current) return;
    pickingRef.current = true;
    const pickGen = pickGenRef.current;
    const isStale = () => pickGenRef.current !== pickGen;
    const capturedOnFiles = onFiles;
    const capturedOnPickError = onPickError;
    // 先同步唤起系统选择器或 fallback input.click() 以保住瞬时用户手势，再收起浮层。
    void pickFilesViaSystemOrInput({
      host: typeof window !== 'undefined' ? (window as unknown as OpenFilePickerHost) : null,
      fallbackClick: () => {
        if (isStale()) return;
        fileInputRef.current?.click();
      },
      onFiles: (files) => {
        if (isStale()) return;
        capturedOnFiles(files);
      },
    })
      .then(({ result, failedCount, deliveryError }) => {
        if (isStale()) return;
        if (deliveryError !== undefined) {
          const deliverMsg = t('chat.composer.attachDeliverFailed');
          capturedOnPickError?.(
            failedCount > 0 ? `${formatPartialReadError(failedCount)} ${deliverMsg}` : deliverMsg,
          );
          return;
        }
        if (failedCount <= 0) return;
        capturedOnPickError?.(
          result === 'empty'
            ? t('chat.composer.attachReadAllFailed')
            : formatPartialReadError(failedCount),
        );
      })
      .catch(() => {
        if (isStale()) return;
        capturedOnPickError?.(t('chat.composer.attachReadAllFailed'));
      })
      .finally(() => {
        if (pickGenRef.current === pickGen) pickingRef.current = false;
      });
    setOpen(false);
  };

  const handlePickImage = () => {
    imageInputRef.current?.click();
    setOpen(false);
  };

  const handlePickCamera = () => {
    cameraInputRef.current?.click();
    setOpen(false);
  };

  return (
    <div ref={rootRef} onBlur={handleBlur} className="relative flex-shrink-0" data-composer-attach-root="">
      {/* 刻意不设置 accept：规避部分国产安卓 WebView 在设置 accept 通配符时只显示媒体的 bug，并放行无扩展名/代码文件。 */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        data-composer-file-input="file"
        onChange={handleInputChange}
      />
      <input
        ref={imageInputRef}
        type="file"
        multiple
        accept={IMAGE_ACCEPT}
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        data-composer-file-input="image"
        onChange={handleInputChange}
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept={IMAGE_ACCEPT}
        capture="environment"
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        data-composer-file-input="camera"
        onChange={handleInputChange}
      />

      <Hint label={t('chat.composer.attachHint')}>
        <button
          ref={triggerRef}
          type="button"
          onClick={handleTriggerClick}
          aria-label={t('chat.composer.attachHint')}
          aria-expanded={useMobileMenu || open ? open : undefined}
          data-composer-attach-trigger=""
          className={cn(
            'w-7 h-7 rounded-full flex items-center justify-center transition-colors flex-shrink-0 cursor-pointer',
            open
              ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
          )}
        >
          <Plus className={cn('w-4 h-4 transition-transform duration-150', open && 'rotate-45')} />
        </button>
      </Hint>

      {present && (
        <div
          role="group"
          aria-label={t('chat.composer.attachMenuAria')}
          data-composer-attach-panel=""
          data-side="top"
          aria-hidden={!visible || undefined}
          className={cn(
            'absolute left-0 bottom-[calc(100%+8px)] z-40 w-44 max-w-[calc(100vw-2rem)] p-1.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-lg text-[13px] select-none',
            visible ? 'animate-popover-in' : 'animate-popover-out pointer-events-none',
          )}
        >
          <button
            type="button"
            data-composer-attach-item="file"
            onClick={handlePickFile}
            className={MENU_ROW}
          >
            <FileText aria-hidden="true" className="w-4 h-4 shrink-0 text-[var(--text-muted)]" />
            <span>{t('chat.composer.attachFile')}</span>
          </button>
          <button
            type="button"
            data-composer-attach-item="image"
            onClick={handlePickImage}
            className={MENU_ROW}
          >
            <ImageIcon aria-hidden="true" className="w-4 h-4 shrink-0 text-[var(--text-muted)]" />
            <span>{t('chat.composer.attachImage')}</span>
          </button>
          <button
            type="button"
            data-composer-attach-item="camera"
            onClick={handlePickCamera}
            className={MENU_ROW}
          >
            <Camera aria-hidden="true" className="w-4 h-4 shrink-0 text-[var(--text-muted)]" />
            <span>{t('chat.composer.attachCamera')}</span>
          </button>
        </div>
      )}
    </div>
  );
};
