import type * as React from 'react';
import type {
  BotConfig,
  EntryTelemetry,
  ExtensionScope,
  LiveStateView,
  ThreadAttachment,
  ThreadEntry,
} from '../../src/contracts/index.js';

export type UiLocale = 'zh-Hans' | 'zh-Hant' | 'en';
export type TranslationParams = Record<string, string | number>;

export type SlotShape = 'single' | 'list' | 'keyed' | 'chain';

export interface SlotEntry<P = any, M = Record<string, unknown>> {
  id: string;
  slot: string;
  shape: SlotShape;
  pluginId: string;
  scope?: ExtensionScope;
  priority: number;
  order: number;
  seq: number;
  key?: string;
  meta?: M;
  component: React.ComponentType<P>;
}

export interface SlotRegistrationOptions<P = any, M = Record<string, unknown>> {
  slot: string;
  shape?: SlotShape;
  key?: string;
  pluginId?: string;
  scope?: ExtensionScope;
  priority?: number;
  order?: number;
  meta?: M;
  component: React.ComponentType<P>;
}

export interface SlotHelperOptions<M = Record<string, unknown>> {
  pluginId?: string;
  scope?: ExtensionScope;
  priority?: number;
  order?: number;
  meta?: M;
}

export interface EntryRendererSlotProps {
  entry: ThreadEntry;
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  displayTs: number;
  onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
}

export interface InspectorSectionSlotProps {
  activeBot: BotConfig | null;
  conversationId?: string | null;
}

export interface SidebarSectionSlotProps {
  activeBot: BotConfig | null;
  bots: BotConfig[];
}

export interface ChatOverlaySlotProps {
  activeBot: BotConfig | null;
  conversationId?: string | null;
}

export type PluginTabLabel = string | ((locale: UiLocale) => string);

export interface BotSettingsTabMeta {
  id: string;
  label: PluginTabLabel;
  shortLabel?: PluginTabLabel;
  icon?: React.ComponentType<{ className?: string }>;
}

export interface BotSettingsTabSlotProps {
  bot: BotConfig | null;
  active: boolean;
  modalOpen: boolean;
}

export interface AppSettingsTabMeta {
  id: string;
  label: PluginTabLabel;
  group?: 'appearance' | 'extensions';
  icon?: React.ComponentType<{ className?: string }>;
  hostedSections?: readonly string[];
}

export interface AppSettingsTabSlotProps {
  activeBot: BotConfig | null;
  bots: BotConfig[];
}

export interface RuntimeMetricsSlotProps {
  liveState: LiveStateView | null;
  botId: string | null;
  isAcpBot: boolean;
}

export interface RuntimeMetricsSlotMeta {
  summarize?: (liveState: LiveStateView | null, locale: UiLocale) => string[];
  hasContent?: (liveState: LiveStateView | null) => boolean;
}

export interface MessageFooterSlotPluginProps {
  entry: ThreadEntry;
  botId: string | null;
  telemetry?: EntryTelemetry;
}

export interface MessageFooterSlotMeta {
  hasContent?: (telemetry: EntryTelemetry | undefined, entry: ThreadEntry) => boolean;
}

export interface CoreSlotSchemaMap {
  'entry.renderer': {
    shape: 'keyed';
    props: EntryRendererSlotProps;
    meta: Record<string, unknown>;
  };
  'inspector.section': {
    shape: 'list';
    props: InspectorSectionSlotProps;
    meta: Record<string, unknown>;
  };
  'sidebar.section': {
    shape: 'list';
    props: SidebarSectionSlotProps;
    meta: Record<string, unknown>;
  };
  'chat.overlay': {
    shape: 'list';
    props: ChatOverlaySlotProps;
    meta: Record<string, unknown>;
  };
  'bot.settings.tab': {
    shape: 'keyed';
    props: BotSettingsTabSlotProps;
    meta: BotSettingsTabMeta;
  };
  'app.settings.tab': {
    shape: 'keyed';
    props: AppSettingsTabSlotProps;
    meta: AppSettingsTabMeta;
  };
  'runtime.metrics': {
    shape: 'list';
    props: RuntimeMetricsSlotProps;
    meta: RuntimeMetricsSlotMeta;
  };
  'message.footer': {
    shape: 'list';
    props: MessageFooterSlotPluginProps;
    meta: MessageFooterSlotMeta;
  };
}

export type CoreSlotName = keyof CoreSlotSchemaMap;

export type ChainSlotProps<P> = P & {
  next: () => React.ReactNode;
};

export interface ScopedSlotRegistry {
  register<P = any, M = Record<string, unknown>>(options: SlotRegistrationOptions<P, M>): () => void;
  registerSingle<P = any, M = Record<string, unknown>>(
    slot: string,
    component: React.ComponentType<P>,
    options?: SlotHelperOptions<M>,
  ): () => void;
  registerList<P = any, M = Record<string, unknown>>(
    slot: string,
    component: React.ComponentType<P>,
    options?: SlotHelperOptions<M>,
  ): () => void;
  registerKeyed<P = any, M = Record<string, unknown>>(
    slot: string,
    key: string,
    component: React.ComponentType<P>,
    options?: SlotHelperOptions<M>,
  ): () => void;
  registerChain<P = any, M = Record<string, unknown>>(
    slot: string,
    component: React.ComponentType<ChainSlotProps<P>>,
    options?: SlotHelperOptions<M>,
  ): () => void;
  getSingle<K extends CoreSlotName>(
    slot: K,
  ): SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']> | undefined;
  getSingle<P = any, M = Record<string, unknown>>(slot: string): SlotEntry<P, M> | undefined;
  getList<K extends CoreSlotName>(
    slot: K,
  ): readonly SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']>[];
  getList<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<P, M>[];
  getKeyed<K extends CoreSlotName>(
    slot: K,
    key: string,
  ): SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']> | undefined;
  getKeyed<P = any, M = Record<string, unknown>>(slot: string, key: string): SlotEntry<P, M> | undefined;
  getKeyedEntries<K extends CoreSlotName>(
    slot: K,
  ): readonly SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']>[];
  getKeyedEntries<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<P, M>[];
  getChain<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<ChainSlotProps<P>, M>[];
  subscribe(listener: () => void): () => void;
  getVersion(): number;
}

export type PluginText = string | (() => string);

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

export type ToolLabelLocale = UiLocale;
export type ToolLabelMap = Partial<Record<ToolLabelLocale, string>>;

export interface ScopedToolLabelsRegistry {
  register(toolName: string, labels: ToolLabelMap): () => void;
  get(toolName: string, locale?: ToolLabelLocale): string | undefined;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
}
