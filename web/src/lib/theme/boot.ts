import type { ThemePack } from './types';

export const SKIN_BOOT_STORAGE_KEY = 'pibot:skin-boot';
export const THEME_TOKENS_STORAGE_KEY = 'pibot:theme-tokens';
export const SKIN_BOOT_CSS_STORAGE_KEY = 'pibot:skin-boot.css';
export const SKIN_BOOT_STYLE_ID = 'pibot-theme-boot-css';
export const SKIN_BOOT_MAX_BYTES = 192 * 1024;
export const SKIN_BOOT_CSS_MAX_BYTES = 96 * 1024;
/** 主题插件异步加载期间保护首屏快照的最长宽限时间（毫秒）；与首屏启动 Splash 上限对齐，超时仍未注册则回落平台兜底。 */
export const UNREGISTERED_THEME_PACK_GRACE_MS = 3000;

export interface BootSnapshotShape {
  skin?: unknown;
  light?: Record<string, string>;
  dark?: Record<string, string>;
  css?: string;
  dataAttrs?: Record<string, string>;
}

export function seedBootVarNames(appliedVarNames: Set<string>): void {
  const g = globalThis as unknown as { __PI_BOT_BOOT_VARS__?: unknown };
  if (Array.isArray(g.__PI_BOT_BOOT_VARS__)) {
    for (const name of g.__PI_BOT_BOOT_VARS__) {
      if (typeof name === 'string' && name.startsWith('--')) appliedVarNames.add(name);
    }
  }
}

export function setInlineVar(style: CSSStyleDeclaration, name: string, value: string): void {
  if (typeof style.setProperty === 'function') style.setProperty(name, value);
  else (style as unknown as Record<string, string>)[name] = value;
}

export function removeInlineVar(style: CSSStyleDeclaration, name: string): void {
  if (typeof style.removeProperty === 'function') style.removeProperty(name);
  else delete (style as unknown as Record<string, string>)[name];
}

export function removeTrackedInlineVars(root: HTMLElement, appliedVarNames: Set<string>): void {
  seedBootVarNames(appliedVarNames);
  for (const name of Array.from(appliedVarNames)) {
    removeInlineVar(root.style, name);
    appliedVarNames.delete(name);
  }
  const g = globalThis as unknown as { __PI_BOT_BOOT_VARS__?: unknown };
  if (Array.isArray(g.__PI_BOT_BOOT_VARS__)) g.__PI_BOT_BOOT_VARS__ = [];
}

export function nonEmptyVars(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (/^--[a-zA-Z0-9_-]+$/.test(k) && typeof v === 'string' && v.trim()) out[k] = v;
  }
  return out;
}

export function readStoredBootSnapshot(): BootSnapshotShape | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(SKIN_BOOT_STORAGE_KEY)
      || window.localStorage.getItem(THEME_TOKENS_STORAGE_KEY);
    if (!raw || raw.length > SKIN_BOOT_MAX_BYTES * 2) return null;
    const parsed = JSON.parse(raw) as BootSnapshotShape | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function hasSnapshotTokens(snap: BootSnapshotShape | null): boolean {
  if (!snap) return false;
  return Object.keys(nonEmptyVars(snap.light)).length > 0 || Object.keys(nonEmptyVars(snap.dark)).length > 0;
}

export function snapshotMatchesPreset(snap: BootSnapshotShape | null, preset: string): boolean {
  if (!snap) return false;
  const snapSkin = typeof snap.skin === 'string' && snap.skin
    ? snap.skin
    : snap.dataAttrs?.['data-theme-preset'];
  return !snapSkin || snapSkin === preset;
}

export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length * 2;
}

export function writeBootSnapshotToStorage(input: {
  preset: string;
  light: Record<string, string>;
  dark: Record<string, string>;
  dataAttrs: Record<string, string>;
  css?: string;
}): void {
  if (typeof window === 'undefined') return;
  const sortedDataAttrs: Record<string, string> = {};
  for (const key of Object.keys(input.dataAttrs).sort()) {
    sortedDataAttrs[key] = input.dataAttrs[key]!;
  }
  const snapshot: Record<string, unknown> = {
    v: 1,
    skin: sortedDataAttrs['data-theme-preset'] ?? input.preset,
    light: input.light,
    dark: input.dark,
    dataAttrs: sortedDataAttrs,
  };
  let storedCss = input.css;
  if (storedCss) snapshot.css = storedCss;
  if (input.dataAttrs['data-pb-skin']) snapshot.dataPbSkin = input.dataAttrs['data-pb-skin'];

  let serialized = JSON.stringify(snapshot);
  if (utf8ByteLength(serialized) > SKIN_BOOT_MAX_BYTES) {
    delete snapshot.css;
    storedCss = undefined;
    serialized = JSON.stringify(snapshot);
  }
  if (utf8ByteLength(serialized) > SKIN_BOOT_MAX_BYTES) return;

  try {
    if (window.localStorage.getItem(SKIN_BOOT_STORAGE_KEY) !== serialized) {
      window.localStorage.setItem(SKIN_BOOT_STORAGE_KEY, serialized);
    }
    if (window.localStorage.getItem(THEME_TOKENS_STORAGE_KEY) !== serialized) {
      window.localStorage.setItem(THEME_TOKENS_STORAGE_KEY, serialized);
    }
    if (storedCss) {
      if (window.localStorage.getItem(SKIN_BOOT_CSS_STORAGE_KEY) !== storedCss) {
        window.localStorage.setItem(SKIN_BOOT_CSS_STORAGE_KEY, storedCss);
      }
    } else if (window.localStorage.getItem(SKIN_BOOT_CSS_STORAGE_KEY) != null) {
      window.localStorage.removeItem?.(SKIN_BOOT_CSS_STORAGE_KEY);
    }
  } catch {
    // Quota or private-mode failure: runtime inline tokens still apply for this session.
  }
}

export function clearBootSnapshotStorage(defaultPresetId: string): void {
  writeBootSnapshotToStorage({
    preset: defaultPresetId,
    light: {},
    dark: {},
    dataAttrs: defaultPresetId === 'base' ? { 'data-skin-motion': 'off' } : {},
  });
}

export function escapeAttrSelector(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function buildPackStructuralCss(pack: ThemePack): string {
  const parts: string[] = [];
  const ownCss = typeof pack.css === 'string' && pack.css.trim() ? pack.css.trim() : '';
  if (ownCss) parts.push(ownCss);
  if (pack.chrome?.cardTopAccent && !ownCss.includes('data-decision-surface')) {
    parts.push(`:root[data-theme-preset="${escapeAttrSelector(pack.id)}"] [data-decision-surface] { border-top: 2px solid var(--accent-brand); }`);
  }
  return parts.join('\n');
}

export function upsertStyleElement(attrs: Record<string, string>, content: string, id?: string): void {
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

export function removeBootStyleElement(): void {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
  const el = document.getElementById(SKIN_BOOT_STYLE_ID);
  if (el && el.parentNode && typeof el.parentNode.removeChild === 'function') {
    el.parentNode.removeChild(el);
  }
}
