import { useCallback, useEffect, useSyncExternalStore } from 'react';

export type ThemeMode = 'auto' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'pibot:theme';
export const THEME_COLOR_LIGHT = '#f5f3ee';
export const THEME_COLOR_DARK = '#111110';

const THEME_MODES: readonly ThemeMode[] = ['auto', 'light', 'dark'];
const storeListeners = new Set<() => void>();

let fallbackMode: ThemeMode = 'auto';
let storageFailed = false;
let globalListenersAttached = false;

export function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === 'auto' || value === 'light' || value === 'dark';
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

export function resolveIsDark(mode: ThemeMode, systemDark?: boolean): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return systemDark ?? getSystemPrefersDark();
}

export function applyThemeToDocument(mode: ThemeMode, systemDark?: boolean): boolean {
  const isDark = resolveIsDark(mode, systemDark);
  if (typeof document === 'undefined') return isDark;

  const root = document.documentElement;
  root.classList.toggle('dark', isDark);
  root.dataset.theme = mode;
  root.style.colorScheme = isDark ? 'dark' : 'light';

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', isDark ? THEME_COLOR_DARK : THEME_COLOR_LIGHT);
  }
  return isDark;
}

function notifySubscribers(): void {
  for (const listener of storeListeners) {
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
  notifySubscribers();
  return isDark;
}

export function nextThemeMode(current: ThemeMode): ThemeMode {
  const index = THEME_MODES.indexOf(current);
  return THEME_MODES[(index + 1) % THEME_MODES.length];
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key === THEME_STORAGE_KEY || event.key === null) {
    if (event.newValue === null) {
      fallbackMode = 'auto';
      storageFailed = false;
    }
    applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
    notifySubscribers();
  }
}

function handleMediaChange(event: MediaQueryListEvent): void {
  applyThemeToDocument(getStoredTheme(), event.matches);
  notifySubscribers();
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

function subscribeTheme(listener: () => void): () => void {
  storeListeners.add(listener);
  ensureGlobalListeners();
  return () => {
    storeListeners.delete(listener);
    if (storeListeners.size === 0) {
      teardownGlobalListeners();
    }
  };
}

const getServerThemeMode = (): ThemeMode => 'auto';
const getServerSystemDark = (): boolean => false;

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
