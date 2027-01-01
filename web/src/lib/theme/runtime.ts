import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { BASE_THEME_PACK, BASE_PALETTE_COMPAT } from './base-pack';
import { resolvePackVars } from './tokens';
import type {
  ThemeMode,
  ThemePack,
  ThemePresetId,
  ThemePresetMeta,
} from './types';
import {
  UNREGISTERED_THEME_PACK_GRACE_MS,
  seedBootVarNames,
  removeTrackedInlineVars,
  nonEmptyVars,
  readStoredBootSnapshot,
  hasSnapshotTokens,
  snapshotMatchesPreset,
  clearBootSnapshotStorage,
  removeBootStyleElement,
} from './boot';
import {
  THEME_COLOR_LIGHT,
  THEME_COLOR_DARK,
  applyInlineVarsToRoot,
  clearSkinDatasetAttrs,
  getThemeDocumentRoot,
  hasThemePackVars,
  setSkinMotionOff,
  syncDocumentThemeColor,
  syncThemePackStyle,
} from './domApply';
import {
  getEffectivePack,
  getRegisteredThemePacks,
  isValidThemeMode,
  isValidThemePreset,
  notifySubscribers,
  pushThemePackEntry,
} from './packRegistry';
import { createBootSnapshotState, persistThemeBootSnapshotImpl } from './bootSnapshot';

export const THEME_STORAGE_KEY = 'pibot:theme';
export const DEFAULT_THEME_PRESET: ThemePresetId = 'base';
export const THEME_PRESET_STORAGE_KEY = 'pibot:theme-preset';

export {
  THEME_COLOR_LIGHT,
  THEME_COLOR_DARK,
  isValidThemeMode,
  isValidThemePreset,
  getRegisteredThemePacks,
};

export {
  SKIN_BOOT_STORAGE_KEY,
  THEME_TOKENS_STORAGE_KEY,
  SKIN_BOOT_CSS_STORAGE_KEY,
  SKIN_BOOT_STYLE_ID,
  SKIN_BOOT_MAX_BYTES,
  SKIN_BOOT_CSS_MAX_BYTES,
  UNREGISTERED_THEME_PACK_GRACE_MS,
} from './boot';

export const BASE_FALLBACK_THEME_PACK: ThemePack = BASE_THEME_PACK;

const BASE_LEGACY_COMPAT_PRESET: ThemePresetMeta = {
  ...BASE_THEME_PACK,
  radii: { sm: 6, md: 8, lg: 10, xs: '4px', xl: '12px', '2xl': '12px' },
  iconPack: BASE_THEME_PACK.iconPack ?? { surface: 'frameless' },
  light: { ...BASE_THEME_PACK.light, ...BASE_PALETTE_COMPAT.lightPalette },
  dark: { ...BASE_THEME_PACK.dark, ...BASE_PALETTE_COMPAT.darkPalette },
  themeColorLight: BASE_PALETTE_COMPAT.themeColorLight,
  themeColorDark: BASE_PALETTE_COMPAT.themeColorDark,
};

export const THEME_PRESETS: readonly ThemePresetMeta[] = [BASE_LEGACY_COMPAT_PRESET];

const THEME_MODES: readonly ThemeMode[] = ['auto', 'light', 'dark'];
const modeListeners = new Set<() => void>();
const presetListeners = new Set<() => void>();
const registryListeners = new Set<() => void>();

let fallbackMode: ThemeMode = 'auto';
let storageFailed = false;
let fallbackPreset: ThemePresetId = DEFAULT_THEME_PRESET;
let presetStorageFailed = false;
let globalListenersAttached = false;
const appliedVarNames = new Set<string>();
const bootSnapshotState = createBootSnapshotState();
let unregisteredGraceTimer: ReturnType<typeof setTimeout> | null = null;
let unregisteredGracePreset: string | null = null;
let fallbackSettledPreset: string | null = null;

function clearUnregisteredGraceTimer(): void {
  if (unregisteredGraceTimer !== null) {
    clearTimeout(unregisteredGraceTimer);
    unregisteredGraceTimer = null;
  }
  unregisteredGracePreset = null;
}

/**
 * 立即落地最终回落态（不等宽限计时器）：
 * 取消未注册宽限计时器、移除内联快照变量与临时/包样式表、重置 data-theme-preset 为 'base'、
 * 清除其余 data-skin-* 属性并显式置 data-skin-motion="off"，同时清空启动快照（保留 localStorage preset 键以便插件恢复）。
 */
