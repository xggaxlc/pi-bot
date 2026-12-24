import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { Extension, ToolExecutionResult } from '@earendil-works/pi-durable';
import { PATHS } from '../../config.js';
import type {
  ExtCardView,
  ExtensionActionPayload,
  ExtensionCardActionResult,
  ExtensionManifest,
  ExtensionScope,
  ExtensionToolRisk,
  ExtensionView,
} from '../../contracts/extensions.js';
import { ExtensionsDb } from '../../db/extensions.js';
import {
  MAX_RESIDENT_PARAMETERS_BYTES,
  isExtensionEnabledForBot,
  parseExtensionToolName,
} from '../../domain/extensions-manifest.js';
import { listBotSecrets, setBotSecretWithUndo } from '../../domain/secrets.js';
import type { SecretMeta } from '../../contracts/secrets.js';
import type { EventBus } from '../events.js';
import { readChannelBinding, type ChannelBinding } from '../channels/protocol.js';
import { neutralizeProtocolTags, neutralizeSkillTags } from '../../security/external-content.js';
import {
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_DAEMON_BACKOFF_MS,
  DEFAULT_IDLE_CHECK_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  log,
} from './constants.js';
import type { ExtensionHostInternal } from './internal.js';
import { SecretRefStore } from './secret-ref-store.js';
import type {
  ExtensionConversationContext,
  ExtensionHostOptions,
  ExtensionHostRuntimeBindings,
  LoadedExtensionRecord,
  RunningProcess,
} from './types.js';

import { reload as reloadImpl, loadFromDir as loadFromDirImpl, unloadExtension as unloadExtensionImpl, listExtensions as listExtensionsImpl, updateExtensionState as updateExtensionStateImpl, uninstallExtension as uninstallExtensionImpl } from './lifecycle.js';
import { resolveConversationContext as resolveConversationContextImpl, invokeTool as invokeToolImpl, invokeCardAction as invokeCardActionImpl, invokePanelAction as invokePanelActionImpl, invokeCommandAction as invokeCommandActionImpl, readInspectorPanelHtml as readInspectorPanelHtmlImpl, resolveBotIdFallback as resolveBotIdFallbackImpl } from './actions.js';
import { syncRegistryForExtension as syncRegistryForExtensionImpl, uninstallFromRegistry as uninstallFromRegistryImpl, buildReminderExtension as buildReminderExtensionImpl } from './registry.js';
import { ensureHostServer as ensureHostServerImpl, authenticateHostRequest as authenticateHostRequestImpl, assertConversationAccess as assertConversationAccessImpl, assertStateScopeAccess as assertStateScopeAccessImpl, handleHostRequest as handleHostRequestImpl } from './host-api.js';
import { ensureProcess as ensureProcessImpl, spawnProcess as spawnProcessImpl, startExtensionProcess as startExtensionProcessImpl, handleUnexpectedExit as handleUnexpectedExitImpl, stopProcess as stopProcessImpl, stopProcessesInParallel as stopProcessesInParallelImpl, reapIdleProcesses as reapIdleProcessesImpl } from './process-supervisor.js';

/**
 * Application-level Feature Extensions Host (`Platform.extensionHost`).
 *
 * Manages:
 * - Discovery and validation of `none` (zero-process declarative) and `node` (isolated subprocess) extensions;
 * - Per-extension dynamic `pi-durable` `Extension` (`ext:<id>`) installation/uninstallation for genuine per-Bot isolation;
 * - Loopback Host HTTP API (`127.0.0.1:0`) with per-process random Bearer tokens;
 * - On-demand spawn + idle reaping, daemon async startup + backoff + 3-crash circuit breaker;
 * - Main-process `SecretRefStore` interception for card `secret` fields;
 * - Zero-IO `beforeRequest` tail reminder injection via write-through cache;
 * - Parallel graceful shutdown (`SIGTERM` -> shared 4s deadline -> `SIGKILL`).
 */
