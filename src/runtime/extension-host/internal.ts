import type http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Extension, ToolExecutionResult } from '@earendil-works/pi-durable';
import type {
  ExtCardView,
  ExtensionActionPayload,
  ExtensionCardActionResult,
  ExtensionManifest,
  ExtensionScope,
  ExtensionToolRisk,
  ExtensionView,
} from '../../contracts/extensions.js';
import type { SecretMeta } from '../../contracts/secrets.js';
import type { ExtensionsDb } from '../../db/extensions.js';
import type { setBotSecretWithUndo } from '../../domain/secrets.js';
import type { EventBus } from '../events.js';
import type { SecretRefStore } from './secret-ref-store.js';
import type {
  ExtensionConversationContext,
  ExtensionHostRuntimeBindings,
  LoadedExtensionRecord,
  RunningProcess,
} from './types.js';

/**
 * Sibling-module view of ExtensionHostService. Methods that moved out of the class body
 * keep the original statements and still run with the service instance as `this`.
 * Not part of the public entry (`extension-host.ts` does not re-export this).
 */
export interface ExtensionHostInternal {
  readonly db: ExtensionsDb;
  readonly secretRefs: SecretRefStore;
  readonly extensionsDir: string;
  readonly builtinExtensionsDir?: string;
  readonly events: EventBus;
  readonly startupTimeoutMs: number;
  readonly callTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly idleCheckIntervalMs: number;
  readonly shutdownTimeoutMs: number;
  readonly daemonBackoffMs: readonly number[];
  readonly safeMode: boolean;
  readonly onGlobalChange?: () => void;
  readonly saveBotSecret: typeof setBotSecretWithUndo;
  readonly listBotSecrets: (botId: string) => SecretMeta[];
  bindings?: ExtensionHostRuntimeBindings;
  hostServer?: http.Server;
  hostServerPromise?: Promise<void>;
  hostPort: number;
  idleTimer?: ReturnType<typeof setInterval>;
  reaping: boolean;
  stopping: boolean;
  started: boolean;
  readonly records: Map<string, LoadedExtensionRecord>;
  readonly processes: Map<string, RunningProcess>;
  readonly startingPromises: Map<string, Promise<RunningProcess>>;
  readonly hostTokenToExtId: Map<string, { extId: string; channelAdapter: boolean }>;
  readonly inFlightCardActions: Set<string>;
  readonly warnedResidentParameters: Set<string>;
  readonly reminderExtension: Extension;

  isSafeMode(): boolean;
  start(bindings: ExtensionHostRuntimeBindings): Promise<void>;
  reload(): Promise<void>;
  loadFromDir(extDir: string, dirName: string, builtin: boolean): Promise<string>;
  unloadExtension(extId: string): Promise<void>;
  stop(): Promise<void>;
  listExtensions(): ExtensionView[];
  getExtension(extId: string): ExtensionView | undefined;
  getExtensionDir(extId: string): string | undefined;
  isBuiltinExtension(extId: string): boolean;
  isReservedBuiltinExtensionId(extId: string): boolean;
  getLogs(extId: string): string[];
  probeExtension(extId: string): Promise<{ ok: boolean; error?: string }>;
  updateExtensionState(
    extId: string,
    patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown> },
  ): Promise<ExtensionView | undefined>;
  uninstallExtension(extId: string, trashRoot?: string): Promise<boolean>;
  runtimeExtensionsForBot(botId: string): Extension[];
  renderFrozenPromptForBot(botId: string): string;
  toolRiskOf(fullName: string): ExtensionToolRisk | undefined;
  clearConversation(conversationId: string): void;
  onConversationReset(conversationId: string): void;
  purgeBotData(botId: string, conversationIds: readonly string[], options?: { purgeBotScope?: boolean }): void;
  closeCardsOnUserMessage(conversationId: string): ExtCardView[];
  resolveConversationContext(conversationId: string): Promise<ExtensionConversationContext>;
  invokeTool(
    extId: string,
    toolName: string,
    args: Record<string, unknown>,
    context: { botId: string; conversationId: string },
  ): Promise<ToolExecutionResult>;
  invokeCardAction(
    extId: string,
    cardId: string,
    payload: ExtensionActionPayload,
  ): Promise<ExtensionCardActionResult & { statusCode?: number }>;
  invokePanelAction(
    extId: string,
    conversationId: string,
    payload: ExtensionActionPayload,
  ): Promise<{ ok: boolean; error?: string; result?: unknown; statusCode?: number }>;
  invokeCommandAction(
    extId: string,
    conversationId: string,
    commandName: string,
    args?: string,
  ): Promise<{ ok: boolean; error?: string; result?: unknown; statusCode?: number }>;
  readInspectorPanelHtml(
    extId: string,
  ): { ok: true; html: string; height?: number } | { ok: false; statusCode: number; error: string };
  syncRegistryForExtension(record: LoadedExtensionRecord): void;
  uninstallFromRegistry(extId: string, ext?: Extension): void;
  buildReminderExtension(): Extension;
  ensureHostServer(): Promise<void>;
  authenticateHostRequest(req: IncomingMessage): { extId: string; channelAdapter: boolean } | undefined;
  assertConversationAccess(
    extId: string,
    conversationId: string,
  ): Promise<{ ok: true; botId: string } | { ok: false; status: number; error: string }>;
  assertStateScopeAccess(
    extId: string,
    scopeType: 'global' | 'bot' | 'conversation',
    scopeId: string,
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }>;
  handleHostRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  ensureProcess(extId: string): Promise<RunningProcess>;
  spawnProcess(extId: string): Promise<RunningProcess>;
  startExtensionProcess(
    record: LoadedExtensionRecord,
    extId: string,
    realDir: string,
    realEntry: string,
    isCancelled: (proc?: RunningProcess) => boolean,
  ): Promise<RunningProcess>;
  handleUnexpectedExit(record: LoadedExtensionRecord, detail: string): void;
  stopProcess(extId: string): Promise<void>;
  stopProcessesInParallel(procs: RunningProcess[], deadlineMs: number): Promise<void>;
  reapIdleProcesses(): Promise<void>;
  resolveConfig(manifest: ExtensionManifest | undefined, stored: Record<string, unknown>): Record<string, unknown>;
  resolveBotIdFallback(conversationId: string): Promise<string | undefined>;
}
