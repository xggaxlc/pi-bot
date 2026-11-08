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
      className={`flex flex-col sm:flex-row items-center sm:items-start gap-3.5 p-3 rounded-xl border border-zinc-200/90 bg-zinc-50/70 ${className}`}
    >
      {/* 实时头像预览 */}
      <div className="flex flex-col items-center gap-1 flex-shrink-0 pt-0.5">
        <BotAvatarIcon avatar={{ icon, color }} name={botName || 'Bot'} size="lg" />
        <span className="text-[10px] text-zinc-400 font-medium">预览</span>
      </div>

      <div className="space-y-2.5 flex-1 min-w-0 w-full">
        {/* 图标网格 */}
        <div>
          <div className="text-[11px] font-medium text-zinc-500 mb-1.5 flex items-center justify-between">
            <span>选择头像图标</span>
            <span className="text-[10px] text-zinc-400">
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
                  className={`w-7 h-7 rounded-lg flex items-center justify-center transition-all cursor-pointer ${
                    selected
                      ? 'bg-zinc-900 text-white shadow-xs scale-105 ring-2 ring-zinc-900/30'
                      : 'bg-white text-zinc-600 border border-zinc-200/90 hover:bg-zinc-100 hover:text-zinc-900'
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
          <div className="text-[11px] font-medium text-zinc-500 mb-1.5 flex items-center justify-between">
            <span>选择主题颜色</span>
            <span className="text-[10px] text-zinc-400">
              {BOT_COLORS.find((c) => c.value === color)?.label || color}
            </span>
          </div>
          <div
            className="flex items-center gap-2 flex-wrap pt-0.5"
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
                  className={`w-5 h-5 rounded-full cursor-pointer transition-transform ${
                    selected
                      ? 'scale-125 ring-2 ring-offset-2 ring-zinc-500 shadow-2xs'
                      : 'hover:scale-110 ring-1 ring-black/15'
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
