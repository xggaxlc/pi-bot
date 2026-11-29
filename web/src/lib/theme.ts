import { useCallback, useEffect, useSyncExternalStore } from 'react';

export type ThemeMode = 'auto' | 'light' | 'dark';
export type ThemePresetId = 'warm-neutral' | 'cool-slate' | 'ocean-indigo' | 'botanical-sage';

export interface ThemePresetMeta {
  id: ThemePresetId;
  label: string;
  description: string;
  light: {
    canvas: string;
    surface: string;
    accent: string;
    userBubble: string;
  };
  dark: {
    canvas: string;
    surface: string;
    accent: string;
    userBubble: string;
  };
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
    light: {
      canvas: '#f5f3ee',
      surface: '#fcfbf8',
      accent: '#059669',
      userBubble: '#e3f2eb',
    },
    dark: {
      canvas: '#111110',
      surface: '#181816',
      accent: '#10b981',
      userBubble: '#162e24',
    },
    themeColorLight: '#f5f3ee',
    themeColorDark: '#111110',
  },
  {
    id: 'cool-slate',
    label: '极简冷灰',
    description: '冷峻利落的石板灰层阶与钴蓝主色',
    light: {
      canvas: '#f1f5f9',
      surface: '#ffffff',
      accent: '#2563eb',
      userBubble: '#e0ecff',
    },
    dark: {
      canvas: '#0b0f14',
      surface: '#12171f',
      accent: '#60a5fa',
      userBubble: '#172740',
    },
    themeColorLight: '#f1f5f9',
    themeColorDark: '#0b0f14',
  },
  {
    id: 'ocean-indigo',
    label: '深海靛蓝',
    description: '澄净冰蓝浅底与深邃夜海靛蓝配色',
    light: {
      canvas: '#eef2f9',
      surface: '#f8faff',
      accent: '#4f46e5',
      userBubble: '#e2e7ff',
    },
    dark: {
      canvas: '#090d1a',
      surface: '#101629',
      accent: '#818cf8',
      userBubble: '#1b254b',
    },
    themeColorLight: '#eef2f9',
    themeColorDark: '#090d1a',
  },
  {
    id: 'botanical-sage',
    label: '松烟鼠尾',
    description: '松烟青灰与鼠尾草绿的静谧自然色调',
    light: {
      canvas: '#eff3ef',
      surface: '#f8faf7',
      accent: '#2f7d5c',
      userBubble: '#dcebe0',
    },
    dark: {
      canvas: '#0d1310',
      surface: '#141c18',
      accent: '#5ec28f',
      userBubble: '#193025',
    },
    themeColorLight: '#eff3ef',
    themeColorDark: '#0d1310',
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
    value === 'botanical-sage'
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
