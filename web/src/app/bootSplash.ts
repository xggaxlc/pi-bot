import { useEffect } from 'react';
import {
  SKIN_BOOT_STORAGE_KEY,
  THEME_PRESET_STORAGE_KEY,
  getStoredThemePreset,
  getThemePack,
  settleThemeFallbackNow,
  subscribeThemePacks,
  type ThemePack,
} from '../lib/theme';
import { kernelClientPluginLoader, type KernelClientPluginSyncState } from '../plugins/clientLoader';

export const BOOT_SPLASH_ID = 'pibot-boot-splash';
export const BOOT_SPLASH_STYLE_ID = 'pibot-boot-splash-style';
export const BOOT_SPLASH_MAX_WAIT_MS = 3000;
export const BOOT_SPLASH_FADE_MS = 120;
export const APP_SKINS_PLUGIN_ID = 'app-skins';
/** Must stay aligned with `kernel-plugins/app-skins/prefs.ts` DEFAULT_SKIN_PRESET. */
export const DEFAULT_APP_SKIN_PRESET = 'imessage';
/** Must stay aligned with `['base', ...THEME_IDS]` in `kernel-plugins/app-skins/skins/packs.ts`. */
export const APP_SKINS_PRESET_IDS: readonly string[] = Object.freeze([
  'base',
  'imessage',
  'linear',
  'macos',
  'warm-neutral',
  'cool-slate',
  'ocean-indigo',
  'plum-violet',
  'air-editorial',
]);
const APP_SKINS_PREFS_KEY = 'pibot:app-skins:prefs';

function isKnownAppSkinPreset(value: unknown): value is string {
  return typeof value === 'string' && APP_SKINS_PRESET_IDS.includes(value);
}

function normalizePreset(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 128) : null;
}

export interface BootThemeTarget {
  preset: string;
  explicit: boolean;
  source: 'theme-preset' | 'app-skins-prefs' | 'boot-snapshot' | 'server-default' | 'runtime' | 'app-skins-default';
}

export interface BootSplashGateState {
  bootstrapping: boolean;
  authRequired: boolean;
  bootstrapError: string | null;
  hasBots: boolean;
}

export type BootSplashDismissReason =
  | 'auth-required'
  | 'bootstrap-error'
  | 'base'
  | 'theme-ready'
  | 'safe-mode'
  | 'sync-settled-missing'
  | 'timeout';

export interface BootSplashDeps {
  doc?: Document | null;
  win?: Window | null;
  storage?: Pick<Storage, 'getItem'> | null;
  maxWaitMs?: number;
  fadeMs?: number;
  getStoredPreset?: () => string;
  getThemePack?: (id: string) => ThemePack | undefined;
  subscribeThemePacks?: (listener: () => void) => () => void;
  getSyncState?: () => KernelClientPluginSyncState;
  subscribeSyncState?: (listener: () => void) => () => void;
  settleThemeFallback?: () => void;
  onDismiss?: (reason: BootSplashDismissReason) => void;
  raf?: (cb: () => void) => unknown;
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  warn?: (msg: string) => void;
  prefersReducedMotion?: () => boolean;
}

function readServerDefaultAppSkin(syncState?: KernelClientPluginSyncState | null): string | null {
  const cfg = syncState?.clientConfigs?.[APP_SKINS_PLUGIN_ID];
  if (!cfg || typeof cfg !== 'object') return null;
  const candidate = normalizePreset(cfg.defaultSkin ?? cfg.defaultPreset);
  return isKnownAppSkinPreset(candidate) ? candidate : null;
}

/**
 * Resolve target cold-boot theme AND distinguish explicit user selection (which may release on `base`)
 * from default fallback on fresh install / cleared localStorage (which waits for app-skins defaultSkin / 'imessage').
 */
