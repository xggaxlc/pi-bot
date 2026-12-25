import type React from 'react';
import { useMemo, useSyncExternalStore } from 'react';
import type { BotConfig, ExtensionScope } from '../types';
import { isSlotEntryEnabledForBot } from './slotRegistry';

export type PluginText = string | (() => string);

export function resolvePluginText(value: PluginText | undefined, fallback = ''): string {
  if (typeof value === 'function') {
    try {
      return String(value());
    } catch {
      return fallback;
    }
  }
  return typeof value === 'string' ? value : fallback;
}

export interface PluginCommandRegistration {
  id: string;
  label: PluginText;
  description?: PluginText;
  keywords?: string;
  section?: 'actions' | 'navigation';
  icon?: React.ComponentType<{ className?: string }>;
  order?: number;
  when?: (ctx: { activeBot: BotConfig | null }) => boolean;
  run: () => void;
}

export interface RegisteredPluginCommand extends PluginCommandRegistration {
  /** Globally unique registry key (`${pluginId}:${localId}`). */
  key: string;
  pluginId: string;
  scope?: ExtensionScope;
  order: number;
  seq: number;
}

export interface ScopedCommandRegistry {
  register(command: PluginCommandRegistration): () => void;
  list(): readonly RegisteredPluginCommand[];
  subscribe(listener: () => void): () => void;
  getVersion(): number;
}

export interface WorkspacePanelComponentProps {
  open: boolean;
  visible: boolean;
  fullscreen: boolean;
  onClose: () => void;
  onToggleFullscreen: () => void;
  activeBot: BotConfig | null;
  conversationId: string | null;
}

export interface WorkspacePanelRegistration {
  id: string;
  title: PluginText;
  openLabel?: PluginText;
  closeLabel?: PluginText;
  description?: PluginText;
  keywords?: string;
  icon: React.ComponentType<{ className?: string }>;
  component: React.ComponentType<WorkspacePanelComponentProps>;
  defaultWidth?: number;
  minWidth?: number;
  maxWidthRatio?: number;
  showInHeader?: boolean;
  showInCommandPalette?: boolean;
  order?: number;
  errorTitle?: string;
}

export interface RegisteredWorkspacePanel extends WorkspacePanelRegistration {
  /** Globally unique registry key (`${pluginId}:${localId}`). */
  key: string;
  pluginId: string;
  scope?: ExtensionScope;
  defaultWidth: number;
  minWidth: number;
  maxWidthRatio: number;
  showInHeader: boolean;
  showInCommandPalette: boolean;
  order: number;
  seq: number;
}

export interface ScopedPanelRegistry {
  register(panel: WorkspacePanelRegistration): () => void;
  list(): readonly RegisteredWorkspacePanel[];
  open(id: string): void;
  close(id: string): void;
  toggle(id: string): void;
  isOpen(id: string): boolean;
  getOpenIds(): readonly string[];
  subscribe(listener: () => void): () => void;
  getVersion(): number;
}

function compositeKey(pluginId: string, localId: string): string {
  return `${pluginId}:${localId}`;
}

function compareByOrder<T extends { order: number; seq: number }>(a: T, b: T): number {
  if (a.order !== b.order) return a.order - b.order;
  return a.seq - b.seq;
}

const EMPTY_COMMANDS: readonly RegisteredPluginCommand[] = Object.freeze([]);
const EMPTY_PANELS: readonly RegisteredWorkspacePanel[] = Object.freeze([]);
const EMPTY_OPEN_IDS: readonly string[] = Object.freeze([]);

export class CommandRegistry implements ScopedCommandRegistry {
  private entries = new Map<string, RegisteredPluginCommand>();
  private snapshot: readonly RegisteredPluginCommand[] = EMPTY_COMMANDS;
  private listeners = new Set<() => void>();
  private version = 0;
  private seqCounter = 0;

