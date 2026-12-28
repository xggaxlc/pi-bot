import type React from 'react';
import type { ExtensionScope } from '../types';
import type {
  ChainSlotProps,
  CoreSlotName,
  CoreSlotSchemaMap,
  ScopedSlotRegistry,
  SlotEntry,
  SlotHelperOptions,
  SlotRegistrationOptions,
  SlotShape,
} from './types';

const PLATFORM_WIDE_SLOTS: ReadonlySet<string> = new Set(['app.settings.tab']);

export function isSlotEntryEnabledForBot(
  entry: Pick<SlotEntry, 'scope'> & { slot?: string },
  botId?: string | null,
): boolean {
  const scope = entry.scope;
  if (!scope) return true;
  if (scope.scope === 'off') return false;
  if (entry.slot && PLATFORM_WIDE_SLOTS.has(entry.slot)) return true;
  if (botId && Array.isArray(scope.deny) && scope.deny.includes(botId)) return false;
  if (scope.scope === 'selected') {
    return Boolean(botId && Array.isArray(scope.bots) && scope.bots.includes(botId));
  }
  return true;
}

export const CORE_SLOT_SHAPES: Readonly<Record<CoreSlotName, SlotShape>> = Object.freeze({
  'entry.renderer': 'keyed',
  'inspector.section': 'list',
  'sidebar.section': 'list',
  'chat.overlay': 'list',
  'bot.settings.tab': 'keyed',
  'app.settings.tab': 'keyed',
  'runtime.metrics': 'list',
  'message.footer': 'list',
});

const EMPTY_LIST: readonly SlotEntry[] = Object.freeze([]);

function compareEntries(a: SlotEntry, b: SlotEntry): number {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.order !== b.order) return a.order - b.order;
  return a.seq - b.seq;
}

/**
 * Typed frontend UI slot registry supporting 4 shapes:
 * - `single`: highest-priority registration wins
 * - `list`: ordered array of components
 * - `keyed`: highest-priority registration per `key` wins (plus sorted entry list for tab bars)
 * - `chain`: ordered middleware-style chain receiving `next()`
 */
export class SlotRegistry implements ScopedSlotRegistry {
  private entries = new Map<string, SlotEntry[]>();
  private listCache = new Map<string, readonly SlotEntry[]>();
  private keyedListCache = new Map<string, readonly SlotEntry[]>();
  private keyedWinnerCache = new Map<string, SlotEntry>();
  private listeners = new Set<() => void>();
  private version = 0;
  private seqCounter = 0;
  private idCounter = 0;

