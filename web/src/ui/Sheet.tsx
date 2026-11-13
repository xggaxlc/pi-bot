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
  children: React.ReactNode;
}

const SIDE_CLASSES: Record<SheetSide, string> = {
  left: 'inset-y-0 left-0 h-full w-[300px] max-w-[85vw] border-r animate-sheet-left pl-safe',
  right: 'inset-y-0 right-0 h-full w-[340px] max-w-[85vw] border-l animate-sheet-right pr-safe',
  bottom: 'inset-x-0 bottom-0 max-h-[85dvh] w-full rounded-t-[var(--radius-xl)] border-t animate-sheet-bottom pb-safe',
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
  children,
}) => {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50">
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
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
};