export function settleThemeFallbackNow(): void {
  clearUnregisteredGraceTimer();
  const currentPreset = getStoredThemePreset();
  fallbackSettledPreset = currentPreset !== DEFAULT_THEME_PRESET ? currentPreset : null;
  bootSnapshotState.externalBootAttrs = {};
  bootSnapshotState.externalFallbackCss = undefined;
  const isDark = resolveIsDark(getStoredTheme(), getSystemPrefersDark());
  const root = getThemeDocumentRoot();
  if (root) {
    removeTrackedInlineVars(root, appliedVarNames);
    syncThemePackStyle(undefined);
    removeBootStyleElement();
    root.dataset.themePreset = DEFAULT_THEME_PRESET;
    clearSkinDatasetAttrs(root);
    setSkinMotionOff(root);
    syncDocumentThemeColor(
      resolvePackVars(BASE_FALLBACK_THEME_PACK, 'light'),
      resolvePackVars(BASE_FALLBACK_THEME_PACK, 'dark'),
      isDark,
    );
  }
  clearBootSnapshotStorage(DEFAULT_THEME_PRESET);
}

function scheduleUnregisteredGraceTimer(preset: string, graceMs: number): void {
  if (unregisteredGraceTimer !== null && unregisteredGracePreset === preset) return;
  clearUnregisteredGraceTimer();
  if (typeof setTimeout !== 'function') return;
  unregisteredGracePreset = preset;
  unregisteredGraceTimer = setTimeout(() => {
    unregisteredGraceTimer = null;
    unregisteredGracePreset = null;
    const currentPreset = getStoredThemePreset();
    if (currentPreset !== preset || getEffectivePack(currentPreset)) {
      applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
      return;
    }
    settleThemeFallbackNow();
  }, Math.max(0, graceMs));
  const timerWithUnref = unregisteredGraceTimer as unknown as { unref?: () => void } | null;
  if (timerWithUnref && typeof timerWithUnref.unref === 'function') timerWithUnref.unref();
}

/**
 * 按 id 取主题包；不传 id 时取当前生效主题包（当前 id 未注册时回落平台兜底 BASE_THEME_PACK）。
 */
export function getThemePack(id?: string): ThemePack | undefined {
  if (id !== undefined) return getEffectivePack(id);
  return getEffectivePack(getStoredThemePreset()) ?? BASE_FALLBACK_THEME_PACK;
}

function applyAndNotifyRegistryChange(): void {
  applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
  notifySubscribers(registryListeners);
  notifySubscribers(presetListeners);
}

/**
 * 注册主题包（内置主题包插件与第三方皮肤插件共用）。
 * 同一 id 重复注册时后注册者生效；注销后自动恢复前一个仍在注册的有效项。
 */
export function registerThemePack(pack: ThemePack): () => void {
  const entry = pushThemePackEntry(pack);
  if (entry.id === fallbackSettledPreset) fallbackSettledPreset = null;
  if (entry.id === getStoredThemePreset()) clearUnregisteredGraceTimer();
  applyAndNotifyRegistryChange();

  return () => {
    if (!entry.dispose()) return;
    if (entry.id === getStoredThemePreset()) {
      clearUnregisteredGraceTimer();
      clearBootSnapshotStorage(DEFAULT_THEME_PRESET);
    }
    applyAndNotifyRegistryChange();
  };
}

export function subscribeThemePacks(listener: () => void): () => void {
  registryListeners.add(listener);
  ensureGlobalListeners();
  return () => {
    registryListeners.delete(listener);
    teardownGlobalListenersIfIdle();
  };
}

export function useThemePacks(): readonly ThemePack[] {
  return useSyncExternalStore(subscribeThemePacks, getRegisteredThemePacks, () => []);
}

function subscribeActivePack(listener: () => void): () => void {
  presetListeners.add(listener);
  registryListeners.add(listener);
  ensureGlobalListeners();
  return () => {
    presetListeners.delete(listener);
    registryListeners.delete(listener);
    teardownGlobalListenersIfIdle();
  };
}

export function useActiveThemePack(): ThemePack | undefined {
  return useSyncExternalStore(subscribeActivePack, () => getEffectivePack(getStoredThemePreset()), () => undefined);
}

function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return false;
  }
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

export function hasExplicitStoredThemePreset(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    return isValidThemePreset(store?.getItem(THEME_PRESET_STORAGE_KEY));
  } catch {
    return false;
  }
}

