export type ThemeMode = 'auto' | 'light' | 'dark';
export type ThemePresetId = string;

export type ThemeBotIconSurface =
  | 'solid'
  | 'tinted-duotone'
  | 'mono-hairline'
  | 'soft-card'
  | 'circle';

export type ThemeAvatarShape = 'squircle' | 'rounded' | 'circle';

export interface ThemeIconPackConfig {
  /** Bot 头像图标容器渲染风格：solid 实底 / tinted-duotone 轻浅色底双色调 / mono-hairline 单色发丝描边 / soft-card 柔和浅底彩框 / circle 圆形 */
  surface: ThemeBotIconSurface;
  /** 容器圆角形状（默认 squircle 保持平台基准圆角；rounded 更柔和；circle 正圆） */
  shape?: ThemeAvatarShape;
  /** solid / soft-card 模式下前景图标色（默认 solid 为 #ffffff、soft-card 为深色墨色） */
  solidFg?: string;
  /** 图标描边粗细比例（默认 1） */
  strokeScale?: number;
  /** tinted-duotone 模式下 SVG 内部双色调填充透明度 */
  duotoneFillOpacity?: number;
}

export interface ThemeChromeConfig {
  /** 是否在决策/审批卡片顶部启用 2px 强调细条（主题包也可通过 css 自行声明） */
  cardTopAccent?: boolean;
}

export interface ThemeRadiiConfig {
  xs?: string;
  sm?: string;
  md?: string;
  lg?: string;
  xl?: string;
  '2xl'?: string;
}

export interface ThemePackSwatch {
  light: string;
  dark: string;
  accent: string;
}

/** 平台主题包契约：light / dark 为该明暗模式下写入 <html> 内联 style 的 CSS 自定义属性字典。 */
export interface ThemePack {
  id: string;
  label: string;
  description: string;
  swatch?: ThemePackSwatch;
  light: Record<string, string>;
  dark: Record<string, string>;
  radii?: ThemeRadiiConfig;
  iconPack?: ThemeIconPackConfig;
  chrome?: ThemeChromeConfig;
  /** 该主题附带的结构 CSS，以 <style data-theme-pack-css="<id>"> 注入并在切换/注销时清理 */
  css?: string;
  /** 首屏关键结构 CSS（<=24KB），随首屏快照持久化到 localStorage 的 bootCss 字段实现零闪烁 */
  bootCss?: string;
}

export interface LegacyThemePresetPalette {
  canvas: string;
  sidebar: string;
  surface: string;
  accent: string;
  userBubble: string;
  code: string;
  border: string;
}

/**
 * 旧 ThemePresetMeta 形状（仅保留给尚未迁移到 useThemePacks() 的调用方编译通过）：
 * light / dark 同时允许读取 `canvas` 等预览色字段与 CSS 变量；`radii` 的 sm/md/lg 保持 number 兼容。
 */
export type ThemePresetMeta = Omit<ThemePack, 'light' | 'dark' | 'radii' | 'iconPack'> & {
  radii: { xs?: string; sm: number; md: number; lg: number; xl?: string; '2xl'?: string };
  iconPack: ThemeIconPackConfig;
  light: Record<string, string> & LegacyThemePresetPalette;
  dark: Record<string, string> & LegacyThemePresetPalette;
  themeColorLight?: string;
  themeColorDark?: string;
};
