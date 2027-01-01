import { EMPTY_STRING_ARRAY } from './clientStaleHost';
import type { KernelPluginClientEntry } from './types';

export interface KernelClientPluginSyncState {
  settled: boolean;
  safeMode: boolean;
  failed: boolean;
  failedIds: readonly string[];
  staleHost: boolean;
  staleHostIds: readonly string[];
  staleHostMissingExports: readonly string[];
  clientIds: readonly string[];
  clientConfigs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  syncing: boolean;
  seq: number;
}

export const EMPTY_CLIENT_CONFIGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  Object.freeze({});

export const INITIAL_SYNC_STATE: KernelClientPluginSyncState = Object.freeze({
  settled: false,
  safeMode: false,
  failed: false,
  failedIds: EMPTY_STRING_ARRAY,
  staleHost: false,
  staleHostIds: EMPTY_STRING_ARRAY,
  staleHostMissingExports: EMPTY_STRING_ARRAY,
  clientIds: EMPTY_STRING_ARRAY,
  clientConfigs: EMPTY_CLIENT_CONFIGS,
  syncing: false,
  seq: 0,
});

export function makeEmptyOutcome(
  overrides: Partial<Omit<KernelClientPluginSyncState, 'seq'>> = {},
): Omit<KernelClientPluginSyncState, 'seq'> {
  return {
    settled: false,
    safeMode: false,
    failed: false,
    failedIds: EMPTY_STRING_ARRAY,
    staleHost: false,
    staleHostIds: EMPTY_STRING_ARRAY,
    staleHostMissingExports: EMPTY_STRING_ARRAY,
    clientIds: EMPTY_STRING_ARRAY,
    clientConfigs: EMPTY_CLIENT_CONFIGS,
    syncing: false,
    ...overrides,
  };
}

export function freezeClientConfigs(
  desired: Map<string, KernelPluginClientEntry>,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  if (desired.size === 0) return EMPTY_CLIENT_CONFIGS;
  const out: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const [id, entry] of desired.entries()) {
    out[id] = Object.freeze({ ...entry.config });
  }
  return Object.freeze(out);
}

export function computeStateKey(entry: KernelPluginClientEntry): string {
  return JSON.stringify({
    config: entry.config ?? {},
    botConfigs: entry.botConfigs ?? {},
    scope: entry.scope ?? { scope: 'global' },
  });
}
