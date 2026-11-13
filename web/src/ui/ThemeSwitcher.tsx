import React from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useThemeMode, type ThemeMode } from '../lib/theme';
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
