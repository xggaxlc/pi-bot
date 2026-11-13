import React from 'react';
import { cn } from '../lib/utils';

export interface KbdProps extends React.HTMLAttributes<HTMLElement> {}

export const Kbd = React.forwardRef<HTMLElement, KbdProps>(({ className, children, ...rest }, ref) => (
  <kbd
    ref={ref}
    className={cn(
      'inline-flex items-center justify-center rounded-[var(--radius-xs)] border border-[var(--border-strong)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-[var(--text-secondary)] shadow-[0_1px_0_var(--border-subtle)] select-none',
      className,
    )}
    {...rest}
  >
    {children}
  </kbd>
));

Kbd.displayName = 'Kbd';
