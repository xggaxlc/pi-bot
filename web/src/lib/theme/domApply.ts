import { BASE_PALETTE_COMPAT } from './base-pack';
import {
  buildPackStructuralCss,
  removeBootStyleElement,
  removeInlineVar,
  setInlineVar,
  upsertStyleElement,
} from './boot';
import type { ThemePack } from './types';

export const THEME_COLOR_LIGHT = BASE_PALETTE_COMPAT.themeColorLight;
export const THEME_COLOR_DARK = BASE_PALETTE_COMPAT.themeColorDark;

export function getThemeDocumentRoot(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const root = document.documentElement;
  if (!root || !root.classList || !root.dataset || !root.style) return null;
  return root;
}

export function clearSkinDatasetAttrs(root: HTMLElement): void {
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

export function setSkinMotionOff(root: HTMLElement): void {
  if (root.dataset) {
    root.dataset.skinMotion = 'off';
  } else if (typeof root.setAttribute === 'function') {
    root.setAttribute('data-skin-motion', 'off');
  }
}

function pickThemeColor(vars: Record<string, string>, isDark: boolean): string {
  const raw = vars['--bg-canvas']?.trim();
  if (raw && (/^#[0-9a-fA-F]{3,8}$/.test(raw) || /^rgba?\(/.test(raw))) return raw;
  return isDark ? THEME_COLOR_DARK : THEME_COLOR_LIGHT;
}

export function syncDocumentThemeColor(
  lightVars: Record<string, string>,
  darkVars: Record<string, string>,
  isDark: boolean,
): void {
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

export function syncThemePackStyle(pack: ThemePack | undefined): void {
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

export function applyInlineVarsToRoot(
  style: CSSStyleDeclaration,
  appliedVarNames: Set<string>,
  vars: Record<string, string>,
): void {
  for (const name of Array.from(appliedVarNames)) {
    if (!(name in vars)) {
      removeInlineVar(style, name);
      appliedVarNames.delete(name);
    }
  }
  for (const [name, value] of Object.entries(vars)) {
    setInlineVar(style, name, value);
    appliedVarNames.add(name);
  }
}

export function hasThemePackVars(pack: ThemePack | undefined, defaultPreset: string): pack is ThemePack {
  return Boolean(pack && (pack.id !== defaultPreset || Object.keys(pack.light).length || Object.keys(pack.dark).length));
}