  public register<P = any, M = Record<string, unknown>>(
    options: SlotRegistrationOptions<P, M>,
  ): () => void {
    const slot = options.slot.trim();
    if (!slot) {
      throw new Error('SlotRegistry.register: slot name must be non-empty');
    }

    const coreShape = CORE_SLOT_SHAPES[slot as CoreSlotName];
    const shape: SlotShape = options.shape ?? coreShape ?? 'list';
    if (coreShape && options.shape && options.shape !== coreShape) {
      throw new Error(
        `SlotRegistry.register: core slot "${slot}" requires shape "${coreShape}", got "${options.shape}"`,
      );
    }

    const existing = this.entries.get(slot);
    if (existing && existing.length > 0 && existing[0]!.shape !== shape) {
      throw new Error(
        `SlotRegistry.register: slot "${slot}" already uses shape "${existing[0]!.shape}", got "${shape}"`,
      );
    }

    const key = shape === 'keyed' ? options.key?.trim() : undefined;
    if (shape === 'keyed' && !key) {
      throw new Error(`SlotRegistry.register: keyed slot "${slot}" requires a non-empty key`);
    }

    const pluginId = options.pluginId?.trim() || 'host';
    const priority = Number.isFinite(options.priority) ? (options.priority as number) : 0;
    const order = Number.isFinite(options.order) ? (options.order as number) : 0;
    const seq = ++this.seqCounter;
    const id = `slot_${++this.idCounter}`;

    const entry: SlotEntry<P, M> = {
      id,
      slot,
      shape,
      pluginId,
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      priority,
      order,
      seq,
      ...(key !== undefined ? { key } : {}),
      ...(options.meta !== undefined ? { meta: options.meta } : {}),
      component: options.component,
    };

    const bucket = existing ?? [];
    bucket.push(entry as SlotEntry);
    bucket.sort(compareEntries);
    this.entries.set(slot, bucket);
    this.invalidateSlot(slot);

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = this.entries.get(slot);
      if (!current) return;
      const idx = current.findIndex((item) => item.id === id);
      if (idx === -1) return;
      current.splice(idx, 1);
      if (current.length === 0) {
        this.entries.delete(slot);
      }
      this.invalidateSlot(slot);
    };
  }

  public registerSingle<P = any, M = Record<string, unknown>>(
    slot: string,
    component: React.ComponentType<P>,
    options: SlotHelperOptions<M> = {},
  ): () => void {
    return this.register({
      slot,
      shape: 'single',
      component,
      pluginId: options.pluginId,
      scope: options.scope,
      priority: options.priority,
      order: options.order,
      meta: options.meta,
    });
  }

  public registerList<P = any, M = Record<string, unknown>>(
    slot: string,
    component: React.ComponentType<P>,
    options: SlotHelperOptions<M> = {},
  ): () => void {
    return this.register({
      slot,
      shape: 'list',
      component,
      pluginId: options.pluginId,
      scope: options.scope,
      priority: options.priority,
      order: options.order,
      meta: options.meta,
    });
  }

  public registerKeyed<P = any, M = Record<string, unknown>>(
    slot: string,
    key: string,
    component: React.ComponentType<P>,
    options: SlotHelperOptions<M> = {},
  ): () => void {
    return this.register({
      slot,
      shape: 'keyed',
      key,
      component,
      pluginId: options.pluginId,
      scope: options.scope,
      priority: options.priority,
      order: options.order,
      meta: options.meta,
    });
  }

  public registerChain<P = any, M = Record<string, unknown>>(
    slot: string,
    component: React.ComponentType<ChainSlotProps<P>>,
    options: SlotHelperOptions<M> = {},
  ): () => void {
    return this.register({
      slot,
      shape: 'chain',
      component,
      pluginId: options.pluginId,
      scope: options.scope,
      priority: options.priority,
      order: options.order,
      meta: options.meta,
    });
  }

  public getSingle<K extends CoreSlotName>(
    slot: K,
  ): SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']> | undefined;
  public getSingle<P = any, M = Record<string, unknown>>(slot: string): SlotEntry<P, M> | undefined;
  public getSingle(slot: string): SlotEntry | undefined {
    const bucket = this.entries.get(slot);
    if (!bucket || bucket.length === 0) return undefined;
    return bucket[0];
  }

  public getList<K extends CoreSlotName>(
    slot: K,
  ): readonly SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']>[];
  public getList<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<P, M>[];
  public getList(slot: string): readonly SlotEntry[] {
    const cached = this.listCache.get(slot);
    if (cached) return cached;
    const bucket = this.entries.get(slot);
    if (!bucket || bucket.length === 0) return EMPTY_LIST;
    const snapshot = Object.freeze([...bucket]);
    this.listCache.set(slot, snapshot);
    return snapshot;
  }

  public getKeyed<K extends CoreSlotName>(
    slot: K,
    key: string,
  ): SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']> | undefined;
  public getKeyed<P = any, M = Record<string, unknown>>(slot: string, key: string): SlotEntry<P, M> | undefined;
  public getKeyed(slot: string, key: string): SlotEntry | undefined {
    if (!key) return undefined;
    const cacheKey = `${slot}\u0000${key}`;
    if (this.keyedWinnerCache.has(cacheKey)) {
      return this.keyedWinnerCache.get(cacheKey);
    }
    const bucket = this.entries.get(slot);
    if (!bucket || bucket.length === 0) return undefined;
    const winner = bucket.find((item) => item.key === key);
    if (winner) {
      this.keyedWinnerCache.set(cacheKey, winner);
    }
    return winner;
  }

  /**
   * Returns winning entries (one per unique `key`) sorted by priority desc / order asc / seq asc.
   */
  public getKeyedEntries<K extends CoreSlotName>(
    slot: K,
  ): readonly SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']>[];
  public getKeyedEntries<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<P, M>[];
  public getKeyedEntries(slot: string): readonly SlotEntry[] {
    const cached = this.keyedListCache.get(slot);
    if (cached) return cached;
    const bucket = this.entries.get(slot);
    if (!bucket || bucket.length === 0) return EMPTY_LIST;
    const seen = new Set<string>();
    const winners: SlotEntry[] = [];
    for (const item of bucket) {
      const key = item.key ?? '';
      if (!key || seen.has(key)) continue;
      seen.add(key);
      winners.push(item);
    }
    const snapshot = Object.freeze(winners);
    this.keyedListCache.set(slot, snapshot);
    return snapshot;
  }

  public getChain<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<ChainSlotProps<P>, M>[] {
    return this.getList<ChainSlotProps<P>, M>(slot);
  }

  public removePlugin(pluginId: string): number {
    let removed = 0;
    const changedSlots: string[] = [];
    for (const [slot, bucket] of this.entries) {
      const next = bucket.filter((entry) => entry.pluginId !== pluginId);
      const diff = bucket.length - next.length;
      if (diff > 0) {
        removed += diff;
        changedSlots.push(slot);
        if (next.length === 0) {
          this.entries.delete(slot);
        } else {
          this.entries.set(slot, next);
        }
      }
    }
    if (removed > 0) {
      for (const slot of changedSlots) {
        this.clearSlotCaches(slot);
      }
      this.bumpVersion();
    }
    return removed;
  }

  public clear(): void {
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.listCache.clear();
    this.keyedListCache.clear();
    this.keyedWinnerCache.clear();
    this.bumpVersion();
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getVersion = (): number => {
    return this.version;
  };

  public forPlugin(pluginId: string, scope?: ExtensionScope): ScopedSlotRegistry {
    const withScope = <M,>(options?: SlotHelperOptions<M>): SlotHelperOptions<M> => ({
      ...options,
      pluginId,
      ...(scope !== undefined ? { scope } : {}),
    });
    return {
      register: (options) =>
        this.register({
          ...options,
          pluginId,
          ...(scope !== undefined ? { scope } : {}),
        }),
      registerSingle: (slot, component, options) =>
        this.registerSingle(slot, component, withScope(options)),
      registerList: (slot, component, options) =>
        this.registerList(slot, component, withScope(options)),
      registerKeyed: (slot, key, component, options) =>
        this.registerKeyed(slot, key, component, withScope(options)),
      registerChain: (slot, component, options) =>
        this.registerChain(slot, component, withScope(options)),
      getSingle: ((slot: string) => this.getSingle(slot)) as ScopedSlotRegistry['getSingle'],
      getList: ((slot: string) => this.getList(slot)) as ScopedSlotRegistry['getList'],
      getKeyed: ((slot: string, key: string) => this.getKeyed(slot, key)) as ScopedSlotRegistry['getKeyed'],
      getKeyedEntries: ((slot: string) => this.getKeyedEntries(slot)) as ScopedSlotRegistry['getKeyedEntries'],
      getChain: ((slot: string) => this.getChain(slot)) as ScopedSlotRegistry['getChain'],
      subscribe: this.subscribe,
      getVersion: this.getVersion,
    };
  }

  private clearSlotCaches(slot: string): void {
    this.listCache.delete(slot);
    this.keyedListCache.delete(slot);
    const prefix = `${slot}\u0000`;
    for (const key of this.keyedWinnerCache.keys()) {
      if (key.startsWith(prefix)) {
        this.keyedWinnerCache.delete(key);
      }
    }
  }

  private invalidateSlot(slot: string): void {
    this.clearSlotCaches(slot);
    this.bumpVersion();
  }

  private bumpVersion(): void {
    this.version += 1;
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }
}

export const slotRegistry = new SlotRegistry();