  public register(
    command: PluginCommandRegistration,
    pluginId = 'host',
    scope?: ExtensionScope,
  ): () => void {
    const id = command.id.trim();
    if (!id) throw new Error('CommandRegistry.register: command id must be non-empty');
    const owner = pluginId.trim() || 'host';
    const key = compositeKey(owner, id);

    const record: RegisteredPluginCommand = {
      ...command,
      id,
      key,
      pluginId: owner,
      ...(scope !== undefined ? { scope } : {}),
      order: Number.isFinite(command.order) ? (command.order as number) : 100,
      seq: ++this.seqCounter,
    };
    this.entries.set(key, record);
    this.invalidate();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.entries.get(key) === record) {
        this.entries.delete(key);
        this.invalidate();
      }
    };
  }

  public removePlugin(pluginId: string): number {
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.pluginId === pluginId) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) this.invalidate();
    return removed;
  }

  public list(): readonly RegisteredPluginCommand[] {
    return this.snapshot;
  }

  public getVersion(): number {
    return this.version;
  }

  public clear(): void {
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.invalidate();
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public forPlugin(pluginId: string, scope?: ExtensionScope): ScopedCommandRegistry {
    return {
      register: (command) => this.register(command, pluginId, scope),
      list: () => this.list(),
      subscribe: this.subscribe,
      getVersion: () => this.getVersion(),
    };
  }

  private invalidate(): void {
    this.snapshot =
      this.entries.size === 0
        ? EMPTY_COMMANDS
        : Object.freeze([...this.entries.values()].sort(compareByOrder));
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export class PanelRegistry implements ScopedPanelRegistry {
  private entries = new Map<string, RegisteredWorkspacePanel>();
  private openSet = new Set<string>();
  private snapshot: readonly RegisteredWorkspacePanel[] = EMPTY_PANELS;
  private openIdsSnapshot: readonly string[] = EMPTY_OPEN_IDS;
  private listeners = new Set<() => void>();
  private version = 0;
  private seqCounter = 0;

  public register(
    panel: WorkspacePanelRegistration,
    pluginId = 'host',
    scope?: ExtensionScope,
  ): () => void {
    const id = panel.id.trim();
    if (!id) throw new Error('PanelRegistry.register: panel id must be non-empty');
    const owner = pluginId.trim() || 'host';
    const key = compositeKey(owner, id);

    const record: RegisteredWorkspacePanel = {
      ...panel,
      id,
      key,
      pluginId: owner,
      ...(scope !== undefined ? { scope } : {}),
      defaultWidth: Number.isFinite(panel.defaultWidth) ? (panel.defaultWidth as number) : 640,
      minWidth: Number.isFinite(panel.minWidth) ? (panel.minWidth as number) : 420,
      maxWidthRatio: Number.isFinite(panel.maxWidthRatio) ? (panel.maxWidthRatio as number) : 0.72,
      showInHeader: panel.showInHeader !== false,
      showInCommandPalette: panel.showInCommandPalette !== false,
      order: Number.isFinite(panel.order) ? (panel.order as number) : 100,
      seq: ++this.seqCounter,
    };
    this.entries.set(key, record);
    this.invalidate();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.entries.get(key) === record) {
        this.entries.delete(key);
        this.openSet.delete(key);
        this.invalidate();
      }
    };
  }

  public removePlugin(pluginId: string): number {
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.pluginId === pluginId) {
        this.entries.delete(id);
        this.openSet.delete(entry.key);
        removed += 1;
      }
    }
    if (removed > 0) this.invalidate();
    return removed;
  }

  public open(id: string, pluginId?: string): void {
    const key = this.resolveKey(id, pluginId);
    if (!this.entries.has(key) || this.openSet.has(key)) return;
    this.openSet.add(key);
    this.invalidate();
  }

  public resolveKey(idOrKey: string, pluginId?: string): string {
    if (pluginId) {
      return compositeKey(pluginId, idOrKey);
    }
    if (this.entries.has(idOrKey)) return idOrKey;
    for (const entry of this.entries.values()) {
      if (entry.id === idOrKey) return entry.key;
    }
    return idOrKey;
  }

  public close(id: string, pluginId?: string): void {
    const key = this.resolveKey(id, pluginId);
    if (!this.openSet.delete(key)) return;
    this.invalidate();
  }

  public toggle(id: string, pluginId?: string): void {
    if (this.isOpen(id, pluginId)) {
      this.close(id, pluginId);
    } else {
      this.open(id, pluginId);
    }
  }

  public isOpen(id: string, pluginId?: string): boolean {
    return this.openSet.has(this.resolveKey(id, pluginId));
  }

  public list(): readonly RegisteredWorkspacePanel[] {
    return this.snapshot;
  }

  public getOpenIds(): readonly string[] {
    return this.openIdsSnapshot;
  }

  public getVersion(): number {
    return this.version;
  }

  public clear(): void {
    if (this.entries.size === 0 && this.openSet.size === 0) return;
    this.entries.clear();
    this.openSet.clear();
    this.invalidate();
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public forPlugin(pluginId: string, scope?: ExtensionScope): ScopedPanelRegistry {
    return {
      register: (panel) => this.register(panel, pluginId, scope),
      list: () => this.list(),
      open: (id) => this.open(id, pluginId),
      close: (id) => this.close(id, pluginId),
      toggle: (id) => this.toggle(id, pluginId),
      isOpen: (id) => this.isOpen(id, pluginId),
      getOpenIds: () =>
        [...this.openSet]
          .map((key) => this.entries.get(key))
          .filter((entry): entry is RegisteredWorkspacePanel => Boolean(entry && entry.pluginId === pluginId))
          .map((entry) => entry.id),
      subscribe: this.subscribe,
      getVersion: () => this.getVersion(),
    };
  }

  private invalidate(): void {
    this.snapshot =
      this.entries.size === 0
        ? EMPTY_PANELS
        : Object.freeze([...this.entries.values()].sort(compareByOrder));
    this.openIdsSnapshot =
      this.openSet.size === 0
        ? EMPTY_OPEN_IDS
        : Object.freeze(
            [...this.openSet]
              .map((key) => this.entries.get(key)?.id)
              .filter((id): id is string => id !== undefined),
          );
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const commandRegistry = new CommandRegistry();
export const panelRegistry = new PanelRegistry();

export function usePluginCommands(
  botId?: string | null,
  registry: CommandRegistry = commandRegistry,
): readonly RegisteredPluginCommand[] {
  const all = useSyncExternalStore(
    registry.subscribe,
    () => registry.list(),
    () => registry.list(),
  );
  return useMemo(() => {
    if (all.length === 0) return all;
    return all.filter((entry) => isSlotEntryEnabledForBot(entry, botId));
  }, [all, botId]);
}

export function usePluginPanels(
  botId?: string | null,
  registry: PanelRegistry = panelRegistry,
): {
  panels: readonly RegisteredWorkspacePanel[];
  openIds: readonly string[];
  isOpen: (id: string) => boolean;
  open: (id: string) => void;
  close: (id: string) => void;
  toggle: (id: string) => void;
} {
  const all = useSyncExternalStore(
    registry.subscribe,
    () => registry.list(),
    () => registry.list(),
  );
  const openIds = useSyncExternalStore(
    registry.subscribe,
    () => registry.getOpenIds(),
    () => registry.getOpenIds(),
  );
  const panels = useMemo(() => {
    if (all.length === 0) return all;
    return all.filter((entry) => isSlotEntryEnabledForBot(entry, botId));
  }, [all, botId]);
  return useMemo(
    () => ({
      panels,
      openIds,
      isOpen: (id: string, pluginId?: string) => registry.isOpen(id, pluginId),
      open: (id: string, pluginId?: string) => registry.open(id, pluginId),
      close: (id: string, pluginId?: string) => registry.close(id, pluginId),
      toggle: (id: string, pluginId?: string) => registry.toggle(id, pluginId),
    }),
    [panels, openIds, registry],
  );
}
