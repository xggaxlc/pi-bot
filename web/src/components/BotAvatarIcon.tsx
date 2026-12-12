import React from 'react';
import { BotAvatar } from '../types';
import { getBotIcon, DEFAULT_BOT_COLOR } from '../lib/botIcons';
import { useThemeMode, useThemePack, type ThemeBotIconSurface } from '../lib/theme';

interface BotAvatarIconProps {
  avatar?: BotAvatar;
  name: string;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  badge?: number | string;
  surfaceOverride?: ThemeBotIconSurface;
}

/**
 * 智能体统一头像组件：
 * 所有 Bot 保持一致的圆角方（squircle）容器几何，同时支持主题包（ThemePack）
 * 按主题切换容器材质与图标渲染风格（solid / tinted-duotone / mono-hairline）。
 */
export const BotAvatarIcon: React.FC<BotAvatarIconProps> = ({
  avatar,
  name,
  size = 'md',
  className = '',
  badge,
  surfaceOverride,
}) => {
  const color = avatar?.color || DEFAULT_BOT_COLOR;
  const IconComponent = getBotIcon(avatar?.icon);
  const themePack = useThemePack();
  const { isDark } = useThemeMode();

  const surface: ThemeBotIconSurface = surfaceOverride ?? themePack.iconPack.surface;
  const strokeScale = surfaceOverride ? 1 : (themePack.iconPack.strokeScale ?? 1);
  const duotoneFillOpacity = themePack.iconPack.duotoneFillOpacity ?? 0.14;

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

  const baseStrokeWidth = {
    xs: 2.4,
    sm: 2.2,
    md: 2,
    lg: 2,
    xl: 2,
  }[size];

  const effectiveStrokeWidth = Number((baseStrokeWidth * strokeScale).toFixed(2));

  const containerClassName =
    surface === 'solid'
      ? `${containerSizes} flex items-center justify-center text-white shadow-xs ring-1 ring-black/10 dark:ring-white/12 transition-transform`
      : `${containerSizes} flex items-center justify-center border transition-transform`;

  const containerStyle: React.CSSProperties =
    surface === 'solid'
      ? { backgroundColor: color }
      : surface === 'tinted-duotone'
        ? isDark
          ? {
              backgroundColor: `color-mix(in srgb, ${color} 22%, var(--bg-surface))`,
              borderColor: `color-mix(in srgb, ${color} 42%, transparent)`,
              color: `color-mix(in srgb, ${color} 78%, #ffffff)`,
            }
          : {
              backgroundColor: `color-mix(in srgb, ${color} 12%, var(--bg-surface))`,
              borderColor: `color-mix(in srgb, ${color} 28%, transparent)`,
              color: `color-mix(in srgb, ${color} 88%, #0f172a)`,
            }
        : {
            backgroundColor: 'var(--bg-surface-2)',
            borderColor: 'var(--border-strong)',
            color: 'var(--text-primary)',
          };

  return (
    <div
      className={`relative inline-flex items-center justify-center flex-shrink-0 select-none ${className}`}
      title={name}
    >
      <div
        className={containerClassName}
        style={containerStyle}
        data-avatar-surface={surface}
        aria-hidden="true"
      >
        {surface === 'tinted-duotone' ? (
          <IconComponent
            className={`${iconSizes} flex-shrink-0`}
            strokeWidth={effectiveStrokeWidth}
            fill="currentColor"
            fillOpacity={duotoneFillOpacity}
          />
        ) : (
          <IconComponent
            className={`${iconSizes} ${surface === 'solid' ? 'text-white ' : ''}flex-shrink-0`}
            strokeWidth={effectiveStrokeWidth}
          />
        )}
      </div>

      {badge !== undefined && (
        <span className="absolute -top-1 -right-1 bg-amber-500 text-white text-[10px] font-bold px-1.5 py-0.2 rounded-full min-w-4 text-center border-2 border-[var(--bg-surface)] shadow-xs">
          {badge}
        </span>
      )}
    </div>
  );
};
