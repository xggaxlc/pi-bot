import { useCallback, useEffect, useState } from 'react';

export type ThemeMode = 'auto' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'pibot:theme';
export const THEME_COLOR_LIGHT = '#f5f3ee';
export const THEME_COLOR_DARK = '#111110';

const THEME_MODES: readonly ThemeMode[] = ['auto', 'light', 'dark'];
const listeners = new Set<(mode: ThemeMode) => void>();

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
    return isValidThemeMode(raw) ? raw : 'auto';
  } catch {
    return 'auto';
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

export function setStoredTheme(mode: ThemeMode): boolean {
  const normalized: ThemeMode = isValidThemeMode(mode) ? mode : 'auto';
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage failures (e.g. private browsing / quota exceeded)
    }
  }
  const isDark = applyThemeToDocument(normalized);
  for (const listener of listeners) {
    listener(normalized);
  }
  return isDark;
}

export function nextThemeMode(current: ThemeMode): ThemeMode {
  const index = THEME_MODES.indexOf(current);
  return THEME_MODES[(index + 1) % THEME_MODES.length];
}

export interface UseThemeModeResult {
  mode: ThemeMode;
  isDark: boolean;
  setMode: (next: ThemeMode) => void;
  cycleMode: () => void;
}

/**
 * SSR-safe theme mode hook.
 * Initial render never touches `window` or `document` when running on the server;
 * client hydration syncs with `localStorage` and `prefers-color-scheme`.
 */
export function useThemeMode(): UseThemeModeResult {
  const [mode, setModeState] = useState<ThemeMode>(() => getStoredTheme());
  const [systemDark, setSystemDark] = useState<boolean>(() => getSystemPrefersDark());

  useEffect(() => {
    const sync = () => {
      const current = getStoredTheme();
      const prefersDark = getSystemPrefersDark();
      setModeState(current);
      setSystemDark(prefersDark);
      applyThemeToDocument(current, prefersDark);
    };

    sync();

    const handleInternal = (next: ThemeMode) => {
      setModeState(next);
      setSystemDark(getSystemPrefersDark());
    };
    listeners.add(handleInternal);

    const handleStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY || event.key === null) {
        sync();
      }
    };
    window.addEventListener('storage', handleStorage);

    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const handleMediaChange = (event: MediaQueryListEvent) => {
      setSystemDark(event.matches);
      applyThemeToDocument(getStoredTheme(), event.matches);
    };

    if (media) {
      if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', handleMediaChange);
      } else if (typeof media.addListener === 'function') {
        media.addListener(handleMediaChange);
      }
    }

    return () => {
      listeners.delete(handleInternal);
      window.removeEventListener('storage', handleStorage);
      if (media) {
        if (typeof media.removeEventListener === 'function') {
          media.removeEventListener('change', handleMediaChange);
        } else if (typeof media.removeListener === 'function') {
          media.removeListener(handleMediaChange);
        }
      }
    };
  }, []);

  const setMode = useCallback((next: ThemeMode) => {
    setStoredTheme(next);
  }, []);

  const cycleMode = useCallback(() => {
    setStoredTheme(nextThemeMode(getStoredTheme()));
  }, []);

  const isDark = resolveIsDark(mode, systemDark);
  return { mode, isDark, setMode, cycleMode };
}
