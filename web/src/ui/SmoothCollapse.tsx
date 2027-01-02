import React, { useEffect, useState } from 'react';
import { COLLAPSE_EXIT_MS, usePresence } from '../lib/usePresence';
import { cn } from '../lib/utils';

export interface SmoothCollapseProps {
  open: boolean;
  className?: string;
  innerClassName?: string;
  children: React.ReactNode;
}

/**
 * SSR-safe animated collapse wrapper backed by `.pibot-collapse` (CSS grid 0fr <-> 1fr + opacity).
 * Uses a double-rAF open reveal so dynamically mounted panels smoothly animate open and stay
 * mounted across `COLLAPSE_EXIT_MS` when closing.
 */
export const SmoothCollapse: React.FC<SmoothCollapseProps> = ({
  open,
  className,
  innerClassName,
  children,
}) => {
  const { present, visible } = usePresence(open, COLLAPSE_EXIT_MS);
  const [revealed, setRevealed] = useState(open);

  useEffect(() => {
    if (!open) {
      setRevealed(false);
      return;
    }
    if (revealed) return;
    if (typeof requestAnimationFrame !== 'function') {
      setRevealed(true);
      return;
    }
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setRevealed(true));
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [open, revealed]);

  if (!present) return null;

  return (
    <div
      className={cn('pibot-collapse', !visible && 'pointer-events-none', className)}
      data-open={open && revealed ? 'true' : 'false'}
      aria-hidden={!visible || undefined}
    >
      <div className={cn('pibot-collapse-inner', innerClassName)}>{children}</div>
    </div>
  );
};
