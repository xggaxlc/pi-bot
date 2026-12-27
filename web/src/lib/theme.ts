/**
 * 平台主题注册中心入口（向后兼容路径 `web/src/lib/theme.ts`）。
 * 实现位于 `./theme/` 目录下的独立小文件，避免单文件行数膨胀。
 */
export type {
  ThemeMode,
  ThemePresetId,
  ThemeBotIconSurface,
  ThemeAvatarShape,
  ThemeIconPackConfig,
  ThemeChromeConfig,
  ThemeRadiiConfig,
  ThemePackSwatch,
  ThemePack,
  LegacyThemePresetPalette,
  ThemePresetMeta,
} from './theme/types';

export {
  BASE_FALLBACK_THEME_PACK,
  THEME_STORAGE_KEY,
  THEME_COLOR_LIGHT,
  THEME_COLOR_DARK,
  DEFAULT_THEME_PRESET,
  THEME_PRESET_STORAGE_KEY,
  SKIN_BOOT_STORAGE_KEY,
  THEME_TOKENS_STORAGE_KEY,
  SKIN_BOOT_CSS_STORAGE_KEY,
  SKIN_BOOT_STYLE_ID,
  SKIN_BOOT_MAX_BYTES,
  SKIN_BOOT_CSS_MAX_BYTES,
  UNREGISTERED_THEME_PACK_GRACE_MS,
  THEME_PRESETS,
  isValidThemeMode,
  isValidThemePreset,
  getRegisteredThemePacks,
  getThemePack,
  registerThemePack,
  subscribeThemePacks,
  useThemePacks,
  useActiveThemePack,
  getStoredTheme,
  getStoredThemePreset,
  hasExplicitStoredThemePreset,
  resolveIsDark,
  persistThemeBootSnapshot,
  settleThemeFallbackNow,
  applyThemeToDocument,
  applyThemePresetToDocument,
  setStoredTheme,
  setStoredThemePreset,
  nextThemeMode,
  useThemeMode,
  useThemePreset,
  useThemePack,
  refreshThemeAfterExternalSkinChange,
} from './theme/runtime';

export type { UseThemeModeResult } from './theme/runtime';
export { BASE_THEME_PACK } from './theme/base-pack';