export class ExtensionHostService {
  readonly db: ExtensionsDb;
  readonly secretRefs = new SecretRefStore();

  readonly extensionsDir: string;
  readonly builtinExtensionsDir?: string;
  private readonly events: EventBus;
  private readonly startupTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly idleCheckIntervalMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly daemonBackoffMs: readonly number[];
  private readonly safeMode: boolean;
  private readonly onGlobalChange?: () => void;
  private readonly saveBotSecret: typeof setBotSecretWithUndo;
  private readonly listBotSecrets: (botId: string) => SecretMeta[];

  private bindings?: ExtensionHostRuntimeBindings;
  private hostServer?: http.Server;
  private hostServerPromise?: Promise<void>;
  private hostPort = 0;
  private idleTimer?: ReturnType<typeof setInterval>;
  private reaping = false;
  private stopping = false;
  private started = false;

  private readonly records = new Map<string, LoadedExtensionRecord>();
  private readonly processes = new Map<string, RunningProcess>();
  private readonly startingPromises = new Map<string, Promise<RunningProcess>>();
  private readonly hostTokenToExtId = new Map<string, { extId: string; channelAdapter: boolean }>();
  private readonly inFlightCardActions = new Set<string>();
  /** 已经就「常驻工具参数总量」告警过的 Bot（每个进程只喊一次，别每轮刷日志）。 */
  private readonly warnedResidentParameters = new Set<string>();
  private readonly reminderExtension: Extension;

  constructor(options: ExtensionHostOptions) {
    this.extensionsDir = options.extensionsDir ?? PATHS.extensions;
    this.builtinExtensionsDir = options.builtinExtensionsDir;
    this.db = new ExtensionsDb(options.dbFile ?? PATHS.extensionsDb);
    this.events = options.events;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.idleCheckIntervalMs = options.idleCheckIntervalMs ?? DEFAULT_IDLE_CHECK_MS;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.daemonBackoffMs = options.daemonBackoffMs ?? DEFAULT_DAEMON_BACKOFF_MS;
    this.safeMode = options.safeMode ?? process.env.PI_BOT_SAFE_MODE === '1';
    this.onGlobalChange = options.onGlobalChange;
    this.saveBotSecret = options.saveBotSecret ?? setBotSecretWithUndo;
    this.listBotSecrets = options.listBotSecrets ?? listBotSecrets;
    this.reminderExtension = this.buildReminderExtension();
  }

  channelBinding(extId: string, bindingId: string): ChannelBinding | undefined {
    if (this.safeMode || this.stopping || !this.records.get(extId)?.manifest?.channelAdapter) return undefined;
    const registered = this.db.getRegistry(extId);
    const binding = readChannelBinding(registered?.config.channelBindings, bindingId);
    if (!registered || !binding || !isExtensionEnabledForBot(registered.enabled, registered.scope, binding.botId)) return undefined;
    return binding;
  }

  isSafeMode(): boolean {
    return this.safeMode;
  }

  /**
   * Bind runtime dependencies, start loopback Host HTTP server, discover extensions from disk,
   * install per-extension `ext:<id>` definitions into `Registry`, and launch daemon extensions asynchronously.
   */
  async start(bindings: ExtensionHostRuntimeBindings): Promise<void> {
    this.bindings = bindings;
    this.stopping = false;
    this.started = true;

    // Always install the reminder hook extension in Registry so threads can reference it cleanly.
    bindings.registry.install(this.reminderExtension);

    if (this.safeMode) {
      log.warn('PI_BOT_SAFE_MODE=1 enabled: skipping all user feature extensions');
      return;
    }

    await this.reload();

    this.idleTimer = setInterval(() => {
      void this.reapIdleProcesses();
    }, this.idleCheckIntervalMs);
    this.idleTimer.unref?.();
  }
  /** Re-scan built-in (if configured) and `${extensionsDir}` directories, synchronizing Registry + daemon lifecycles. */
  reload(): Promise<void> {
    return reloadImpl.call(this as unknown as ExtensionHostInternal);
  }
  private loadFromDir(extDir: string, dirName: string, builtin: boolean): Promise<string> {
    return loadFromDirImpl.call(this as unknown as ExtensionHostInternal, extDir, dirName, builtin);
  }
  private unloadExtension(extId: string): Promise<void> {
    return unloadExtensionImpl.call(this as unknown as ExtensionHostInternal, extId);
  }

