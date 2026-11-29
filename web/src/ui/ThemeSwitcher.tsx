import React from 'react';
import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { THEME_PRESETS, useThemeMode, useThemePreset, type ThemeMode } from '../lib/theme';
import { cn } from '../lib/utils';
import { SegmentedControl, type SegmentedOption } from './SegmentedControl';

export interface ThemeSwitcherProps {
  variant?: 'segmented' | 'compact';
  size?: 'xs' | 'sm';
  className?: string;
}

const MODE_LABELS: Record<ThemeMode, string> = {
  auto: '跟随系统',
  light: '浅色模式',
  dark: '深色模式',
};

const OPTIONS: readonly SegmentedOption<ThemeMode>[] = [
  { value: 'auto', label: '自动', icon: <Monitor className="w-3 h-3" />, title: '跟随系统外观' },
  { value: 'light', label: '浅色', icon: <Sun className="w-3 h-3" />, title: '暖调浅色' },
  { value: 'dark', label: '深色', icon: <Moon className="w-3 h-3" />, title: '暖调深色' },
];

export const ThemeSwitcher: React.FC<ThemeSwitcherProps> = ({
  variant = 'segmented',
  size = 'xs',
  className,
}) => {
  const { mode, setMode, cycleMode } = useThemeMode();

  if (variant === 'compact') {
    const Icon = mode === 'dark' ? Moon : mode === 'light' ? Sun : Monitor;
    return (
      <button
        type="button"
        onClick={cycleMode}
        title={`当前：${MODE_LABELS[mode]}（点击切换）`}
        aria-label={`切换主题，当前为${MODE_LABELS[mode]}`}
        data-theme-mode={mode}
        className={cn(
          'inline-flex items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer',
          size === 'xs' ? 'h-7 px-2 gap-1.5 text-[11px]' : 'h-8 px-2.5 gap-1.5 text-xs',
          className,
        )}
      >
        <Icon className="w-3.5 h-3.5 shrink-0" />
        <span>{mode === 'auto' ? '自动' : mode === 'light' ? '浅色' : '深色'}</span>
      </button>
    );
  }

  return (
    <SegmentedControl
      value={mode}
      onChange={setMode}
      options={OPTIONS}
      size={size}
      aria-label="界面主题"
      className={className}
    />
  );
};

export interface ThemePresetPickerProps {
  className?: string;
}

/**
 * SSR-safe preset palette selector (`warm-neutral` default + built-in presets).
 */
export const ThemePresetPicker: React.FC<ThemePresetPickerProps> = ({ className }) => {
  const { isDark } = useThemeMode();
  const { preset, setPreset } = useThemePreset();

  return (
    <div
      role="radiogroup"
      aria-label="主题风格"
      className={cn('grid grid-cols-1 sm:grid-cols-2 gap-2.5', className)}
    >
      {THEME_PRESETS.map((item) => {
        const selected = item.id === preset;
        const palette = isDark ? item.dark : item.light;
        return (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={selected}
            data-theme-preset-option={item.id}
            onClick={() => setPreset(item.id)}
            className={cn(
              'group flex flex-col justify-between rounded-[var(--radius-md)] border p-3 text-left transition-all cursor-pointer select-none',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-canvas)]',
              selected
                ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] shadow-[var(--shadow-xs)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]',
            )}
          >
            <div className="flex items-center justify-between gap-2 w-full">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  aria-hidden="true"
                  className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] px-1.5 py-1 shrink-0"
                  style={{ backgroundColor: palette.canvas }}
                >
                  <span
                    className="w-2.5 h-2.5 rounded-full border border-black/10 dark:border-white/15"
                    style={{ backgroundColor: palette.surface }}
                  />
                  <span
                    className="w-2.5 h-2.5 rounded-full border border-black/10 dark:border-white/15"
                    style={{ backgroundColor: palette.userBubble }}
                  />
                  <span
                    className="w-2.5 h-2.5 rounded-full"
                    style={{ backgroundColor: palette.accent }}
                  />
                </span>
                <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                  {item.label}
                </span>
                {item.id === 'warm-neutral' && (
                  <span className="rounded-full bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] leading-none shrink-0">
                    默认
                  </span>
                )}
              </div>

              <span
                aria-hidden="true"
                className={cn(
                  'w-4 h-4 rounded-full flex items-center justify-center shrink-0 border transition-colors',
                  selected
                    ? 'bg-[var(--accent-brand-fill,var(--accent-brand))] border-transparent text-[var(--accent-brand-fg)]'
                    : 'border-[var(--border-strong)] bg-transparent',
                )}
              >
                {selected && <Check className="w-2.5 h-2.5 stroke-[2.5]" />}
              </span>
            </div>

            <p className="mt-1.5 text-[11px] text-[var(--text-secondary)] leading-relaxed line-clamp-2">
              {item.description}
            </p>
          </button>
        );
      })}
    </div>
  );
};
