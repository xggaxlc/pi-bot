import { isPresetSelection, type PresetSelection, type SkinPresetId } from './skins/packs';
import type { ImAccentId } from './skins/imessage';

export type ThemeMode = 'auto' | 'light' | 'dark';
export type MotionId = 'ios' | 'calm' | 'off';
export type IconSurfacePref = 'theme' | 'frameless' | 'solid' | 'tinted-duotone' | 'mono-hairline' | 'soft-card' | 'circle';
export type IconShapePref = 'theme' | 'rounded' | 'squircle' | 'circle';
export type FontScale = 90 | 100 | 110;

export interface SkinPrefs {
  /** Selected preset ('base' = platform native, or one of 8 packs) */
  preset: PresetSelection;
  /** null = follow theme default (imessage on, others off) */
  assistantBubble: boolean | null;
  /** Mobile full-width layout (hides assistant avatar on <768px). Default true per user request. */
  mobileFullWidth: boolean;
  glass: boolean;
  motion: MotionId;
  /** 'imessage' only */
  accent: ImAccentId;
  iconSurface: IconSurfacePref;
  iconShape: IconShapePref;
  fontScale: FontScale;
  /** Floating quick switcher pill — default false (hidden) */
  showSwitcher: boolean;
}

export const STORAGE_KEY = 'pibot:app-skins:prefs';
export const SKIN_BOOT_KEY = 'pibot:skin-boot';
export const THEME_MODE_KEY = 'pibot:theme';
export const THEME_PRESET_KEY = 'pibot:theme-preset';

export const MOTION_IDS: readonly MotionId[] = ['ios', 'calm', 'off'];
export const ACCENT_IDS: readonly ImAccentId[] = ['blue', 'green', 'purple', 'orange'];
export const ICON_SURFACES: readonly IconSurfacePref[] = ['theme', 'frameless', 'solid', 'tinted-duotone', 'mono-hairline', 'soft-card', 'circle'];
export const ICON_SHAPES: readonly IconShapePref[] = ['theme', 'rounded', 'squircle', 'circle'];
export const FONT_SCALES: readonly FontScale[] = [90, 100, 110];

export const DEFAULT_SKIN_PRESET: SkinPresetId = 'imessage';

export function defaultPrefs(config?: Record<string, unknown>): SkinPrefs {
  const cfgPreset = config?.defaultSkin ?? config?.defaultPreset;
  const preset: PresetSelection = isPresetSelection(cfgPreset) ? cfgPreset : DEFAULT_SKIN_PRESET;
  const accent = ACCENT_IDS.includes(config?.defaultAccent as ImAccentId)
    ? (config?.defaultAccent as ImAccentId)
    : 'blue';
  return {
    preset,
    assistantBubble: null,
    mobileFullWidth: true,
    glass: true,
    motion: 'ios',
    accent,
    iconSurface: 'theme',
    iconShape: 'theme',
    fontScale: 100,
    showSwitcher: typeof config?.showSwitcher === 'boolean' ? config.showSwitcher : false,
  };
}

export function sanitizePrefs(raw: unknown, fallback: SkinPrefs): SkinPrefs {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const obj = raw as Record<string, unknown>;
  // Migrate v0.1.x `skin` field if present
  const rawPreset = obj.preset ?? (typeof obj.skin === 'string' ? (obj.skin === 'off' ? 'base' : obj.skin) : undefined);
  const preset = isPresetSelection(rawPreset) ? rawPreset : fallback.preset;
  const motion = MOTION_IDS.includes(obj.motion as MotionId) ? (obj.motion as MotionId) : fallback.motion;
  const accent = ACCENT_IDS.includes(obj.accent as ImAccentId) ? (obj.accent as ImAccentId) : fallback.accent;
  const iconSurface = ICON_SURFACES.includes(obj.iconSurface as IconSurfacePref)
    ? (obj.iconSurface as IconSurfacePref)
    : fallback.iconSurface;
  const iconShape = ICON_SHAPES.includes(obj.iconShape as IconShapePref)
    ? (obj.iconShape as IconShapePref)
    : fallback.iconShape;
  const fontScale = FONT_SCALES.includes(obj.fontScale as FontScale) ? (obj.fontScale as FontScale) : fallback.fontScale;
  return {
    preset,
    assistantBubble:
      typeof obj.assistantBubble === 'boolean' ? obj.assistantBubble : obj.assistantBubble === null ? null : fallback.assistantBubble,
    mobileFullWidth: typeof obj.mobileFullWidth === 'boolean' ? obj.mobileFullWidth : fallback.mobileFullWidth,
    glass: typeof obj.glass === 'boolean' ? obj.glass : fallback.glass,
    motion,
    accent,
    iconSurface,
    iconShape,
    fontScale,
    showSwitcher: typeof obj.showSwitcher === 'boolean' ? obj.showSwitcher : fallback.showSwitcher,
  };
}

export function loadPrefs(fallback: SkinPrefs): SkinPrefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...fallback };
    return sanitizePrefs(JSON.parse(raw), fallback);
  } catch {
    return { ...fallback };
  }
}

export function savePrefs(prefs: SkinPrefs): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // storage unavailable — session-only
  }
}

export function getStoredThemeMode(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_MODE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'auto') return raw;
  } catch {
    // ignore
  }
  return 'auto';
}

export function resolveIsDark(mode: ThemeMode): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch {
    return false;
  }
}
