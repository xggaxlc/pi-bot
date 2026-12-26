import { useSyncExternalStore } from 'react';
import { toolLabelsRegistry } from './toolLabelsRegistry';

/**
 * Subscribes the calling component to tool-label registry changes.
 *
 * Client plugin bundles can arrive after rows are already rendered (async load / hot reload),
 * so components that render `getToolLabel(...)` subscribe here: a late-registered label
 * (e.g. `feishu_send`) replaces the fallback on already rendered rows without an unrelated re-render.
 *
 * Callers that cache label strings in a `useMemo` (process layouts) must also put the returned
 * version in that memo's dependency list, mirroring how they depend on `locale`.
 */
export function useToolLabelsVersion(): number {
  return useSyncExternalStore(
    toolLabelsRegistry.subscribe,
    () => toolLabelsRegistry.getVersion(),
    () => toolLabelsRegistry.getVersion(),
  );
}
