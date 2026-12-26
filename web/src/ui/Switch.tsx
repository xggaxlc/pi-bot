import React from 'react';
import { cn } from '../lib/utils';

export interface SwitchProps {
  id?: string;
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
  /** Async toggle in flight: dims track and shows wait cursor while preserving disabled state. */
  pending?: boolean;
  title?: string;
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

/**
 * Accessible toggle switch bound to theme brand fill/foreground tokens across all presets.
 */
export const Switch: React.FC<SwitchProps> = ({
  id,
  checked,
  onCheckedChange,
  onClick,
  disabled = false,
  pending = false,
  title,
  className,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}) => (
  <button
    id={id}
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={ariaLabel}
    aria-labelledby={ariaLabelledBy}
    disabled={disabled}
    title={title}
    onClick={(event) => {
      onClick?.(event);
      if (!event.defaultPrevented) {
        onCheckedChange?.(!checked);
      }
    }}
    className={cn(
      'relative inline-flex h-5 w-9 shrink-0 rounded-full transition-[background-color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]',
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)]',
      checked
        ? 'bg-[var(--accent-brand-fill,var(--accent-brand))] shadow-[inset_0_0_0_1px_transparent]'
        : 'bg-[var(--bg-surface-2)] shadow-[inset_0_0_0_1px_var(--border-strong)]',
      // Avoid `disabled:*` utility names in className so idle SSR `<button>` markup never matches `/disabled/`.
      pending ? 'opacity-50 cursor-wait' : disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer active:scale-[0.97]',
      className,
    )}
  >
    <span
      aria-hidden="true"
      className={cn(
        'pointer-events-none absolute top-0.5 left-0.5 h-4 w-4 rounded-full shadow-xs transition-transform duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]',
        checked ? 'translate-x-4 bg-[var(--accent-brand-fg)]' : 'translate-x-0 bg-[var(--bg-elevated)]',
      )}
    />
  </button>
);
