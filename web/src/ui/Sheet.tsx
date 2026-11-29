import React from 'react';
import { cn } from '../lib/utils';

export type SheetSide = 'left' | 'right' | 'bottom';

export interface SheetProps {
  open: boolean;
  onClose?: () => void;
  side?: SheetSide;
  ariaLabel?: string;
  className?: string;
  overlayClassName?: string;
  /** 覆盖默认宽度（left 300 / right 340）。单独一处宽度 class，避免与默认值无 twMerge 时冲突。 */
  widthClassName?: string;
  /** 桌面另有静态栏时，整层（含遮罩）在 md 及以上隐藏。 */
  hiddenOnDesktop?: boolean;
  children: React.ReactNode;
}

const SIDE_CLASSES: Record<SheetSide, string> = {
  left: 'inset-y-0 left-0 h-full max-w-[85vw] border-r animate-sheet-left pl-safe',
  right: 'inset-y-0 right-0 h-full max-w-[85vw] border-l animate-sheet-right pr-safe',
  bottom: 'inset-x-0 bottom-0 max-h-[85dvh] w-full rounded-t-[var(--radius-xl)] border-t animate-sheet-bottom pb-safe',
};

const DEFAULT_WIDTH: Record<SheetSide, string> = {
  left: 'w-[300px]',
  right: 'w-[340px]',
  bottom: 'w-full',
};

/**
 * Lightweight, SSR-safe drawer/sheet shell without heavy dependencies.
 */
export const Sheet: React.FC<SheetProps> = ({
  open,
  onClose,
  side = 'right',
  ariaLabel,
  className,
  overlayClassName,
  widthClassName,
  hiddenOnDesktop = false,
  children,
}) => {
  if (!open) return null;

  return (
    <div className={cn('fixed inset-0 z-50', hiddenOnDesktop && 'md:hidden')}>
      <div
        className={cn('fixed inset-0 bg-black/40 backdrop-blur-xs animate-in fade-in', overlayClassName)}
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        className={cn(
          'fixed z-50 flex flex-col bg-[var(--bg-surface)] text-[var(--text-primary)] border-[var(--border-subtle)] shadow-lg',
          SIDE_CLASSES[side],
          widthClassName ?? DEFAULT_WIDTH[side],
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
};
