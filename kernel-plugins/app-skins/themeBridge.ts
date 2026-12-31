import * as pbClient from 'pi-bot/client';
import { buildAvatarIconCss, buildStructureCss } from './skins/structureCss';
import {
  PACK_META,
  buildOneThemePack,
  createThemePacks,
  getEffectiveTokens,
  getPackMeta,
  isThemePackId,
  mergeIconPack,
  type PresetSelection,
  type SkinPresetId,
  type ThemeIconPackConfig,
  type ThemePack,
} from './skins/packs';
import type { ImAccentId } from './skins/imessage';
import {
  SKIN_BOOT_KEY,
  STORAGE_KEY,
  THEME_MODE_KEY,
  THEME_PRESET_KEY,
  defaultPrefs,
  getStoredThemeMode,
  loadPrefs,
  resolveIsDark,
  savePrefs,
  type SkinPrefs,
  type ThemeMode,
} from './prefs';

/**
 * Platform theme host bridge — exact contract from feat/ui-core (`web/src/lib/theme/runtime.ts`
 * and `web/src/plugins/platformModules.ts` `export const theme = { ... }`).
 */
export interface HostThemeBridge {
  registerThemePack(pack: ThemePack): () => void;
  getRegisteredThemePacks?(): readonly ThemePack[];
  getThemePack?(id?: string): ThemePack | undefined;
  subscribeThemePacks?(listener: () => void): () => void;
  getStoredThemePreset?(): string;
  setStoredThemePreset(id: string): void;
  getStoredTheme?(): ThemeMode;
  setStoredTheme?(mode: ThemeMode): void;
  applyThemeToDocument?(mode: ThemeMode, systemDark?: boolean, options?: { unregisteredGraceMs?: number; persistSnapshot?: boolean }): boolean;
  persistThemeBootSnapshot?(extraAttrs?: Record<string, string>, extraCss?: string): void;
  useThemeMode?(): { mode: ThemeMode; isDark: boolean; setMode: (m: ThemeMode) => void };
  useThemePreset?(): { preset: string; setPreset: (id: string) => void };
  refreshThemeAfterExternalSkinChange?(): void;
  DEFAULT_THEME_PRESET?: string;
}

export type ThemeBridge = HostThemeBridge;

/**
 * Dual-source lookup (new & old hosts both safe):
 * - Old v0.44.0 `pi-bot/client` shim does NOT destructure `theme` (esbuild folds `(pbClient as any).theme` to undefined).
 * - New platform `pi-bot/client` shim DOES destructure `theme` (same reference as `globalThis.__PI_BOT_THEME__`).
 * - Runtime read prefers `globalThis.__PI_BOT_THEME__` (survives module load order & HMR), falls back to `pbClient.theme`
 *   and `globalThis.__PI_BOT_MODULES__['pi-bot/client']?.theme`.
 */
export function getHostTheme(): HostThemeBridge | null {
  const g = globalThis as unknown as Record<string, any>;
  const themeKey = 'theme';
  const candidates = [
    g.__PI_BOT_THEME__,
    (pbClient as Record<string, unknown>)[themeKey],
    g.__PI_BOT_MODULES__?.['pi-bot/client']?.theme,
    g.__PI_BOT_THEME_REGISTRY__,
  ];
  for (const c of candidates) {
    if (c && typeof c === 'object' && typeof c.registerThemePack === 'function' && typeof c.setStoredThemePreset === 'function') {
      return c as HostThemeBridge;
    }
  }
  return null;
}

export const getThemeBridge = getHostTheme;

function isThemePackObject(b: HostThemeBridge | null): b is HostThemeBridge {
  return Boolean(b && typeof b.registerThemePack === 'function' && typeof b.setStoredThemePreset === 'function');
}

