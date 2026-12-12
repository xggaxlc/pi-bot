import React from 'react';
import { BotAvatarIcon, duotoneSurfaceStyle } from './BotAvatarIcon';
import { BOT_COLORS, BOT_ICONS, DEFAULT_BOT_COLOR, getBotColorLabel, getBotIconLabel } from '../lib/botIcons';
import { useI18n } from '../lib/i18n';
import { useThemeMode } from '../lib/theme';

interface AvatarColorPickerProps {
  icon: string;
  color: string;
  botName?: string;
  onChangeIcon: (icon: string) => void;
  onChangeColor: (color: string) => void;
  className?: string;
}

/**
 * 智能体头像与主题色挑选组件：
 * 统一圆角方风格（无形状差异），支持切换同风格双层头像图标与精选主题色，
 * 选中态图标格子随所选主题色实时联动。
 */
export const AvatarColorPicker: React.FC<AvatarColorPickerProps> = ({
  icon,
  color,
  botName,
  onChangeIcon,
  onChangeColor,
  className = '',
}) => {
  const { t } = useI18n();
  const { isDark } = useThemeMode();
  const activeColor = color || DEFAULT_BOT_COLOR;
  const selectedIconStyle = duotoneSurfaceStyle(activeColor, isDark);

  return (
    <div
      className={`flex flex-row items-start gap-3 p-2.5 sm:p-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)] ${className}`}
    >
      {/* 实时头像预览 */}
      <div className="flex flex-col items-center gap-1 flex-shrink-0 pt-0.5">
        <BotAvatarIcon avatar={{ icon, color: activeColor }} name={botName || 'Bot'} size="lg" />
        <span className="text-[10px] text-[var(--text-muted)] font-medium">{t('dialogs.avatar.preview')}</span>
      </div>

      <div className="space-y-2.5 flex-1 min-w-0">
        {/* 图标网格 */}
        <div>
          <div className="text-[11px] font-medium text-[var(--text-secondary)] mb-1.5 flex items-center justify-between gap-2">
            <span>{t('dialogs.avatar.pickIcon')}</span>
            <span className="text-[10px] text-[var(--text-muted)] truncate">
              {(() => { const found = BOT_ICONS.find((item) => item.id === icon); return found ? getBotIconLabel(found.id, found.label) : t('dialogs.avatar.defaultLabel'); })()}
            </span>
          </div>
          <div
            className="flex items-center gap-1.5 flex-wrap"
            role="radiogroup"
            aria-label={t('dialogs.avatar.pickIcon')}
          >
            {BOT_ICONS.map((item) => {
              const Icon = item.icon;
              const selected = icon === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onChangeIcon(item.id)}
                  title={getBotIconLabel(item.id, item.label)}
                  aria-label={getBotIconLabel(item.id, item.label)}
                  aria-checked={selected}
                  role="radio"
                  style={selected ? selectedIconStyle : undefined}
                  className={`w-8 h-8 sm:w-7 sm:h-7 rounded-[7px] flex items-center justify-center transition-all cursor-pointer border ${
                    selected
                      ? 'shadow-xs scale-105'
                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon
                    className="w-4 h-4"
                    strokeWidth={selected ? 2 : 1.8}
                    fillOpacity={selected ? 0.18 : 0.12}
                  />
                </button>
              );
            })}
          </div>
        </div>

        {/* 颜色调色板 */}
        <div>
          <div className="text-[11px] font-medium text-[var(--text-secondary)] mb-1.5 flex items-center justify-between gap-2">
            <span>{t('dialogs.avatar.pickColor')}</span>
            <span className="text-[10px] text-[var(--text-muted)] truncate">
              {(() => { const found = BOT_COLORS.find((c) => c.value === color); return found ? getBotColorLabel(found.id, found.label) : color; })()}
            </span>
          </div>
          <div
            className="flex items-center gap-2.5 sm:gap-2 flex-wrap pt-0.5"
            role="radiogroup"
            aria-label={t('dialogs.avatar.pickColor')}
          >
            {BOT_COLORS.map((c) => {
              const selected = color === c.value;
              return (
                <button
                  key={c.value}
                  type="button"
                  onClick={() => onChangeColor(c.value)}
                  title={getBotColorLabel(c.id, c.label)}
                  aria-label={getBotColorLabel(c.id, c.label)}
                  aria-checked={selected}
                  role="radio"
                  className={`w-6 h-6 sm:w-5 sm:h-5 rounded-full cursor-pointer transition-transform ${
                    selected
                      ? 'scale-120 ring-2 ring-offset-2 ring-offset-[var(--bg-surface)] ring-[var(--text-secondary)] shadow-2xs'
                      : 'hover:scale-110 ring-1 ring-black/15 dark:ring-white/20'
                  }`}
                  style={{ backgroundColor: c.value }}
                />
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
