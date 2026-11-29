import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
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
  /** 窄屏改为底栏 sheet，删除各调用方复制的 MOBILE_SHEET_CLASS。 */
  variant?: 'dialog' | 'sheet';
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
  variant = 'dialog',
}) => (
  <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs animate-in fade-in" />
      <Dialog.Content
        className={cn(
          'fixed left-1/2 top-1/2 z-50 w-[min(92vw,34rem)] -translate-x-1/2 -translate-y-1/2',
          'flex max-h-[88dvh] flex-col rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-lg outline-none animate-dialog-in',
          maxWidthClassName,
          variant === 'sheet' &&
            'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom',
          contentClassName,
        )}
      >
        {(title !== undefined || !hideCloseButton) && (
          <div
            className={cn(
              'flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4 flex-shrink-0',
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
                  aria-label="关闭弹窗"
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
              'flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3 rounded-b-[var(--radius-xl)] flex-shrink-0',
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
