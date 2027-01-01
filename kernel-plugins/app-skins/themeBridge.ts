import { buildAvatarIconCss, buildStructureCss } from './skins/structureCss';
import {
  buildOneThemePack,
  getEffectiveTokens,
  isThemePackId,
  type PresetSelection,
  type SkinPresetId,
} from './skins/packs';
import type { ImAccentId } from './skins/imessage';
import {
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
import {
  adoptInitialPreset,
  createBridgePackManager,
  effectiveBubble,
  iconOverrideShape,
  iconOverrideSurface,
  snapshotExtraAttrs,
  syncMetaThemeColor,
  writeFallbackSnapshot,
} from './themeBridgeHelpers';
import {
  getHostTheme,
  getThemeBridge,
  isThemePackObject,
  type HostThemeBridge,
  type ThemeBridge,
} from './themeBridgeTypes';

export { getHostTheme, getThemeBridge, type HostThemeBridge, type ThemeBridge };

export function createSkinController(config?: Record<string, unknown>) {
  const root = document.documentElement;
  let bridge: HostThemeBridge | null = getHostTheme();
  let prefs: SkinPrefs = adoptInitialPreset(loadPrefs(defaultPrefs(config)), bridge);
  let mode: ThemeMode = bridge?.getStoredTheme ? bridge.getStoredTheme() : getStoredThemeMode();
  let legacyStyleEl: HTMLStyleElement | null = null;
  const writtenVars = new Set<string>();
  const listeners = new Set<() => void>();
  const packManager = createBridgePackManager();

  let disposed = false;
  let internalDatasetWrite = false;
  let applyingInternally = false;
  let transitionTimer: ReturnType<typeof setTimeout> | null = null;
  let modeApplyTimer: ReturnType<typeof setTimeout> | null = null;
  let bridgePollTimer: ReturnType<typeof setInterval> | null = null;
  let bridgePollCount = 0;
  let cleanupExternalThemeSubs: Array<() => void> = [];
  let suppressObserverUntil = 0;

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

  function persistBootSnapshot(p: SkinPrefs): void {
    const attrs = snapshotExtraAttrs(p);
    if (bridge) {
      try {
        bridge.persistThemeBootSnapshot?.(attrs);
      } catch {
        // optional
      }
      if (!bridge.persistThemeBootSnapshot) {
        writeFallbackSnapshot(p, attrs);
      }
      return;
    }
    writeFallbackSnapshot(p, attrs);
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

    if (!bridge) {
      const b = getHostTheme();
      if (b) {
        bridge = b;
        mode = bridge.getStoredTheme ? bridge.getStoredTheme() : mode;
        attachBridgeListeners();
      }
    }

    const isBase = prefs.preset === 'base';
    if (isBase) {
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
    setRootAttr('data-avatar-motion', prefs.motion === 'off' ? 'off' : null);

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

    if (!bridge) {
      setRootAttr('data-icon-surface', iconOverrideSurface(prefs));
      setRootAttr('data-icon-shape', iconOverrideShape(prefs));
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
      applyingInternally = true;
      try {
        ensureLegacyStyle('');
        if (!packManager.isRegistered()) packManager.registerBase(bridge);
        packManager.syncOverrides(bridge, prefs);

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
        const pack = buildOneThemePack(prefs.preset, {
          accent: prefs.accent,
          legacyAvatarCss: true,
        });
        ensureLegacyStyle(pack.css ?? '');
      }
    }

    if (persistStorage) persistBootSnapshot(prefs);
    syncMetaThemeColor(root, prefs);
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

  function attachBridgeListeners(): void {
    cleanupExternalThemeSubs.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
    cleanupExternalThemeSubs = [];
    if (!bridge || typeof bridge.subscribeThemePacks !== 'function') return;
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
        applyAll(false);
        notify();
      }
    });
    if (typeof off === 'function') cleanupExternalThemeSubs.push(off);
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
            prefs = { ...prefs, preset: cur, assistantBubble: null };
            savePrefs(prefs);
            applyAll(false);
            notify();
            return;
          }
          if (cur !== prefs.preset && cur && cur !== 'warm-neutral') {
            internalDatasetWrite = true;
            root.dataset.themePreset = prefs.preset;
            internalDatasetWrite = false;
          }
        } else if (cur !== prefs.preset && Date.now() >= suppressObserverUntil) {
          internalDatasetWrite = true;
          root.dataset.themePreset = prefs.preset;
          internalDatasetWrite = false;
        }
      }
    }
    if (classChanged) {
      if (modeApplyTimer) clearTimeout(modeApplyTimer);
      modeApplyTimer = setTimeout(() => {
        modeApplyTimer = null;
        if (!bridge) {
          const isDark = root.classList.contains('dark');
          const nextMode: ThemeMode = isDark ? 'dark' : 'light';
          if (mode !== 'auto' && mode !== nextMode) {
            mode = nextMode;
            try { window.localStorage.setItem(THEME_MODE_KEY, nextMode); } catch { /* ignore */ }
          }
        }
        applyAll(false);
        notify();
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
    if (!bridge && ev.key === THEME_MODE_KEY) {
      mode = getStoredThemeMode();
      applyAll(false);
      notify();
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
      packManager.disposeBase();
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