  /**
   * Parallel graceful shutdown of all running extension subprocesses within one shared deadline (`<= 4s`),
   * followed by closing the internal Host HTTP server and `extensions.db`.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
    for (const record of this.records.values()) {
      if (record.retryTimer) {
        clearTimeout(record.retryTimer);
        record.retryTimer = undefined;
      }
    }

    // Drain any in-flight process startups (with bounded wait) so newly spawned children are also stopped cleanly.
    const inFlightStarts = [...this.startingPromises.values()];
    if (inFlightStarts.length > 0) {
      await Promise.race([
        Promise.allSettled(inFlightStarts),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 500);
          t.unref?.();
        }),
      ]);
    }

    // Stop all active child processes in parallel under one shared deadline
    const running = [...this.processes.values()];
    if (running.length > 0) {
      await this.stopProcessesInParallel(running, this.shutdownTimeoutMs);
    }
    this.processes.clear();
    this.startingPromises.clear();
    this.hostTokenToExtId.clear();
    this.secretRefs.clear();

    if (this.hostServer) {
      await new Promise<void>((resolve) => {
        this.hostServer!.close(() => resolve());
      });
      this.hostServer = undefined;
      this.hostServerPromise = undefined;
      this.hostPort = 0;
    }

    try {
      this.db.close();
    } catch (error) {
      log.warn('closing extensions.db failed', error);
    }
  }
  listExtensions(): ExtensionView[] {
    return listExtensionsImpl.call(this as unknown as ExtensionHostInternal);
  }

  getExtension(extId: string): ExtensionView | undefined {
    return this.listExtensions().find((e) => e.id === extId);
  }

  getExtensionDir(extId: string): string | undefined {
    return this.records.get(extId)?.dir;
  }

  isBuiltinExtension(extId: string): boolean {
    return Boolean(this.records.get(extId)?.builtin);
  }

  /**
   * `true` when `extId` belongs to a built-in extension: either the loaded record is built-in, or the
   * built-in directory already ships `<id>/manifest.json` (covers the window before the first scan).
   * Authoring entry points use this to refuse user extensions that would take over a built-in id.
   */
  isReservedBuiltinExtensionId(extId: string): boolean {
    if (this.isBuiltinExtension(extId)) return true;
    if (!this.builtinExtensionsDir) return false;
    return fs.existsSync(path.join(this.builtinExtensionsDir, extId, 'manifest.json'));
  }

  getLogs(extId: string): string[] {
    return [...(this.records.get(extId)?.logs ?? [])];
  }

