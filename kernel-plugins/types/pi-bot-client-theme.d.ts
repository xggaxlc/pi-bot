export type ThemeMode = 'auto' | 'light' | 'dark';
export type ThemePresetId = string;
export type ThemeBotIconSurface =
  | 'frameless'
  | 'solid'
  | 'tinted-duotone'
  | 'mono-hairline'
  | 'soft-card'
  | 'circle';
export type ThemeAvatarShape = 'squircle' | 'rounded' | 'circle';

export interface ThemeIconPackConfig {
  surface: ThemeBotIconSurface;
  shape?: ThemeAvatarShape;
  solidFg?: string;
  strokeScale?: number;
  duotoneFillOpacity?: number;
}

export interface ThemeChromeConfig {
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
  css?: string;
}

export interface UseThemeModeResult {
  mode: ThemeMode;
  isDark: boolean;
  setMode: (next: ThemeMode) => void;
  cycleMode: () => void;
}

export interface ThemeApi {
  registerThemePack(pack: ThemePack): () => void;
  getRegisteredThemePacks(): readonly ThemePack[];
  getThemePack(id?: string): ThemePack | undefined;
  subscribeThemePacks(listener: () => void): () => void;
  useThemePacks(): readonly ThemePack[];
  useActiveThemePack(): ThemePack | undefined;
  useThemePack(): ThemePack;
  getStoredThemePreset(): string;
  setStoredThemePreset(id: ThemePresetId): void;
  useThemePreset(): { preset: string; setPreset: (next: string) => void };
  applyThemeToDocument(
    mode: ThemeMode,
    systemDark?: boolean,
    options?: { unregisteredGraceMs?: number; persistSnapshot?: boolean },
  ): boolean;
  applyThemePresetToDocument(preset: ThemePresetId, mode?: ThemeMode): void;
  persistThemeBootSnapshot(extraAttrs?: Record<string, string>, extraCss?: string): void;
  getStoredTheme(): ThemeMode;
  setStoredTheme(mode: ThemeMode): boolean;
  useThemeMode(): UseThemeModeResult;
  resolveIsDark(mode: ThemeMode, systemDark?: boolean): boolean;
  DEFAULT_THEME_PRESET: string;
  THEME_STORAGE_KEY: string;
  THEME_PRESET_STORAGE_KEY: string;
  SKIN_BOOT_STORAGE_KEY: string;
}
