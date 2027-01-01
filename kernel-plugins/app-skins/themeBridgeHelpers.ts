import {
  PACK_META,
  buildOneThemePack,
  createThemePacks,
  getEffectiveTokens,
  getPackMeta,
  isThemePackId,
  mergeIconPack,
  type ThemeIconPackConfig,
} from './skins/packs';
import {
  SKIN_BOOT_KEY,
  STORAGE_KEY,
  THEME_PRESET_KEY,
  type SkinPrefs,
} from './prefs';
import type { HostThemeBridge } from './themeBridgeTypes';

export function effectiveBubble(p: SkinPrefs): boolean {
  if (p.assistantBubble !== null) return p.assistantBubble;
  const meta = getPackMeta(p.preset);
  return meta ? meta.defaultBubble : false;
}

export function iconOverrideSurface(p: SkinPrefs): ThemeIconPackConfig['surface'] | null {
  return p.iconSurface === 'theme' ? null : p.iconSurface;
}

export function iconOverrideShape(p: SkinPrefs): 'squircle' | 'rounded' | 'circle' | null {
  return p.iconShape === 'theme' ? null : p.iconShape;
}

/**
 * Boot adoption priority (prevents first-paint -> post-mount preset flicker and keeps external picker in sync):
 * 1. Saved plugin prefs (explicit choice inside app-skins) always win on subsequent loads.
 * 2. When plugin prefs do NOT exist yet (first install / cleared prefs):
 *    a) `pibot:skin-boot` snapshot already rendered on first paint -> adopt its preset so UI never jumps;
 *    b) otherwise in bridge mode, adopt host stored preset if it is one of our 8 pack ids (not default 'base');
 *    c) otherwise in legacy mode, adopt stored `pibot:theme-preset` if it is one of our 8 pack ids or the classic 5.
 */
export function adoptInitialPreset(prefs: SkinPrefs, bridge: HostThemeBridge | null): SkinPrefs {
  const hasSavedPluginPrefs = (() => {
    try { return Boolean(window.localStorage.getItem(STORAGE_KEY)); } catch { return false; }
  })();
  if (hasSavedPluginPrefs) return prefs;

  let bootSkin = '';
  try {
    const rawBoot = window.localStorage.getItem('pibot:skin-boot');
    if (rawBoot) {
      const parsed = JSON.parse(rawBoot) as { skin?: string; preset?: string };
      bootSkin = parsed.skin || parsed.preset || '';
    }
  } catch { /* ignore */ }
  if (isThemePackId(bootSkin)) {
    return { ...prefs, preset: bootSkin, assistantBubble: null };
  }
  if (bridge) {
    const hostPreset = bridge.getStoredThemePreset ? bridge.getStoredThemePreset() : '';
    if (isThemePackId(hostPreset)) {
      return { ...prefs, preset: hostPreset, assistantBubble: null };
    }
    return prefs;
  }
  let storedPreset = '';
  try { storedPreset = window.localStorage.getItem(THEME_PRESET_KEY) || ''; } catch { /* ignore */ }
  const classic5 = ['warm-neutral', 'cool-slate', 'ocean-indigo', 'plum-violet', 'air-editorial'];
  if (isThemePackId(storedPreset) && storedPreset !== 'imessage' && classic5.includes(storedPreset)) {
    return { ...prefs, preset: storedPreset as SkinPrefs['preset'], assistantBubble: null };
  }
  if (storedPreset === 'imessage') {
    return { ...prefs, preset: 'imessage', assistantBubble: null };
  }
  return prefs;
}

export function snapshotExtraAttrs(p: SkinPrefs): Record<string, string> {
  const isBase = p.preset === 'base';
  const attrs: Record<string, string> = {
    'data-theme-preset': p.preset,
    'data-skin-motion': isBase ? 'off' : p.motion,
  };
  if (p.motion === 'off') attrs['data-avatar-motion'] = 'off';
  if (!isBase) {
    attrs['data-skin-bubble'] = effectiveBubble(p) ? 'on' : 'off';
    attrs['data-skin-mobile-full'] = p.mobileFullWidth ? '1' : '0';
    attrs['data-skin-glass'] = p.glass ? 'on' : 'off';
    if (p.fontScale !== 100) attrs['data-skin-font-scale'] = String(p.fontScale);
  }
  const surf = iconOverrideSurface(p);
  const shape = iconOverrideShape(p);
  if (surf) attrs['data-icon-surface'] = surf;
  if (shape) attrs['data-icon-shape'] = shape;
  return attrs;
}