  /**
   * Ensures a `node` extension subprocess starts and passes `/health`.
   * Used by isolated `ext_test` verification; safe for `runtime: 'none'` (returns ok immediately).
   */
  async probeExtension(extId: string): Promise<{ ok: boolean; error?: string }> {
    const record = this.records.get(extId);
    if (!record?.manifest) {
      return { ok: false, error: record?.error ?? `扩展 '${extId}' 未加载` };
    }
    if (record.manifest.runtime === 'none') {
      return { ok: true };
    }
    try {
      await this.ensureProcess(extId);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  /**
   * Update enabled/scope/config state for an extension and hot-sync `Registry` & subprocesses.
   */
  updateExtensionState(
    extId: string,
    patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown> },
  ): Promise<ExtensionView | undefined> {
    return updateExtensionStateImpl.call(this as unknown as ExtensionHostInternal, extId, patch);
  }
  /**
   * Soft-delete a user extension by moving its directory into `<data>/trash/extensions/<YYYY-MM-DD>/<extId>/`.
   * Built-in repository extensions cannot be deleted (disable via `updateExtensionState` instead).
   */
  uninstallExtension(extId: string, trashRoot = PATHS.extensionsTrash): Promise<boolean> {
    return uninstallExtensionImpl.call(this as unknown as ExtensionHostInternal, extId, trashRoot);
  }

  // ── Per-Bot Isolation & Prompt Integration ───────────────────────────────

  /**
   * Returns `ext:<id>` `Extension` objects enabled for `botId`, plus `user-extensions-reminders`
   * when the bot has at least one enabled `node` extension.
   */
  runtimeExtensionsForBot(botId: string): Extension[] {
    if (this.safeMode) return [];
    const list: Extension[] = [];
    let hasNodeExtension = false;
    const sorted = [...this.records.values()].sort((a, b) => a.id.localeCompare(b.id));
    // 常驻工具（`deferred: false`）的参数表整天挂在上下文里：逐条有上限（manifest 校验），跨扩展的总量只能在这里看
    // （#453）。超出只告警：真正要停哪一个该由用户决定，不能让平台替他把扩展关掉。
    let residentParametersBytes = 0;
    for (const record of sorted) {
      if (!record.manifest) continue;
      const reg = this.db.getRegistry(record.id);
      if (!reg || !isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) continue;
      if (record.manifest.runtime === 'node') hasNodeExtension = true;
      if (record.runtimeExt) list.push(record.runtimeExt);
      for (const tool of record.manifest.tools ?? []) {
        if (tool.deferred !== false) continue;
        residentParametersBytes += Buffer.byteLength(JSON.stringify(tool.parameters), 'utf8');
      }
    }
    if (residentParametersBytes > MAX_RESIDENT_PARAMETERS_BYTES && !this.warnedResidentParameters.has(botId)) {
      this.warnedResidentParameters.add(botId);
      log.warn(
        `bot ${botId} 的常驻工具参数合计 ${residentParametersBytes} 字节，超过 ${MAX_RESIDENT_PARAMETERS_BYTES} 字节上限` +
          `（常驻工具的参数表会整份进上下文，扩展之间互相挤占）`,
      );
    }
    if (hasNodeExtension) {
      list.push(this.reminderExtension);
    }
    return list;
  }

  /**
   * Short frozen summary of enabled tool-bearing extensions for `botId`, written to `ThreadDoc.frozenExtensions`
   * at freeze points (same prefix-cache discipline as `frozenMcp`). Returns `''` when none apply.
   */
  renderFrozenPromptForBot(botId: string): string {
    if (this.safeMode) return '';
    const summaries: string[] = [];
    let hasDeferred = false;
    const sorted = [...this.records.values()].sort((a, b) => a.id.localeCompare(b.id));
    for (const record of sorted) {
      if (!record.manifest || !record.manifest.tools || record.manifest.tools.length === 0) continue;
      const reg = this.db.getRegistry(record.id);
      if (!reg || !isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) continue;
      if (record.manifest.tools.some((t) => t.deferred !== false)) hasDeferred = true;
      const safeName = neutralizeSkillTags(neutralizeProtocolTags(record.manifest.name));
      const safeDesc = neutralizeSkillTags(neutralizeProtocolTags(record.manifest.description));
      summaries.push(`${safeName}（${record.manifest.id}：${safeDesc}）`);
    }
    if (summaries.length === 0) return '';
    return hasDeferred
      ? `已启用功能扩展（未直接列出的工具请通过 tool_search 按需查找）：${summaries.join('；')}`
      : `已启用功能扩展：${summaries.join('；')}`;
  }

  /**
   * Risk lookup for `ApprovalsController`: returns manifest-declared `'read' | 'write'` for enabled tools,
   * or `undefined` (which `approvals.ts` treats fail-closed as `'extension.tool.write'`).
   */
  toolRiskOf(fullName: string): ExtensionToolRisk | undefined {
    const parsed = parseExtensionToolName(fullName);
    if (!parsed) return undefined;
    const record = this.records.get(parsed.extId);
    if (!record?.manifest) return undefined;
    const reg = this.db.getRegistry(parsed.extId);
    if (!reg?.enabled) return undefined;
    const tool = record.manifest.tools?.find((t) => t.name === parsed.toolName);
    if (!tool) return undefined;
    return tool.risk === 'read' ? 'read' : 'write';
  }

  /** Clears conversation-scoped state and reminders (called on bot purge). */
  clearConversation(conversationId: string): void {
    this.db.clearConversationData(conversationId);
  }

  /** Called on `pi.reset`: closes any active cards in the conversation and clears conversation state & reminders. */
  onConversationReset(conversationId: string): void {
    const closedCards = this.db.closeActiveCardsForConversation(conversationId, 'conversation_reset');
    for (const card of closedCards) {
      this.events.publish({ type: 'ext_card', data: { card } });
    }
    this.db.clearConversationData(conversationId);
  }

  /** Cascade cleanup when a bot and/or its conversations are permanently purged. */
  purgeBotData(botId: string, conversationIds: readonly string[], options?: { purgeBotScope?: boolean }): void {
    this.db.purgeBotData(botId, conversationIds, options);
  }

  /** Closes active cards that opted into `closeOnUserMessage: true` and broadcasts updates. */
  closeCardsOnUserMessage(conversationId: string): ExtCardView[] {
    const updated = this.db.closeCardsOnUserMessage(conversationId);
    for (const card of updated) {
      this.events.publish({ type: 'ext_card', data: { card } });
    }
    return updated;
  }
  private resolveConversationContext(conversationId: string): Promise<ExtensionConversationContext> {
    return resolveConversationContextImpl.call(this as unknown as ExtensionHostInternal, conversationId);
  }
  invokeTool(
    extId: string,
    toolName: string,
    args: Record<string, unknown>,
    context: { botId: string; conversationId: string },
  ): Promise<ToolExecutionResult> {
    return invokeToolImpl.call(this as unknown as ExtensionHostInternal, extId, toolName, args, context);
  }
  /**
   * Executes a user interaction on an `app.ext-card`.
   * Intercepts all `type: 'secret'` form fields in the main process using the server-stored card schema
   * so plaintext secrets NEVER cross HTTP to the plugin subprocess.
   */
  invokeCardAction(
    extId: string,
    cardId: string,
    payload: ExtensionActionPayload,
  ): Promise<ExtensionCardActionResult & { statusCode?: number }> {
    return invokeCardActionImpl.call(this as unknown as ExtensionHostInternal, extId, cardId, payload);
  }
  /** Executes a user interaction from an extension's right-panel inspector UI. */
  invokePanelAction(
    extId: string,
    conversationId: string,
    payload: ExtensionActionPayload,
  ): Promise<{ ok: boolean; error?: string; result?: unknown; statusCode?: number }> {
    return invokePanelActionImpl.call(this as unknown as ExtensionHostInternal, extId, conversationId, payload);
  }
  /** Executes a manifest-declared `commands[].actionId` triggered from CommandPalette or `/` slash menu. */
  invokeCommandAction(
    extId: string,
    conversationId: string,
    commandName: string,
    args?: string,
  ): Promise<{ ok: boolean; error?: string; result?: unknown; statusCode?: number }> {
return invokeCommandActionImpl.call(
      this as unknown as ExtensionHostInternal,
      extId,
      conversationId,
      commandName,
      args,
    );
  }
  /**
   * Reads a manifest-declared `ui.inspectorPanel.htmlFile` from disk with strict path containment
   * and size capping (<= 128 KiB) for sandboxed `srcdoc` iframe rendering.
   */
  readInspectorPanelHtml(
    extId: string,
  ): { ok: true; html: string; height?: number } | { ok: false; statusCode: number; error: string } {
    return readInspectorPanelHtmlImpl.call(this as unknown as ExtensionHostInternal, extId);
  }
  private syncRegistryForExtension(record: LoadedExtensionRecord): void {
    return syncRegistryForExtensionImpl.call(this as unknown as ExtensionHostInternal, record);
  }
  private uninstallFromRegistry(extId: string, ext?: Extension): void {
    return uninstallFromRegistryImpl.call(this as unknown as ExtensionHostInternal, extId, ext);
  }
  private buildReminderExtension(): Extension {
    return buildReminderExtensionImpl.call(this as unknown as ExtensionHostInternal);
  }
  private ensureHostServer(): Promise<void> {
    return ensureHostServerImpl.call(this as unknown as ExtensionHostInternal);
  }
  private authenticateHostRequest(req: IncomingMessage): { extId: string; channelAdapter: boolean } | undefined {
    return authenticateHostRequestImpl.call(this as unknown as ExtensionHostInternal, req);
  }
  private assertConversationAccess(
    extId: string,
    conversationId: string,
  ): Promise<{ ok: true; botId: string } | { ok: false; status: number; error: string }> {
    return assertConversationAccessImpl.call(this as unknown as ExtensionHostInternal, extId, conversationId);
  }
  /**
   * 状态作用域校验：`ext_state` 的行属于「哪个扩展 + 哪个作用域」，所以读也一样要过这一关。
   * `GET /api/ext/:extId/state`（面板/前端读状态）与 `/host/state` 共用这一份判据（#446 m5）。
   */
  assertStateScopeAccess(
    extId: string,
    scopeType: 'global' | 'bot' | 'conversation',
    scopeId: string,
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    return assertStateScopeAccessImpl.call(this as unknown as ExtensionHostInternal, extId, scopeType, scopeId);
  }
  private handleHostRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    return handleHostRequestImpl.call(this as unknown as ExtensionHostInternal, req, res);
  }
  private ensureProcess(extId: string): Promise<RunningProcess> {
    return ensureProcessImpl.call(this as unknown as ExtensionHostInternal, extId);
  }
  private spawnProcess(extId: string): Promise<RunningProcess> {
    return spawnProcessImpl.call(this as unknown as ExtensionHostInternal, extId);
  }
  private startExtensionProcess(
    record: LoadedExtensionRecord,
    extId: string,
    realDir: string,
    realEntry: string,
    isCancelled: (proc?: RunningProcess) => boolean,
  ): Promise<RunningProcess> {
return startExtensionProcessImpl.call(
      this as unknown as ExtensionHostInternal,
      record,
      extId,
      realDir,
      realEntry,
      isCancelled,
    );
  }
  private handleUnexpectedExit(record: LoadedExtensionRecord, detail: string): void {
    return handleUnexpectedExitImpl.call(this as unknown as ExtensionHostInternal, record, detail);
  }
  private stopProcess(extId: string): Promise<void> {
    return stopProcessImpl.call(this as unknown as ExtensionHostInternal, extId);
  }
  private stopProcessesInParallel(procs: RunningProcess[], deadlineMs: number): Promise<void> {
    return stopProcessesInParallelImpl.call(this as unknown as ExtensionHostInternal, procs, deadlineMs);
  }
  private reapIdleProcesses(): Promise<void> {
    return reapIdleProcessesImpl.call(this as unknown as ExtensionHostInternal);
  }

  private resolveConfig(manifest: ExtensionManifest | undefined, stored: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const field of manifest?.configSchema ?? []) {
      if (field.default !== undefined) out[field.key] = field.default;
    }
    return { ...out, ...stored };
  }
  private resolveBotIdFallback(conversationId: string): Promise<string | undefined> {
    return resolveBotIdFallbackImpl.call(this as unknown as ExtensionHostInternal, conversationId);
  }
}
