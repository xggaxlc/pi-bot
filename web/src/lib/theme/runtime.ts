import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { BASE_THEME_PACK, BASE_PALETTE_COMPAT } from './base-pack';
import { resolvePackVars, sanitizeTokenDict } from './tokens';
import type {
  ThemeMode,
  ThemePack,
  ThemePresetId,
  ThemePresetMeta,
} from './types';

export const THEME_STORAGE_KEY = 'pibot:theme';
export const THEME_COLOR_LIGHT = BASE_PALETTE_COMPAT.themeColorLight;
export const THEME_COLOR_DARK = BASE_PALETTE_COMPAT.themeColorDark;

export const DEFAULT_THEME_PRESET: ThemePresetId = 'base';
export const THEME_PRESET_STORAGE_KEY = 'pibot:theme-preset';

export const SKIN_BOOT_STORAGE_KEY = 'pibot:skin-boot';
export const THEME_TOKENS_STORAGE_KEY = 'pibot:theme-tokens';
export const SKIN_BOOT_CSS_STORAGE_KEY = 'pibot:skin-boot.css';
export const SKIN_BOOT_STYLE_ID = 'pibot-theme-boot-css';
export const SKIN_BOOT_MAX_BYTES = 40 * 1024;
export const SKIN_BOOT_CSS_MAX_BYTES = 24 * 1024;

export const BASE_FALLBACK_THEME_PACK: ThemePack = BASE_THEME_PACK;

/**
 * 兼容尚未迁移到 `useThemePacks()` 的旧调用方（ThemeSwitcher / CommandPalette）：
 * 仅含 1 个平台兜底占位项，不包含已拆除的 5 套内置预设。
 * 主题选择器请改用 `useThemePacks()` 渲染注册表中的真实主题包。
 */
const BASE_LEGACY_COMPAT_PRESET: ThemePresetMeta = {
  ...BASE_THEME_PACK,
  radii: { sm: 6, md: 8, lg: 10, xs: '4px', xl: '12px', '2xl': '12px' },
  iconPack: BASE_THEME_PACK.iconPack ?? { surface: 'solid' },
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

interface RegistryStackEntry {
  token: object;
  pack: ThemePack;
}

const registryStacks = new Map<string, RegistryStackEntry[]>();
let registeredListSnapshot: readonly ThemePack[] = [];
let registeredListDirty = true;

let fallbackMode: ThemeMode = 'auto';
let storageFailed = false;
let fallbackPreset: ThemePresetId = DEFAULT_THEME_PRESET;
let presetStorageFailed = false;
let globalListenersAttached = false;
const appliedVarNames = new Set<string>();
let bootVarNamesSeeded = false;
let externalBootAttrs: Record<string, string> = {};
let externalBootCss: string | undefined;

function seedBootVarNames(): void {
  if (bootVarNamesSeeded) return;
  bootVarNamesSeeded = true;
  const g = globalThis as unknown as { __PI_BOT_BOOT_VARS__?: unknown };
  if (Array.isArray(g.__PI_BOT_BOOT_VARS__)) {
    for (const name of g.__PI_BOT_BOOT_VARS__) {
      if (typeof name === 'string' && name.startsWith('--')) appliedVarNames.add(name);
    }
  }
}

function notifySubscribers(listeners: Set<() => void>): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // A throwing listener must not break other theme subscribers.
    }
  }
}

export function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === 'auto' || value === 'light' || value === 'dark';
}

/** 非空合法字符串即可（允许异步主题插件稍后注册的 id，不做死白名单限制）。 */
export function isValidThemePreset(value: unknown): value is ThemePresetId {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128;
}

export function getRegisteredThemePacks(): readonly ThemePack[] {
  if (registeredListDirty) {
    const list: ThemePack[] = [];
    for (const stack of registryStacks.values()) {
      const top = stack[stack.length - 1];
      if (top) list.push(top.pack);
    }
    registeredListSnapshot = list;
    registeredListDirty = false;
  }
  return registeredListSnapshot;
}

function getEffectiveEntry(packId: string): ThemePack | undefined {
  const stack = registryStacks.get(packId);
  return stack && stack.length > 0 ? stack[stack.length - 1]!.pack : undefined;
}

/**
 * 按 id 取主题包；不传 id 时取当前生效主题包（当前 id 未注册时回落平台兜底 BASE_THEME_PACK）。
 */
export function getThemePack(id?: string): ThemePack | undefined {
  if (id !== undefined) return getEffectiveEntry(id);
  const stored = getStoredThemePreset();
  return getEffectiveEntry(stored) ?? BASE_FALLBACK_THEME_PACK;
}