export function createSkinController(config?: Record<string, unknown>) {
  const root = document.documentElement;
  let prefs: SkinPrefs = loadPrefs(defaultPrefs(config));
  let bridge: HostThemeBridge | null = getHostTheme();
  let mode: ThemeMode = bridge?.getStoredTheme ? bridge.getStoredTheme() : getStoredThemeMode();
  let legacyStyleEl: HTMLStyleElement | null = null;
  const writtenVars = new Set<string>();
  const listeners = new Set<() => void>();

  // Bridge registrations: base 8 packs registered once; overrides stacked & disposed on change/unmount
  let basePackDisposers: Array<() => void> = [];
  let overridePackDisposers: Array<() => void> = [];
  let overridesSignature = '';
  let packsRegistered = false;

  let disposed = false;
  let internalDatasetWrite = false;
  let applyingInternally = false;
  let transitionTimer: ReturnType<typeof setTimeout> | null = null;
  let modeApplyTimer: ReturnType<typeof setTimeout> | null = null;
  let bridgePollTimer: ReturnType<typeof setInterval> | null = null;
  let bridgePollCount = 0;
  let cleanupExternalThemeSubs: Array<() => void> = [];
  let suppressObserverUntil = 0;

  // Boot adoption priority (prevents first-paint -> post-mount preset flicker and keeps external picker in sync):
  // 1. Saved plugin prefs (explicit choice inside app-skins) always win on subsequent loads.
  // 2. When plugin prefs do NOT exist yet (first install / cleared prefs):
  //    a) `pibot:skin-boot` snapshot already rendered on first paint -> adopt its preset so UI never jumps;
  //    b) otherwise in bridge mode, adopt host stored preset if it is one of our 8 pack ids (not default 'base');
  //    c) otherwise in legacy mode, adopt stored `pibot:theme-preset` if it is one of our 8 pack ids or the classic 5.
  const hasSavedPluginPrefs = (() => {
    try { return Boolean(window.localStorage.getItem(STORAGE_KEY)); } catch { return false; }
  })();
  if (!hasSavedPluginPrefs) {
    let bootSkin = '';
    try {
      const rawBoot = window.localStorage.getItem('pibot:skin-boot');
      if (rawBoot) {
        const parsed = JSON.parse(rawBoot) as { skin?: string; preset?: string };
        bootSkin = parsed.skin || parsed.preset || '';
      }
    } catch { /* ignore */ }
    if (isThemePackId(bootSkin)) {
      prefs = { ...prefs, preset: bootSkin, assistantBubble: null };
    } else if (bridge) {
      const hostPreset = bridge.getStoredThemePreset ? bridge.getStoredThemePreset() : '';
      if (isThemePackId(hostPreset)) {
        prefs = { ...prefs, preset: hostPreset, assistantBubble: null };
      }
    } else {
      let storedPreset = '';
      try { storedPreset = window.localStorage.getItem(THEME_PRESET_KEY) || ''; } catch { /* ignore */ }
      const classic5 = ['warm-neutral', 'cool-slate', 'ocean-indigo', 'plum-violet', 'air-editorial'];
      if (isThemePackId(storedPreset) && storedPreset !== 'imessage' && (classic5.includes(storedPreset))) {
        prefs = { ...prefs, preset: storedPreset as SkinPrefs['preset'], assistantBubble: null };
      } else if (storedPreset === 'imessage') {
        prefs = { ...prefs, preset: 'imessage', assistantBubble: null };
      }
    }
  }

  const effectiveBubble = (p: SkinPrefs): boolean => {
    if (p.assistantBubble !== null) return p.assistantBubble;
    const meta = getPackMeta(p.preset);
    return meta ? meta.defaultBubble : false;
  };

  const iconOverrideSurface = (p: SkinPrefs): ThemeIconPackConfig['surface'] | null =>
    p.iconSurface === 'theme' ? null : p.iconSurface;

  const iconOverrideShape = (p: SkinPrefs): 'squircle' | 'rounded' | 'circle' | null =>
    p.iconShape === 'theme' ? null : p.iconShape;

  function snapshotExtraAttrs(p: SkinPrefs): Record<string, string> {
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

  // ---------- Legacy DOM token & <style> management (ONLY when no bridge) ----------
  function applyTokensInlineLegacy(map: Record<string, string>): void {
    for (const k of writtenVars) root.style.removeProperty(k);
    writtenVars.clear();
    for (const k of Object.keys(map)) {
      root.style.setProperty(k, map[k]);
      writtenVars.add(k);
    }
  }

  function clearInlineTokensLegacy(): void {
    for (const k of writtenVars) root.style.removeProperty(k);
    writtenVars.clear();
  }

  function ensureLegacyStyle(css: string): void {
    if (!css) {
      if (legacyStyleEl && legacyStyleEl.parentNode) legacyStyleEl.parentNode.removeChild(legacyStyleEl);
      legacyStyleEl = null;
      document.querySelectorAll('style[data-pb-active-skin-css]').forEach((el) => el.remove());
      return;
    }
    if (!legacyStyleEl || !legacyStyleEl.isConnected) {
      legacyStyleEl = document.querySelector('style[data-pb-active-skin-css="active"]') as HTMLStyleElement | null;
      if (!legacyStyleEl) {
        legacyStyleEl = document.createElement('style');
        legacyStyleEl.setAttribute('data-pb-active-skin-css', 'active');
        document.head.appendChild(legacyStyleEl);
      }
    }
    if (legacyStyleEl.textContent !== css) legacyStyleEl.textContent = css;
  }

  // ---------- Bridge pack registration (line A native iconPack & stack override semantics) ----------
  function registerBasePacksOnBridge(b: HostThemeBridge): void {
    disposeBasePacks();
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
  }

  function disposeOverrides(): void {
    for (const fn of overridePackDisposers.splice(0)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  function disposeBasePacks(): void {
    // Dispose overrides first (they sit on top of base stacks)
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
  }

  /** Rebuild & stack-override only the packs whose native pack fields (tokens/iconPack) changed. */
  function syncBridgePackOverrides(b: HostThemeBridge, p: SkinPrefs): void {
    if (!packsRegistered) registerBasePacksOnBridge(b);
    const sig = JSON.stringify([
      p.preset === 'imessage' ? p.accent : 'blue',
      p.iconSurface,
      p.iconShape,
    ]);
    if (sig === overridesSignature) return;
    overridesSignature = sig;

    // Dispose previous overrides first (returns stack to clean base packs), then push fresh overrides.
    disposeOverrides();

    const needImAccent = p.preset === 'imessage' && p.accent !== 'blue';
    // Also keep iconPack overrides consistent across 'base' and all 8 packs so switching presets keeps chosen icon style,
    // including when the user stays on the platform default ('base') theme.
    // To minimize re-registration work we override:
    // - 'base' whenever iconSurface or iconShape is explicitly overridden by user
    // - imessage always if accent/iconSurface/iconShape differs from its defaults
    // - other packs only when iconSurface or iconShape explicitly overridden by user.
    // Keep iconPack overrides registered for all non-base packs even while preset === 'base',
    // matching overridesSignature so switching back from 'base' preserves the user's icon prefs.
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
    const targetIds: SkinPresetId[] = [];
    for (const m of PACK_META) {
      const isIm = m.id === 'imessage';
      if ((isIm && (needImAccent || customIcon)) || (!isIm && customIcon)) targetIds.push(m.id);
    }

    // To avoid leaving a stale override for a pack whose defaults now match (already handled by disposeOverrides above),
    // build clean fresh packs from PACK_META (never mutating the previously registered object).
    for (const id of targetIds) {
      const pack = buildOneThemePack(id, {
        accent: id === 'imessage' ? p.accent : 'blue',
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
  }

  function persistBootSnapshot(p: SkinPrefs): void {
    const attrs = snapshotExtraAttrs(p);
    if (bridge) {
      // Line A host owns light/dark tokens & unified pack css in localStorage['pibot:skin-boot'].
      // Pass extraAttrs so host records our tuning data-* attributes into snapshot.dataAttrs and reuses them later.
      try {
        bridge.persistThemeBootSnapshot?.(attrs);
      } catch {
        // optional
      }
      // Safety net if host lacks persistThemeBootSnapshot (minimal test bridge): write compatible snapshot ourselves
      // with BOTH line A field names (`skin`, `dataAttrs`) and aliases (`preset`, `attrs`).
      if (!bridge.persistThemeBootSnapshot) {
        writeFallbackSnapshot(p, attrs);
      }
      return;
    }

    writeFallbackSnapshot(p, attrs);
  }

  function writeFallbackSnapshot(p: SkinPrefs, attrs: Record<string, string>): void {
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

  function setRootAttr(name: string, value: string | null): void {
    if (value === null) {
      if (root.hasAttribute(name)) root.removeAttribute(name);
    } else if (root.getAttribute(name) !== value) {
      root.setAttribute(name, value);
    }
  }

  function applyModeToDom(m: ThemeMode, persistStorage = true): void {
    mode = m;
    if (persistStorage) {
      try {
        if (window.localStorage.getItem(THEME_MODE_KEY) !== m) {
          window.localStorage.setItem(THEME_MODE_KEY, m);
        }
      } catch {
        // ignore
      }
    }
    const isDark = resolveIsDark(m);
    root.classList.toggle('dark', isDark);
    internalDatasetWrite = true;
    root.dataset.theme = m;
    internalDatasetWrite = false;
    root.style.colorScheme = isDark ? 'dark' : 'light';
  }

  function applyAll(animate = true, persistStorage = true): void {
    if (disposed || typeof document === 'undefined' || !document.documentElement) return;

    // Late-detect bridge
    if (!bridge) {
      const b = getHostTheme();
      if (b) {
        bridge = b;
        mode = bridge.getStoredTheme ? bridge.getStoredTheme() : mode;
        attachBridgeListeners();
      }
    }

    // Root structural flags (plugin-owned tuning attributes — line A host does not manage these).
    // Apply them before invoking bridge.applyThemeToDocument so the host never writes a stale snapshot mid-sync.
    const isBase = prefs.preset === 'base';
    if (isBase) {
      // Clean native restore: remove plugin tuning attributes that affect layout
      setRootAttr('data-skin-bubble', null);
      setRootAttr('data-skin-mobile-full', null);
      setRootAttr('data-skin-glass', null);
      setRootAttr('data-skin-font-scale', null);
    } else {
      setRootAttr('data-skin-bubble', effectiveBubble(prefs) ? 'on' : 'off');
      setRootAttr('data-skin-mobile-full', prefs.mobileFullWidth ? '1' : '0');
      setRootAttr('data-skin-glass', prefs.glass ? 'on' : 'off');
      setRootAttr('data-skin-font-scale', prefs.fontScale === 100 ? null : String(prefs.fontScale));
    }
    setRootAttr('data-skin-motion', isBase ? 'off' : prefs.motion);
    // Distinguish user-explicit motion="off" from base theme's implicit data-skin-motion="off" so base
    // can still animate running/waiting/needs-you avatars unless the user explicitly turned motion off.
    setRootAttr('data-avatar-motion', prefs.motion === 'off' ? 'off' : null);

    // Mode & dark class
    if (bridge) {
      const hostMode = bridge.getStoredTheme ? bridge.getStoredTheme() : mode;
      mode = hostMode;
      if (persistStorage) {
        try {
          if (window.localStorage.getItem(THEME_MODE_KEY) !== hostMode) {
            window.localStorage.setItem(THEME_MODE_KEY, hostMode);
          }
        } catch { /* ignore */ }
      }
      // Refresh host externalBootAttrs before applyThemeToDocument persists the snapshot when preset is unchanged.
      const hostPresetBefore = bridge.getStoredThemePreset ? bridge.getStoredThemePreset() : '';
      if (persistStorage && hostPresetBefore === prefs.preset && bridge.persistThemeBootSnapshot) {
        try { bridge.persistThemeBootSnapshot(snapshotExtraAttrs(prefs)); } catch { /* optional */ }
      }
      applyingInternally = true;
      let isDark: boolean;
      try {
        isDark = typeof bridge.applyThemeToDocument === 'function'
          ? bridge.applyThemeToDocument(hostMode, undefined, persistStorage ? undefined : { persistSnapshot: false })
          : resolveIsDark(hostMode);
      } finally {
        applyingInternally = false;
      }
      root.classList.toggle('dark', Boolean(isDark));
      internalDatasetWrite = true;
      root.dataset.theme = hostMode;
      internalDatasetWrite = false;
      root.style.colorScheme = isDark ? 'dark' : 'light';
    } else {
      applyModeToDom(mode, persistStorage);
    }

    // Legacy avatar CSS fallback attributes: ONLY set in legacy (no-bridge) mode.
    // In bridge mode iconPack goes through native registration (or BotAvatarIcon surface props) — never CSS !important hacks.
    if (!bridge) {
      const surf = iconOverrideSurface(prefs);
      const shape = iconOverrideShape(prefs);
      setRootAttr('data-icon-surface', surf);
      setRootAttr('data-icon-shape', shape);
    } else {
      setRootAttr('data-icon-surface', null);
      setRootAttr('data-icon-shape', null);
    }

    if (animate && prefs.motion !== 'off' && !isBase && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      root.setAttribute('data-pb-transitioning', '1');
      if (transitionTimer) clearTimeout(transitionTimer);
      transitionTimer = setTimeout(() => {
        root.removeAttribute('data-pb-transitioning');
        transitionTimer = null;
      }, 240);
    }

    suppressObserverUntil = Date.now() + 80;

    if (bridge) {
      // Bridge mode: platform owns inline tokens, `<style data-theme-pack-css>`, and preset attr.
      // Guard synchronous registration/override/preset sync against self-triggered subscribeThemePacks callbacks
      // (building all 8 packs can exceed 80ms on slow CPUs, which previously let host default 'base' overwrite prefs.preset).
      applyingInternally = true;
      try {
        ensureLegacyStyle('');
        if (!packsRegistered) registerBasePacksOnBridge(bridge);

        // 1) Ensure preset tokens/iconPack overrides are stacked on bridge BEFORE switching active preset
        syncBridgePackOverrides(bridge, prefs);

        // 2) Switch active preset via host API (`'base'` restores native platform)
        const hostCur = bridge.getStoredThemePreset ? bridge.getStoredThemePreset() : '';
        if ((persistStorage && hostCur !== prefs.preset) || root.dataset.themePreset !== prefs.preset) {
          try {
            if (persistStorage) bridge.setStoredThemePreset(prefs.preset);
          } catch {
            internalDatasetWrite = true;
            root.dataset.themePreset = prefs.preset;
            internalDatasetWrite = false;
          }
        }
        // Fallback guard if minimal bridge did not set dataset/theme-pack-css
        if (root.dataset.themePreset !== prefs.preset) {
          internalDatasetWrite = true;
          root.dataset.themePreset = prefs.preset;
          internalDatasetWrite = false;
        }
      } finally {
        applyingInternally = false;
        suppressObserverUntil = Date.now() + 80;
      }
    } else {
      // Legacy self-contained mode: plugin owns inline tokens + ONE active <style>
      internalDatasetWrite = true;
      root.dataset.themePreset = prefs.preset;
      internalDatasetWrite = false;
      if (persistStorage) {
        try {
          if (window.localStorage.getItem(THEME_PRESET_KEY) !== prefs.preset) {
            window.localStorage.setItem(THEME_PRESET_KEY, prefs.preset);
          }
        } catch {
          // ignore
        }
      }
      const tokens = getEffectiveTokens(prefs.preset, prefs.accent);
      if (prefs.preset === 'base' || !tokens) {
        clearInlineTokensLegacy();
        ensureLegacyStyle('');
      } else {
        applyTokensInlineLegacy(root.classList.contains('dark') ? tokens.dark : tokens.light);
        // Include avatar fallback CSS in legacy mode only
        const pack = buildOneThemePack(prefs.preset, {
          accent: prefs.accent,
          legacyAvatarCss: true,
        });
        ensureLegacyStyle(pack.css ?? '');
      }
    }

    if (persistStorage) persistBootSnapshot(prefs);
    syncMetaThemeColor();
  }

  function syncMetaThemeColor(): void {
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

  function notify(): void {
    for (const fn of Array.from(listeners)) fn();
  }

  function update(patch: Partial<SkinPrefs>, animate = true): void {
    const presetChanged = patch.preset !== undefined && patch.preset !== prefs.preset;
    const next: SkinPrefs = { ...prefs, ...patch };
    if (presetChanged && patch.assistantBubble === undefined) next.assistantBubble = null;
    prefs = next;
    savePrefs(prefs);
    applyAll(animate);
    notify();
  }

  function setPreset(preset: PresetSelection): void {
    update({ preset }, true);
  }

  function setMode(next: ThemeMode): void {
    mode = next;
    if (bridge?.setStoredTheme) {
      try {
        bridge.setStoredTheme(next);
      } catch {
        applyModeToDom(next);
      }
    } else {
      applyModeToDom(next);
    }
    applyAll(false);
    notify();
  }

  function resetTuning(): void {
    update({
      assistantBubble: null,
      mobileFullWidth: true,
      glass: true,
      motion: 'ios',
      accent: 'blue',
      iconSurface: 'theme',
      iconShape: 'theme',
      fontScale: 100,
    });
  }

  function getModeState(): { mode: ThemeMode; isDark: boolean } {
    const m = bridge?.getStoredTheme ? bridge.getStoredTheme() : mode;
    return { mode: m, isDark: m === 'dark' || (m === 'auto' ? root.classList.contains('dark') || resolveIsDark('auto') : false) };
  }

  // ---------- Subscriptions: dark class, preset changes (external UI / CommandPalette / host hooks), storage, media ----------
  function attachBridgeListeners(): void {
    cleanupExternalThemeSubs.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
    cleanupExternalThemeSubs = [];
    if (!bridge) return;
    if (typeof bridge.subscribeThemePacks === 'function') {
      const off = bridge.subscribeThemePacks(() => {
        if (disposed || applyingInternally) return;
        const hp = bridge?.getStoredThemePreset ? bridge.getStoredThemePreset() : '';
        const hm = bridge?.getStoredTheme ? bridge.getStoredTheme() : mode;
        let changed = false;
        if ((isThemePackId(hp) || hp === 'base') && hp !== prefs.preset && Date.now() >= suppressObserverUntil) {
          prefs = { ...prefs, preset: hp, assistantBubble: null };
          savePrefs(prefs);
          changed = true;
        }
        if (hm !== mode) { mode = hm; changed = true; }
        if (changed) {
          // Re-apply only flags & ensure snapshot for current tuning (no preset loop because hp === prefs.preset now)
          applyAll(false);
          notify();
        }
      });
      if (typeof off === 'function') cleanupExternalThemeSubs.push(off);
    }
  }

  const observer = new MutationObserver((muts) => {
    if (internalDatasetWrite || applyingInternally || disposed) return;
    let classChanged = false;
    for (const m of muts) {
      if (m.type !== 'attributes') continue;
      if (m.attributeName === 'class') classChanged = true;
      else if (m.attributeName === 'data-theme-preset') {
        const cur = root.dataset.themePreset || '';
        if (bridge) {
          if ((isThemePackId(cur) || cur === 'base') && cur !== prefs.preset && Date.now() >= suppressObserverUntil) {
            // External preset switch via host (e.g. CommandPalette / theme picker)
            prefs = { ...prefs, preset: cur, assistantBubble: null };
            savePrefs(prefs);
            applyAll(false);
            notify();
            return;
          }
          if (cur !== prefs.preset && cur && cur !== 'warm-neutral') {
            // stale write — reassert ours
            internalDatasetWrite = true;
            root.dataset.themePreset = prefs.preset;
            internalDatasetWrite = false;
          }
        } else if (cur !== prefs.preset) {
          // Legacy host v0.44.0 resets data-theme-preset to its stored classic preset on mode toggle — restore ours
          if (Date.now() >= suppressObserverUntil) {
            internalDatasetWrite = true;
            root.dataset.themePreset = prefs.preset;
            internalDatasetWrite = false;
          }
        }
      }
    }
    if (classChanged) {
      if (modeApplyTimer) clearTimeout(modeApplyTimer);
      modeApplyTimer = setTimeout(() => {
        modeApplyTimer = null;
        // Dark class toggled externally (e.g. platform ThemeSwitcher cycleMode): sync mode + re-apply inline tokens in legacy
        if (!bridge) {
          const isDark = root.classList.contains('dark');
          const nextMode: ThemeMode = isDark ? 'dark' : 'light';
          if (mode !== 'auto' && mode !== nextMode) {
            mode = nextMode;
            try { window.localStorage.setItem(THEME_MODE_KEY, nextMode); } catch { /* ignore */ }
          }
          applyAll(false);
          notify();
        } else {
          applyAll(false);
          notify();
        }
      }, 0);
    }
  });
  observer.observe(root, { attributes: true, attributeFilter: ['class', 'data-theme-preset'] });

  const onStorage = (ev: StorageEvent) => {
    if (ev.key === STORAGE_KEY) {
      prefs = ev.newValue === null ? defaultPrefs(config) : loadPrefs(defaultPrefs(config));
      applyAll(false);
      notify();
      return;
    }
    if (ev.key === null) {
      // Another tab called localStorage.clear(): reset plugin tuning and adopt host defaults
      // without re-seeding cleared storage keys or snapshots.
      const hostPreset = bridge?.getStoredThemePreset
        ? bridge.getStoredThemePreset()
        : (window.localStorage.getItem(THEME_PRESET_KEY) || 'base');
      const nextPreset: SkinPrefs['preset'] = isThemePackId(hostPreset) || hostPreset === 'base' ? hostPreset : 'base';
      prefs = { ...defaultPrefs(config), preset: nextPreset, assistantBubble: null };
      mode = bridge?.getStoredTheme ? bridge.getStoredTheme() : getStoredThemeMode();
      applyAll(false, false);
      notify();
      return;
    }
    if (ev.key === THEME_MODE_KEY || ev.key === THEME_PRESET_KEY) {
      if (!bridge && ev.key === THEME_MODE_KEY) {
        mode = getStoredThemeMode();
        applyAll(false);
        notify();
      }
    }
  };
  window.addEventListener('storage', onStorage);

  let mediaQuery: MediaQueryList | null = null;
  const onMedia = () => {
    if (mode === 'auto') {
      if (!bridge) applyModeToDom('auto');
      applyAll(false);
      notify();
    }
  };
  try {
    mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    if (mediaQuery.addEventListener) mediaQuery.addEventListener('change', onMedia);
    else mediaQuery.addListener(onMedia);
  } catch {
    mediaQuery = null;
  }

  // Bridge late-attach poll (first 6s) + custom event
  bridgePollTimer = setInterval(() => {
    bridgePollCount++;
    if (!bridge) {
      const b = getHostTheme();
      if (b) {
        bridge = b;
        attachBridgeListeners();
        mode = bridge.getStoredTheme ? bridge.getStoredTheme() : mode;
        applyAll(false);
        notify();
      }
    }
    if (bridge || bridgePollCount >= 20) {
      if (bridgePollTimer) clearInterval(bridgePollTimer);
      bridgePollTimer = null;
    }
  }, 300);
  const onBridgeReady = () => {
    if (bridge) return;
    const b = getHostTheme();
    if (b) {
      bridge = b;
      attachBridgeListeners();
      applyAll(false);
      notify();
    }
  };
  window.addEventListener('pi-bot:theme-bridge-ready', onBridgeReady);

  if (bridge) attachBridgeListeners();
  applyAll(false);

  return {
    getPrefs: () => prefs,
    getMode: getModeState,
    getBridgeMode: () => isThemePackObject(bridge),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update: (patch: Partial<SkinPrefs>) => update(patch, true),
    setPreset: (preset: PresetSelection) => setPreset(preset),
    setMode,
    resetTuning,
    applyNow: () => applyAll(false),
    dispose: () => {
      disposed = true;
      observer.disconnect();
      cleanupExternalThemeSubs.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
      cleanupExternalThemeSubs = [];
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pi-bot:theme-bridge-ready', onBridgeReady);
      if (mediaQuery) {
        if (mediaQuery.removeEventListener) mediaQuery.removeEventListener('change', onMedia);
        else mediaQuery.removeListener(onMedia);
      }
      if (bridgePollTimer) clearInterval(bridgePollTimer);
      if (transitionTimer) clearTimeout(transitionTimer);
      if (modeApplyTimer) clearTimeout(modeApplyTimer);
      ensureLegacyStyle('');
      clearInlineTokensLegacy();
      disposeBasePacks();
      for (const a of [
        'data-skin-bubble',
        'data-skin-mobile-full',
        'data-skin-glass',
        'data-skin-motion',
        'data-avatar-motion',
        'data-skin-font-scale',
        'data-icon-surface',
        'data-icon-shape',
        'data-pb-transitioning',
      ]) {
        root.removeAttribute(a);
      }
      listeners.clear();
    },
  };
}

export type SkinController = ReturnType<typeof createSkinController>;
export { buildAvatarIconCss, buildStructureCss };
export type { SkinPresetId, PresetSelection, ImAccentId };
