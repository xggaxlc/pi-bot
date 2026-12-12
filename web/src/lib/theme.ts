import { useCallback, useEffect, useSyncExternalStore } from 'react';

export type ThemeMode = 'auto' | 'light' | 'dark';
export type ThemePresetId =
  | 'warm-neutral'
  | 'cool-slate'
  | 'ocean-indigo'
  | 'plum-violet'
  | 'air-editorial';

export type ThemeBotIconSurface = 'solid' | 'tinted-duotone' | 'mono-hairline';

export interface ThemeIconPackConfig {
  /** Bot 头像图标容器渲染风格：solid 实底反白 / tinted-duotone 轻浅色底双色调 / mono-hairline 单色发丝描边 */
  surface: ThemeBotIconSurface;
  /** 图标描边粗细比例（默认 1） */
  strokeScale?: number;
  /** tinted-duotone 模式下 SVG 内部双色调填充透明度 */
  duotoneFillOpacity?: number;
}

export interface ThemeChromeConfig {
  /** 是否在决策/审批卡片顶部启用 2px 轻盈叙事强调细条 */
  cardTopAccent?: boolean;
}

export interface ThemePresetPalette {
  canvas: string;
  sidebar: string;
  surface: string;
  accent: string;
  userBubble: string;
  code: string;
  border: string;
}

export interface ThemePresetMeta {
  id: ThemePresetId;
  label: string;
  description: string;
  radii: {
    sm: number;
    md: number;
    lg: number;
  };
  iconPack: ThemeIconPackConfig;
  chrome?: ThemeChromeConfig;
  light: ThemePresetPalette;
  dark: ThemePresetPalette;
  themeColorLight: string;
  themeColorDark: string;
}

export type ThemePack = ThemePresetMeta;

export const THEME_STORAGE_KEY = 'pibot:theme';
export const THEME_COLOR_LIGHT = '#f5f3ee';
export const THEME_COLOR_DARK = '#111110';

export const DEFAULT_THEME_PRESET: ThemePresetId = 'warm-neutral';
export const THEME_PRESET_STORAGE_KEY = 'pibot:theme-preset';

