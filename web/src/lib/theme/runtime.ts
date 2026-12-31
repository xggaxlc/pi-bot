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

export {
  SKIN_BOOT_STORAGE_KEY,
  THEME_TOKENS_STORAGE_KEY,
  SKIN_BOOT_CSS_STORAGE_KEY,
  SKIN_BOOT_STYLE_ID,
  SKIN_BOOT_MAX_BYTES,
  SKIN_BOOT_CSS_MAX_BYTES,
  UNREGISTERED_THEME_PACK_GRACE_MS,
} from './boot';

import {
  SKIN_BOOT_CSS_MAX_BYTES,
  UNREGISTERED_THEME_PACK_GRACE_MS,
  seedBootVarNames,
  setInlineVar,
  removeInlineVar,
  removeTrackedInlineVars,
  nonEmptyVars,
  readStoredBootSnapshot,
  hasSnapshotTokens,
  snapshotMatchesPreset,
  writeBootSnapshotToStorage,
  clearBootSnapshotStorage,
  buildPackStructuralCss,
  upsertStyleElement,
  removeBootStyleElement,
  utf8ByteLength,
} from './boot';

export const BASE_FALLBACK_THEME_PACK: ThemePack = BASE_THEME_PACK;

/**
 * 兼容尚未迁移到 `useThemePacks()` 的旧调用方（ThemeSwitcher / CommandPalette）：
 * 仅含 1 个平台兜底占位项，不包含已拆除的 5 套内置预设。
 * 主题选择器请改用 `useThemePacks()` 渲染注册表中的真实主题包。
 */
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
let externalBootAttrs: Record<string, string> = {};
let externalFallbackCss: string | undefined;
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