function rebuildAndApplyAfterRegistryChange(): void {
  registeredListDirty = true;
  applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
  notifySubscribers(registryListeners);
  notifySubscribers(presetListeners);
}

/**
 * 注册主题包（内置主题包插件与第三方皮肤插件共用）。
 * 同一 id 重复注册时后注册者生效；注销后自动恢复前一个仍在注册的有效项。
 */
export function registerThemePack(pack: ThemePack): () => void {
  if (!pack || typeof pack !== 'object' || !isValidThemePreset(pack.id)) {
    throw new Error('registerThemePack: pack.id must be a non-empty string');
  }
  const normalizedPack: ThemePack = {
    ...pack,
    id: pack.id.trim(),
    label: typeof pack.label === 'string' && pack.label.trim() ? pack.label : pack.id.trim(),
    description: typeof pack.description === 'string' ? pack.description : '',
    light: sanitizeTokenDict(pack.light),
    dark: sanitizeTokenDict(pack.dark),
  };
  const token = {};
  let stack = registryStacks.get(normalizedPack.id);
  if (!stack) {
    stack = [];
    registryStacks.set(normalizedPack.id, stack);
  }
  stack.push({ token, pack: normalizedPack });
  rebuildAndApplyAfterRegistryChange();

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const currentStack = registryStacks.get(normalizedPack.id);
    if (!currentStack) return;
    const idx = currentStack.findIndex((entry) => entry.token === token);
    if (idx === -1) return;
    currentStack.splice(idx, 1);
    if (currentStack.length === 0) registryStacks.delete(normalizedPack.id);
    rebuildAndApplyAfterRegistryChange();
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

function getStrictActivePackSnapshot(): ThemePack | undefined {
  return getEffectiveEntry(getStoredThemePreset());
}

export function useActiveThemePack(): ThemePack | undefined {
  return useSyncExternalStore(subscribeActivePack, getStrictActivePackSnapshot, () => undefined);
}

function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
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

function getThemeDocumentRoot(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const root = document.documentElement;
  if (!root || !root.classList || !root.dataset || !root.style) return null;
  return root;
}

function setInlineVar(style: CSSStyleDeclaration, name: string, value: string): void {
  if (typeof style.setProperty === 'function') style.setProperty(name, value);
  else (style as unknown as Record<string, string>)[name] = value;
}

function removeInlineVar(style: CSSStyleDeclaration, name: string): void {
  if (typeof style.removeProperty === 'function') style.removeProperty(name);
  else delete (style as unknown as Record<string, string>)[name];
}

function pickThemeColor(vars: Record<string, string>, isDark: boolean): string {
  const raw = vars['--bg-canvas']?.trim();
  if (raw && (/^#[0-9a-fA-F]{3,8}$/.test(raw) || /^rgba?\(/.test(raw))) return raw;
  return isDark ? THEME_COLOR_DARK : THEME_COLOR_LIGHT;
}

function syncDocumentThemeColor(lightVars: Record<string, string>, darkVars: Record<string, string>, isDark: boolean): void {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', isDark ? pickThemeColor(darkVars, true) : pickThemeColor(lightVars, false));
  }
}

function escapeAttrSelector(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildPackStructuralCss(pack: ThemePack): string {
  const parts: string[] = [];
  const ownCss = typeof pack.css === 'string' && pack.css.trim() ? pack.css.trim() : '';
  if (ownCss) parts.push(ownCss);
  if (pack.chrome?.cardTopAccent && !ownCss.includes('data-decision-surface')) {
    parts.push(`:root[data-theme-preset="${escapeAttrSelector(pack.id)}"] [data-decision-surface] { border-top: 2px solid var(--accent-brand); }`);
  }
  return parts.join('\n');
}

function upsertStyleElement(attrs: Record<string, string>, content: string, id?: string): void {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
  if (!document.head || typeof document.head.appendChild !== 'function') return;
  const selector = id
    ? `#${id}`
    : `style[${Object.keys(attrs)[0]}="${escapeAttrSelector(Object.values(attrs)[0] ?? '')}"]`;
  let el: HTMLStyleElement | null = null;
  if (typeof document.querySelector === 'function') {
    try {
      el = document.querySelector(selector) as HTMLStyleElement | null;
    } catch {
      el = null;
    }
  }
  if (!el) {
    el = document.createElement('style');
    if (id) el.id = id;
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    document.head.appendChild(el);
  } else {
    for (const [k, v] of Object.entries(attrs)) {
      if (el.getAttribute(k) !== v) el.setAttribute(k, v);
    }
  }
  if (el.textContent !== content) el.textContent = content;
}

function removeBootStyleElement(): void {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
  const el = document.getElementById(SKIN_BOOT_STYLE_ID);
  if (el && el.parentNode && typeof el.parentNode.removeChild === 'function') {
    el.parentNode.removeChild(el);
  }
}

function syncThemePackStyle(pack: ThemePack | undefined): void {
  if (typeof document === 'undefined' || !document.head || typeof document.head.appendChild !== 'function') return;
  const activeId = pack ? pack.id : '';
  // Remove <style data-theme-pack-css="..."> belonging to other packs.
  if (typeof document.querySelectorAll === 'function') {
    try {
      const nodes = document.querySelectorAll('style[data-theme-pack-css]');
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i] as HTMLStyleElement;
        if (node.getAttribute('data-theme-pack-css') !== activeId && node.parentNode) {
          node.parentNode.removeChild(node);
        }
      }
    } catch {
      // Minimal DOM stubs without querySelectorAll support can skip pruning.
    }
  }
  if (!pack) return;
  const cssText = buildPackStructuralCss(pack) || pack.bootCss || '';
  if (cssText) {
    upsertStyleElement({ 'data-theme-pack-css': pack.id }, cssText);
    // Formal pack <style> is mounted: remove temporary first-paint <style> to avoid duplicates.
    removeBootStyleElement();
  } else {
    // Pack has no CSS text of its own: remove leftover formal <style> and boot style.
    removeBootStyleElement();
  }
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length * 2;
}

/**
 * 将当前生效主题包的 light/dark 全量 CSS 变量、主题 id 与 data-* 属性持久化到 localStorage
 * （`pibot:skin-boot` 与 `pibot:theme-tokens`），供 `web/index.html` 首帧脚本同步读取。
 * 外部主题插件也可调用并传入 `extraAttrs`（如 `{ 'data-skin': '...' }`）与 `extraCss`（首屏结构 CSS）。
 */
export function persistThemeBootSnapshot(
  extraAttrs?: Record<string, string>,
  extraCss?: string,
): void {
  if (typeof window === 'undefined') return;
  const root = getThemeDocumentRoot();
  const preset = getStoredThemePreset();
  const registeredPack = getEffectiveEntry(preset);
  const pack = registeredPack ?? BASE_FALLBACK_THEME_PACK;
  const light = registeredPack ? resolvePackVars(registeredPack, 'light') : {};
  const dark = registeredPack ? resolvePackVars(registeredPack, 'dark') : {};

  const dataAttrs: Record<string, string> = {
    ...externalBootAttrs,
    'data-theme-preset': preset,
  };
  if (root) {
    for (const [key, value] of Object.entries(root.dataset)) {
      if (!key || typeof value !== 'string') continue;
      const attr = `data-${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
      if (attr === 'data-theme' || attr === 'data-theme-preset') continue;
      if (attr.startsWith('data-pb-') || attr === 'data-skin') dataAttrs[attr] = value;
    }
  }
  if (extraAttrs) {
    for (const [key, value] of Object.entries(extraAttrs)) {
      if (/^data-[a-z0-9_-]+$/i.test(key) && typeof value === 'string' && value.length <= 128) {
        dataAttrs[key] = value;
      }
    }
  }

  if (extraAttrs !== undefined) {
    externalBootAttrs = {};
    for (const [key, value] of Object.entries(extraAttrs)) {
      if (/^data-[a-z0-9_-]+$/i.test(key) && typeof value === 'string' && value.length <= 128) {
        externalBootAttrs[key] = value;
      }
    }
  }
  if (extraCss !== undefined) {
    externalBootCss = extraCss || undefined;
  }

  const candidateCss = [pack.bootCss, buildPackStructuralCss(pack), externalBootCss].find(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  ) ?? '';
  const bootCss =
    candidateCss.length > 0 && utf8ByteLength(candidateCss) <= SKIN_BOOT_CSS_MAX_BYTES
      ? candidateCss
      : undefined;

  const snapshot: Record<string, unknown> = {
    v: 1,
    skin: dataAttrs['data-theme-preset'] ?? preset,
    light,
    dark,
    dataAttrs,
  };
  if (bootCss) snapshot.bootCss = bootCss;
  if (dataAttrs['data-pb-skin']) snapshot.dataPbSkin = dataAttrs['data-pb-skin'];

  let serialized = JSON.stringify(snapshot);
  if (utf8ByteLength(serialized) > SKIN_BOOT_MAX_BYTES) {
    delete snapshot.bootCss;
    serialized = JSON.stringify(snapshot);
  }
  if (utf8ByteLength(serialized) > SKIN_BOOT_MAX_BYTES) return;

  try {
    window.localStorage.setItem(SKIN_BOOT_STORAGE_KEY, serialized);
    window.localStorage.setItem(THEME_TOKENS_STORAGE_KEY, serialized);
    if (bootCss) window.localStorage.setItem(SKIN_BOOT_CSS_STORAGE_KEY, bootCss);
    else window.localStorage.removeItem?.(SKIN_BOOT_CSS_STORAGE_KEY);
  } catch {
    // Quota or private-mode failure: runtime inline tokens still apply for this session.
  }
}

export function applyThemeToDocument(mode: ThemeMode, systemDark?: boolean): boolean {
  const normalizedMode: ThemeMode = isValidThemeMode(mode) ? mode : 'auto';
  const isDark = resolveIsDark(normalizedMode, systemDark);
  const preset = getStoredThemePreset();
  const registeredPack = getEffectiveEntry(preset);
  const pack = registeredPack ?? BASE_FALLBACK_THEME_PACK;
  const root = getThemeDocumentRoot();
  if (!root) return isDark;

  seedBootVarNames();
  root.classList.toggle('dark', isDark);
  root.dataset.theme = normalizedMode;
  root.dataset.themePreset = preset;
  root.style.colorScheme = isDark ? 'dark' : 'light';

  // 仅对已注册的 ThemePack 写内联变量；回落 base 兜底时清掉平台内联变量，交由 index.css :root/.dark 与外部 CSS 皮肤生效，
  // 避免 62 个内联兜底变量压过第三方纯 CSS 皮肤插件。
  const nextVars = registeredPack ? resolvePackVars(registeredPack, isDark ? 'dark' : 'light') : {};
  for (const name of Array.from(appliedVarNames)) {
    if (!(name in nextVars)) {
      removeInlineVar(root.style, name);
      appliedVarNames.delete(name);
    }
  }
  for (const [name, value] of Object.entries(nextVars)) {
    setInlineVar(root.style, name, value);
    appliedVarNames.add(name);
  }

  const lightVars = resolvePackVars(pack, 'light');
  const darkVars = resolvePackVars(pack, 'dark');
  syncDocumentThemeColor(lightVars, darkVars, isDark);
  syncThemePackStyle(registeredPack);
  persistThemeBootSnapshot();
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
    externalBootCss = undefined;
    externalBootAttrs = {};
  }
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

  if (themeChanged && event.newValue === null) {
    fallbackMode = 'auto';
    storageFailed = false;
  }
  if (presetChanged && event.newValue === null) {
    fallbackPreset = DEFAULT_THEME_PRESET;
    presetStorageFailed = false;
  }

  applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
  if (themeChanged) notifySubscribers(modeListeners);
  if (presetChanged) notifySubscribers(presetListeners);
}

function handleMediaChange(event: MediaQueryListEvent): void {
  applyThemeToDocument(getStoredTheme(), event.matches);
  notifySubscribers(modeListeners);
}

function ensureGlobalListeners(): void {
  if (globalListenersAttached || typeof window === 'undefined') return;
  if (typeof window.addEventListener !== 'function') return;
  globalListenersAttached = true;

  window.addEventListener('storage', handleStorageEvent);
  const media =
    typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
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
  const media =
    typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  if (media) {
    if (typeof media.removeEventListener === 'function') media.removeEventListener('change', handleMediaChange);
    else if (typeof media.removeListener === 'function') media.removeListener(handleMediaChange);
  }
}

function subscribeListener(listeners: Set<() => void>, listener: () => void): () => void {
  listeners.add(listener);
  ensureGlobalListeners();
  return () => {
    listeners.delete(listener);
    teardownGlobalListenersIfIdle();
  };
}

function subscribeTheme(listener: () => void): () => void {
  return subscribeListener(modeListeners, listener);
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

const getServerThemeMode = (): ThemeMode => 'auto';
const getServerSystemDark = (): boolean => false;
const getServerThemePreset = (): string => DEFAULT_THEME_PRESET;

export interface UseThemeModeResult {
  mode: ThemeMode;
  isDark: boolean;
  setMode: (next: ThemeMode) => void;
  cycleMode: () => void;
}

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

export function useThemePreset(): { preset: string; setPreset: (next: string) => void } {
  const preset = useSyncExternalStore(subscribeThemePreset, getStoredThemePreset, getServerThemePreset);

  useEffect(() => {
    applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
  }, [preset]);

  const setPreset = useCallback((next: string) => {
    setStoredThemePreset(next);
  }, []);

  return { preset, setPreset };
}

export function useThemePack(): ThemePack {
  const pack = useActiveThemePack();
  return pack ?? BASE_FALLBACK_THEME_PACK;
}

/**
 * 供外部皮肤/主题插件在更新自身结构 CSS 或 data 属性后手动刷新首屏快照。
 * 平台在 setStoredThemePreset / applyThemeToDocument / registerThemePack（含注销）时也会自动调用。
 */
export function refreshThemeAfterExternalSkinChange(): void {
  applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
}
