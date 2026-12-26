import React from 'react';
import { BotAvatar } from '../types';
import { getBotIcon, DEFAULT_BOT_COLOR } from '../lib/botIcons';
import {
  useActiveThemePack,
  useThemeMode,
  type ThemeAvatarShape,
  type ThemeBotIconSurface,
  type ThemeIconPackConfig,
} from '../lib/theme';

interface BotAvatarIconProps {
  avatar?: BotAvatar;
  name: string;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  badge?: number | string;
  surfaceOverride?: ThemeBotIconSurface;
}

/** 主题包里能缺字段的那部分：外部/手写 ThemePack 都可能没有完整 `iconPack`。 */
type AvatarIconPackInput = { iconPack?: Partial<ThemeIconPackConfig> } | null | undefined;

export interface ResolvedAvatarIconSurface {
  surface: ThemeBotIconSurface;
  shape: ThemeAvatarShape;
  strokeScale: number;
  duotoneFillOpacity: number;
  solidFg?: string;
}

const SUPPORTED_SURFACES: ReadonlySet<string> = new Set([
  'solid',
  'tinted-duotone',
  'mono-hairline',
  'soft-card',
  'circle',
]);

const SUPPORTED_SHAPES: ReadonlySet<string> = new Set(['squircle', 'rounded', 'circle']);

/**
 * tinted-duotone 保留多少色相，余量混进主题墨色 `--text-primary`。
 *
 * 58% 色相 + 42% 墨色时，`BOT_COLORS` 10 色在浅/深两套底色上的图标与描边对比度均 >= 3.7:1（WCAG 1.4.11 >= 3:1）。
 */
const DUOTONE_HUE_SHARE = 58;

/**
 * 双色调头像的三处颜色（底色 / 描边 / 图标色）。
 * 墨色一律混向主题变量 `var(--text-primary)`，不写死颜色，保证浅色与深色下都满足非文本对比度。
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

/** soft-card：更柔和的卡片浅底 + 饱和墨色图标与清晰描边。 */
export function softCardSurfaceStyle(
  color: string,
  isDark: boolean,
): { backgroundColor: string; borderColor: string; color: string } {
  const ink = `color-mix(in srgb, ${color} ${DUOTONE_HUE_SHARE}%, var(--text-primary))`;
  return {
    backgroundColor: `color-mix(in srgb, ${color} ${isDark ? 26 : 16}%, var(--bg-surface))`,
    borderColor: `color-mix(in srgb, ${color} 42%, var(--border-strong))`,
    color: ink,
  };
}

/**
 * 解析当前主题包给出的图标渲染风格与容器形状。
 * 缺字段一律回落 `solid` + `squircle` + 1 + 0.14；`surfaceOverride` 只覆盖 surface（strokeScale 归 1）。
 */
export function resolveAvatarIconSurface(
  pack: AvatarIconPackInput,
  override?: ThemeBotIconSurface,
): ResolvedAvatarIconSurface {
  const iconPack = pack?.iconPack;
  const duotoneFillOpacity = iconPack?.duotoneFillOpacity ?? 0.14;
  const surface: ThemeBotIconSurface =
    override && SUPPORTED_SURFACES.has(override)
      ? override
      : iconPack?.surface && SUPPORTED_SURFACES.has(iconPack.surface)
        ? iconPack.surface
        : 'solid';
  const rawShape = iconPack?.shape;
  const shape: ThemeAvatarShape =
    surface === 'circle'
      ? 'circle'
      : rawShape && SUPPORTED_SHAPES.has(rawShape)
        ? rawShape
        : 'squircle';
  const solidFg =
    typeof iconPack?.solidFg === 'string' && iconPack.solidFg.trim()
      ? iconPack.solidFg.trim()
      : surface === 'solid'
        ? '#ffffff'
        : undefined;

  return {
    surface,
    shape,
    strokeScale: override ? 1 : iconPack?.strokeScale ?? 1,
    duotoneFillOpacity,
    solidFg,
  };
}

const SIZE_BOX = {
  xs: 'w-4 h-4',
  sm: 'w-5 h-5',
  md: 'w-7 h-7',
  lg: 'w-9 h-9',
  xl: 'w-16 h-16',
} as const;

