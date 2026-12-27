export * from './types';
export { CORE_SLOT_SHAPES, SlotRegistry, isSlotEntryEnabledForBot, slotRegistry } from './slotRegistry';
export {
  ChainSlot,
  KeyedSlot,
  ListSlot,
  SingleSlot,
  useChainSlot,
  useKeyedSlot,
  useKeyedSlotEntries,
  useListSlot,
  useSingleSlot,
  type ChainSlotComponentProps,
  type KeyedSlotProps,
  type ListSlotProps,
  type SingleSlotProps,
} from './Slot';
export { defineClientPlugin } from './defineClientPlugin';
export type { PiBotClientSdk, PlatformModules } from './platformModules';
export {
  ToolLabelsRegistry,
  toolLabelsRegistry,
  type ScopedToolLabelsRegistry,
  type ToolLabelLocale,
  type ToolLabelMap,
} from './toolLabelsRegistry';
export { useToolLabelsVersion } from './useToolLabelsVersion';
export {
  KernelClientPluginLoader,
  kernelClientPluginLoader,
  useKernelPluginClients,
  type KernelClientPluginLoaderDeps,
  type KernelClientPluginSyncState,
} from './clientLoader';
export {
  CommandRegistry,
  PanelRegistry,
  commandRegistry,
  panelRegistry,
  resolvePluginText,
  usePluginCommands,
  usePluginPanels,
  type PluginCommandRegistration,
  type PluginText,
  type RegisteredPluginCommand,
  type RegisteredWorkspacePanel,
  type ScopedCommandRegistry,
  type ScopedPanelRegistry,
  type WorkspacePanelComponentProps,
  type WorkspacePanelRegistration,
} from './workbenchRegistry';
export {
  WorkspacePanelDock,
  clampWorkspacePanelWidth,
  type WorkspacePanelDockProps,
} from './WorkspacePanelDock';
