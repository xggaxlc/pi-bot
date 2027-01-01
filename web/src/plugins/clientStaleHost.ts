import {
  STALE_HOST_SHARED_MODULE_ERROR_CODE,
  STALE_HOST_SHARED_MODULE_ERROR_NAME,
} from '../../../src/contracts/kernel-client.js';

export const EMPTY_STRING_ARRAY: readonly string[] = Object.freeze([]);

export interface StaleHostSharedModuleErrorInfo {
  specifier: string;
  missingExports: string[];
}

export function getStaleHostErrorInfo(error: unknown): StaleHostSharedModuleErrorInfo | null {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    try {
      const record = current as {
        name?: unknown;
        code?: unknown;
        specifier?: unknown;
        missingExports?: unknown;
        cause?: unknown;
      };
      if (
        record.code === STALE_HOST_SHARED_MODULE_ERROR_CODE
        || record.name === STALE_HOST_SHARED_MODULE_ERROR_NAME
      ) {
        const specifier =
          typeof record.specifier === 'string' && record.specifier.trim()
            ? record.specifier.trim()
            : 'pi-bot/client';
        const missingExports = Array.isArray(record.missingExports)
          ? record.missingExports.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          : [];
        return { specifier, missingExports };
      }
      current = record.cause;
    } catch {
      return null;
    }
  }
  return null;
}

export function isStaleHostError(error: unknown): boolean {
  return getStaleHostErrorInfo(error) !== null;
}

export function formatStaleHostMissingExports(
  bySpecifier: Map<string, Set<string>>,
): readonly string[] {
  if (bySpecifier.size === 0) return EMPTY_STRING_ARRAY;
  const formatted: string[] = [];
  for (const specifier of [...bySpecifier.keys()].sort()) {
    const names = bySpecifier.get(specifier)!;
    formatted.push(names.size > 0 ? `${specifier} (${[...names].sort().join(', ')})` : specifier);
  }
  return Object.freeze(formatted);
}

export function recordStaleHostInfo(
  bySpecifier: Map<string, Set<string>>,
  info: StaleHostSharedModuleErrorInfo,
): void {
  let set = bySpecifier.get(info.specifier);
  if (!set) {
    set = new Set<string>();
    bySpecifier.set(info.specifier, set);
  }
  for (const name of info.missingExports) {
    set.add(name);
  }
}
