import React, { useMemo, useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { t } from '../lib/i18n';
import { getStaleHostErrorInfo } from './clientLoader';
import { isSlotEntryEnabledForBot, slotRegistry, type SlotRegistry } from './slotRegistry';
import type {
  ChainSlotProps,
  CoreSlotName,
  CoreSlotSchemaMap,
  SlotEntry,
} from './types';

type SlotErrorFallback =
  | React.ReactNode
  | ((entry: SlotEntry, error: Error, reset: () => void) => React.ReactNode);

function defaultPluginErrorFallback(entry: SlotEntry, error: Error): React.ReactNode {
  const staleInfo = getStaleHostErrorInfo(error);
  if (staleInfo) {
    const detail =
      staleInfo.missingExports.length > 0
        ? `${staleInfo.specifier} (${staleInfo.missingExports.join(', ')})`
        : staleInfo.specifier;
    const message =
      staleInfo.missingExports.length > 0
        ? t('kplug.staleHost.slotError', { pluginId: entry.pluginId, exports: detail })
        : t('kplug.staleHost.slotErrorNoDetails', { pluginId: entry.pluginId });
    return (
      <div
        role="alert"
        data-plugin-slot-error={entry.pluginId}
        data-plugin-slot-stale-host={entry.pluginId}
        className="my-1 px-2.5 py-2 rounded-[var(--radius-sm)] border border-amber-500/30 bg-amber-500/10 text-[11px] text-amber-800 dark:text-amber-200 flex flex-wrap items-center gap-2 break-words"
      >
        <span className="min-w-0 flex-1">{message}</span>
        <button
          type="button"
          data-plugin-slot-refresh={entry.pluginId}
          onClick={() => {
            if (typeof window !== 'undefined') window.location.reload();
          }}
          className="inline-flex items-center gap-1 shrink-0 rounded-[var(--radius-sm)] border border-amber-500/35 bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-200 hover:bg-amber-500/15 cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          <span>{t('kplug.staleHost.refresh')}</span>
        </button>
      </div>
    );
  }
  return (
    <div
      role="alert"
      data-plugin-slot-error={entry.pluginId}
      className="my-1 px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/5 text-[11px] text-rose-700 dark:text-rose-300 break-words"
    >
      <span className="font-mono font-medium">[{entry.pluginId}]</span>{' '}
      <span>{error.message || 'Plugin UI error'}</span>
    </div>
  );
}

function buildBoundaryFallback(
  entry: SlotEntry,
  errorFallback?: SlotErrorFallback,
): (error: Error, reset: () => void) => React.ReactNode {
  return (error, reset) => {
    if (typeof errorFallback === 'function') {
      return errorFallback(entry, error, reset);
    }
    if (errorFallback !== undefined) {
      return errorFallback;
    }
    return defaultPluginErrorFallback(entry, error);
  };
}

export function useSingleSlot<K extends CoreSlotName>(
  name: K,
  registry?: SlotRegistry,
  botId?: string,
): SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']> | undefined;
export function useSingleSlot<P = any, M = Record<string, unknown>>(
  name: string,
  registry?: SlotRegistry,
  botId?: string,
): SlotEntry<P, M> | undefined;
export function useSingleSlot(
  name: string,
  registry: SlotRegistry = slotRegistry,
  botId?: string,
): SlotEntry | undefined {
  const entries = useSyncExternalStore(
    registry.subscribe,
    () => registry.getList(name),
    () => registry.getList(name),
  );
  return useMemo(
    () => entries.find((entry) => isSlotEntryEnabledForBot(entry, botId)),
    [entries, botId],
  );
}

export function useListSlot<K extends CoreSlotName>(
  name: K,
  registry?: SlotRegistry,
  botId?: string,
): readonly SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']>[];
export function useListSlot<P = any, M = Record<string, unknown>>(
  name: string,
  registry?: SlotRegistry,
  botId?: string,
): readonly SlotEntry<P, M>[];
export function useListSlot(
  name: string,
  registry: SlotRegistry = slotRegistry,
  botId?: string,
): readonly SlotEntry[] {
  const entries = useSyncExternalStore(
    registry.subscribe,
    () => registry.getList(name),
    () => registry.getList(name),
  );
  return useMemo(() => {
    if (entries.length === 0) return entries;
    return entries.filter((entry) => isSlotEntryEnabledForBot(entry, botId));
  }, [entries, botId]);
}

export function useKeyedSlot<K extends CoreSlotName>(
  name: K,
  key: string | undefined | null,
  registry?: SlotRegistry,
  botId?: string,
): SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']> | undefined;
export function useKeyedSlot<P = any, M = Record<string, unknown>>(
  name: string,
  key: string | undefined | null,
  registry?: SlotRegistry,
  botId?: string,
): SlotEntry<P, M> | undefined;
export function useKeyedSlot(
  name: string,
  key: string | undefined | null,
  registry: SlotRegistry = slotRegistry,
  botId?: string,
): SlotEntry | undefined {
  const entries = useSyncExternalStore(
    registry.subscribe,
    () => registry.getList(name),
    () => registry.getList(name),
  );
  return useMemo(() => {
    if (!key) return undefined;
    return entries.find((entry) => entry.key === key && isSlotEntryEnabledForBot(entry, botId));
  }, [entries, key, botId]);
}

export function useKeyedSlotEntries<K extends CoreSlotName>(
  name: K,
  registry?: SlotRegistry,
  botId?: string,
): readonly SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']>[];
export function useKeyedSlotEntries<P = any, M = Record<string, unknown>>(
  name: string,
  registry?: SlotRegistry,
  botId?: string,
): readonly SlotEntry<P, M>[];
export function useKeyedSlotEntries(
  name: string,
  registry: SlotRegistry = slotRegistry,
  botId?: string,
): readonly SlotEntry[] {
  const entries = useSyncExternalStore(
    registry.subscribe,
    () => registry.getList(name),
    () => registry.getList(name),
  );
  return useMemo(() => {
    if (entries.length === 0) return entries;
    const seen = new Set<string>();
    const winners: SlotEntry[] = [];
    for (const item of entries) {
      const key = item.key ?? '';
      if (!key || seen.has(key)) continue;
      if (!isSlotEntryEnabledForBot(item, botId)) continue;
      seen.add(key);
      winners.push(item);
    }
    return winners;
  }, [entries, botId]);
}

export function useChainSlot<P = any, M = Record<string, unknown>>(
  name: string,
  registry: SlotRegistry = slotRegistry,
  botId?: string,
): readonly SlotEntry<ChainSlotProps<P>, M>[] {
  const entries = useSyncExternalStore(
    registry.subscribe,
    () => registry.getChain<P, M>(name),
    () => registry.getChain<P, M>(name),
  );
  return useMemo(() => {
    if (entries.length === 0) return entries;
    return entries.filter((entry) => isSlotEntryEnabledForBot(entry, botId));
  }, [entries, botId]);
}

export interface SingleSlotProps<P = Record<string, unknown>> {
  name: string;
  slotProps?: P;
  fallback?: React.ReactNode;
  errorFallback?: SlotErrorFallback;
  registry?: SlotRegistry;
  botId?: string;
}

export function SingleSlot<K extends CoreSlotName>(
  props: Omit<SingleSlotProps<CoreSlotSchemaMap[K]['props']>, 'name'> & { name: K },
): React.ReactElement | null;
export function SingleSlot<P = Record<string, unknown>>(
  props: SingleSlotProps<P>,
): React.ReactElement | null;
export function SingleSlot({
  name,
  slotProps,
  fallback = null,
  errorFallback,
  registry = slotRegistry,
  botId,
}: SingleSlotProps<any>): React.ReactElement | null {
  const entry = useSingleSlot(name, registry, botId);
  if (!entry) return fallback ? <>{fallback}</> : null;
  const Component = entry.component;
  return (
    <ErrorBoundary
      key={entry.id}
      title={`plugin:${entry.pluginId}`}
      fallback={buildBoundaryFallback(entry, errorFallback)}
    >
      <Component {...(slotProps ?? {})} />
    </ErrorBoundary>
  );
}

export interface ListSlotProps<P = Record<string, unknown>> {
  name: string;
  slotProps?: P;
  fallback?: React.ReactNode;
  errorFallback?: SlotErrorFallback;
  className?: string;
  registry?: SlotRegistry;
  botId?: string;
}

export function ListSlot<K extends CoreSlotName>(
  props: Omit<ListSlotProps<CoreSlotSchemaMap[K]['props']>, 'name'> & { name: K },
): React.ReactElement | null;
export function ListSlot<P = Record<string, unknown>>(
  props: ListSlotProps<P>,
): React.ReactElement | null;
export function ListSlot({
  name,
  slotProps,
  fallback = null,
  errorFallback,
  className,
  registry = slotRegistry,
  botId,
}: ListSlotProps<any>): React.ReactElement | null {
  const entries = useListSlot(name, registry, botId);
  if (entries.length === 0) return fallback ? <>{fallback}</> : null;
  const rendered = entries.map((entry) => {
    const Component = entry.component;
    return (
      <ErrorBoundary
        key={entry.id}
        title={`plugin:${entry.pluginId}`}
        fallback={buildBoundaryFallback(entry, errorFallback)}
      >
        <Component {...(slotProps ?? {})} />
      </ErrorBoundary>
    );
  });
  if (className) {
    return <div className={className}>{rendered}</div>;
  }
  return <>{rendered}</>;
}

export interface KeyedSlotProps<P = Record<string, unknown>> {
  name: string;
  slotKey: string | undefined | null;
  slotProps?: P;
  fallback?: React.ReactNode;
  errorFallback?: SlotErrorFallback;
  registry?: SlotRegistry;
  botId?: string;
}

export function KeyedSlot<K extends CoreSlotName>(
  props: Omit<KeyedSlotProps<CoreSlotSchemaMap[K]['props']>, 'name'> & { name: K },
): React.ReactElement | null;
export function KeyedSlot<P = Record<string, unknown>>(
  props: KeyedSlotProps<P>,
): React.ReactElement | null;
export function KeyedSlot({
  name,
  slotKey,
  slotProps,
  fallback = null,
  errorFallback,
  registry = slotRegistry,
  botId,
}: KeyedSlotProps<any>): React.ReactElement | null {
  const entry = useKeyedSlot(name, slotKey, registry, botId);
  if (!entry) return fallback ? <>{fallback}</> : null;
  const Component = entry.component;
  return (
    <ErrorBoundary
      key={entry.id}
      title={`plugin:${entry.pluginId}`}
      fallback={buildBoundaryFallback(entry, errorFallback)}
    >
      <Component {...(slotProps ?? {})} />
    </ErrorBoundary>
  );
}

export interface ChainSlotComponentProps<P = Record<string, unknown>> {
  name: string;
  slotProps?: P;
  errorFallback?: SlotErrorFallback;
  children?: React.ReactNode;
  registry?: SlotRegistry;
  botId?: string;
}

export function ChainSlot<P = Record<string, unknown>>({
  name,
  slotProps,
  errorFallback,
  children = null,
  registry = slotRegistry,
  botId,
}: ChainSlotComponentProps<P>): React.ReactElement | null {
  const entries = useChainSlot<P>(name, registry, botId);
  if (entries.length === 0) return children ? <>{children}</> : null;

  let current: () => React.ReactNode = () => children;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    const Component = entry.component;
    const next = current;
    current = () => (
      <ErrorBoundary
        key={entry.id}
        title={`plugin:${entry.pluginId}`}
        fallback={
          errorFallback !== undefined
            ? buildBoundaryFallback(entry, errorFallback)
            : () => next()
        }
      >
        <Component {...((slotProps ?? {}) as P)} next={next} />
      </ErrorBoundary>
    );
  }
  return <>{current()}</>;
}
