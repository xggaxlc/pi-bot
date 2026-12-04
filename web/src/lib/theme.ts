import { useCallback, useEffect, useSyncExternalStore } from 'react';

export type ThemeMode = 'auto' | 'light' | 'dark';
export type ThemePresetId = 'warm-neutral' | 'cool-slate' | 'ocean-indigo' | 'plum-violet';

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
  light: ThemePresetPalette;
  dark: ThemePresetPalette;
  themeColorLight: string;
  themeColorDark: string;
}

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
    radii: { sm: 8, md: 12, lg: 16 },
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
    radii: { sm: 10, md: 14, lg: 18 },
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
    radii: { sm: 8, md: 12, lg: 15 },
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
    value === 'plum-violet'
  );
}

function getThemePresetMeta(preset: ThemePresetId): ThemePresetMeta {
  return THEME_PRESETS.find((item) => item.id === preset) ?? THEME_PRESETS[0];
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
  if (typeof document === 'undefined') return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const presetMeta = getThemePresetMeta(preset);
    meta.setAttribute('content', isDark ? presetMeta.themeColorDark : presetMeta.themeColorLight);
  }
}

export function applyThemeToDocument(mode: ThemeMode, systemDark?: boolean): boolean {
  const isDark = resolveIsDark(mode, systemDark);
  if (typeof document === 'undefined') return isDark;

  const root = document.documentElement;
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
  if (typeof document === 'undefined') return;

  const root = document.documentElement;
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
