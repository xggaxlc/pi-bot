import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  GenerationTask,
  defineExtension,
  defineTool,
  hook,
  type Extension,
  type Harness,
  type Registry,
  type ToolExecutionResult,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { PATHS } from '../config.js';
import type {
  ExtCardView,
  ExtensionActionPayload,
  ExtensionCardActionResult,
  ExtensionManifest,
  ExtensionScope,
  ExtensionStatus,
  ExtensionToolRisk,
  ExtensionView,
  UiBlock,
} from '../contracts/extensions.js';
import { EXT_REMINDER_MAX_TOTAL, ExtensionsDb, ExtensionStateQuotaError } from '../db/extensions.js';
import {
  EXTENSION_ID_RE,
  MAX_IFRAME_HTML_BYTES,
  MAX_RESIDENT_PARAMETERS_BYTES,
  extensionRuntimeName,
  extensionToolName,
  extractSecretFieldNames,
  isExtensionEnabledForBot,
  normalizeExtensionScope,
  parseExtensionToolName,
  validateExtensionManifest,
  validateUiBlockLimits,
} from '../domain/extensions-manifest.js';
import type { SecretMeta } from '../contracts/secrets.js';
import { SecretValidationError, assertSafeBotId, listBotSecrets, setBotSecretWithUndo, validateSecretName } from '../domain/secrets.js';
import type { BotConfig, ThreadKind } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { EventBus } from './events.js';
import {
  MAX_CONFIG_JSON_BYTES,
  MAX_REPLY_TEXT_LEN,
  MAX_TOOL_ERROR_LEN,
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TOOL_RESPONSE_BYTES,
  readJsonBody,
  readLimitedResponseText,
  sendJson,
  timingSafeEquals,
} from './extension-host-http-io.js';
import {
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_DAEMON_BACKOFF_MS,
  DEFAULT_IDLE_CHECK_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  ExtensionProcessManager,
  type ExtensionProcessRecord,
} from './extension-host-process.js';
import {
  appendReminderToMessage,
  extractBlocksFromPanelState,
  isValidCardStatus,
  neutralizeIdentityPrefixes,
  neutralizeProtocolTags,
  sanitizeConfigObject,
  sanitizeLlmBlocks,
  sanitizeReminderText,
  sanitizeXmlAttr,
  truncateLlmBlocksToBytes,
  wrapExternal,
  wrapLlmBlocks,
  type LlmBlock,
} from './extension-host-sanitize.js';
import { SecretRefStore } from './extension-host-secrets.js';
import { conversationIdOf } from './ids.js';

export { EXT_NONCE_ENV } from './extension-host-process.js';
export { SecretRefStore } from './extension-host-secrets.js';

const log = createLogger('extensions');
const ctx = BACKGROUND_CONTEXT;

export const USER_EXTENSIONS_REMINDER_EXTENSION = 'user-extensions-reminders';

/** `GET /host/secrets/list` 一次最多返回多少条（#453）：一个 Bot 的凭据不该整份进扩展的上下文。 */
const MAX_HOST_SECRET_LIST = 200;

