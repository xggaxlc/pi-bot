import React from 'react';
import { cn } from '../lib/utils';

export type SurfaceVariant = 'canvas' | 'sidebar' | 'surface' | 'sunken' | 'elevated' | 'inset';

export interface SurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: SurfaceVariant;
  interactive?: boolean;
}

const VARIANT_CLASSES: Record<SurfaceVariant, string> = {
  canvas: 'bg-[var(--bg-canvas)] text-[var(--text-primary)]',
  sidebar: 'bg-[var(--bg-sidebar,var(--bg-surface))] text-[var(--text-primary)] border border-[var(--border-subtle)] shadow-xs',
  surface: 'bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-subtle)]',
  sunken: 'bg-[var(--bg-surface-2)] text-[var(--text-primary)] border border-[var(--border-subtle)]',
  elevated: 'bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-subtle)] shadow-sm',
  inset: 'bg-[color-mix(in_srgb,var(--bg-surface-2)_70%,transparent)] text-[var(--text-secondary)] border border-[var(--border-subtle)]',
};

export const Surface = React.forwardRef<HTMLDivElement, SurfaceProps>(
  ({ variant = 'surface', interactive = false, className, ...rest }, ref) => (
    <div
      ref={ref}
      className={cn(
        'rounded-[var(--radius-lg)]',
        VARIANT_CLASSES[variant],
        interactive && 'transition-[background-color,border-color] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)]',
        className,
      )}
      {...rest}
    />
  ),
);

Surface.displayName = 'Surface';