export const THEME_PRESETS: readonly ThemePresetMeta[] = [
  {
    id: 'warm-neutral',
    label: '暖调纸墨',
    description: '暖米灰纸感画布与克制翡翠绿强调',
    radii: { sm: 6, md: 8, lg: 10 },
    iconPack: { surface: 'solid' },
    light: {
      canvas: '#f5f3ee',
      sidebar: '#edeae2',
      surface: '#fcfbf8',
      accent: '#059669',
      userBubble: '#e3f2eb',
      code: '#191816',
      border: 'rgba(24, 23, 21, 0.17)',
    },
    dark: {
      canvas: '#111110',
      sidebar: '#141311',
      surface: '#181816',
      accent: '#10b981',
      userBubble: '#162e24',
      code: '#191816',
      border: 'rgba(242, 240, 236, 0.18)',
    },
    themeColorLight: '#f5f3ee',
    themeColorDark: '#111110',
  },
  {
    id: 'cool-slate',
    label: '极简纯白',
    description: '纯净雪白工作区与极简发丝分割，近似 Antigravity 的通透桌面质感',
    radii: { sm: 4, md: 6, lg: 8 },
    iconPack: { surface: 'solid' },
    light: {
      canvas: '#fafafa',
      sidebar: '#f6f7f9',
      surface: '#ffffff',
      accent: '#181a20',
      userBubble: '#f1f3f6',
      code: '#13151a',
      border: 'rgba(17, 19, 23, 0.19)',
    },
    dark: {
      canvas: '#0a0b0e',
      sidebar: '#111318',
      surface: '#17191e',
      accent: '#ebedf0',
      userBubble: '#21252d',
      code: '#08090b',
      border: 'rgba(240, 242, 245, 0.22)',
    },
    themeColorLight: '#fafafa',
    themeColorDark: '#0a0b0e',
  },
  {
    id: 'ocean-indigo',
    label: '深海蔚蓝',
    description: '清澈蔚蓝浅底与深潜海蓝夜色调',
    radii: { sm: 7, md: 9, lg: 12 },
    iconPack: { surface: 'solid' },
    light: {
      canvas: '#d8e6f8',
      sidebar: '#e4eefb',
      surface: '#f4f8fe',
      accent: '#1d4ed8',
      userBubble: '#cde0fc',
      code: '#081429',
      border: 'rgba(15, 45, 95, 0.24)',
    },
    dark: {
      canvas: '#060f21',
      sidebar: '#0a1730',
      surface: '#0e1e3d',
      accent: '#38bdf8',
      userBubble: '#193c7a',
      code: '#050e1f',
      border: 'rgba(147, 197, 253, 0.28)',
    },
    themeColorLight: '#d8e6f8',
    themeColorDark: '#060f21',
  },
  {
    id: 'plum-violet',
    label: '暮光紫韵',
    description: '淡紫雾感浅底与黑曜梅紫高对比层次',
    radii: { sm: 5, md: 7, lg: 9 },
    iconPack: { surface: 'solid' },
    light: {
      canvas: '#ece4f8',
      sidebar: '#e5daf6',
      surface: '#faf7ff',
      accent: '#7c3aed',
      userBubble: '#e7d6ff',
      code: '#160d26',
      border: 'rgba(76, 29, 149, 0.29)',
    },
    dark: {
      canvas: '#0e0917',
      sidebar: '#140d21',
      surface: '#1a112b',
      accent: '#a78bfa',
      userBubble: '#36215c',
      code: '#110a1f',
      border: 'rgba(196, 181, 253, 0.32)',
    },
    themeColorLight: '#ece4f8',
    themeColorDark: '#0e0917',
  },
  {
    id: 'air-editorial',
    label: '轻盈叙事',
    description: '空气感浅底、靛蓝微强调，配套双色调平直智能体图标包',
    radii: { sm: 5, md: 6, lg: 8 },
    iconPack: {
      surface: 'tinted-duotone',
      strokeScale: 0.95,
      duotoneFillOpacity: 0.14,
    },
    chrome: {
      cardTopAccent: true,
    },
    light: {
      canvas: '#f3f5fb',
      sidebar: '#f7f8fc',
      surface: '#fdfeff',
      accent: '#4f46e5',
      userBubble: '#eef0ff',
      code: '#141624',
      border: 'rgba(19, 23, 43, 0.19)',
    },
    dark: {
      canvas: '#0c0e16',
      sidebar: '#121521',
      surface: '#161a28',
      accent: '#818cf8',
      userBubble: '#23284a',
      code: '#090b12',
      border: 'rgba(203, 213, 245, 0.24)',
    },
    themeColorLight: '#f3f5fb',
    themeColorDark: '#0c0e16',
  },
] as const;

const THEME_MODES: readonly ThemeMode[] = ['auto', 'light', 'dark'];
const modeListeners = new Set<() => void>();
const presetListeners = new Set<() => void>();

let fallbackMode: ThemeMode = 'auto';
let storageFailed = false;
let fallbackPreset: ThemePresetId = DEFAULT_THEME_PRESET;
let presetStorageFailed = false;
let globalListenersAttached = false;

export function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === 'auto' || value === 'light' || value === 'dark';
}

export function isValidThemePreset(value: unknown): value is ThemePresetId {
  return (
    value === 'warm-neutral' ||
    value === 'cool-slate' ||
    value === 'ocean-indigo' ||
    value === 'plum-violet' ||
    value === 'air-editorial'
  );
}

function getThemePresetMeta(preset: ThemePresetId): ThemePresetMeta {
  return THEME_PRESETS.find((item) => item.id === preset) ?? THEME_PRESETS[0];
}

export function getThemePack(preset: ThemePresetId): ThemePack {
  return getThemePresetMeta(preset);
}

function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function getStoredTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'auto';
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (isValidThemeMode(raw)) return raw;
    return storageFailed ? fallbackMode : 'auto';
  } catch {
    return fallbackMode;
  }
}