export function resolveBootThemeTarget(
  storage?: Pick<Storage, 'getItem'> | null,
  getStoredPreset: () => string = getStoredThemePreset,
  syncState?: KernelClientPluginSyncState | null,
): BootThemeTarget {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    const explicitPreset = normalizePreset(store?.getItem(THEME_PRESET_STORAGE_KEY));
    if (explicitPreset) {
      return { preset: explicitPreset, explicit: true, source: 'theme-preset' };
    }
    const rawPrefs = store?.getItem(APP_SKINS_PREFS_KEY);
    if (rawPrefs) {
      const prefs = JSON.parse(rawPrefs) as { preset?: unknown } | null;
      const prefPreset = normalizePreset(prefs?.preset);
      if (prefPreset) {
        return { preset: prefPreset, explicit: true, source: 'app-skins-prefs' };
      }
    }
    const rawBoot = store?.getItem(SKIN_BOOT_STORAGE_KEY);
    if (rawBoot) {
      const snap = JSON.parse(rawBoot) as { skin?: unknown; preset?: unknown } | null;
      const bootPreset = normalizePreset(snap?.skin ?? snap?.preset);
      if (bootPreset && bootPreset !== 'base') {
        return { preset: bootPreset, explicit: false, source: 'boot-snapshot' };
      }
    }
  } catch {
    // Storage unavailable or malformed: fall through to server/default app-skin preset.
  }

  const serverDefault = readServerDefaultAppSkin(syncState);
  if (serverDefault) {
    return { preset: serverDefault, explicit: false, source: 'server-default' };
  }

  try {
    const runtimePreset = normalizePreset(getStoredPreset());
    if (runtimePreset && runtimePreset !== 'base') {
      return { preset: runtimePreset, explicit: false, source: 'runtime' };
    }
  } catch {
    // Runtime preset lookup failed: fall back to default app-skin preset.
  }

  return { preset: DEFAULT_APP_SKIN_PRESET, explicit: false, source: 'app-skins-default' };
}

/**
 * Resolve the preset expected on cold boot without letting stale plugin prefs override an explicit `base` choice.
 */
export function resolveTargetBootPreset(
  storage?: Pick<Storage, 'getItem'> | null,
  getStoredPreset: () => string = getStoredThemePreset,
  syncState?: KernelClientPluginSyncState | null,
): string {
  return resolveBootThemeTarget(storage, getStoredPreset, syncState).preset;
}

export interface BootSplashController {
  startTimer(): void;
  evaluate(state: BootSplashGateState): void;
  isDone(): boolean;
  dispose(): void;
}

const FALLBACK_SETTLE_REASONS: ReadonlySet<BootSplashDismissReason> = new Set([
  'safe-mode',
  'sync-settled-missing',
  'bootstrap-error',
  'timeout',
]);

/**
 * Controls the static cold-start splash overlay (`#pibot-boot-splash`) placed outside `#root`.
 * Terminal once dismissed so manual theme/mode switches never re-show it.
 */