/** squircle 圆角映射沿用原平台基准，rounded 更柔和，circle 正圆。 */
const SHAPE_RADIUS_CLASS: Record<ThemeAvatarShape, Record<keyof typeof SIZE_BOX, string>> = {
  squircle: {
    xs: 'rounded-[var(--avatar-radius-xs,4px)]',
    sm: 'rounded-[var(--avatar-radius-sm,5px)]',
    md: 'rounded-[var(--avatar-radius-md,7px)]',
    lg: 'rounded-[var(--avatar-radius-lg,9px)]',
    xl: 'rounded-[var(--avatar-radius-xl,14px)]',
  },
  rounded: {
    xs: 'rounded-[5px]',
    sm: 'rounded-[7px]',
    md: 'rounded-[10px]',
    lg: 'rounded-[13px]',
    xl: 'rounded-[20px]',
  },
  circle: {
    xs: 'rounded-full',
    sm: 'rounded-full',
    md: 'rounded-full',
    lg: 'rounded-full',
    xl: 'rounded-full',
  },
};

const ICON_SIZES = {
  xs: 'w-2.5 h-2.5',
  sm: 'w-3 h-3',
  md: 'w-4 h-4',
  lg: 'w-5 h-5',
  xl: 'w-8 h-8',
} as const;

const BASE_STROKE_WIDTH = {
  xs: 2.4,
  sm: 2.2,
  md: 2,
  lg: 2,
  xl: 2,
} as const;

/**
 * 智能体统一头像组件：
 * 容器内层带 `data-avatar-container=""` 与语义类名 `pb-avatar-box`，主题包可用 CSS 覆写圆角/阴影/边框，
 * 也可通过 `--avatar-radius-xs..xl` CSS 变量微调 squircle 默认圆角。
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
  const themePack = useActiveThemePack();
  const { isDark } = useThemeMode();

  const { surface, shape, strokeScale, duotoneFillOpacity, solidFg } =
    resolveAvatarIconSurface(themePack, surfaceOverride);

  const sizeClass = SIZE_BOX[size];
  const shapeClass = SHAPE_RADIUS_CLASS[shape][size];
  const iconSizeClass = ICON_SIZES[size];
  const effectiveStrokeWidth = Number((BASE_STROKE_WIDTH[size] * strokeScale).toFixed(2));

  const isSolid = surface === 'solid';
  const hasBorder = surface === 'tinted-duotone' || surface === 'mono-hairline' || surface === 'soft-card';

  const containerClassName = [
    sizeClass,
    shapeClass,
    'pb-avatar-box flex items-center justify-center transition-transform',
    isSolid ? 'shadow-xs ring-1 ring-black/10 dark:ring-white/12' : '',
    hasBorder ? 'border' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const containerStyle: React.CSSProperties =
    isSolid
      ? { backgroundColor: color, color: solidFg ?? '#ffffff' }
      : surface === 'tinted-duotone'
        ? duotoneSurfaceStyle(color, isDark)
        : surface === 'soft-card'
          ? softCardSurfaceStyle(color, isDark)
          : surface === 'circle'
            ? {
                backgroundColor: `color-mix(in srgb, ${color} ${isDark ? 20 : 12}%, var(--bg-surface))`,
                color: solidFg ?? `color-mix(in srgb, ${color} 62%, var(--text-primary))`,
              }
            : {
                backgroundColor: 'var(--bg-surface-2)',
                borderColor: 'var(--border-strong)',
                color: solidFg ?? 'var(--text-primary)',
              };

  const iconStyle: React.CSSProperties | undefined =
    isSolid && solidFg
      ? { color: solidFg }
      : undefined;

  return (
    <div
      className={`relative inline-flex items-center justify-center flex-shrink-0 select-none ${className}`}
      title={name}
    >
      <div
        className={containerClassName}
        style={containerStyle}
        data-avatar-container=""
        data-avatar-surface={surface}
        data-avatar-shape={shape}
        aria-hidden="true"
      >
        {surface === 'tinted-duotone' ? (
          <IconComponent
            className={`${iconSizeClass} flex-shrink-0`}
            strokeWidth={effectiveStrokeWidth}
            fill="currentColor"
            fillOpacity={duotoneFillOpacity}
          />
        ) : (
          <IconComponent
            className={`${iconSizeClass} flex-shrink-0`}
            style={iconStyle}
            strokeWidth={effectiveStrokeWidth}
            fillOpacity={isSolid ? 0.22 : 0.12}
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