function clearSkinDatasetAttrs(root: HTMLElement): void {
  const attrsToRemove = new Set<string>();
  if (root.dataset) {
    for (const key of Object.keys(root.dataset)) {
      if (key.startsWith('skin') && key.length > 4 && key[4] === key[4]!.toUpperCase()) {
        const attr = `data-${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
        if (attr.startsWith('data-skin-')) attrsToRemove.add(attr);
      }
    }
  }
  if (typeof root.getAttributeNames === 'function') {
    for (const attr of root.getAttributeNames()) {
      if (attr.startsWith('data-skin-')) attrsToRemove.add(attr);
    }
  }
  for (const attr of attrsToRemove) {
    if (typeof root.removeAttribute === 'function') {
      root.removeAttribute(attr);
    } else if (root.dataset) {
      const dsKey = attr.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      delete root.dataset[dsKey];
    }
  }
}

function setSkinMotionOff(root: HTMLElement): void {
  if (root.dataset) {
    root.dataset.skinMotion = 'off';
  } else if (typeof root.setAttribute === 'function') {
    root.setAttribute('data-skin-motion', 'off');
  }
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
  externalBootAttrs = {};
  externalFallbackCss = undefined;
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
  // Keep an existing timer for the same preset so repeated renders/media events don't extend the deadline forever.
  if (unregisteredGraceTimer !== null && unregisteredGracePreset === preset) return;
  clearUnregisteredGraceTimer();
  if (typeof setTimeout !== 'function') return;
  unregisteredGracePreset = preset;
  unregisteredGraceTimer = setTimeout(() => {
    unregisteredGraceTimer = null;
    unregisteredGracePreset = null;
    const currentPreset = getStoredThemePreset();
    // Plugin registered in time, or user switched away: nothing to clean up.
    if (currentPreset !== preset || getEffectiveEntry(currentPreset)) {
      applyThemeToDocument(getStoredTheme(), getSystemPrefersDark());
      return;
    }
    settleThemeFallbackNow();
  }, Math.max(0, graceMs));
  // Do not keep Node test / SSR processes alive because of a pending skin fallback timer.
  const timerWithUnref = unregisteredGraceTimer as unknown as { unref?: () => void } | null;
  if (timerWithUnref && typeof timerWithUnref.unref === 'function') timerWithUnref.unref();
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
  if (normalizedPack.id === fallbackSettledPreset) {
    fallbackSettledPreset = null;
  }
  if (normalizedPack.id === getStoredThemePreset()) {
    clearUnregisteredGraceTimer();
  }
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
    // 插件主动注销当前主题（如插件被停用/禁用）：立即放弃保护并清理该插件残留的内联变量与结构 CSS。
    if (normalizedPack.id === getStoredThemePreset()) {
      clearUnregisteredGraceTimer();
      clearBootSnapshotStorage(DEFAULT_THEME_PRESET);
    }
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

export function hasExplicitStoredThemePreset(
  storage?: Pick<Storage, 'getItem'> | null,
): boolean {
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

function getThemeDocumentRoot(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const root = document.documentElement;
  if (!root || !root.classList || !root.dataset || !root.style) return null;
  return root;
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

function pruneOtherPackStyles(activeId: string): void {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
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

function syncThemePackStyle(pack: ThemePack | undefined): void {
  if (typeof document === 'undefined' || !document.head || typeof document.head.appendChild !== 'function') return;
  if (!pack) {
    pruneOtherPackStyles('');
    return;
  }
  const cssText = buildPackStructuralCss(pack);
  // Insert/update the formal pack <style> FIRST so <head> always contains valid skin CSS before removing old nodes.
  if (cssText) {
    upsertStyleElement({ 'data-theme-pack-css': pack.id }, cssText);
  }
  pruneOtherPackStyles(pack.id);
  removeBootStyleElement();
}

/**
 * 将当前生效主题包的 light/dark 全量 CSS 变量、主题 id 与 data-* 属性持久化到 localStorage
 * （`pibot:skin-boot` 与 `pibot:theme-tokens`），供 `web/index.html` 首帧脚本同步读取。
 * 外部主题插件也可调用并传入 `extraAttrs`（如 `{ 'data-skin': '...' }`）与 `extraCss`（首屏结构 CSS）。
 */
function hasThemePackVars(pack: ThemePack | undefined): pack is ThemePack {
  return Boolean(pack && (pack.id !== DEFAULT_THEME_PRESET || Object.keys(pack.light).length || Object.keys(pack.dark).length));
}

export function persistThemeBootSnapshot(
  extraAttrs?: Record<string, string>,
  extraCss?: string,
): void {
  if (typeof window === 'undefined') return;
  const root = getThemeDocumentRoot();
  const preset = getStoredThemePreset();
  const registeredPack = getEffectiveEntry(preset);
  const pack = registeredPack ?? BASE_FALLBACK_THEME_PACK;
  const hasPackVars = hasThemePackVars(registeredPack);
  const light = hasPackVars ? resolvePackVars(registeredPack, 'light') : {};
  const dark = hasPackVars ? resolvePackVars(registeredPack, 'dark') : {};

  // 主题插件尚未注册时绝不把已有的非空快照覆盖成空 {}（保护刷新后插件下载期间的快照）。
  if (!registeredPack && preset !== DEFAULT_THEME_PRESET) {
    const existing = readStoredBootSnapshot();
    if (hasSnapshotTokens(existing) && snapshotMatchesPreset(existing, preset)) return;
  }

  const dataAttrs: Record<string, string> = {
    ...externalBootAttrs,
    'data-theme-preset': preset,
  };
  if (root) {
    for (const [key, value] of Object.entries(root.dataset)) {
      if (!key || typeof value !== 'string') continue;
      const attr = `data-${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
      if (attr === 'data-theme' || attr === 'data-theme-preset' || attr === 'data-pb-transitioning') continue;
      if (attr.startsWith('data-skin-') || attr.startsWith('data-pb-') || attr === 'data-skin' || attr === 'data-avatar-motion') dataAttrs[attr] = value;
    }
  }
  if (extraAttrs) {
    for (const [key, value] of Object.entries(extraAttrs)) {
      if (key === 'data-pb-transitioning') continue;
      if (/^data-[a-z0-9_-]+$/i.test(key) && typeof value === 'string' && value.length <= 128) {
        dataAttrs[key] = value;
      }
    }
  }

  if (extraAttrs !== undefined) {
    externalBootAttrs = {};
    for (const [key, value] of Object.entries(extraAttrs)) {
      if (key === 'data-pb-transitioning') continue;
      if (/^data-[a-z0-9_-]+$/i.test(key) && typeof value === 'string' && value.length <= 128) {
        externalBootAttrs[key] = value;
      }
    }
  }
  if (extraCss !== undefined) {
    externalFallbackCss = extraCss || undefined;
  }

  // Always prefer the pack's single CSS source so first-paint boot CSS is byte-identical to <style data-theme-pack-css>.
  const candidateCss = [buildPackStructuralCss(pack), externalFallbackCss].find(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  ) ?? '';
  const css =
    candidateCss.length > 0 && utf8ByteLength(candidateCss) <= SKIN_BOOT_CSS_MAX_BYTES
      ? candidateCss
      : undefined;

  writeBootSnapshotToStorage({ preset, light, dark, dataAttrs, css });
}

export function applyThemeToDocument(
  mode: ThemeMode,
  systemDark?: boolean,
  options?: { unregisteredGraceMs?: number; persistSnapshot?: boolean },
): boolean {
  const normalizedMode: ThemeMode = isValidThemeMode(mode) ? mode : 'auto';
  const isDark = resolveIsDark(normalizedMode, systemDark);
  const preset = getStoredThemePreset();
  const registeredPack = getEffectiveEntry(preset);
  const root = getThemeDocumentRoot();
  if (!root) return isDark;

  const isFallbackSettled =
    !registeredPack && preset !== DEFAULT_THEME_PRESET && fallbackSettledPreset === preset;
  seedBootVarNames(appliedVarNames);
  root.classList.toggle('dark', isDark);
  root.dataset.theme = normalizedMode;
  root.dataset.themePreset = isFallbackSettled ? DEFAULT_THEME_PRESET : preset;
  root.style.colorScheme = isDark ? 'dark' : 'light';

  const applyVars = (vars: Record<string, string>): void => {
    for (const name of Array.from(appliedVarNames)) {
      if (!(name in vars)) {
        removeInlineVar(root.style, name);
        appliedVarNames.delete(name);
      }
    }
    for (const [name, value] of Object.entries(vars)) {
      setInlineVar(root.style, name, value);
      appliedVarNames.add(name);
    }
  };

  if (registeredPack) {
    clearUnregisteredGraceTimer();
    const varsPack = hasThemePackVars(registeredPack) ? registeredPack : BASE_FALLBACK_THEME_PACK;
    applyVars(varsPack === registeredPack ? resolvePackVars(registeredPack, isDark ? 'dark' : 'light') : {});
    syncDocumentThemeColor(resolvePackVars(varsPack, 'light'), resolvePackVars(varsPack, 'dark'), isDark);
    syncThemePackStyle(registeredPack);
    if (options?.persistSnapshot !== false) persistThemeBootSnapshot();
    return isDark;
  }

  // 已确认回落（如 safeMode / 插件缺失 / 超时）后，后续渲染与媒体事件保持干净 base 态（动效保持关闭），不再重启宽限计时器。
  if (isFallbackSettled) {
    clearUnregisteredGraceTimer();
    clearSkinDatasetAttrs(root);
    setSkinMotionOff(root);
    applyVars({});
    syncThemePackStyle(undefined);
    removeBootStyleElement();
    syncDocumentThemeColor(
      resolvePackVars(BASE_FALLBACK_THEME_PACK, 'light'),
      resolvePackVars(BASE_FALLBACK_THEME_PACK, 'dark'),
      isDark,
    );
    return isDark;
  }

  // preset 未注册且非 base：主题插件大概率仍在异步下载。
  // 只要本地快照里有 token，就保住 <html> 内联变量与 #pibot-theme-boot-css 不清除、不覆盖快照，
  // 避免 main.tsx 启动在 registerThemePack 之前把首帧皮肤删掉造成白/绿闪屏。
  const storedSnapshot = preset !== DEFAULT_THEME_PRESET ? readStoredBootSnapshot() : null;
  if (preset !== DEFAULT_THEME_PRESET && hasSnapshotTokens(storedSnapshot) && snapshotMatchesPreset(storedSnapshot, preset)) {
    const snapLight = nonEmptyVars(storedSnapshot?.light);
    const snapDark = nonEmptyVars(storedSnapshot?.dark);
    const bag = isDark ? (Object.keys(snapDark).length ? snapDark : snapLight) : (Object.keys(snapLight).length ? snapLight : snapDark);
    applyVars(bag);
    syncDocumentThemeColor(snapLight, snapDark, isDark);
    // Keep <style id="pibot-theme-boot-css"> and any plugin-mounted style until formal pack <style> replaces them.
    if (options?.persistSnapshot !== false) persistThemeBootSnapshot();
    scheduleUnregisteredGraceTimer(
      preset,
      options?.unregisteredGraceMs ?? UNREGISTERED_THEME_PACK_GRACE_MS,
    );
    return isDark;
  }

  // 无快照可用或显式 base：立即回落到 :root / .dark 样式表兜底，并启动/取消兜底计时。
  if (preset !== DEFAULT_THEME_PRESET) {
    applyVars({});
    syncThemePackStyle(undefined);
    removeBootStyleElement();
    syncDocumentThemeColor(
      resolvePackVars(BASE_FALLBACK_THEME_PACK, 'light'),
      resolvePackVars(BASE_FALLBACK_THEME_PACK, 'dark'),
      isDark,
    );
    scheduleUnregisteredGraceTimer(
      preset,
      options?.unregisteredGraceMs ?? UNREGISTERED_THEME_PACK_GRACE_MS,
    );
    return isDark;
  }

  clearUnregisteredGraceTimer();
  applyVars({});
  syncThemePackStyle(undefined);
  removeBootStyleElement();
  syncDocumentThemeColor(
    resolvePackVars(BASE_FALLBACK_THEME_PACK, 'light'),
    resolvePackVars(BASE_FALLBACK_THEME_PACK, 'dark'),
    isDark,
  );
  if (options?.persistSnapshot !== false) {
    // 仅当用户显式选择了 base（而非本地缺键的默认回落）时才清理快照，防止首装脚本覆盖已有非 base 快照。
    const isExplicitBase = presetStorageFailed || hasExplicitStoredThemePreset();
    if (isExplicitBase) {
      clearBootSnapshotStorage(DEFAULT_THEME_PRESET);
    }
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
    externalFallbackCss = undefined;
    externalBootAttrs = {};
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