export function createBootSplashController(deps: BootSplashDeps = {}): BootSplashController {
  const getDoc = (): Document | null => (deps.doc !== undefined ? deps.doc : typeof document !== 'undefined' ? document : null);
  const getWin = (): Window | null => (deps.win !== undefined ? deps.win : typeof window !== 'undefined' ? window : null);
  const maxWaitMs = deps.maxWaitMs ?? BOOT_SPLASH_MAX_WAIT_MS;
  const fadeMs = deps.fadeMs ?? BOOT_SPLASH_FADE_MS;
  const lookupPack = deps.getThemePack ?? ((id: string) => getThemePack(id));
  const subPacks = deps.subscribeThemePacks ?? subscribeThemePacks;
  const readSync = deps.getSyncState ?? (() => kernelClientPluginLoader.getSyncState());
  const subSync = deps.subscribeSyncState ?? ((fn: () => void) => kernelClientPluginLoader.subscribeSyncState(fn));
  const settleFallback = deps.settleThemeFallback ?? settleThemeFallbackNow;
  const setTimer = deps.setTimeoutFn ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimeoutFn ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  const warn = deps.warn ?? ((msg: string) => console.warn(msg));
  const scheduleRaf =
    deps.raf ??
    ((cb: () => void) => {
      const win = getWin();
      if (win && typeof win.requestAnimationFrame === 'function') {
        return win.requestAnimationFrame(() => cb());
      }
      return setTimer(cb, 0);
    });
  const isReducedMotion =
    deps.prefersReducedMotion ??
    (() => {
      const win = getWin();
      try {
        return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
      } catch {
        return false;
      }
    });

  let done = false;
  let started = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let fadeTimerId: ReturnType<typeof setTimeout> | null = null;
  let unsubPacks: (() => void) | null = null;
  let unsubSync: (() => void) | null = null;
  let lastState: BootSplashGateState = {
    bootstrapping: true,
    authRequired: false,
    bootstrapError: null,
    hasBots: false,
  };

  const getSplashEl = (): HTMLElement | null => {
    const doc = getDoc();
    if (!doc || typeof doc.getElementById !== 'function') return null;
    return doc.getElementById(BOOT_SPLASH_ID);
  };

  const cleanupSubscriptions = (): void => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
    if (unsubPacks) {
      unsubPacks();
      unsubPacks = null;
    }
    if (unsubSync) {
      unsubSync();
      unsubSync = null;
    }
  };

  const removeDom = (): void => {
    const el = getSplashEl();
    if (el && el.parentNode && typeof el.parentNode.removeChild === 'function') {
      el.parentNode.removeChild(el);
    }
    const doc = getDoc();
    const styleEl = doc && typeof doc.getElementById === 'function' ? doc.getElementById(BOOT_SPLASH_STYLE_ID) : null;
    if (styleEl && styleEl.parentNode && typeof styleEl.parentNode.removeChild === 'function') {
      styleEl.parentNode.removeChild(styleEl);
    }
  };

  const dismiss = (reason: BootSplashDismissReason): void => {
    if (done) return;
    done = true;
    cleanupSubscriptions();

    if (FALLBACK_SETTLE_REASONS.has(reason)) {
      try {
        const target = resolveBootThemeTarget(deps.storage, deps.getStoredPreset, readSync());
        if (target.preset !== 'base' && !lookupPack(target.preset)) {
          settleFallback();
        }
      } catch {
        // Theme fallback resolution must never block dismissing the boot splash.
      }
    }
    deps.onDismiss?.(reason);

    const el = getSplashEl();
    if (!el) return;

    if (reason === 'timeout') {
      warn(`[boot-splash] Timed out after ${maxWaitMs}ms waiting for theme pack; revealing workspace.`);
      removeDom();
      return;
    }

    if (reason === 'auth-required' || reason === 'bootstrap-error') {
      removeDom();
      return;
    }

    // Wait two animation frames so the browser commits a full frame with the formal theme stylesheet before revealing.
    scheduleRaf(() => {
      scheduleRaf(() => {
        const current = getSplashEl();
        if (!current) return;
        const effectiveFade = isReducedMotion() ? 0 : fadeMs;
        if (effectiveFade <= 0) {
          removeDom();
          return;
        }
        current.classList?.add('is-hiding');
        fadeTimerId = setTimer(() => {
          fadeTimerId = null;
          removeDom();
        }, effectiveFade);
      });
    });
  };

  const checkReady = (): void => {
    if (done) return;
    if (!getSplashEl()) {
      done = true;
      cleanupSubscriptions();
      return;
    }
    if (lastState.authRequired) {
      dismiss('auth-required');
      return;
    }
    if (lastState.bootstrapping) {
      return;
    }
    if (lastState.bootstrapError && !lastState.hasBots) {
      dismiss('bootstrap-error');
      return;
    }
    const syncState = readSync();
    const target = resolveBootThemeTarget(deps.storage, deps.getStoredPreset, syncState);
    if (target.preset === 'base') {
      if (target.explicit || (syncState.settled && !syncState.syncing)) {
        dismiss('base');
      }
      return;
    }
    if (lookupPack(target.preset)) {
      dismiss('theme-ready');
      return;
    }
    if (syncState.settled && !syncState.syncing) {
      dismiss(syncState.safeMode ? 'safe-mode' : 'sync-settled-missing');
    }
  };

  const ensureSubscriptions = (): void => {
    if (done) return;
    if (!unsubPacks) unsubPacks = subPacks(checkReady);
    if (!unsubSync) unsubSync = subSync(checkReady);
  };

  return {
    startTimer(): void {
      if (done || started) return;
      if (!getSplashEl()) {
        done = true;
        return;
      }
      started = true;
      ensureSubscriptions();
      timerId = setTimer(() => {
        timerId = null;
        dismiss('timeout');
      }, maxWaitMs);
      const timerWithUnref = timerId as unknown as { unref?: () => void } | null;
      if (timerWithUnref && typeof timerWithUnref.unref === 'function') timerWithUnref.unref();
    },
    evaluate(state: BootSplashGateState): void {
      lastState = state;
      if (done) return;
      if (!started) this.startTimer();
      ensureSubscriptions();
      checkReady();
    },
    isDone(): boolean {
      return done;
    },
    dispose(): void {
      cleanupSubscriptions();
      if (fadeTimerId !== null) {
        clearTimer(fadeTimerId);
        fadeTimerId = null;
      }
    },
  };
}

let defaultController: BootSplashController | null = null;

function getDefaultController(): BootSplashController {
  if (!defaultController) defaultController = createBootSplashController();
  return defaultController;
}

export function startBootSplash(): void {
  getDefaultController().startTimer();
}

export function useBootSplashGate(state: BootSplashGateState): void {
  const { bootstrapping, authRequired, bootstrapError, hasBots } = state;
  useEffect(() => {
    getDefaultController().evaluate({ bootstrapping, authRequired, bootstrapError, hasBots });
  }, [bootstrapping, authRequired, bootstrapError, hasBots]);
}
