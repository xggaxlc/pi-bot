import React from 'react';
import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { THEME_PRESETS, useThemeMode, useThemePreset, type ThemeMode } from '../lib/theme';
import { cn } from '../lib/utils';
import { SegmentedControl, type SegmentedOption } from './SegmentedControl';

export interface ThemeSwitcherProps {
  variant?: 'segmented' | 'compact';
  size?: 'xs' | 'sm';
  className?: string;
}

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
          'inline-flex items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer',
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

export interface ThemePresetPickerProps {
  className?: string;
}

interface PresetPreviewPalette {
  canvas: string;
  surface: string;
  accent: string;
  userBubble: string;
  sidebar?: string;
  code?: string;
  border?: string;
}

interface PresetPreviewMeta {
  id: string;
  radii?: {
    sm?: number;
    md?: number;
    lg?: number;
  };
}

/**
 * SSR-safe preset palette selector (`warm-neutral` default + built-in presets).
 */
export const ThemePresetPicker: React.FC<ThemePresetPickerProps> = ({ className }) => {
  const { isDark } = useThemeMode();
  const { preset, setPreset } = useThemePreset();
  const { t, tDynamic } = useI18n();

  return (
    <div
      role="radiogroup"
      aria-label={t('theme.preset.ariaLabel')}
      className={cn('grid grid-cols-1 sm:grid-cols-2 gap-2.5', className)}
    >
      {THEME_PRESETS.map((item) => {
        const selected = item.id === preset;
        const palette: PresetPreviewPalette = isDark ? item.dark : item.light;
        const meta: PresetPreviewMeta = item;
        const sidebarColor = palette.sidebar ?? palette.canvas;
        const borderColor = palette.border ?? 'var(--border-subtle)';
        const codeColor = palette.code ?? '#191816';
        const radiusLg = meta.radii?.lg ?? 10;
        const radiusMd = meta.radii?.md ?? 8;
        const radiusSm = meta.radii?.sm ?? 6;
        const frameRadius = Math.max(3, Math.round(radiusLg * 0.6));
        const paneRadius = Math.max(2, Math.round(radiusMd * 0.6));
        const chipRadius = Math.max(2, Math.round(radiusSm * 0.55));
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
                ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] shadow-xs'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]',
            )}
          >
            {/* 迷你工作台色板预览：展示画布 / 侧边栏 / 主表面 / 用户气泡 / 代码块 / 品牌色 / 圆角与描边 */}
            <div
              aria-hidden="true"
              data-theme-swatch={item.id}
              className="w-full h-14 p-1.5 flex gap-1.5 border overflow-hidden mb-2.5"
              style={{
                backgroundColor: palette.canvas,
                borderColor,
                borderRadius: `${frameRadius}px`,
              }}
            >
              {/* 迷你侧边栏 */}
              <div
                className="w-[30%] h-full border p-1 flex flex-col justify-between shrink-0"
                style={{
                  backgroundColor: sidebarColor,
                  borderColor,
                  borderRadius: `${paneRadius}px`,
                }}
              >
                <div className="flex items-center gap-1">
                  <span
                    className="w-2 h-2 shrink-0"
                    style={
                      item.iconPack.surface === 'tinted-duotone'
                        ? {
                            backgroundColor: `color-mix(in srgb, ${palette.accent} 18%, ${palette.surface})`,
                            border: `1px solid ${palette.accent}`,
                            borderRadius: `${Math.max(2, Math.round(chipRadius * 0.75))}px`,
                          }
                        : {
                            backgroundColor: palette.accent,
                            borderRadius: `${Math.max(2, Math.round(chipRadius * 0.75))}px`,
                          }
                    }
                  />
                  <span
                    className="h-1 flex-1 rounded-full opacity-95"
                    style={{ backgroundColor: borderColor }}
                  />
                </div>
                <div className="space-y-1">
                  <span
                    className="block h-1 w-4/5 rounded-full opacity-80"
                    style={{ backgroundColor: borderColor }}
                  />
                  <span
                    className="block h-1 w-3/5 rounded-full opacity-65"
                    style={{ backgroundColor: borderColor }}
                  />
                </div>
              </div>

              {/* 迷你主对话表面 + 气泡 + 代码条 + 品牌强调 */}
              <div
                className="flex-1 h-full border p-1.5 flex flex-col justify-between min-w-0"
                style={{
                  backgroundColor: palette.surface,
                  borderColor,
                  borderRadius: `${paneRadius}px`,
                  ...(item.chrome?.cardTopAccent ? { borderTop: `2px solid ${palette.accent}` } : {}),
                }}
              >
                <div className="flex justify-end">
                  <span
                    className="h-2.5 w-1/2 border"
                    style={{
                      backgroundColor: palette.userBubble,
                      borderColor,
                      borderRadius: `${chipRadius}px`,
                    }}
                  />
                </div>
                <div className="flex items-center justify-between gap-1.5">
                  <span
                    className="h-2.5 flex-1 border"
                    style={{
                      backgroundColor: codeColor,
                      borderColor,
                      borderRadius: `${Math.max(2, chipRadius - 1)}px`,
                    }}
                  />
                  <span
                    className="h-2.5 w-5 shrink-0"
                    style={{
                      backgroundColor: palette.accent,
                      borderRadius: `${chipRadius}px`,
                    }}
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 w-full">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                  {tDynamic(`theme.preset.${item.id}.label`, item.label)}
                </span>
                {item.id === 'warm-neutral' && (
                  <span className="rounded-full bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] leading-none shrink-0">
                    {t('common.default')}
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
              {tDynamic(`theme.preset.${item.id}.desc`, item.description)}
            </p>
          </button>
        );
      })}
    </div>
  );
};
