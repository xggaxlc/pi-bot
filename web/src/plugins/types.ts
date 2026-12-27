import type React from 'react';
import type {
  BotConfig,
  EntryTelemetry,
  ExtensionScope,
  KernelPluginClientEntry,
  KernelPluginClientsResponse,
  LiveStateView,
  ThreadAttachment,
  ThreadEntry,
} from '../types';
import type { UiLocale } from '../lib/i18n';
import type { api } from '../lib/api/client';
import type { ScopedCommandRegistry, ScopedPanelRegistry } from './workbenchRegistry';
import type { ScopedToolLabelsRegistry } from './toolLabelsRegistry';

export type { KernelPluginClientEntry, KernelPluginClientsResponse };

export type SlotShape = 'single' | 'list' | 'keyed' | 'chain';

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

/** Plugin tab labels are either a fixed string or computed from the active UI locale. */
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
  /** 标签分组（供设置弹窗按外观/扩展分组展示） */
  group?: 'appearance' | 'extensions';
  /** 标签图标组件 */
  icon?: React.ComponentType<{ className?: string }>;
  /** 声明该插件页已承载的宿主设置区块（例如 'external-mcp'），宿主页签将隐藏对应重复区块 */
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

export interface SlotEntry<P = any, M = Record<string, unknown>> {
  id: string;
  slot: string;
  shape: SlotShape;
  pluginId: string;
  scope?: ExtensionScope;
  /** Higher priority renders first (default 0). */
  priority: number;
  /** Lower order renders first within the same priority (default 0). */
  order: number;
  /** Registration sequence used as a stable tie-breaker. */
  seq: number;
  /** Lookup key for `keyed` slots. */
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

export interface ScopedSlotRegistry {
  register<P = any, M = Record<string, unknown>>(
    options: SlotRegistrationOptions<P, M>,
  ): () => void;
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
  getSingle<K extends CoreSlotName>(slot: K): SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']> | undefined;
  getSingle<P = any, M = Record<string, unknown>>(slot: string): SlotEntry<P, M> | undefined;
  getList<K extends CoreSlotName>(slot: K): readonly SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']>[];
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

export type ClientPluginApi = typeof api;

export interface ClientPluginContext {
  pluginId: string;
  slots: ScopedSlotRegistry;
  panels: ScopedPanelRegistry;
  commands: ScopedCommandRegistry;
  toolLabels: ScopedToolLabelsRegistry;
  scope?: ExtensionScope;
  config: Record<string, unknown>;
  botConfigs: Record<string, Record<string, unknown>>;
  api: ClientPluginApi;
  effect: (fn: () => void | (() => void)) => void;
}

export type ClientPluginApply = (
  ctx: ClientPluginContext,
) => void | (() => void) | Promise<void | (() => void)>;

export interface ClientPluginDefinition {
  apply: ClientPluginApply;
}

export type ClientPluginModule =
  | ClientPluginApply
  | {
      default?: ClientPluginDefinition | ClientPluginApply;
      apply?: ClientPluginApply;
    };
