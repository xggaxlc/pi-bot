import React from 'react';
import { BotAvatar } from '../types';
import { getBotIcon, DEFAULT_BOT_COLOR } from '../lib/botIcons';

interface BotAvatarIconProps {
  avatar?: BotAvatar;
  name: string;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  badge?: number | string;
}

/**
 * 智能体统一头像组件：
 * 所有 Bot 保持一致的圆角方（squircle）容器风格，没有形状差异，
 * 通过同风格图标集（icon）与主题色（color）展现不同 Bot 的职能与个性。
 */
export const BotAvatarIcon: React.FC<BotAvatarIconProps> = ({
  avatar,
  name,
  size = 'md',
  className = '',
  badge,
}) => {
  const color = avatar?.color || DEFAULT_BOT_COLOR;
  const IconComponent = getBotIcon(avatar?.icon);

  const containerSizes = {
    xs: 'w-4 h-4 rounded-[4px]',
    sm: 'w-5 h-5 rounded-[5px]',
    md: 'w-7 h-7 rounded-[7px]',
    lg: 'w-9 h-9 rounded-[9px]',
    xl: 'w-16 h-16 rounded-[14px]',
  }[size];

  const iconSizes = {
    xs: 'w-2.5 h-2.5',
    sm: 'w-3 h-3',
    md: 'w-4 h-4',
    lg: 'w-5 h-5',
    xl: 'w-8 h-8',
  }[size];

  const strokeWidths = {
    xs: 2.4,
    sm: 2.2,
    md: 2,
    lg: 2,
    xl: 2,
  }[size];

  return (
    <div
      className={`relative inline-flex items-center justify-center flex-shrink-0 select-none ${className}`}
      title={name}
    >
      <div
        className={`${containerSizes} flex items-center justify-center text-white shadow-xs ring-1 ring-black/10 dark:ring-white/12 transition-transform`}
        style={{ backgroundColor: color }}
        aria-hidden="true"
      >
        <IconComponent className={`${iconSizes} text-white flex-shrink-0`} strokeWidth={strokeWidths} />
      </div>

      {badge !== undefined && (
        <span className="absolute -top-1 -right-1 bg-amber-500 text-white text-[10px] font-bold px-1.5 py-0.2 rounded-full min-w-4 text-center border-2 border-[var(--bg-surface)] shadow-xs">
          {badge}
        </span>
      )}
    </div>
  );
};
