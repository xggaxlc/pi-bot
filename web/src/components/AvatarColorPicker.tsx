import React from 'react';
import { BotAvatarIcon } from './BotAvatarIcon';
import { BOT_COLORS, BOT_ICONS } from '../lib/botIcons';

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
 * 统一圆角方风格（无形状差异），支持切换同风格头像图标与精选主题色。
 */
export const AvatarColorPicker: React.FC<AvatarColorPickerProps> = ({
  icon,
  color,
  botName,
  onChangeIcon,
  onChangeColor,
  className = '',
}) => {
  return (
    <div
      className={`flex flex-row items-start gap-3 p-2.5 sm:p-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)] ${className}`}
    >
      {/* 实时头像预览 */}
      <div className="flex flex-col items-center gap-1 flex-shrink-0 pt-0.5">
        <BotAvatarIcon avatar={{ icon, color }} name={botName || 'Bot'} size="lg" />
        <span className="text-[10px] text-[var(--text-muted)] font-medium">预览</span>
      </div>

      <div className="space-y-2.5 flex-1 min-w-0">
        {/* 图标网格 */}
        <div>
          <div className="text-[11px] font-medium text-[var(--text-secondary)] mb-1.5 flex items-center justify-between gap-2">
            <span>选择头像图标</span>
            <span className="text-[10px] text-[var(--text-muted)] truncate">
              {BOT_ICONS.find((item) => item.id === icon)?.label || '智能助手'}
            </span>
          </div>
          <div
            className="flex items-center gap-1.5 flex-wrap"
            role="radiogroup"
            aria-label="选择头像图标"
          >
            {BOT_ICONS.map((item) => {
              const Icon = item.icon;
              const selected = icon === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onChangeIcon(item.id)}
                  title={item.label}
                  aria-label={item.label}
                  aria-checked={selected}
                  role="radio"
                  className={`w-8 h-8 sm:w-7 sm:h-7 rounded-[7px] flex items-center justify-center transition-all cursor-pointer ${
                    selected
                      ? 'bg-[var(--text-primary)] text-[var(--bg-elevated)] shadow-xs scale-105 ring-2 ring-[var(--border-strong)]'
                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" strokeWidth={selected ? 2.3 : 2} />
                </button>
              );
            })}
          </div>
        </div>

        {/* 颜色调色板 */}
        <div>
          <div className="text-[11px] font-medium text-[var(--text-secondary)] mb-1.5 flex items-center justify-between gap-2">
            <span>选择主题颜色</span>
            <span className="text-[10px] text-[var(--text-muted)] truncate">
              {BOT_COLORS.find((c) => c.value === color)?.label || color}
            </span>
          </div>
          <div
            className="flex items-center gap-2.5 sm:gap-2 flex-wrap pt-0.5"
            role="radiogroup"
            aria-label="选择主题颜色"
          >
            {BOT_COLORS.map((c) => {
              const selected = color === c.value;
              return (
                <button
                  key={c.value}
                  type="button"
                  onClick={() => onChangeColor(c.value)}
                  title={c.label}
                  aria-label={c.label}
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
