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

    const record: RegisteredPluginCommand = {
      ...command,
      id,
      pluginId: pluginId.trim() || 'host',
      ...(scope !== undefined ? { scope } : {}),
      order: Number.isFinite(command.order) ? (command.order as number) : 100,
      seq: ++this.seqCounter,
    };
    this.entries.set(id, record);
    this.invalidate();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.entries.get(id) === record) {
        this.entries.delete(id);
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

    const record: RegisteredWorkspacePanel = {
      ...panel,
      id,
      pluginId: pluginId.trim() || 'host',
      ...(scope !== undefined ? { scope } : {}),
      defaultWidth: Number.isFinite(panel.defaultWidth) ? (panel.defaultWidth as number) : 640,
      minWidth: Number.isFinite(panel.minWidth) ? (panel.minWidth as number) : 420,
      maxWidthRatio: Number.isFinite(panel.maxWidthRatio) ? (panel.maxWidthRatio as number) : 0.72,
      showInHeader: panel.showInHeader !== false,
      showInCommandPalette: panel.showInCommandPalette !== false,
      order: Number.isFinite(panel.order) ? (panel.order as number) : 100,
      seq: ++this.seqCounter,
    };
    this.entries.set(id, record);
    this.invalidate();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.entries.get(id) === record) {
        this.entries.delete(id);
        this.openSet.delete(id);
        this.invalidate();
      }
    };
  }

  public removePlugin(pluginId: string): number {
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.pluginId === pluginId) {
        this.entries.delete(id);
        this.openSet.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) this.invalidate();
    return removed;
  }

  public open(id: string): void {
    if (!this.entries.has(id) || this.openSet.has(id)) return;
    this.openSet.add(id);
    this.invalidate();
  }

  public close(id: string): void {
    if (!this.openSet.delete(id)) return;
    this.invalidate();
  }

  public toggle(id: string): void {
    if (this.openSet.has(id)) {
      this.close(id);
    } else {
      this.open(id);
    }
  }

  public isOpen(id: string): boolean {
    return this.openSet.has(id);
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
      open: (id) => this.open(id),
      close: (id) => this.close(id),
      toggle: (id) => this.toggle(id),
      isOpen: (id) => this.isOpen(id),
      getOpenIds: () => this.getOpenIds(),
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
      this.openSet.size === 0 ? EMPTY_OPEN_IDS : Object.freeze([...this.openSet]);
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
      isOpen: (id: string) => openIds.includes(id),
      open: (id: string) => registry.open(id),
      close: (id: string) => registry.close(id),
      toggle: (id: string) => registry.toggle(id),
    }),
    [panels, openIds, registry],
  );
}