export function getStoredThemePreset(): ThemePresetId {
  if (typeof window === 'undefined') return DEFAULT_THEME_PRESET;
  try {
    const raw = window.localStorage.getItem(THEME_PRESET_STORAGE_KEY);
    if (isValidThemePreset(raw)) return raw;
    return presetStorageFailed ? fallbackPreset : DEFAULT_THEME_PRESET;
  } catch {
    return fallbackPreset;
  }
}

export function resolveIsDark(mode: ThemeMode, systemDark?: boolean): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return systemDark ?? getSystemPrefersDark();
}

function syncDocumentThemeColor(preset: ThemePresetId, isDark: boolean): void {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const presetMeta = getThemePresetMeta(preset);
    meta.setAttribute('content', isDark ? presetMeta.themeColorDark : presetMeta.themeColorLight);
  }
}

/**
 * 真正能写主题的 `<html>`。
 *
 * SSR 没有 `document`；测试里的最小 DOM 桩可能只有空 `documentElement`（没有 `dataset` / `classList` /
 * `style`）。这些宿主下返回 null，调用方直接跳过写 DOM —— 主题状态本身已写进内存与 localStorage，
 * 少写一次属性不该让整棵组件树崩掉。**不用 try/catch 兜**：缺什么就判什么，出别的错照样炸出来。
 */
function getThemeDocumentRoot(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const root = document.documentElement;
  if (!root || !root.classList || !root.dataset || !root.style) return null;
  return root;
}

export function applyThemeToDocument(mode: ThemeMode, systemDark?: boolean): boolean {
  const isDark = resolveIsDark(mode, systemDark);
  const root = getThemeDocumentRoot();
  if (!root) return isDark;

  const preset = getStoredThemePreset();
  root.classList.toggle('dark', isDark);
  root.dataset.theme = mode;
  root.dataset.themePreset = preset;
  root.style.colorScheme = isDark ? 'dark' : 'light';

  syncDocumentThemeColor(preset, isDark);
  return isDark;
}

export function applyThemePresetToDocument(preset: ThemePresetId, mode?: ThemeMode): void {
  const normalized = isValidThemePreset(preset) ? preset : DEFAULT_THEME_PRESET;
  const root = getThemeDocumentRoot();
  if (!root) return;

  root.dataset.themePreset = normalized;

  const storedMode = getStoredTheme();
  const effectiveMode =
    mode ??
    (storedMode !== 'auto'
      ? storedMode
      : isValidThemeMode(root.dataset?.theme)
        ? root.dataset.theme
        : 'auto');
  const isDark = resolveIsDark(effectiveMode);
  syncDocumentThemeColor(normalized, isDark);
}

function notifySubscribers(listeners: Set<() => void>): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setStoredTheme(mode: ThemeMode): boolean {
  const normalized: ThemeMode = isValidThemeMode(mode) ? mode : 'auto';
  fallbackMode = normalized;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, normalized);
      storageFailed = false;
    } catch {
      storageFailed = true;
    }
  }
  const isDark = applyThemeToDocument(normalized);
  notifySubscribers(modeListeners);
  return isDark;
}

export function setStoredThemePreset(preset: ThemePresetId): void {
  const normalized: ThemePresetId = isValidThemePreset(preset) ? preset : DEFAULT_THEME_PRESET;
  fallbackPreset = normalized;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(THEME_PRESET_STORAGE_KEY, normalized);
      presetStorageFailed = false;
    } catch {
      presetStorageFailed = true;
    }
  }
  applyThemePresetToDocument(normalized);
  notifySubscribers(presetListeners);
}

export function nextThemeMode(current: ThemeMode): ThemeMode {
  const index = THEME_MODES.indexOf(current);
  return THEME_MODES[(index + 1) % THEME_MODES.length];
}

function handleStorageEvent(event: StorageEvent): void {
  const themeChanged = event.key === THEME_STORAGE_KEY || event.key === null;
  const presetChanged = event.key === THEME_PRESET_STORAGE_KEY || event.key === null;

  if (themeChanged && event.newValue === null) {
    fallbackMode = 'auto';
    storageFailed = false;
  }
  if (presetChanged && event.newValue === null) {
    fallbackPreset = DEFAULT_THEME_PRESET;
    presetStorageFailed = false;
  }

  if (themeChanged) {
    applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
    notifySubscribers(modeListeners);
  } else if (presetChanged) {
    applyThemePresetToDocument(getStoredThemePreset());
  }

  if (presetChanged) {
    notifySubscribers(presetListeners);
  }
}

