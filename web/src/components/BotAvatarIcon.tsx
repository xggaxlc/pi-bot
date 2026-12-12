import React from 'react';
import { BotAvatar } from '../types';
import { getBotIcon, DEFAULT_BOT_COLOR } from '../lib/botIcons';
import { useThemeMode, useThemePack, type ThemeBotIconSurface, type ThemePack } from '../lib/theme';

interface BotAvatarIconProps {
  avatar?: BotAvatar;
  name: string;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  badge?: number | string;
  surfaceOverride?: ThemeBotIconSurface;
}

/** 主题包里能缺字段的那部分：老主题 / 手写 ThemePack 都可能没有 `iconPack`。 */
type AvatarIconPackInput = { iconPack?: Partial<ThemePack['iconPack']> } | null | undefined;

export interface ResolvedAvatarIconSurface {
  surface: ThemeBotIconSurface;
  strokeScale: number;
  duotoneFillOpacity: number;
}

/**
 * tinted-duotone 保留多少色相，余量混进主题墨色 `--text-primary`。
 *
 * 这个比例是「颜色可辨认」与「描边过 WCAG 1.4.11」的折中：58% 色相 + 42% 墨色时，
 * `BOT_COLORS` 10 色在 air-editorial 浅/深两套底色上的图标与描边对比度都 >= 3.7:1（最差是深色底暮夜黑 3.78:1）
 * （见 `test/web-theme.test.ts` 的双色调对比度用例）。
 */
const DUOTONE_HUE_SHARE = 58;

/**
 * 双色调头像的三处颜色（底色 / 描边 / 图标色）。
 *
 * 墨色一律混向主题变量，不写死 `#0f172a` / `#ffffff`：写死就绕开了主题，浅底上的
 * 翡翠绿与琥珀只有 2.76:1 / 2.42:1，深底上的暮夜黑只有 2.00:1（WCAG 非文本对比要求 3:1）。
 */
export function duotoneSurfaceStyle(
  color: string,
  isDark: boolean,
): { backgroundColor: string; borderColor: string; color: string } {
  const ink = `color-mix(in srgb, ${color} ${DUOTONE_HUE_SHARE}%, var(--text-primary))`;
  return {
    backgroundColor: `color-mix(in srgb, ${color} ${isDark ? 22 : 12}%, var(--bg-surface))`,
    borderColor: ink,
    color: ink,
  };
}

/**
 * 解析当前主题包给出的图标渲染风格。
 *
 * `iconPack` 缺字段（老主题、外部/手写 ThemePack）一律回落 `solid` + 1 + 0.14，不再整颗头像崩掉；
 * 显式 `surfaceOverride` 只覆盖 surface（strokeScale 归 1，避免小尺寸图标用细描边糊成一团）。
 */
export function resolveAvatarIconSurface(
  pack: AvatarIconPackInput,
  override?: ThemeBotIconSurface,
): ResolvedAvatarIconSurface {
  const iconPack = pack?.iconPack;
  const duotoneFillOpacity = iconPack?.duotoneFillOpacity ?? 0.14;
  if (override) return { surface: override, strokeScale: 1, duotoneFillOpacity };
  return {
    surface: iconPack?.surface ?? 'solid',
    strokeScale: iconPack?.strokeScale ?? 1,
    duotoneFillOpacity,
  };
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

  const { surface, strokeScale, duotoneFillOpacity } = resolveAvatarIconSurface(themePack, surfaceOverride);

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
        ? duotoneSurfaceStyle(color, isDark)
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
            fillOpacity={surface === 'solid' ? 0.22 : 0.12}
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