interface LoadedExtensionRecord extends ExtensionProcessRecord {
  builtin: boolean;
  runtimeExt?: Extension;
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
  registry: Registry;
  harness: () => Harness | undefined;
  botIdOf: (conversationId: string) => string | undefined;
  botExists?: (botId: string) => boolean;
  whoIs: (conversationId: string) => Promise<{ bot: BotConfig }>;
  conversationContextOf?: (conversationId: string) => Promise<ExtensionConversationContext>;
}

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
  private readonly callTimeoutMs: number;
  private readonly idleCheckIntervalMs: number;
  private readonly safeMode: boolean;
  private readonly onGlobalChange?: () => void;
  private readonly saveBotSecret: typeof setBotSecretWithUndo;
  private readonly listBotSecrets: (botId: string) => SecretMeta[];
  private readonly processManager: ExtensionProcessManager<LoadedExtensionRecord>;

  private bindings?: ExtensionHostRuntimeBindings;
  private hostServer?: http.Server;
  private hostServerPromise?: Promise<void>;
  private hostPort = 0;
  private started = false;

  private readonly records = new Map<string, LoadedExtensionRecord>();
  private readonly inFlightCardActions = new Set<string>();
  /** 已经就「常驻工具参数总量」告警过的 Bot（每个进程只喊一次，别每轮刷日志）。 */
  private readonly warnedResidentParameters = new Set<string>();
  private readonly reminderExtension: Extension;

  constructor(options: ExtensionHostOptions) {
    this.extensionsDir = options.extensionsDir ?? PATHS.extensions;
    this.builtinExtensionsDir = options.builtinExtensionsDir;
    this.db = new ExtensionsDb(options.dbFile ?? PATHS.extensionsDb);
    this.events = options.events;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.idleCheckIntervalMs = options.idleCheckIntervalMs ?? DEFAULT_IDLE_CHECK_MS;
    this.safeMode = options.safeMode ?? process.env.PI_BOT_SAFE_MODE === '1';
    this.onGlobalChange = options.onGlobalChange;
    this.saveBotSecret = options.saveBotSecret ?? setBotSecretWithUndo;
    this.listBotSecrets = options.listBotSecrets ?? listBotSecrets;
    this.processManager = new ExtensionProcessManager<LoadedExtensionRecord>({
      records: this.records,
      isEnabled: (extId) => Boolean(this.db.getRegistry(extId)?.enabled),
      getRegistryConfig: (extId) => this.db.getRegistry(extId)?.config ?? {},
      resolveConfig: (manifest, stored) => this.resolveConfig(manifest, stored),
      ensureHostServer: () => this.ensureHostServer(),
      getHostPort: () => this.hostPort,
      events: this.events,
      startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      daemonBackoffMs: options.daemonBackoffMs ?? DEFAULT_DAEMON_BACKOFF_MS,
    });
    this.reminderExtension = this.buildReminderExtension();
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
    this.processManager.stopping = false;
    this.started = true;

    // Always install the reminder hook extension in Registry so threads can reference it cleanly.
    bindings.registry.install(this.reminderExtension);

    if (this.safeMode) {
      log.warn('PI_BOT_SAFE_MODE=1 enabled: skipping all user feature extensions');
      return;
    }

    await this.reload();

    this.processManager.startIdleReaper(this.idleCheckIntervalMs);
  }

  /** Re-scan built-in (if configured) and `${extensionsDir}` directories, synchronizing Registry + daemon lifecycles. */
  async reload(): Promise<void> {
    if (this.safeMode) return;
    const discoveredIds = new Set<string>();
    const scanRoot = async (rootDir: string, builtin: boolean): Promise<void> => {
      if (!fs.existsSync(rootDir)) return;
      const entries = fs.readdirSync(rootDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const extDir = path.join(rootDir, entry.name);
        const manifestFile = path.join(extDir, 'manifest.json');
        if (!fs.existsSync(manifestFile)) continue;
        // Built-in extensions own their id. Scanning `<data>/extensions` after the built-in directory would
        // otherwise let a same-named user extension silently replace the built-in record (records.set).
        if (!builtin && this.records.get(entry.name)?.builtin) {
          log.error(`用户扩展目录中的 '${entry.name}' 与内置扩展同名，已忽略（内置扩展优先）：${extDir}`);
          continue;
        }
        const loadedKey = await this.loadFromDir(extDir, entry.name, builtin);
        if (loadedKey) discoveredIds.add(loadedKey);
      }
    };

    if (this.builtinExtensionsDir) {
      await scanRoot(this.builtinExtensionsDir, true);
    }
    await scanRoot(this.extensionsDir, false);

    // Remove records whose directories disappeared on disk
    for (const extId of Array.from(this.records.keys())) {
      if (!discoveredIds.has(extId)) {
        await this.unloadExtension(extId);
      }
    }
  }

  private async loadFromDir(extDir: string, dirName: string, builtin: boolean): Promise<string> {
    const prevByDir = this.records.get(dirName);
    if (prevByDir?.retryTimer) {
      clearTimeout(prevByDir.retryTimer);
      prevByDir.retryTimer = undefined;
    }

    if (!EXTENSION_ID_RE.test(dirName)) {
      await this.processManager.stopProcess(dirName);
      this.uninstallFromRegistry(dirName);
      this.records.set(dirName, {
        id: dirName,
        dir: extDir,
        builtin,
        status: 'error',
        error: `扩展目录名 '${dirName}' 不符合 id 规范`,
        logs: prevByDir?.logs ?? [],
        crashCount: 0,
        lastCrashAt: 0,
      });
      return dirName;
    }

    const manifestFile = path.join(extDir, 'manifest.json');
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.processManager.stopProcess(dirName);
      this.uninstallFromRegistry(dirName);
      this.records.set(dirName, {
        id: dirName,
        dir: extDir,
        builtin,
        status: 'error',
        error: `manifest.json parse error: ${msg}`,
        logs: prevByDir?.logs ?? [],
        crashCount: 0,
        lastCrashAt: 0,
      });
      return dirName;
    }

    const validated = validateExtensionManifest(parsedRaw);
    if (!validated.ok) {
      await this.processManager.stopProcess(dirName);
      this.uninstallFromRegistry(dirName);
      this.records.set(dirName, {
        id: dirName,
        dir: extDir,
        builtin,
        status: 'error',
        error: validated.errors.join('; '),
        logs: prevByDir?.logs ?? [],
        crashCount: 0,
        lastCrashAt: 0,
      });
      return dirName;
    }

    const manifest = validated.manifest;
    if (manifest.id !== dirName) {
      await this.processManager.stopProcess(dirName);
      this.uninstallFromRegistry(dirName);
      this.records.set(dirName, {
        id: dirName,
        dir: extDir,
        builtin,
        status: 'error',
        error: `manifest.id ('${manifest.id}') 必须与目录名 ('${dirName}') 一致`,
        logs: prevByDir?.logs ?? [],
        crashCount: 0,
        lastCrashAt: 0,
      });
      return dirName;
    }

    const extId = manifest.id;
    const existingReg = this.db.getRegistry(extId) ?? this.db.upsertRegistry({ extId, enabled: true });

    const prev = this.records.get(extId);
    if (prev?.retryTimer) {
      clearTimeout(prev.retryTimer);
      prev.retryTimer = undefined;
    }
    // Always stop running subprocess on reload so updated entry code / config takes effect cleanly.
    if (this.processManager.processes.has(extId) || this.processManager.startingPromises.has(extId)) {
      await this.processManager.stopProcess(extId);
    }

    const record: LoadedExtensionRecord = {
      id: extId,
      dir: extDir,
      builtin,
      manifest,
      status: existingReg.enabled ? 'idle' : 'disabled',
      runtimeExt: prev?.runtimeExt,
      logs: prev?.logs ?? [],
      crashCount: 0,
      lastCrashAt: 0,
    };
    this.records.set(extId, record);

    if (existingReg.enabled) {
      this.syncRegistryForExtension(record);
      if (manifest.runtime === 'node' && manifest.daemon && this.started && !this.processManager.stopping) {
        // Non-blocking async daemon boot
        void this.processManager.ensureProcess(extId).catch((error) => {
          log.warn(`daemon extension ${extId} initial start failed`, error);
        });
      }
    } else {
      this.uninstallFromRegistry(extId);
    }
    return extId;
  }

  private async unloadExtension(extId: string): Promise<void> {
    const record = this.records.get(extId);
    if (record?.retryTimer) {
      clearTimeout(record.retryTimer);
      record.retryTimer = undefined;
    }
    this.uninstallFromRegistry(extId);
    await this.processManager.stopProcess(extId);
    this.records.delete(extId);
  }

  /**
   * Parallel graceful shutdown of all running extension subprocesses within one shared deadline (`<= 4s`),
   * followed by closing the internal Host HTTP server and `extensions.db`.
   */
  async stop(): Promise<void> {
    this.processManager.stopping = true;
    this.processManager.stopIdleReaper();
    for (const record of this.records.values()) {
      if (record.retryTimer) {
        clearTimeout(record.retryTimer);
        record.retryTimer = undefined;
      }
    }

    await this.processManager.shutdownAll();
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

  // ── Queries & Management ─────────────────────────────────────────────────

  listExtensions(): ExtensionView[] {
    const out: ExtensionView[] = [];
    for (const record of this.records.values()) {
      const reg = this.db.getRegistry(record.id);
      const manifest = record.manifest;
      const enabled = reg?.enabled ?? false;
      const scope = reg?.scope ?? { scope: 'global' };
      const config = this.resolveConfig(manifest, reg?.config ?? {});
      const status: ExtensionStatus = !manifest
        ? 'error'
        : !enabled
          ? 'disabled'
          : record.status;

      out.push({
        id: record.id,
        name: manifest?.name ?? record.id,
        version: manifest?.version ?? '0.0.0',
        description: manifest?.description ?? '',
        runtime: manifest?.runtime ?? 'none',
        ...(manifest?.daemon ? { daemon: true } : {}),
        ...(record.builtin ? { builtin: true } : {}),
        enabled,
        scope,
        config,
        status,
        ...(record.error ? { error: record.error } : {}),
        tools: (manifest?.tools ?? []).map((t) => ({
          name: t.name,
          fullName: extensionToolName(record.id, t.name),
          description: t.description,
          risk: t.risk === 'read' ? 'read' : 'write',
          ...(t.deferred !== undefined ? { deferred: t.deferred } : {}),
        })),
        ...(manifest?.ui ? { ui: manifest.ui } : {}),
        ...(manifest?.configSchema ? { configSchema: manifest.configSchema } : {}),
        ...(manifest?.commands ? { commands: manifest.commands } : {}),
        installedAt: reg?.installedAt ?? 0,
        updatedAt: reg?.updatedAt ?? 0,
      });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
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
      await this.processManager.ensureProcess(extId);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Update enabled/scope/config state for an extension and hot-sync `Registry` & subprocesses.
   */
  async updateExtensionState(
    extId: string,
    patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown> },
  ): Promise<ExtensionView | undefined> {
    const record = this.records.get(extId);
    if (!record || !record.manifest) return undefined;

    const current = this.db.getRegistry(extId) ?? this.db.upsertRegistry({ extId, enabled: true });
    const nextEnabled = patch.enabled ?? current.enabled;
    const nextScope = patch.scope ? normalizeExtensionScope(patch.scope) : current.scope;
    const nextConfig = patch.config
      ? { ...sanitizeConfigObject(current.config), ...sanitizeConfigObject(patch.config) }
      : current.config;
    if (patch.config && Buffer.byteLength(JSON.stringify(nextConfig), 'utf8') > MAX_CONFIG_JSON_BYTES) {
      throw new Error(`扩展配置体积超过上限（${MAX_CONFIG_JSON_BYTES} 字节）`);
    }

    this.db.upsertRegistry({
      extId,
      enabled: nextEnabled,
      scope: nextScope,
      config: nextConfig,
    });

    if (nextEnabled) {
      record.crashCount = 0;
      record.error = undefined;
      if (record.status === 'disabled' || record.status === 'tripped') {
        record.status = 'idle';
      }
      this.syncRegistryForExtension(record);
      if (record.manifest.runtime === 'node' && record.manifest.daemon && this.started && !this.processManager.stopping) {
        void this.processManager.ensureProcess(extId).catch((error) => {
          log.warn(`daemon extension ${extId} start failed`, error);
        });
      }
    } else {
      record.status = 'disabled';
      if (record.retryTimer) {
        clearTimeout(record.retryTimer);
        record.retryTimer = undefined;
      }
      this.uninstallFromRegistry(extId);
      await this.processManager.stopProcess(extId);
    }

    this.onGlobalChange?.();
    return this.getExtension(extId);
  }

  /**
   * Soft-delete a user extension by moving its directory into `<data>/trash/extensions/<YYYY-MM-DD>/<extId>/`.
   * Built-in repository extensions cannot be deleted (disable via `updateExtensionState` instead).
   */
  async uninstallExtension(extId: string, trashRoot = PATHS.extensionsTrash): Promise<boolean> {
    if (path.basename(extId) !== extId || !EXTENSION_ID_RE.test(extId)) return false;
    const record = this.records.get(extId);
    if (!record || record.builtin) return false;
    const dir = record.dir;
    await this.unloadExtension(extId);
    const closedCards = this.db.closeActiveCardsForExtension(extId, 'extension_uninstalled');
    for (const card of closedCards) {
      this.events.publish({ type: 'ext_card', data: { card } });
    }
    this.db.deleteExtensionData(extId);

    if (fs.existsSync(dir)) {
      const dateDir = new Date().toISOString().slice(0, 10);
      const destParent = path.resolve(trashRoot, dateDir);
      fs.mkdirSync(destParent, { recursive: true });
      let dest = path.resolve(destParent, extId);
      if (fs.existsSync(dest)) {
        dest = path.resolve(destParent, `${extId}-${Date.now()}`);
      }
      const rel = path.relative(destParent, dest);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Unsafe trash destination for extension '${extId}'`);
      }
      fs.renameSync(dir, dest);
    }

    // If a built-in extension with the same id exists, reload so it cleanly resumes active ownership.
    if (this.builtinExtensionsDir && fs.existsSync(path.join(this.builtinExtensionsDir, extId, 'manifest.json'))) {
      await this.reload();
    }

    this.onGlobalChange?.();
    return true;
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
      const safeName = neutralizeProtocolTags(record.manifest.name);
      const safeDesc = neutralizeProtocolTags(record.manifest.description);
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

  // ── Tool & Action Execution ──────────────────────────────────────────────

  private async resolveConversationContext(conversationId: string): Promise<ExtensionConversationContext> {
    if (!this.bindings?.conversationContextOf) return {};
    try {
      return (await this.bindings.conversationContextOf(conversationId)) ?? {};
    } catch {
      return {};
    }
  }

  async invokeTool(
    extId: string,
    toolName: string,
    args: Record<string, unknown>,
    context: { botId: string; conversationId: string },
  ): Promise<ToolExecutionResult> {
    const record = this.records.get(extId);
    if (!record?.manifest) {
      return { output: [{ type: 'text', text: `Extension '${extId}' is not loaded.` }], isError: true };
    }
    const reg = this.db.getRegistry(extId);
    if (!reg || !isExtensionEnabledForBot(reg.enabled, reg.scope, context.botId)) {
      return { output: [{ type: 'text', text: `Extension '${extId}' is not enabled for this bot.` }], isError: true };
    }

    try {
      const proc = await this.processManager.ensureProcess(extId);
      proc.inFlight += 1;
      proc.lastUsedAt = Date.now();
      try {
        const config = this.resolveConfig(record.manifest, reg.config);
        const convMeta = await this.resolveConversationContext(context.conversationId);
        const res = await fetch(`http://127.0.0.1:${proc.port}/tool/${encodeURIComponent(toolName)}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${proc.extToken}`,
          },
          body: JSON.stringify({
            args,
            context: { ...convMeta, botId: context.botId, conversationId: context.conversationId, config },
          }),
          signal: AbortSignal.timeout(this.callTimeoutMs),
        });

        const read = await readLimitedResponseText(res, MAX_TOOL_RESPONSE_BYTES);
        if (!read.ok) {
          const oversizeErr = wrapExternal(`${read.error}（${extId}/${toolName}）`, {
            source: 'extension',
            attrs: { ext: extId, tool: toolName, error: 'true' },
          });
          return { output: [{ type: 'text', text: oversizeErr }], isError: true };
        }
        let body: {
          text?: unknown;
          blocks?: unknown;
          isError?: unknown;
          error?: unknown;
          terminate?: unknown;
          control?: { terminate?: unknown };
          details?: Record<string, unknown>;
        } = {};
        try {
          const parsed: unknown = JSON.parse(read.text);
          if (parsed && typeof parsed === 'object') body = parsed as typeof body;
        } catch {
          /* non-JSON plugin body: fall through to the generic fallback text below */
        }

        if (!res.ok) {
          const rawErr =
            typeof body.error === 'string' && body.error.trim()
              ? body.error.slice(0, MAX_TOOL_ERROR_LEN)
              : `Extension tool returned HTTP ${res.status}`;
          const wrappedErr = wrapExternal(rawErr, {
            source: 'extension',
            attrs: { ext: extId, tool: toolName, error: 'true' },
          });
          return { output: [{ type: 'text', text: wrappedErr }], isError: true };
        }

        const sanitizedBlocks = sanitizeLlmBlocks(body.blocks);
        const rawBlocks: LlmBlock[] =
          sanitizedBlocks.length > 0
            ? sanitizedBlocks
            : [{ type: 'text', text: typeof body.text === 'string' ? body.text : JSON.stringify(body) }];
        const wrapped = wrapLlmBlocks(truncateLlmBlocksToBytes(rawBlocks, MAX_TOOL_OUTPUT_BYTES), {
          source: 'extension',
          attrs: { ext: extId, tool: toolName },
        });
        const isError = body.isError === true;
        const requestedTerminate =
          !isError &&
          (body.terminate === true ||
            (body.control !== null &&
              typeof body.control === 'object' &&
              (body.control as { terminate?: unknown }).terminate === true));
        // Only DM threads may terminate the turn at a tool boundary; non-DM task/subagent/routine sessions
        // would prematurely fail or close out with an empty assistant answer if terminated mid-run.
        const canTerminate = !this.bindings?.conversationContextOf || convMeta.threadKind === 'dm';
        const shouldTerminate = requestedTerminate && canTerminate;

        return {
          output: wrapped,
          isError,
          details: { extId, tool: toolName, ...(body.details && typeof body.details === 'object' ? body.details : {}) },
          ...(shouldTerminate ? { control: { terminate: true } } : {}),
        };
      } finally {
        proc.inFlight = Math.max(0, proc.inFlight - 1);
        proc.lastUsedAt = Date.now();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`extension tool ${extId}/${toolName} failed: ${message}`);
      return {
        output: [{ type: 'text', text: `Extension tool error (${extId}/${toolName}): ${message}` }],
        isError: true,
      };
    }
  }

  /**
   * Executes a user interaction on an `app.ext-card`.
   * Intercepts all `type: 'secret'` form fields in the main process using the server-stored card schema
   * so plaintext secrets NEVER cross HTTP to the plugin subprocess.
   */
  async invokeCardAction(
    extId: string,
    cardId: string,
    payload: ExtensionActionPayload,
  ): Promise<ExtensionCardActionResult & { statusCode?: number }> {
    const card = this.db.getCard(cardId);
    if (!card || card.extId !== extId) {
      return { ok: false, statusCode: 404, error: '卡片不存在' };
    }
    if (card.status !== 'active') {
      return { ok: false, statusCode: 409, error: '该卡片已结束交互', card };
    }
    const record = this.records.get(extId);
    const reg = this.db.getRegistry(extId);
    if (!record?.manifest || !reg?.enabled) {
      return { ok: false, statusCode: 403, error: '扩展未启用' };
    }

    const botId = this.bindings?.botIdOf(card.conversationId) ?? (await this.resolveBotIdFallback(card.conversationId));
    if (!botId) {
      return { ok: false, statusCode: 404, error: '无法解析对话所属智能体' };
    }
    if (!isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) {
      return { ok: false, statusCode: 403, error: '该智能体未启用此扩展' };
    }

    if (this.inFlightCardActions.has(cardId)) {
      return { ok: false, statusCode: 409, error: '操作正在处理中，请稍候', card };
    }
    this.inFlightCardActions.add(cardId);
    const createdRefs: string[] = [];

    try {
      // Intercept `type: 'secret'` fields using server-stored `card.blocks` (never trust client-reported field types)
      const secretFields = extractSecretFieldNames(card.blocks);
      const sanitizedValues = payload.values ? { ...payload.values } : undefined;
      if (sanitizedValues && secretFields.size > 0) {
        for (const fieldName of secretFields) {
          const rawVal = sanitizedValues[fieldName];
          if (typeof rawVal === 'string' && rawVal.length > 0) {
            const secretRef = this.secretRefs.create({
              value: rawVal,
              botId,
              extId,
              cardId,
            });
            createdRefs.push(secretRef);
            sanitizedValues[fieldName] = { secretRef };
          } else {
            delete sanitizedValues[fieldName];
          }
        }
      }

      const proc = await this.processManager.ensureProcess(extId);
      proc.inFlight += 1;
      proc.lastUsedAt = Date.now();
      try {
        const config = this.resolveConfig(record.manifest, reg.config);
        const convMeta = await this.resolveConversationContext(card.conversationId);
        const res = await fetch(`http://127.0.0.1:${proc.port}/action`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${proc.extToken}`,
          },
          body: JSON.stringify({
            kind: 'card',
            cardId,
            actionId: payload.actionId,
            values: sanitizedValues,
            selectedIds: payload.selectedIds,
            customText: payload.customText,
            context: { ...convMeta, botId, conversationId: card.conversationId, config },
          }),
          signal: AbortSignal.timeout(this.callTimeoutMs),
        });

        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          card?: {
            status?: unknown;
            title?: unknown;
            blocks?: unknown;
            closedReason?: unknown;
            resolvedText?: unknown;
          };
        };

        if (!res.ok || body.ok === false) {
          return { ok: false, statusCode: 400, error: body.error || `扩展处理失败（HTTP ${res.status}）` };
        }

        if (body.card && typeof body.card === 'object') {
          if (body.card.status !== undefined && !isValidCardStatus(body.card.status)) {
            return { ok: false, statusCode: 400, error: '扩展返回了无效的卡片状态' };
          }
          if (body.card.blocks !== undefined && !Array.isArray(body.card.blocks)) {
            return { ok: false, statusCode: 400, error: '扩展返回了无效的卡片块结构' };
          }
          if (Array.isArray(body.card.blocks)) {
            const iframeErr = validateUiBlockLimits(body.card.blocks);
            if (iframeErr) {
              return { ok: false, statusCode: 400, error: iframeErr };
            }
          }
          const updated = this.db.updateCard(cardId, {
            status: body.card.status,
            title: typeof body.card.title === 'string' ? body.card.title : undefined,
            blocks: Array.isArray(body.card.blocks) ? (body.card.blocks as UiBlock[]) : undefined,
            closedReason: typeof body.card.closedReason === 'string' ? body.card.closedReason : undefined,
            resolvedText: typeof body.card.resolvedText === 'string' ? body.card.resolvedText : undefined,
          });
          if (updated) {
            this.events.publish({ type: 'ext_card', data: { card: updated } });
            return { ok: true, card: updated };
          }
        }

        return { ok: true, card: this.db.getCard(cardId) ?? card };
      } finally {
        proc.inFlight = Math.max(0, proc.inFlight - 1);
        proc.lastUsedAt = Date.now();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`extension card action ${extId}/${cardId} failed: ${message}`);
      return { ok: false, statusCode: 500, error: message };
    } finally {
      this.inFlightCardActions.delete(cardId);
      for (const ref of createdRefs) {
        this.secretRefs.revoke(ref);
      }
    }
  }

  /** Executes a user interaction from an extension's right-panel inspector UI. */
  async invokePanelAction(
    extId: string,
    conversationId: string,
    payload: ExtensionActionPayload,
  ): Promise<{ ok: boolean; error?: string; result?: unknown; statusCode?: number }> {
    const record = this.records.get(extId);
    const reg = this.db.getRegistry(extId);
    if (!record?.manifest || !reg?.enabled) {
      return { ok: false, statusCode: 403, error: '扩展未启用' };
    }
    const panelSpec = record.manifest.ui?.inspectorPanel;
    if (!panelSpec) {
      return { ok: false, statusCode: 404, error: '该扩展未声明检查器面板' };
    }
    if (record.manifest.runtime !== 'node') {
      return { ok: false, statusCode: 400, error: '该扩展不支持面板后端动作' };
    }
    const botId = this.bindings?.botIdOf(conversationId) ?? (await this.resolveBotIdFallback(conversationId));
    if (!botId) return { ok: false, statusCode: 404, error: '无法解析对话所属智能体' };
    if (!isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) {
      return { ok: false, statusCode: 403, error: '该智能体未启用此扩展' };
    }

    // Never allow plaintext `type: 'secret'` fields to bypass `SecretRefStore` via inspector panels.
    const scopeType = panelSpec.scope ?? 'conversation';
    const scopeId = scopeType === 'global' ? 'global' : scopeType === 'bot' ? botId : conversationId;
    const stateKey = panelSpec.stateKey ?? 'panel';
    const panelState = this.db.getState(extId, scopeType, scopeId, stateKey);
    const panelBlocks = extractBlocksFromPanelState(panelState?.value);
    if (extractSecretFieldNames(panelBlocks).size > 0) {
      return { ok: false, statusCode: 400, error: '面板表单不支持凭据字段，请改用对话交互卡' };
    }

    try {
      const proc = await this.processManager.ensureProcess(extId);
      proc.inFlight += 1;
      proc.lastUsedAt = Date.now();
      try {
        const config = this.resolveConfig(record.manifest, reg.config);
        const convMeta = await this.resolveConversationContext(conversationId);
        const res = await fetch(`http://127.0.0.1:${proc.port}/action`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${proc.extToken}`,
          },
          body: JSON.stringify({
            kind: 'panel',
            actionId: payload.actionId,
            values: payload.values,
            selectedIds: payload.selectedIds,
            customText: payload.customText,
            context: { ...convMeta, botId, conversationId, config },
          }),
          signal: AbortSignal.timeout(this.callTimeoutMs),
        });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: unknown };
        if (!res.ok || body.ok === false) {
          return { ok: false, statusCode: 400, error: body.error || `扩展处理失败（HTTP ${res.status}）` };
        }
        return { ok: true, result: body.result };
      } finally {
        proc.inFlight = Math.max(0, proc.inFlight - 1);
        proc.lastUsedAt = Date.now();
      }
    } catch (error) {
      return { ok: false, statusCode: 500, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Executes a manifest-declared `commands[].actionId` triggered from CommandPalette or `/` slash menu. */
  async invokeCommandAction(
    extId: string,
    conversationId: string,
    commandName: string,
    args?: string,
  ): Promise<{ ok: boolean; error?: string; result?: unknown; statusCode?: number }> {
    const record = this.records.get(extId);
    const reg = this.db.getRegistry(extId);
    if (!record?.manifest || !reg?.enabled) {
      return { ok: false, statusCode: 403, error: '扩展未启用' };
    }
    const cmd = record.manifest.commands?.find((item) => item.name === commandName);
    if (!cmd) {
      return { ok: false, statusCode: 404, error: `扩展未声明命令：${commandName}` };
    }
    if (!cmd.actionId || record.manifest.runtime !== 'node') {
      return { ok: false, statusCode: 400, error: `命令 '${commandName}' 未配置可执行的后端动作` };
    }
    const botId = this.bindings?.botIdOf(conversationId) ?? (await this.resolveBotIdFallback(conversationId));
    if (!botId) return { ok: false, statusCode: 404, error: '无法解析对话所属智能体' };
    if (!isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) {
      return { ok: false, statusCode: 403, error: '该智能体未启用此扩展' };
    }

    try {
      const proc = await this.processManager.ensureProcess(extId);
      proc.inFlight += 1;
      proc.lastUsedAt = Date.now();
      try {
        const config = this.resolveConfig(record.manifest, reg.config);
        const convMeta = await this.resolveConversationContext(conversationId);
        const trimmedArgs = typeof args === 'string' && args.trim().length > 0 ? args.trim() : undefined;
        const res = await fetch(`http://127.0.0.1:${proc.port}/action`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${proc.extToken}`,
          },
          body: JSON.stringify({
            kind: 'command',
            commandName: cmd.name,
            actionId: cmd.actionId,
            ...(trimmedArgs ? { customText: trimmedArgs } : {}),
            context: { ...convMeta, botId, conversationId, config },
          }),
          signal: AbortSignal.timeout(this.callTimeoutMs),
        });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: unknown };
        if (!res.ok || body.ok === false) {
          return { ok: false, statusCode: 400, error: body.error || `扩展命令执行失败（HTTP ${res.status}）` };
        }
        return { ok: true, result: body.result };
      } finally {
        proc.inFlight = Math.max(0, proc.inFlight - 1);
        proc.lastUsedAt = Date.now();
      }
    } catch (error) {
      return { ok: false, statusCode: 500, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Reads a manifest-declared `ui.inspectorPanel.htmlFile` from disk with strict path containment
   * and size capping (<= 128 KiB) for sandboxed `srcdoc` iframe rendering.
   */
  readInspectorPanelHtml(
    extId: string,
  ): { ok: true; html: string; height?: number } | { ok: false; statusCode: number; error: string } {
    const record = this.records.get(extId);
    const reg = this.db.getRegistry(extId);
    if (!record?.manifest) {
      return { ok: false, statusCode: 404, error: `扩展不存在: ${extId}` };
    }
    if (!reg?.enabled || reg.scope.scope === 'off') {
      return { ok: false, statusCode: 403, error: '扩展未启用' };
    }
    const panel = record.manifest.ui?.inspectorPanel;
    if (!panel?.htmlFile) {
      return { ok: false, statusCode: 404, error: '该扩展未配置自定义 HTML 面板' };
    }
    try {
      const realRoot = fs.realpathSync(record.dir);
      const candidate = path.resolve(realRoot, panel.htmlFile);
      if (!fs.existsSync(candidate)) {
        return { ok: false, statusCode: 404, error: `自定义面板 HTML 文件不存在：${panel.htmlFile}` };
      }
      const realHtml = fs.realpathSync(candidate);
      const rel = path.relative(realRoot, realHtml);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return { ok: false, statusCode: 403, error: '自定义面板 HTML 路径越界' };
      }
      const st = fs.statSync(realHtml);
      if (!st.isFile()) {
        return { ok: false, statusCode: 400, error: '自定义面板 HTML 路径不是文件' };
      }
      if (st.size > MAX_IFRAME_HTML_BYTES) {
        return { ok: false, statusCode: 400, error: '自定义面板 HTML 文件超过 128 KiB 上限' };
      }
      return {
        ok: true,
        html: fs.readFileSync(realHtml, 'utf8'),
        ...(panel.height !== undefined ? { height: panel.height } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        statusCode: 500,
        error: error instanceof Error ? error.message : '读取自定义面板 HTML 失败',
      };
    }
  }

  // ── Internal Registry & Reminder Extension ───────────────────────────────

  private syncRegistryForExtension(record: LoadedExtensionRecord): void {
    const manifest = record.manifest;
    if (!manifest || manifest.runtime !== 'node' || !manifest.tools || manifest.tools.length === 0) {
      this.uninstallFromRegistry(record.id);
      record.runtimeExt = undefined;
      return;
    }

    const tools: ToolRegistration[] = manifest.tools.map((tool) => {
      const fullName = extensionToolName(manifest.id, tool.name);
      return defineTool({
        name: fullName,
        description: tool.description,
        parameters: tool.parameters,
        ...(tool.deferred !== false ? { deferred: true as const } : {}),
        execute: async (rawArgs, api): Promise<ToolExecutionResult> => {
          const conversationId = String(api.conversationId);
          const botId =
            this.bindings?.botIdOf(conversationId) ?? (await this.resolveBotIdFallback(conversationId)) ?? '';
          const args = rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {};
          return await this.invokeTool(manifest.id, tool.name, args, { botId, conversationId });
        },
      }) as ToolRegistration;
    });

    const ext = defineExtension({
      name: extensionRuntimeName(manifest.id),
      tools,
    });
    if (record.runtimeExt) {
      this.uninstallFromRegistry(record.id, record.runtimeExt);
    }
    record.runtimeExt = ext;
    this.bindings?.registry.install(ext);
  }

  private uninstallFromRegistry(extId: string, ext?: Extension): void {
    const target = ext ?? this.records.get(extId)?.runtimeExt;
    if (!target) return;
    try {
      this.bindings?.registry.uninstall(target);
    } catch {
      // Ignore if not installed
    }
    const rec = this.records.get(extId);
    if (rec && rec.runtimeExt === target) {
      rec.runtimeExt = undefined;
    }
  }

  private buildReminderExtension(): Extension {
    const reminderHook = hook(GenerationTask, {
      beforeRequest: ({ messages }, api) => {
        if (this.safeMode) return undefined;
        const conversationId = String(api.conversationId);
        // Hot path: pure in-memory lookup (zero SQLite IO)
        const cached = this.db.getCachedReminders(conversationId);
        if (!cached || cached.size === 0) return undefined;

        const botId = this.bindings?.botIdOf(conversationId);
        if (!botId) return undefined;

        const parts: string[] = [];
        let totalLen = 0;
        for (const [extId, rawText] of cached) {
          const reg = this.db.getRegistry(extId);
          if (!reg || !isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) continue;
          const clean = sanitizeReminderText(rawText).trim();
          if (!clean) continue;
          const block = `<extension-reminder ext="${sanitizeXmlAttr(extId)}">\n${clean}\n</extension-reminder>`;
          if (totalLen + block.length > EXT_REMINDER_MAX_TOTAL) break;
          parts.push(block);
          totalLen += block.length;
        }
        if (parts.length === 0) return undefined;

        let targetIndex = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const role = messages[i]?.role;
          if (role === 'user' || role === 'toolResult') {
            targetIndex = i;
            break;
          }
        }
        if (targetIndex < 0) return undefined;

        const next = messages.slice();
        next[targetIndex] = appendReminderToMessage(next[targetIndex]!, parts.join('\n'));
        return { messages: next };
      },
    });

    return defineExtension({
      name: USER_EXTENSIONS_REMINDER_EXTENSION,
      hooks: [reminderHook],
    });
  }

  // ── Internal Host HTTP Server (127.0.0.1:0) ──────────────────────────────

  private async ensureHostServer(): Promise<void> {
    if (this.hostServer) return;
    if (this.hostServerPromise) return this.hostServerPromise;
    this.hostServerPromise = (async () => {
      const server = http.createServer((req, res) => {
        void this.handleHostRequest(req, res);
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('Failed to bind extension host loopback server'));
            return;
          }
          this.hostPort = addr.port;
          this.hostServer = server;
          server.unref();
          resolve();
        });
      });
    })().catch((err) => {
      this.hostServerPromise = undefined;
      throw err;
    });
    return this.hostServerPromise;
  }

  private authenticateHostRequest(req: IncomingMessage): string | undefined {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) return undefined;
    const token = auth.slice('Bearer '.length);
    if (!token) return undefined;
    for (const [registeredToken, extId] of this.processManager.hostTokenToExtId) {
      if (timingSafeEquals(registeredToken, token)) return extId;
    }
    return undefined;
  }

  private async assertConversationAccess(
    extId: string,
    conversationId: string,
  ): Promise<{ ok: true; botId: string } | { ok: false; status: number; error: string }> {
    const reg = this.db.getRegistry(extId);
    if (!reg || !reg.enabled) {
      return { ok: false, status: 403, error: 'Extension is disabled' };
    }
    const botId = this.bindings?.botIdOf(conversationId) ?? (await this.resolveBotIdFallback(conversationId));
    if (!botId) {
      return { ok: false, status: 404, error: 'Conversation not found' };
    }
    if (!isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) {
      return { ok: false, status: 403, error: 'Extension is not enabled for this bot' };
    }
    return { ok: true, botId };
  }

  /**
   * 状态作用域校验：`ext_state` 的行属于「哪个扩展 + 哪个作用域」，所以读也一样要过这一关。
   * `GET /api/ext/:extId/state`（面板/前端读状态）与 `/host/state` 共用这一份判据（#446 m5）。
   */
  async assertStateScopeAccess(
    extId: string,
    scopeType: 'global' | 'bot' | 'conversation',
    scopeId: string,
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    const reg = this.db.getRegistry(extId);
    if (!reg || !reg.enabled) {
      return { ok: false, status: 403, error: 'Extension is disabled' };
    }
    if (scopeType === 'global') return { ok: true };
    if (scopeType === 'bot') {
      if (!scopeId) return { ok: false, status: 400, error: 'scopeId is required' };
      if (!isExtensionEnabledForBot(reg.enabled, reg.scope, scopeId)) {
        return { ok: false, status: 403, error: 'Extension is not enabled for this bot' };
      }
      return { ok: true };
    }
    if (!scopeId) return { ok: false, status: 400, error: 'scopeId is required' };
    const convAccess = await this.assertConversationAccess(extId, scopeId);
    if (!convAccess.ok) return convAccess;
    return { ok: true };
  }

  private async handleHostRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const extId = this.authenticateHostRequest(req);
    if (!extId) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.hostPort}`);
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      // GET /host/state
      if (method === 'GET' && pathname === '/host/state') {
        const scopeType = url.searchParams.get('scopeType') as 'global' | 'bot' | 'conversation' | null;
        const scopeId = url.searchParams.get('scopeId') ?? (scopeType === 'global' ? 'global' : '');
        const key = url.searchParams.get('key');
        if (scopeType !== 'global' && scopeType !== 'bot' && scopeType !== 'conversation') {
          sendJson(res, 400, { error: 'Invalid scopeType' });
          return;
        }
        const access = await this.assertStateScopeAccess(extId, scopeType, scopeId);
        if (!access.ok) {
          sendJson(res, access.status, { error: access.error });
          return;
        }
        if (key) {
          const item = this.db.getState(extId, scopeType, scopeId, key);
          sendJson(res, 200, { value: item?.value ?? null, updatedAt: item?.updatedAt ?? null });
        } else {
          sendJson(res, 200, { state: this.db.listState(extId, scopeType, scopeId) });
        }
        return;
      }

      // GET /host/secrets/list
      if (method === 'GET' && pathname === '/host/secrets/list') {
        const botId = (url.searchParams.get('botId') ?? '').trim();
        if (!botId) {
          sendJson(res, 400, { error: 'botId is required' });
          return;
        }
        try {
          assertSafeBotId(botId);
        } catch (error) {
          if (error instanceof SecretValidationError) {
            sendJson(res, 400, { error: error.message });
            return;
          }
          throw error;
        }
        const access = await this.assertStateScopeAccess(extId, 'bot', botId);
        if (!access.ok) {
          sendJson(res, access.status, { error: access.error });
          return;
        }
        if (this.bindings?.botExists && !this.bindings.botExists(botId)) {
          sendJson(res, 404, { error: `Bot not found: ${botId}` });
          return;
        }
        const all = this.listBotSecrets(botId);
        // 一次只给一页（#453）：扩展要的是「这个 Bot 有哪些凭据名」，不是把整库镜像进自己的上下文。
        const truncated = all.length > MAX_HOST_SECRET_LIST;
        const secrets = all.slice(0, MAX_HOST_SECRET_LIST).map((secret) => ({
          name: secret.name,
          ...(secret.label ? { label: secret.label } : {}),
          createdAt: secret.createdAt,
          updatedAt: secret.updatedAt,
        }));
        if (truncated) {
          log.info(
            `extension ${extId} listed bot scope secrets of ${botId}: 截断到 ${MAX_HOST_SECRET_LIST} 条` +
              `（共 ${all.length} 条），未给出的请让用户按名字填写`,
          );
        }
        sendJson(res, 200, { secrets, ...(truncated ? { truncated: true, total: all.length } : {}) });
        return;
      }

      const body = await readJsonBody(req);

      // POST /host/state
      if (method === 'POST' && pathname === '/host/state') {
        const scopeType = body.scopeType as 'global' | 'bot' | 'conversation';
        const scopeId = typeof body.scopeId === 'string' ? body.scopeId : scopeType === 'global' ? 'global' : '';
        const key = typeof body.key === 'string' ? body.key.trim() : '';
        if ((scopeType !== 'global' && scopeType !== 'bot' && scopeType !== 'conversation') || !key) {
          sendJson(res, 400, { error: 'scopeType and key are required' });
          return;
        }
        const access = await this.assertStateScopeAccess(extId, scopeType, scopeId);
        if (!access.ok) {
          sendJson(res, access.status, { error: access.error });
          return;
        }
        const iframeStateErr = validateUiBlockLimits(extractBlocksFromPanelState(body.value));
        if (iframeStateErr) {
          sendJson(res, 400, { error: iframeStateErr });
          return;
        }
        let updatedAt: number;
        try {
          updatedAt = this.db.setState(extId, scopeType, scopeId, key, body.value);
        } catch (error) {
          // 单扩展状态总量超限是扩展自己的问题，不是宿主故障：413 让扩展（和读日志的人）知道该清 key 了（#446 m8）。
          if (error instanceof ExtensionStateQuotaError) {
            sendJson(res, 413, { error: error.message });
            return;
          }
          throw error;
        }
        this.events.publish({
          type: 'ext_state',
          data: { extId, scopeType, scopeId, key, value: body.value ?? null, updatedAt },
        });
        sendJson(res, 200, { ok: true, updatedAt });
        return;
      }

      // POST /host/reminder
      if (method === 'POST' && pathname === '/host/reminder') {
        const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        const text = body.text === null ? null : typeof body.text === 'string' ? body.text : null;
        if (!conversationId) {
          sendJson(res, 400, { error: 'conversationId is required' });
          return;
        }
        const access = await this.assertConversationAccess(extId, conversationId);
        if (!access.ok) {
          sendJson(res, access.status, { error: access.error });
          return;
        }
        this.db.setReminder(extId, conversationId, text);
        sendJson(res, 200, { ok: true });
        return;
      }

      // POST /host/cards
      if (method === 'POST' && pathname === '/host/cards') {
        const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        const cardId =
          typeof body.cardId === 'string' && body.cardId.trim()
            ? body.cardId.trim()
            : `xc_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
        const blocks = Array.isArray(body.blocks) ? (body.blocks as UiBlock[]) : [];
        if (!conversationId || blocks.length === 0) {
          sendJson(res, 400, { error: 'conversationId and non-empty blocks are required' });
          return;
        }
        const iframeCardErr = validateUiBlockLimits(blocks);
        if (iframeCardErr) {
          sendJson(res, 400, { error: iframeCardErr });
          return;
        }
        const access = await this.assertConversationAccess(extId, conversationId);
        if (!access.ok) {
          sendJson(res, access.status, { error: access.error });
          return;
        }
        const rawStatus = body.status !== undefined ? body.status : 'active';
        if (!isValidCardStatus(rawStatus)) {
          sendJson(res, 400, { error: 'Invalid card status' });
          return;
        }
        const title = typeof body.title === 'string' ? body.title : undefined;
        const closeOnUserMessage = body.closeOnUserMessage === true;

        const existingCard = this.db.getCard(cardId);
        if (existingCard && (existingCard.extId !== extId || existingCard.conversationId !== conversationId)) {
          sendJson(res, 403, { error: 'Card belongs to another extension or conversation' });
          return;
        }

        const harness = this.bindings?.harness();
        let conversation: Awaited<ReturnType<Harness['conversation']>> | undefined;
        if (!existingCard && harness) {
          conversation = await harness.conversation(conversationIdOf(conversationId), ctx);
          if (!conversation) {
            sendJson(res, 404, { error: 'Conversation not found' });
            return;
          }
        }

        const card = this.db.upsertCard({
          cardId,
          extId,
          conversationId,
          title,
          blocks,
          closeOnUserMessage,
          status: rawStatus,
        });

        // Append immutable display-only `app.ext-card` entry once when card is first created; roll back on submit failure.
        if (!existingCard && conversation) {
          try {
            await conversation.submit(
              {
                type: 'write',
                entry: {
                  kind: 'app.ext-card',
                  data: {
                    cardId: card.cardId,
                    extId: card.extId,
                    title: card.title ?? '',
                    at: card.updatedAt,
                  },
                },
              },
              ctx,
            );
          } catch (submitError) {
            this.db.deleteCard(cardId);
            const message = submitError instanceof Error ? submitError.message : String(submitError);
            sendJson(res, 500, { error: `Failed to write card entry: ${message}` });
            return;
          }
        }

        this.events.publish({ type: 'ext_card', data: { card } });
        sendJson(res, 200, { ok: true, card });
        return;
      }

      // POST /host/cards/:cardId/update
      const cardMatch = /^\/host\/cards\/([^/]+)\/update$/.exec(pathname);
      if (method === 'POST' && cardMatch) {
        const cardId = decodeURIComponent(cardMatch[1]!);
        const existing = this.db.getCard(cardId);
        if (!existing || existing.extId !== extId) {
          sendJson(res, 404, { error: 'Card not found' });
          return;
        }
        const access = await this.assertConversationAccess(extId, existing.conversationId);
        if (!access.ok) {
          sendJson(res, access.status, { error: access.error });
          return;
        }
        if (body.status !== undefined && !isValidCardStatus(body.status)) {
          sendJson(res, 400, { error: 'Invalid card status' });
          return;
        }
        if (body.blocks !== undefined && !Array.isArray(body.blocks)) {
          sendJson(res, 400, { error: 'Invalid blocks array' });
          return;
        }
        if (Array.isArray(body.blocks)) {
          const iframeUpdateErr = validateUiBlockLimits(body.blocks);
          if (iframeUpdateErr) {
            sendJson(res, 400, { error: iframeUpdateErr });
            return;
          }
        }
        const updated = this.db.updateCard(cardId, {
          status: body.status,
          title: typeof body.title === 'string' ? body.title : undefined,
          blocks: Array.isArray(body.blocks) ? (body.blocks as UiBlock[]) : undefined,
          closedReason: typeof body.closedReason === 'string' ? body.closedReason : undefined,
          resolvedText: typeof body.resolvedText === 'string' ? body.resolvedText : undefined,
        });
        if (updated) {
          this.events.publish({ type: 'ext_card', data: { card: updated } });
        }
        sendJson(res, 200, { ok: true, card: updated });
        return;
      }

      // POST /host/reply
      if (method === 'POST' && pathname === '/host/reply') {
        const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        const rawText = typeof body.text === 'string' ? body.text.trim() : '';
        if (!conversationId || !rawText) {
          sendJson(res, 400, { error: 'conversationId and text are required' });
          return;
        }
        const access = await this.assertConversationAccess(extId, conversationId);
        if (!access.ok) {
          sendJson(res, access.status, { error: access.error });
          return;
        }
        const harness = this.bindings?.harness();
        if (!harness) {
          sendJson(res, 503, { error: 'Harness unavailable' });
          return;
        }
        const conversation = await harness.conversation(conversationIdOf(conversationId), ctx);
        if (!conversation) {
          sendJson(res, 404, { error: 'Conversation not found' });
          return;
        }
        const safeText = neutralizeIdentityPrefixes(rawText).slice(0, MAX_REPLY_TEXT_LEN);
        await conversation.submit(
          {
            type: 'input',
            content: safeText,
            whenBusy: 'followUp',
            entry: {
              kind: 'app.ext-action-reply',
              data: { extId, at: Date.now() },
            },
          },
          ctx,
        );
        sendJson(res, 200, { ok: true });
        return;
      }

      // POST /host/secrets/save
      if (method === 'POST' && pathname === '/host/secrets/save') {
        const secretRef = typeof body.secretRef === 'string' ? body.secretRef : '';
        const keyName = typeof body.keyName === 'string' ? body.keyName.trim() : '';
        const label = typeof body.label === 'string' ? body.label.trim() : undefined;
        if (!secretRef || !keyName) {
          sendJson(res, 400, { error: 'secretRef and keyName are required' });
          return;
        }
        const nameCheck = validateSecretName(keyName);
        if (!nameCheck.ok) {
          sendJson(res, 400, { error: nameCheck.error });
          return;
        }
        // Strictly bind save target to the `(botId, extId)` captured when the main process intercepted the card action.
        const consumed = this.secretRefs.consume(secretRef, extId);
        if (!consumed) {
          sendJson(res, 403, { error: 'secretRef invalid, expired, or belongs to another extension' });
          return;
        }
        const { meta } = this.saveBotSecret({
          botId: consumed.botId,
          name: nameCheck.name,
          value: consumed.value,
          label,
        });
        sendJson(res, 200, { ok: true, meta });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, 400, { error: message });
    }
  }

  // ── Subprocess Lifecycle & Supervision ───────────────────────────────────

  private resolveConfig(manifest: ExtensionManifest | undefined, stored: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const field of manifest?.configSchema ?? []) {
      if (field.default !== undefined) out[field.key] = field.default;
    }
    return { ...out, ...stored };
  }

  private async resolveBotIdFallback(conversationId: string): Promise<string | undefined> {
    try {
      const res = await this.bindings?.whoIs(conversationId);
      return res?.bot.id;
    } catch {
      return undefined;
    }
  }
}