export function getStoredThemePreset(): string {
  if (typeof window === 'undefined') return fallbackPreset;
  try {
    const raw = window.localStorage.getItem(THEME_PRESET_STORAGE_KEY);
    if (isValidThemePreset(raw)) return raw.trim();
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

export function persistThemeBootSnapshot(extraAttrs?: Record<string, string>, extraCss?: string): void {
  const preset = getStoredThemePreset();
  persistThemeBootSnapshotImpl({
    state: bootSnapshotState,
    preset,
    defaultPreset: DEFAULT_THEME_PRESET,
    registeredPack: getEffectivePack(preset),
    extraAttrs,
    extraCss,
  });
}

export function applyThemeToDocument(
  mode: ThemeMode,
  systemDark?: boolean,
  options?: { unregisteredGraceMs?: number; persistSnapshot?: boolean },
): boolean {
  const normalizedMode: ThemeMode = isValidThemeMode(mode) ? mode : 'auto';
  const isDark = resolveIsDark(normalizedMode, systemDark);
  const preset = getStoredThemePreset();
  const registeredPack = getEffectivePack(preset);
  const root = getThemeDocumentRoot();
  if (!root) return isDark;

  const isFallbackSettled = !registeredPack && preset !== DEFAULT_THEME_PRESET && fallbackSettledPreset === preset;
  seedBootVarNames(appliedVarNames);
  root.classList.toggle('dark', isDark);
  root.dataset.theme = normalizedMode;
  root.dataset.themePreset = isFallbackSettled ? DEFAULT_THEME_PRESET : preset;
  root.style.colorScheme = isDark ? 'dark' : 'light';

  const applyVars = (vars: Record<string, string>) => applyInlineVarsToRoot(root.style, appliedVarNames, vars);
  const syncBaseColor = () =>
    syncDocumentThemeColor(
      resolvePackVars(BASE_FALLBACK_THEME_PACK, 'light'),
      resolvePackVars(BASE_FALLBACK_THEME_PACK, 'dark'),
      isDark,
    );

  if (registeredPack) {
    clearUnregisteredGraceTimer();
    const varsPack = hasThemePackVars(registeredPack, DEFAULT_THEME_PRESET) ? registeredPack : BASE_FALLBACK_THEME_PACK;
    applyVars(varsPack === registeredPack ? resolvePackVars(registeredPack, isDark ? 'dark' : 'light') : {});
    syncDocumentThemeColor(resolvePackVars(varsPack, 'light'), resolvePackVars(varsPack, 'dark'), isDark);
    syncThemePackStyle(registeredPack);
    if (options?.persistSnapshot !== false) persistThemeBootSnapshot();
    return isDark;
  }

  if (isFallbackSettled) {
    clearUnregisteredGraceTimer();
    clearSkinDatasetAttrs(root);
    setSkinMotionOff(root);
    applyVars({});
    syncThemePackStyle(undefined);
    removeBootStyleElement();
    syncBaseColor();
    return isDark;
  }

  const storedSnapshot = preset !== DEFAULT_THEME_PRESET ? readStoredBootSnapshot() : null;
  if (preset !== DEFAULT_THEME_PRESET && hasSnapshotTokens(storedSnapshot) && snapshotMatchesPreset(storedSnapshot, preset)) {
    const snapLight = nonEmptyVars(storedSnapshot?.light);
    const snapDark = nonEmptyVars(storedSnapshot?.dark);
    const bag = isDark
      ? (Object.keys(snapDark).length ? snapDark : snapLight)
      : (Object.keys(snapLight).length ? snapLight : snapDark);
    applyVars(bag);
    syncDocumentThemeColor(snapLight, snapDark, isDark);
    if (options?.persistSnapshot !== false) persistThemeBootSnapshot();
    scheduleUnregisteredGraceTimer(preset, options?.unregisteredGraceMs ?? UNREGISTERED_THEME_PACK_GRACE_MS);
    return isDark;
  }

  if (preset !== DEFAULT_THEME_PRESET) {
    applyVars({});
    syncThemePackStyle(undefined);
    removeBootStyleElement();
    syncBaseColor();
    scheduleUnregisteredGraceTimer(preset, options?.unregisteredGraceMs ?? UNREGISTERED_THEME_PACK_GRACE_MS);
    return isDark;
  }

  clearUnregisteredGraceTimer();
  applyVars({});
  syncThemePackStyle(undefined);
  removeBootStyleElement();
  syncBaseColor();
  if (options?.persistSnapshot !== false) {
    const isExplicitBase = presetStorageFailed || hasExplicitStoredThemePreset();
    if (isExplicitBase) clearBootSnapshotStorage(DEFAULT_THEME_PRESET);
  }
  return isDark;
}

export function applyThemePresetToDocument(preset: ThemePresetId, mode?: ThemeMode): void {
  setStoredThemePreset(preset);
  if (mode !== undefined && isValidThemeMode(mode)) {
    applyThemeToDocument(mode, getSystemPrefersDark());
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
  const normalized: ThemePresetId = isValidThemePreset(preset) ? preset.trim() : DEFAULT_THEME_PRESET;
  if (normalized !== fallbackPreset) {
    bootSnapshotState.externalFallbackCss = undefined;
    bootSnapshotState.externalBootAttrs = {};
  }
  fallbackSettledPreset = null;
  fallbackPreset = normalized;
  presetStorageFailed = false;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(THEME_PRESET_STORAGE_KEY, normalized);
    } catch {
      presetStorageFailed = true;
    }
  }
  applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
  notifySubscribers(presetListeners);
}

export function nextThemeMode(current: ThemeMode): ThemeMode {
  const index = THEME_MODES.indexOf(current);
  return THEME_MODES[(index + 1) % THEME_MODES.length];
}

function handleStorageEvent(event: StorageEvent): void {
  const themeChanged = event.key === THEME_STORAGE_KEY || event.key === null;
  const presetChanged = event.key === THEME_PRESET_STORAGE_KEY || event.key === null;
  if (!themeChanged && !presetChanged) return;
  if (themeChanged && event.newValue === null) {
    fallbackMode = 'auto';
    storageFailed = false;
  }
  if (presetChanged) {
    fallbackSettledPreset = null;
    if (event.newValue === null) {
      fallbackPreset = DEFAULT_THEME_PRESET;
      presetStorageFailed = false;
    }
  }
  applyThemeToDocument(getStoredTheme(), getSystemPrefersDark(), { persistSnapshot: event.key !== null });
  if (themeChanged) notifySubscribers(modeListeners);
  if (presetChanged) notifySubscribers(presetListeners);
}

function handleMediaChange(event: MediaQueryListEvent): void {
  applyThemeToDocument(getStoredTheme(), event.matches);
  notifySubscribers(modeListeners);
}

function ensureGlobalListeners(): void {
  if (globalListenersAttached || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  globalListenersAttached = true;
  window.addEventListener('storage', handleStorageEvent);
  const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  if (media) {
    if (typeof media.addEventListener === 'function') media.addEventListener('change', handleMediaChange);
    else if (typeof media.addListener === 'function') media.addListener(handleMediaChange);
  }
}

function teardownGlobalListenersIfIdle(): void {
  if (!globalListenersAttached || typeof window === 'undefined') return;
  if (modeListeners.size > 0 || presetListeners.size > 0 || registryListeners.size > 0) return;
  globalListenersAttached = false;
  window.removeEventListener('storage', handleStorageEvent);
  const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  if (media) {
    if (typeof media.removeEventListener === 'function') media.removeEventListener('change', handleMediaChange);
    else if (typeof media.removeListener === 'function') media.removeListener(handleMediaChange);
  }
}

function subscribeTheme(listener: () => void): () => void {
  modeListeners.add(listener);
  ensureGlobalListeners();
  return () => {
    modeListeners.delete(listener);
    teardownGlobalListenersIfIdle();
  };
}

function subscribeThemePreset(listener: () => void): () => void {
  presetListeners.add(listener);
  registryListeners.add(listener);
  ensureGlobalListeners();
  return () => {
    presetListeners.delete(listener);
    registryListeners.delete(listener);
    teardownGlobalListenersIfIdle();
  };
}

export interface UseThemeModeResult {
  mode: ThemeMode;
  isDark: boolean;
  setMode: (next: ThemeMode) => void;
  cycleMode: () => void;
}

export function useThemeMode(): UseThemeModeResult {
  const mode = useSyncExternalStore(subscribeTheme, getStoredTheme, () => 'auto' as ThemeMode);
  const systemDark = useSyncExternalStore(subscribeTheme, getSystemPrefersDark, () => false);
  useEffect(() => {
    applyThemeToDocument(mode, systemDark);
  }, [mode, systemDark]);
  const setMode = useCallback((next: ThemeMode) => setStoredTheme(next), []);
  const cycleMode = useCallback(() => setStoredTheme(nextThemeMode(getStoredTheme())), []);
  return { mode, isDark: resolveIsDark(mode, systemDark), setMode, cycleMode };
}

export function useThemePreset(): { preset: string; setPreset: (next: string) => void } {
  const preset = useSyncExternalStore(subscribeThemePreset, getStoredThemePreset, () => DEFAULT_THEME_PRESET);
  useEffect(() => {
    applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
  }, [preset]);
  const setPreset = useCallback((next: string) => setStoredThemePreset(next), []);
  return { preset, setPreset };
}

export function useThemePack(): ThemePack {
  return useActiveThemePack() ?? BASE_FALLBACK_THEME_PACK;
}

export function refreshThemeAfterExternalSkinChange(): void {
  applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
}
