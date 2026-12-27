import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { createLogger } from '../log.js';
import type { MemoryService } from '../memory/service.js';
import type { MemoryStore } from '../memory/store.js';
import type { ApprovalsController } from '../runtime/approvals.js';
import type { BrowserExtRelay } from '../runtime/browser-ext-relay.js';
import type { CollabService } from '../runtime/collab-service.js';
import type { ConversationService } from '../runtime/conversation-service.js';
import type { EventBus } from '../runtime/events.js';
import type { FollowUpService } from '../runtime/followups.js';
import type { ModelManager } from '../runtime/models.js';
import type { SchedulerService } from '../runtime/scheduler.js';
import type { PluginServices } from '../runtime/services.js';
import type { SwarmService } from '../runtime/swarm/service.js';
import type { WebhookInboxService } from '../runtime/webhooks.js';
import type { WorkService } from '../runtime/work.js';
import type { KernelAcpService } from './acp-registry.js';
import type { KernelChannelService } from './channel-service.js';
import type { KernelExternalMcpService } from './external-mcp-registry.js';
import type { KernelHarnessService } from './harness-registry.js';
import type { KernelHttpService } from './http-registry.js';
import type { KernelLifecycleService } from './lifecycle-service.js';
import type { KernelMediaService } from './media-service.js';
import type { KernelSecretsService } from './secrets-vault.js';
import type { KernelStorageService } from './storage-service.js';
import type { KernelUploadsService } from './uploads-service.js';
import type {
  KernelPluginView,
  KernelPluginsListResponse,
  KernelServiceSummary,
} from '../contracts/kernel-plugins.js';
import type { ExtensionScope } from '../contracts/plugin-shared.js';

export interface KernelPluginHostApi {
  isSafeMode(): boolean;
  listPlugins(): KernelPluginView[];
  getPlugin(id: string): KernelPluginView | undefined;
  listServices(): KernelServiceSummary[];
  snapshot(): KernelPluginsListResponse;
  reload(): Promise<void>;
  reloadPlugin(id: string): Promise<KernelPluginView | undefined>;
  updatePluginState(
    id: string,
    patch: {
      enabled?: boolean;
      scope?: ExtensionScope;
      config?: Record<string, unknown>;
      botId?: string;
      botConfig?: Record<string, unknown>;
    },
  ): Promise<KernelPluginView | undefined>;
  isEnabledForBot(pluginId: string, botId: string): boolean;
  getBotConfig(pluginId: string, botId: string): Record<string, unknown>;
}

/**
 * Complete map of Pi-Bot core services exposed on the Cordis root `Context`.
 *
 * Plugins declare dependencies via `export const inject = ['swarms', ...]`
 * and receive typed access through `ctx.swarms`, etc.
 */
export interface PiBotCoreServices {
  store: DomainStore;
  db: BotDb;
  events: EventBus;
  models: ModelManager;
  memory: { store: MemoryStore; service: MemoryService };
  approvals: ApprovalsController;
  conversations: ConversationService;
  work: WorkService;
  collab: CollabService;
  scheduler: SchedulerService;
  followUps: FollowUpService;
  swarms: SwarmService;
  webhooks: WebhookInboxService;
  browserExt: BrowserExtRelay;
  pluginServices: PluginServices;
  harness: KernelHarnessService;
  acp: KernelAcpService;
  externalMcp: KernelExternalMcpService;
  channels: KernelChannelService;
  http: KernelHttpService;
  lifecycle: KernelLifecycleService;
  media: KernelMediaService;
  secrets: KernelSecretsService;
  storage: KernelStorageService;
  uploads: KernelUploadsService;
  plugins: KernelPluginHostApi;
  logger: (name: string) => ReturnType<typeof createLogger>;
}

export interface CoreServicesBinding {
  store: DomainStore;
  db: BotDb;
  events: EventBus;
  models: ModelManager;
  memory: { store: MemoryStore; service: MemoryService };
  approvals: ApprovalsController;
  conversations: ConversationService;
  work: WorkService;
  collab: CollabService;
  scheduler: SchedulerService;
  followUps: FollowUpService;
  swarms: SwarmService;
  webhooks: WebhookInboxService;
  browserExt: BrowserExtRelay;
}

export interface KernelPluginOptions {
  pluginsDir?: string;
  builtinPluginsDir?: string;
  dataDir?: string;
  dbFile?: string;
  safeMode?: boolean;
  loadTimeoutMs?: number;
  disposeTimeoutMs?: number;
  onGlobalChange?: () => void;
}
