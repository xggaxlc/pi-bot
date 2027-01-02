import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { DIALOG_EXIT_MS, usePresence } from '../lib/usePresence';
import { useSheetSwipeDismiss } from '../lib/useSheetSwipeDismiss';
import { cn } from '../lib/utils';

export interface DialogShellProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: React.ReactNode;
  description?: React.ReactNode;
  subheader?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  maxWidthClassName?: string;
  contentClassName?: string;
  headerClassName?: string;
  bodyClassName?: string;
  footerClassName?: string;
  hideCloseButton?: boolean;
  ariaLabel?: string;
  /** Explicitly opt into mobile bottom-sheet presentation (auto-inferred when `contentClassName` includes `max-sm:animate-sheet-bottom`). */
  mobileSheet?: boolean;
  /** Allow pull-down swipe-to-dismiss on mobile sheets. Disable for approval/prompt dialogs. Defaults to true. */
  swipeDismiss?: boolean;
}

export const DialogShell: React.FC<DialogShellProps> = ({
  open,
  onOpenChange,
  title,
  description,
  subheader,
  children,
  footer,
  maxWidthClassName = 'max-w-lg',
  contentClassName,
  headerClassName,
  bodyClassName,
  footerClassName,
  hideCloseButton = false,
  ariaLabel,
  mobileSheet,
  swipeDismiss = true,
}) => {
  const { t } = useI18n();
  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);
  const hasMobileSheet = mobileSheet ?? Boolean(contentClassName?.includes('max-sm:animate-sheet-bottom'));
  const canSwipeDismiss = hasMobileSheet && swipeDismiss;
  const swipe = useSheetSwipeDismiss({
    enabled: canSwipeDismiss && visible,
    onDismiss: () => onOpenChange(false),
  });

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          ref={swipe.overlayRef}
          forceMount
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          ref={swipe.sheetRef}
          forceMount
          aria-label={title === undefined ? ariaLabel : undefined}
          data-mobile-sheet={hasMobileSheet ? 'true' : undefined}
          onTouchStart={canSwipeDismiss ? swipe.handleTouchStart : undefined}
          onTouchEnd={canSwipeDismiss ? swipe.handleTouchEnd : undefined}
          onTouchCancel={canSwipeDismiss ? swipe.handleTouchCancel : undefined}
          {...(description === undefined ? { 'aria-describedby': undefined } : {})}
          className={cn(
            'fixed left-1/2 top-1/2 z-50 w-[min(92vw,34rem)] -translate-x-1/2 -translate-y-1/2',
            'flex max-h-[88dvh] flex-col rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[var(--shadow-lg)] outline-none',
            'data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none',
            hasMobileSheet &&
              'max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-t-[var(--radius-xl)] max-sm:rounded-b-none max-sm:border-b-0 max-sm:data-[state=open]:animate-sheet-bottom max-sm:data-[state=closed]:animate-sheet-bottom-out',
            // 移动端底部 sheet 没有 footer 时，由内容区自己让出底部安全区（有 footer 时由 footer 的安全区类处理）。
            hasMobileSheet &&
              footer === undefined &&
              'max-sm:pb-[env(safe-area-inset-bottom,0px)]',
            maxWidthClassName,
            contentClassName,
          )}
        >
          {hasMobileSheet && (
            <div
              data-sheet-handle=""
              aria-hidden="true"
              className="sm:hidden flex justify-center pt-2 pb-1 flex-shrink-0 touch-none"
            >
              <span className="h-1 w-9 rounded-full bg-[var(--border-strong)]" />
            </div>
          )}
          {(title !== undefined || !hideCloseButton) && (
            <div
              data-sheet-handle={hasMobileSheet ? '' : undefined}
              className={cn(
                'flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4 flex-shrink-0',
                hasMobileSheet && 'max-sm:pt-2.5',
                headerClassName,
              )}
            >
              <div className="min-w-0 flex-1">
                {title !== undefined && (
                  <Dialog.Title className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                    {title}
                  </Dialog.Title>
                )}
                {description !== undefined && (
                  <Dialog.Description className="mt-1 text-xs text-[var(--text-secondary)] leading-relaxed">
                    {description}
                  </Dialog.Description>
                )}
              </div>
              {!hideCloseButton && (
                <Dialog.Close asChild>
                  <button
                    type="button"
                    aria-label={t('ui.dialog.close')}
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </Dialog.Close>
              )}
            </div>
          )}
          {subheader && <div className="flex-shrink-0">{subheader}</div>}
          <div className={cn('flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 py-4', bodyClassName)}>
            {children}
          </div>
          {footer !== undefined && (
            <div
              className={cn(
                'flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3 rounded-b-[var(--radius-xl)] flex-shrink-0',
                hasMobileSheet && 'max-sm:rounded-b-none max-sm:pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))]',
                footerClassName && /(?:^|\s)bg-/.test(footerClassName) ? undefined : 'bg-[var(--bg-surface)]',
                footerClassName,
              )}
            >
              {footer}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
