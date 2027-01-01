import type { SlotRegistry } from './slotRegistry';
import type { ScopedToolLabelsRegistry, ToolLabelsRegistry } from './toolLabelsRegistry';
import type {
  CommandRegistry,
  PanelRegistry,
  ScopedCommandRegistry,
  ScopedPanelRegistry,
} from './workbenchRegistry';
import type {
  ClientPluginApi,
  ClientPluginApply,
  ClientPluginContext,
  ClientPluginModule,
  KernelPluginClientEntry,
  ScopedSlotRegistry,
} from './types';

export function resolvePluginApply(mod: ClientPluginModule, pluginId: string): ClientPluginApply {
  if (typeof mod === 'function') return mod;
  if (mod && typeof mod === 'object') {
    if (typeof mod.default === 'function') return mod.default;
    if (mod.default && typeof mod.default === 'object' && typeof mod.default.apply === 'function') {
      return mod.default.apply.bind(mod.default);
    }
    if (typeof mod.apply === 'function') return mod.apply;
  }
  throw new Error(`Client plugin "${pluginId}" does not export an apply(ctx) function`);
}

export interface CreateScopedPluginContextOptions {
  entry: KernelPluginClientEntry;
  registry: SlotRegistry;
  panels: PanelRegistry;
  commands: CommandRegistry;
  toolLabels: ToolLabelsRegistry;
  apiClient: ClientPluginApi;
  isCurrentLoad: () => boolean;
  isDisposed: () => boolean;
  onError: (pluginId: string, error: unknown) => void;
}

export interface ScopedPluginContextHandle {
  ctx: ClientPluginContext;
  cleanup: () => void;
}

/**
 * Builds generation-guarded scoped registries (`slots`, `panels`, `commands`, `toolLabels`)
 * and `ClientPluginContext`, tracking every registration and effect disposer for LIFO cleanup.
 */
export function createScopedPluginContext(
  options: CreateScopedPluginContextOptions,
): ScopedPluginContextHandle {
  const { entry, registry, panels: panelReg, commands: commandReg, toolLabels: toolLabelsReg } = options;
  const { apiClient, isCurrentLoad, isDisposed, onError } = options;
  const effectCleanups: Array<() => void> = [];
  const registrationCleanups: Array<() => void> = [];

  const trackRegistrationCleanup = (cleanup: unknown): (() => void) => {
    if (typeof cleanup !== 'function') {
      return () => {};
    }
    const off = cleanup as () => void;
    if (!isCurrentLoad()) {
      try {
        off();
      } catch (err) {
        onError(entry.id, err);
      }
      return () => {};
    }
    registrationCleanups.push(off);
    return off;
  };

  const rawSlots = registry.forPlugin(entry.id, entry.scope);
  const rawPanels = panelReg.forPlugin(entry.id, entry.scope);
  const rawCommands = commandReg.forPlugin(entry.id, entry.scope);
  const rawToolLabels = toolLabelsReg.forPlugin(entry.id);

  const slots: ScopedSlotRegistry = {
    ...rawSlots,
    register: (regOptions) =>
      isCurrentLoad() ? trackRegistrationCleanup(rawSlots.register(regOptions)) : () => {},
    registerSingle: (slot, component, helperOptions) =>
      isCurrentLoad()
        ? trackRegistrationCleanup(rawSlots.registerSingle(slot, component, helperOptions))
        : () => {},
    registerList: (slot, component, helperOptions) =>
      isCurrentLoad()
        ? trackRegistrationCleanup(rawSlots.registerList(slot, component, helperOptions))
        : () => {},
    registerKeyed: (slot, key, component, helperOptions) =>
      isCurrentLoad()
        ? trackRegistrationCleanup(rawSlots.registerKeyed(slot, key, component, helperOptions))
        : () => {},
    registerChain: (slot, component, helperOptions) =>
      isCurrentLoad()
        ? trackRegistrationCleanup(rawSlots.registerChain(slot, component, helperOptions))
        : () => {},
  };

  const panels: ScopedPanelRegistry = {
    ...rawPanels,
    register: (panel) =>
      isCurrentLoad() ? trackRegistrationCleanup(rawPanels.register(panel)) : () => {},
  };

  const commands: ScopedCommandRegistry = {
    ...rawCommands,
    register: (command) =>
      isCurrentLoad() ? trackRegistrationCleanup(rawCommands.register(command)) : () => {},
  };

  const toolLabels: ScopedToolLabelsRegistry = {
    ...rawToolLabels,
    register: (toolName, labels) =>
      isCurrentLoad()
        ? trackRegistrationCleanup(rawToolLabels.register(toolName, labels))
        : () => {},
  };

  const ctx: ClientPluginContext = {
    pluginId: entry.id,
    slots,
    panels,
    commands,
    toolLabels,
    scope: entry.scope ?? { scope: 'global' },
    config: entry.config ?? {},
    botConfigs: entry.botConfigs ?? {},
    api: apiClient,
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') {
        if (isDisposed()) {
          try {
            cleanup();
          } catch (err) {
            onError(entry.id, err);
          }
        } else {
          effectCleanups.push(cleanup);
        }
      }
    },
  };

  const cleanup = () => {
    for (let i = effectCleanups.length - 1; i >= 0; i -= 1) {
      try {
        effectCleanups[i]!();
      } catch (err) {
        onError(entry.id, err);
      }
    }
    effectCleanups.length = 0;
    for (let i = registrationCleanups.length - 1; i >= 0; i -= 1) {
      try {
        registrationCleanups[i]!();
      } catch (err) {
        onError(entry.id, err);
      }
    }
    registrationCleanups.length = 0;
  };

  return { ctx, cleanup };
}
