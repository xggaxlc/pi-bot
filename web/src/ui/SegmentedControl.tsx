import React from 'react';
import { cn } from '../lib/utils';

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  title?: string;
  ariaLabel?: string;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  size?: 'xs' | 'sm' | 'md';
  fullWidth?: boolean;
  /** 允许点击当前已选中的选项再次触发 `onChange`（如搜索态点当前 Tab 退出搜索）。 */
  allowReselect?: boolean;
  className?: string;
  'aria-label'?: string;
}

const SIZE_CLASSES: Record<'xs' | 'sm' | 'md', string> = {
  xs: 'h-7 px-2 text-[11px] gap-1',
  sm: 'h-8 px-2.5 text-xs gap-1.5',
  md: 'h-9 px-3 text-[13px] gap-1.5',
};

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  size = 'sm',
  fullWidth = false,
  allowReselect = false,
  className,
  'aria-label': ariaLabel,
}: SegmentedControlProps<T>): React.ReactElement {
  return (
    <div
      role="radiogroup"
      data-ui="segmented-control"
      aria-label={ariaLabel}
      className={cn(
        'inline-flex items-center p-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]',
        fullWidth && 'w-full',
        className,
      )}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.ariaLabel}
            data-segmented-value={option.value}
            disabled={option.disabled}
            title={option.title}
            onClick={() => {
              if (!option.disabled && (!selected || allowReselect)) {
                onChange(option.value);
              }
            }}
            className={cn(
              'inline-flex items-center justify-center rounded-[calc(var(--radius-md)-4px)] font-medium whitespace-nowrap select-none transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-[0.98] cursor-pointer min-w-0',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)]',
              'disabled:opacity-45 disabled:pointer-events-none',
              SIZE_CLASSES[size],
              fullWidth && 'flex-1',
              selected
                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs border border-transparent'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] border border-transparent',
            )}
          >
            {option.icon && <span className="shrink-0 inline-flex items-center">{option.icon}</span>}
            <span className={cn(fullWidth && 'truncate min-w-0')}>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