export function writeFallbackSnapshot(p: SkinPrefs, attrs: Record<string, string>): void {
  const tokens = getEffectiveTokens(p.preset, p.accent);
  const css = p.preset === 'base' ? '' : (buildOneThemePack(p.preset, { accent: p.accent, legacyAvatarCss: false }).css ?? '');
  const snap: Record<string, unknown> = {
    v: 1,
    skin: p.preset,
    preset: p.preset,
    light: tokens ? tokens.light : {},
    dark: tokens ? tokens.dark : {},
    dataAttrs: attrs,
    attrs,
  };
  if (css) snap.css = css;
  try {
    const json = JSON.stringify(snap);
    if (window.localStorage.getItem(SKIN_BOOT_KEY) !== json) {
      window.localStorage.setItem(SKIN_BOOT_KEY, json);
    }
    if (json.length < 192 * 1024 && window.localStorage.getItem('pibot:theme-tokens') !== json) {
      window.localStorage.setItem('pibot:theme-tokens', json);
    }
    if (css) {
      if (window.localStorage.getItem('pibot:skin-boot.css') !== css) {
        window.localStorage.setItem('pibot:skin-boot.css', css);
      }
    } else if (window.localStorage.getItem('pibot:skin-boot.css') != null) {
      window.localStorage.removeItem('pibot:skin-boot.css');
    }
    if (window.localStorage.getItem(THEME_PRESET_KEY) !== p.preset) {
      window.localStorage.setItem(THEME_PRESET_KEY, p.preset);
    }
  } catch {
    // storage quota — non-fatal
  }
}

export function syncMetaThemeColor(root: HTMLElement, prefs: SkinPrefs): void {
  try {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    if (prefs.preset === 'base') {
      meta.setAttribute('content', root.classList.contains('dark') ? '#111110' : '#f5f3ee');
      return;
    }
    const tokens = getEffectiveTokens(prefs.preset, prefs.accent);
    if (tokens) {
      meta.setAttribute('content', root.classList.contains('dark') ? tokens.dark['--bg-canvas'] : tokens.light['--bg-canvas']);
    }
  } catch {
    // ignore
  }
}

export interface BridgePackManager {
  isRegistered(): boolean;
  registerBase(b: HostThemeBridge): void;
  syncOverrides(b: HostThemeBridge, p: SkinPrefs): void;
  disposeBase(): void;
}

/**
 * Manages line-A native `registerThemePack` base registrations and stacked override disposers.
 */
export function createBridgePackManager(): BridgePackManager {
  let basePackDisposers: Array<() => void> = [];
  let overridePackDisposers: Array<() => void> = [];
  let overridesSignature = '';
  let packsRegistered = false;

  const disposeOverrides = (): void => {
    for (const fn of overridePackDisposers.splice(0)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };

  const disposeBase = (): void => {
    disposeOverrides();
    overridesSignature = '';
    for (const fn of basePackDisposers.splice(0)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    packsRegistered = false;
  };

  const registerBase = (b: HostThemeBridge): void => {
    disposeBase();
    const packs = createThemePacks({ legacyAvatarCss: false });
    const disposers: Array<() => void> = [];
    for (const pack of packs) {
      try {
        const off = b.registerThemePack(pack);
        if (typeof off === 'function') disposers.push(off);
      } catch {
        // skip individual failure safely
      }
    }
    basePackDisposers = disposers;
    packsRegistered = true;
  };

  const syncOverrides = (b: HostThemeBridge, p: SkinPrefs): void => {
    if (!packsRegistered) registerBase(b);
    const sig = JSON.stringify([
      p.preset === 'imessage' ? p.accent : 'blue',
      p.iconSurface,
      p.iconShape,
    ]);
    if (sig === overridesSignature) return;
    overridesSignature = sig;

    disposeOverrides();

    const needImAccent = p.preset === 'imessage' && p.accent !== 'blue';
    const customIcon = p.iconSurface !== 'theme' || p.iconShape !== 'theme';
    if (customIcon) {
      const baseIconPack = mergeIconPack(
        { iconPack: { surface: 'frameless', shape: 'squircle' } },
        {
          iconSurface: iconOverrideSurface(p),
          iconShape: iconOverrideShape(p),
        },
      );
      try {
        const off = b.registerThemePack({
          id: 'base',
          label: '平台默认',
          description: '平台内置中性基础配色（未安装或未启用主题包时使用）',
          light: {},
          dark: {},
          iconPack: baseIconPack,
        });
        if (typeof off === 'function') overridePackDisposers.push(off);
      } catch {
        // ignore
      }
    }

    for (const m of PACK_META) {
      const isIm = m.id === 'imessage';
      if (!((isIm && (needImAccent || customIcon)) || (!isIm && customIcon))) continue;
      const pack = buildOneThemePack(m.id, {
        accent: isIm ? p.accent : 'blue',
        iconSurface: iconOverrideSurface(p),
        iconShape: iconOverrideShape(p),
        legacyAvatarCss: false,
      });
      try {
        const off = b.registerThemePack(pack);
        if (typeof off === 'function') overridePackDisposers.push(off);
      } catch {
        // ignore
      }
    }
  };

  return {
    isRegistered: () => packsRegistered,
    registerBase,
    syncOverrides,
    disposeBase,
  };
}
