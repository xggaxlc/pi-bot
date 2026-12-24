import type { ChildProcess } from 'node:child_process';
import type { Extension, Harness, Registry } from '@earendil-works/pi-durable';
import type { ExtensionManifest, ExtensionStatus } from '../../contracts/extensions.js';
import type { SecretMeta } from '../../contracts/secrets.js';
import type { setBotSecretWithUndo } from '../../domain/secrets.js';
import type { BotConfig, ThreadKind } from '../../domain/types.js';
import type { EventBus } from '../events.js';
import type { Channels } from '../channels/service.js';

export interface LoadedExtensionRecord {
  id: string;
  dir: string;
  builtin: boolean;
  manifest?: ExtensionManifest;
  status: ExtensionStatus;
  error?: string;
  runtimeExt?: Extension;
  logs: string[];
  crashCount: number;
  lastCrashAt: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

export interface RunningProcess {
  extId: string;
  child: ChildProcess;
  port: number;
  extToken: string;
  hostToken: string;
  lastUsedAt: number;
  inFlight: number;
  stopping: boolean;
}

export interface ExtensionConversationContext {
  threadKind?: ThreadKind;
  taskId?: string;
  envId?: string;
  isLocalEnv?: boolean;
  parentConversationId?: string;
  workId?: string;
}

export interface ExtensionHostOptions {
  extensionsDir?: string;
  builtinExtensionsDir?: string;
  dbFile?: string;
  events: EventBus;
  startupTimeoutMs?: number;
  callTimeoutMs?: number;
  idleTimeoutMs?: number;
  idleCheckIntervalMs?: number;
  shutdownTimeoutMs?: number;
  daemonBackoffMs?: readonly number[];
  safeMode?: boolean;
  onGlobalChange?: () => void;
  saveBotSecret?: typeof setBotSecretWithUndo;
  listBotSecrets?: (botId: string) => SecretMeta[];
}

export interface ExtensionHostRuntimeBindings {
  channels?: Channels;
  registry: Registry;
  harness: () => Harness | undefined;
  botIdOf: (conversationId: string) => string | undefined;
  botExists?: (botId: string) => boolean;
  whoIs: (conversationId: string) => Promise<{ bot: BotConfig }>;
  conversationContextOf?: (conversationId: string) => Promise<ExtensionConversationContext>;
}
