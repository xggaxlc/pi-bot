import type { ExtensionScope } from '../contracts/plugin-shared.js';

/** Valid plugin id format (`^[a-z][a-z0-9-]{1,47}$`). */
export const EXTENSION_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;

/** Maximum number of config schema fields accepted in a plugin manifest. */
export const MAX_CONFIG_FIELDS = 24;

export function defaultExtensionScope(): ExtensionScope {
  return { scope: 'global' };
}

export function normalizeExtensionScope(raw: unknown): ExtensionScope {
  if (!raw || typeof raw !== 'object') return defaultExtensionScope();
  const obj = raw as Record<string, unknown>;
  const scope = obj.scope === 'selected' || obj.scope === 'off' ? obj.scope : 'global';
  const bots = Array.isArray(obj.bots)
    ? obj.bots.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : undefined;
  const deny = Array.isArray(obj.deny)
    ? obj.deny.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : undefined;
  return {
    scope,
    ...(bots && bots.length > 0 ? { bots: [...new Set(bots)] } : {}),
    ...(deny && deny.length > 0 ? { deny: [...new Set(deny)] } : {}),
  };
}

export interface NormalizedPlatformWideState {
  enabled: boolean;
  scope: ExtensionScope;
  changed: boolean;
}

/**
 * Normalize persisted/patched state for platformWide plugins:
 * - scope is always `{ scope: 'global' }` (stripping `selected`, `off`, `bots`, and `deny`)
 * - `off` disables the plugin unless `explicitEnabled` is provided
 * - `selected` / `deny` keep `enabled` unchanged
 */
export function normalizePlatformWidePluginState(
  enabled: boolean,
  scope: ExtensionScope,
  explicitEnabled?: boolean,
): NormalizedPlatformWideState {
  const normalizedScope = normalizeExtensionScope(scope);
  const hasExtras =
    Boolean(normalizedScope.bots && normalizedScope.bots.length > 0)
    || Boolean(normalizedScope.deny && normalizedScope.deny.length > 0);
  const scopeNeedsChange = normalizedScope.scope !== 'global' || hasExtras;
  const nextEnabled =
    explicitEnabled !== undefined
      ? explicitEnabled
      : normalizedScope.scope === 'off'
        ? false
        : enabled;
  return {
    enabled: nextEnabled,
    scope: defaultExtensionScope(),
    changed: scopeNeedsChange || nextEnabled !== enabled,
  };
}

export function isExtensionEnabledForBot(enabled: boolean, scope: ExtensionScope, botId: string): boolean {
  if (!enabled) return false;
  if (scope.scope === 'off') return false;
  if (scope.deny?.includes(botId)) return false;
  if (scope.scope === 'selected') return Boolean(scope.bots?.includes(botId));
  return true;
}
