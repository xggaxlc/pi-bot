import { BASE_THEME_PACK } from './base-pack';
import {
  SKIN_BOOT_CSS_MAX_BYTES,
  buildPackStructuralCss,
  hasSnapshotTokens,
  readStoredBootSnapshot,
  snapshotMatchesPreset,
  utf8ByteLength,
  writeBootSnapshotToStorage,
} from './boot';
import { getThemeDocumentRoot, hasThemePackVars } from './domApply';
import { resolvePackVars } from './tokens';
import type { ThemePack } from './types';

export interface BootSnapshotState {
  externalBootAttrs: Record<string, string>;
  externalFallbackCss: string | undefined;
}

export function createBootSnapshotState(): BootSnapshotState {
  return { externalBootAttrs: {}, externalFallbackCss: undefined };
}

export function persistThemeBootSnapshotImpl(params: {
  state: BootSnapshotState;
  preset: string;
  defaultPreset: string;
  registeredPack: ThemePack | undefined;
  extraAttrs?: Record<string, string>;
  extraCss?: string;
}): void {
  if (typeof window === 'undefined') return;
  const { state, preset, defaultPreset, registeredPack, extraAttrs, extraCss } = params;
  const root = getThemeDocumentRoot();
  const pack = registeredPack ?? BASE_THEME_PACK;
  const hasPackVars = hasThemePackVars(registeredPack, defaultPreset);
  const light = hasPackVars ? resolvePackVars(registeredPack, 'light') : {};
  const dark = hasPackVars ? resolvePackVars(registeredPack, 'dark') : {};

  // 主题插件尚未注册时绝不把已有的非空快照覆盖成空 {}（保护刷新后插件下载期间的快照）。
  if (!registeredPack && preset !== defaultPreset) {
    const existing = readStoredBootSnapshot();
    if (hasSnapshotTokens(existing) && snapshotMatchesPreset(existing, preset)) return;
  }

  const dataAttrs: Record<string, string> = {
    ...state.externalBootAttrs,
    'data-theme-preset': preset,
  };
  if (root) {
    for (const [key, value] of Object.entries(root.dataset)) {
      if (!key || typeof value !== 'string') continue;
      const attr = `data-${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
      if (attr === 'data-theme' || attr === 'data-theme-preset' || attr === 'data-pb-transitioning') continue;
      if (attr.startsWith('data-skin-') || attr.startsWith('data-pb-') || attr === 'data-skin' || attr === 'data-avatar-motion') {
        dataAttrs[attr] = value;
      }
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
    state.externalBootAttrs = {};
    for (const [key, value] of Object.entries(extraAttrs)) {
      if (key === 'data-pb-transitioning') continue;
      if (/^data-[a-z0-9_-]+$/i.test(key) && typeof value === 'string' && value.length <= 128) {
        state.externalBootAttrs[key] = value;
      }
    }
  }
  if (extraCss !== undefined) {
    state.externalFallbackCss = extraCss || undefined;
  }

  // Always prefer the pack's single CSS source so first-paint boot CSS is byte-identical to <style data-theme-pack-css>.
  const candidateCss = [buildPackStructuralCss(pack), state.externalFallbackCss].find(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  ) ?? '';
  const css =
    candidateCss.length > 0 && utf8ByteLength(candidateCss) <= SKIN_BOOT_CSS_MAX_BYTES
      ? candidateCss
      : undefined;

  writeBootSnapshotToStorage({ preset, light, dark, dataAttrs, css });
}
