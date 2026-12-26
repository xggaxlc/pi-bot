import React from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { useThemeMode, type ThemeMode } from '../lib/theme';
import { cn } from '../lib/utils';
import { SegmentedControl, type SegmentedOption } from './SegmentedControl';

export interface ThemeSwitcherProps {
  variant?: 'segmented' | 'compact';
  size?: 'xs' | 'sm';
  className?: string;
}

/** 外观明暗切换（跟随系统 / 浅色 / 深色）。主题风格皮肤统一由主题插件提供，不再内置预设卡。 */
export const ThemeSwitcher: React.FC<ThemeSwitcherProps> = ({
  variant = 'segmented',
  size = 'xs',
  className,
}) => {
  const { mode, setMode, cycleMode } = useThemeMode();
  const { t } = useI18n();
  const modeLabels: Record<ThemeMode, string> = {
    auto: t('theme.mode.autoLabel'),
    light: t('theme.mode.lightLabel'),
    dark: t('theme.mode.darkLabel'),
  };
  const options: readonly SegmentedOption<ThemeMode>[] = [
    { value: 'auto', label: t('theme.mode.auto'), icon: <Monitor className="w-3 h-3" />, title: t('theme.mode.autoTitle') },
    { value: 'light', label: t('theme.mode.light'), icon: <Sun className="w-3 h-3" />, title: t('theme.mode.lightTitle') },
    { value: 'dark', label: t('theme.mode.dark'), icon: <Moon className="w-3 h-3" />, title: t('theme.mode.darkTitle') },
  ];

  if (variant === 'compact') {
    const Icon = mode === 'dark' ? Moon : mode === 'light' ? Sun : Monitor;
    return (
      <button
        type="button"
        onClick={cycleMode}
        title={t('theme.mode.compactTitle', { label: modeLabels[mode] })}
        aria-label={t('theme.mode.compactAria', { label: modeLabels[mode] })}
        data-theme-mode={mode}
        className={cn(
          'inline-flex items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-[0.98] cursor-pointer',
          size === 'xs' ? 'h-7 px-2 gap-1.5 text-[11px]' : 'h-8 px-2.5 gap-1.5 text-xs',
          className,
        )}
      >
        <Icon className="w-3.5 h-3.5 shrink-0" />
        <span>{mode === 'auto' ? t('theme.mode.auto') : mode === 'light' ? t('theme.mode.light') : t('theme.mode.dark')}</span>
      </button>
    );
  }

  return (
    <SegmentedControl
      value={mode}
      onChange={setMode}
      options={options}
      size={size}
      aria-label={t('theme.mode.ariaLabel')}
      className={className}
    />
  );
};