function handleMediaChange(event: MediaQueryListEvent): void {
  applyThemeToDocument(getStoredTheme(), event.matches);
  notifySubscribers(modeListeners);
}

function ensureGlobalListeners(): void {
  if (globalListenersAttached || typeof window === 'undefined') return;
  globalListenersAttached = true;

  window.addEventListener('storage', handleStorageEvent);
  const media =
    typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  if (media) {
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', handleMediaChange);
    } else if (typeof media.addListener === 'function') {
      media.addListener(handleMediaChange);
    }
  }
}

function teardownGlobalListeners(): void {
  if (!globalListenersAttached || typeof window === 'undefined') return;
  globalListenersAttached = false;

  window.removeEventListener('storage', handleStorageEvent);
  const media =
    typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  if (media) {
    if (typeof media.removeEventListener === 'function') {
      media.removeEventListener('change', handleMediaChange);
    } else if (typeof media.removeListener === 'function') {
      media.removeListener(handleMediaChange);
    }
  }
}

function subscribeListener(listeners: Set<() => void>, listener: () => void): () => void {
  listeners.add(listener);
  ensureGlobalListeners();
  return () => {
    listeners.delete(listener);
    if (modeListeners.size === 0 && presetListeners.size === 0) {
      teardownGlobalListeners();
    }
  };
}

function subscribeTheme(listener: () => void): () => void {
  return subscribeListener(modeListeners, listener);
}

function subscribeThemePreset(listener: () => void): () => void {
  return subscribeListener(presetListeners, listener);
}

const getServerThemeMode = (): ThemeMode => 'auto';
const getServerSystemDark = (): boolean => false;
const getServerThemePreset = (): ThemePresetId => DEFAULT_THEME_PRESET;

export interface UseThemeModeResult {
  mode: ThemeMode;
  isDark: boolean;
  setMode: (next: ThemeMode) => void;
  cycleMode: () => void;
}

/**
 * SSR-safe theme mode hook backed by `useSyncExternalStore`.
 * Server rendering never reads `window` or `document`, while all mounted
 * client components stay synchronously in sync on theme or system changes.
 */
export function useThemeMode(): UseThemeModeResult {
  const mode = useSyncExternalStore(subscribeTheme, getStoredTheme, getServerThemeMode);
  const systemDark = useSyncExternalStore(subscribeTheme, getSystemPrefersDark, getServerSystemDark);

  useEffect(() => {
    applyThemeToDocument(mode, systemDark);
  }, [mode, systemDark]);

  const setMode = useCallback((next: ThemeMode) => {
    setStoredTheme(next);
  }, []);

  const cycleMode = useCallback(() => {
    setStoredTheme(nextThemeMode(getStoredTheme()));
  }, []);

  const isDark = resolveIsDark(mode, systemDark);
  return { mode, isDark, setMode, cycleMode };
}

/**
 * SSR-safe theme preset hook backed by `useSyncExternalStore`.
 * Server rendering always returns `DEFAULT_THEME_PRESET`, while client subscribers
 * stay in sync across components and tabs.
 */
export function useThemePreset(): { preset: ThemePresetId; setPreset: (next: ThemePresetId) => void } {
  const preset = useSyncExternalStore(subscribeThemePreset, getStoredThemePreset, getServerThemePreset);

  useEffect(() => {
    applyThemePresetToDocument(preset);
  }, [preset]);

  const setPreset = useCallback((next: ThemePresetId) => {
    setStoredThemePreset(next);
  }, []);

  return { preset, setPreset };
}

/**
 * SSR-safe hook returning the active ThemePack (palette, radii, iconPack, chrome).
 */
export function useThemePack(): ThemePack {
  const { preset } = useThemePreset();
  return getThemePack(preset);
}
