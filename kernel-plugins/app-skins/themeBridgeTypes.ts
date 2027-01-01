import * as pbClient from 'pi-bot/client';
import type { ThemePack } from './skins/packs';
import type { ThemeMode } from './prefs';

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
  applyThemeToDocument?(
    mode: ThemeMode,
    systemDark?: boolean,
    options?: { unregisteredGraceMs?: number; persistSnapshot?: boolean },
  ): boolean;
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

export function isThemePackObject(b: HostThemeBridge | null): b is HostThemeBridge {
  return Boolean(b && typeof b.registerThemePack === 'function' && typeof b.setStoredThemePreset === 'function');
}
