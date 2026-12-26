import React from 'react';
import { usePresence } from '../lib/usePresence';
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

const SIDE_BASE_CLASSES: Record<SheetSide, string> = {
  left: 'inset-y-0 left-0 h-full w-[300px] max-w-[85vw] border-r pl-safe',
  right: 'inset-y-0 right-0 h-full w-[340px] max-w-[85vw] border-l pr-safe',
  bottom: 'inset-x-0 bottom-0 max-h-[85dvh] w-full rounded-t-[var(--radius-xl)] border-t pb-safe',
};

const SIDE_MOTION_CLASSES: Record<SheetSide, { enter: string; exit: string }> = {
  left: { enter: 'animate-sheet-left', exit: 'animate-sheet-left-out pointer-events-none' },
  right: { enter: 'animate-sheet-right', exit: 'animate-sheet-right-out pointer-events-none' },
  bottom: { enter: 'animate-sheet-bottom', exit: 'animate-sheet-bottom-out pointer-events-none' },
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
  const { present, visible } = usePresence(open, 170);
  if (!present) return null;

  return (
    <div className={cn('fixed inset-0 z-50', !visible && 'pointer-events-none')}>
      <div
        className={cn(
          'fixed inset-0 bg-black/40 backdrop-blur-sm',
          visible ? 'animate-in fade-in' : 'animate-out fade-out pointer-events-none',
          overlayClassName,
        )}
        onClick={visible ? onClose : undefined}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        className={cn(
          'fixed z-50 flex flex-col bg-[var(--bg-surface)] text-[var(--text-primary)] border-[var(--border-subtle)] shadow-[var(--shadow-lg)]',
          SIDE_BASE_CLASSES[side],
          visible ? SIDE_MOTION_CLASSES[side].enter : SIDE_MOTION_CLASSES[side].exit,
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
};
