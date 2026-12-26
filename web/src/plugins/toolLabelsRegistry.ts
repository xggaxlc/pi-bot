import { getActiveLocale, type UiLocale } from '../lib/i18n';

export type ToolLabelLocale = UiLocale;
export type ToolLabelMap = Partial<Record<ToolLabelLocale, string>>;

interface ToolLabelEntry {
  id: number;
  pluginId: string;
  labels: ToolLabelMap;
}

export interface ScopedToolLabelsRegistry {
  register(toolName: string, labels: ToolLabelMap): () => void;
  get(toolName: string, locale?: ToolLabelLocale): string | undefined;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
}

const LOCALE_FALLBACKS: Readonly<Record<ToolLabelLocale, readonly ToolLabelLocale[]>> = {
  'zh-Hans': ['zh-Hans', 'en', 'zh-Hant'],
  'zh-Hant': ['zh-Hant', 'zh-Hans', 'en'],
  en: ['en', 'zh-Hans', 'zh-Hant'],
};

function sanitizeLabels(labels: ToolLabelMap): ToolLabelMap {
  const cleaned: ToolLabelMap = {};
  for (const locale of ['zh-Hans', 'zh-Hant', 'en'] as const) {
    const raw = labels[locale];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed) cleaned[locale] = trimmed;
    }
  }
  return cleaned;
}

function resolveLabel(labels: ToolLabelMap, locale: ToolLabelLocale): string | undefined {
  const order = LOCALE_FALLBACKS[locale] ?? LOCALE_FALLBACKS.en;
  for (const candidate of order) {
    const value = labels[candidate];
    if (value) return value;
  }
  return undefined;
}

/**
 * Dynamic registry of localized tool labels contributed by frontend client plugins.
 * Uses a `Map` so prototype keys (e.g. `constructor`, `__proto__`) never collide, and
 * tracks registrations in stacks per tool name so disposing an override restores the prior label.
 */
export class ToolLabelsRegistry {
  private entries = new Map<string, ToolLabelEntry[]>();
  private listeners = new Set<() => void>();
  private version = 0;
  private idCounter = 0;

  public register(
    toolName: string,
    labels: ToolLabelMap,
    pluginId = 'host',
  ): () => void {
    const name = toolName.trim();
    if (!name) {
      throw new Error('ToolLabelsRegistry.register: tool name must be non-empty');
    }
    const owner = pluginId.trim() || 'host';
    const cleaned = sanitizeLabels(labels);
    const id = ++this.idCounter;
    const entry: ToolLabelEntry = { id, pluginId: owner, labels: cleaned };

    let bucket = this.entries.get(name);
    if (!bucket) {
      bucket = [];
      this.entries.set(name, bucket);
    }
    bucket.push(entry);
    this.notify();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = this.entries.get(name);
      if (!current) return;
      const idx = current.findIndex((item) => item.id === id);
      if (idx === -1) return;
      current.splice(idx, 1);
      if (current.length === 0) {
        this.entries.delete(name);
      }
      this.notify();
    };
  }

  public get(toolName: string, locale?: ToolLabelLocale): string | undefined {
    const name = toolName.trim();
    if (!name) return undefined;
    const bucket = this.entries.get(name);
    if (!bucket || bucket.length === 0) return undefined;
    const effectiveLocale = locale ?? getActiveLocale();
    for (let i = bucket.length - 1; i >= 0; i -= 1) {
      const resolved = resolveLabel(bucket[i]!.labels, effectiveLocale);
      if (resolved) return resolved;
    }
    return undefined;
  }

  public removePlugin(pluginId: string): number {
    let removed = 0;
    for (const [name, bucket] of Array.from(this.entries.entries())) {
      const next = bucket.filter((entry) => entry.pluginId !== pluginId);
      const diff = bucket.length - next.length;
      if (diff > 0) {
        removed += diff;
        if (next.length === 0) {
          this.entries.delete(name);
        } else {
          this.entries.set(name, next);
        }
      }
    }
    if (removed > 0) this.notify();
    return removed;
  }

  public clear(): void {
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.notify();
  }

  public getVersion(): number {
    return this.version;
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public forPlugin(pluginId: string): ScopedToolLabelsRegistry {
    const owner = pluginId.trim() || 'host';
    return {
      register: (toolName, labels) => this.register(toolName, labels, owner),
      get: (toolName, locale) => this.get(toolName, locale),
      subscribe: this.subscribe,
      getVersion: () => this.getVersion(),
    };
  }

  private notify(): void {
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const toolLabelsRegistry = new ToolLabelsRegistry();
