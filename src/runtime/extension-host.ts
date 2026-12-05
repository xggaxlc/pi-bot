import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Message, TextContent, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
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
  ExtCardStatus,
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
import { isBlockedMcpProcessEnvVar } from '../domain/mcp-secrets.js';
import type { SecretMeta } from '../contracts/secrets.js';
import { SecretValidationError, assertSafeBotId, listBotSecrets, setBotSecretWithUndo, validateSecretName } from '../domain/secrets.js';
import type { BotConfig, ThreadKind } from '../domain/types.js';
import { createLogger } from '../log.js';
import {
  neutralizeIdentityPrefixes,
  neutralizeProtocolTags,
  sanitizeXmlAttr,
  wrapExternal,
  wrapLlmBlocks,
  type LlmBlock,
} from '../security/external-content.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from '../domain/conversation-id.js';

const log = createLogger('extensions');
const ctx = BACKGROUND_CONTEXT;

export const USER_EXTENSIONS_REMINDER_EXTENSION = 'user-extensions-reminders';

const DEFAULT_STARTUP_TIMEOUT_MS = 5_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_IDLE_CHECK_MS = 60_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 4_000;
const DEFAULT_SECRET_REF_TTL_MS = 30_000;
const DEFAULT_DAEMON_BACKOFF_MS = [1_000, 5_000, 30_000] as const;
const MAX_CONSECUTIVE_CRASHES = 3;
const MAX_LOG_LINES = 200;
const MAX_LOG_LINE_LEN = 1_000;
const MAX_HOST_BODY_BYTES = 1024 * 1024;
const MAX_CONFIG_JSON_BYTES = 32 * 1024;
const MAX_REPLY_TEXT_LEN = 16_384;
const MAX_TOOL_ERROR_LEN = 2_000;
/** Model-visible cap: text handed to the LLM is truncated to this many bytes (marker appended). */
const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;
/** Transport cap: a plugin response body larger than this is rejected outright, without being buffered. */
const MAX_TOOL_RESPONSE_BYTES = 1024 * 1024;
const EXTENSION_REMINDER_TAG_RE = /<(\/?)\s*(extension-reminder|system-reminder)\b/gi;
const VALID_CARD_STATUSES = new Set<ExtCardStatus>(['active', 'resolved', 'closed', 'expired']);
const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** `GET /host/secrets/list` 一次最多返回多少条（#453）：一个 Bot 的凭据不该整份进扩展的上下文。 */
const MAX_HOST_SECRET_LIST = 200;

/**
 * 子进程启动时注入的随机数（#446 m6）。端口是 bind-close-reopen 拿到的，同机进程有机会抢先监听；子进程必须把
 * 这个值原样放进 `/health` 响应（`{ ok: true, nonce: process.env.PI_BOT_EXT_NONCE }`），父进程才认它。
 */
export const EXT_NONCE_ENV = 'PI_BOT_EXT_NONCE';
/** `/health` 回显的 nonce 对不上（端口被抢占）时，换端口 + 换 token 重试的次数（#446 m6）。 */
const MAX_SQUAT_RETRIES = 2;

interface SecretRefEntry {
  value: string;
  botId: string;
  extId: string;
  cardId: string;
  expiresAt: number;
}

/**
 * Pure in-memory, short-TTL, single-use vault handoff store for card `type: 'secret'` fields.
 * Plaintext secrets stay strictly in the main process and are bound to `(botId, extId, cardId)`.
 */
export class SecretRefStore {
  private readonly refs = new Map<string, SecretRefEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  create(input: { value: string; botId: string; extId: string; cardId: string; ttlMs?: number }): string {
    this.sweepExpired();
    const ref = `sec_${crypto.randomBytes(24).toString('hex')}`;
    this.refs.set(ref, {
      value: input.value,
      botId: input.botId,
      extId: input.extId,
      cardId: input.cardId,
      expiresAt: this.now() + (input.ttlMs ?? DEFAULT_SECRET_REF_TTL_MS),
    });
    return ref;
  }

  consume(ref: string, expectedExtId: string): { value: string; botId: string; cardId: string } | undefined {
    const entry = this.refs.get(ref);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.refs.delete(ref);
      return undefined;
    }
    if (entry.extId !== expectedExtId) return undefined;
    this.refs.delete(ref);
    return { value: entry.value, botId: entry.botId, cardId: entry.cardId };
  }

  revoke(ref: string): void {
    this.refs.delete(ref);
  }

  has(ref: string): boolean {
    const entry = this.refs.get(ref);
    if (!entry) return false;
    if (entry.expiresAt <= this.now()) {
      this.refs.delete(ref);
      return false;
    }
    return true;
  }

  clear(): void {
    this.refs.clear();
  }

  private sweepExpired(): void {
    const now = this.now();
    for (const [ref, entry] of this.refs) {
      if (entry.expiresAt <= now) this.refs.delete(ref);
    }
  }
}

interface LoadedExtensionRecord {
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

interface RunningProcess {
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
  registry: Registry;
  harness: () => Harness | undefined;
  botIdOf: (conversationId: string) => string | undefined;
  botExists?: (botId: string) => boolean;
  whoIs: (conversationId: string) => Promise<{ bot: BotConfig }>;
  conversationContextOf?: (conversationId: string) => Promise<ExtensionConversationContext>;
}

function sanitizeConfigValue(value: unknown, depth = 0): unknown {
  if (depth > 12) return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeConfigValue(item, depth + 1)).filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_CONFIG_KEYS.has(k)) continue;
      const clean = sanitizeConfigValue(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return undefined;
}

function sanitizeConfigObject(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_CONFIG_KEYS.has(k)) continue;
    const clean = sanitizeConfigValue(v, 0);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** 端口被别人抢先监听：`/health` 回了 200，但回显的启动 nonce 不是我们这次生成的。 */
class PortOwnerMismatchError extends Error {}

/** `/health` 正文里的启动 nonce；不是 JSON 对象、没有该字段或解析失败时返回 `undefined`（老式扩展）。 */
async function readEchoedNonce(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as unknown;
    if (!body || typeof body !== 'object') return undefined;
    const raw = (body as { nonce?: unknown }).nonce;
    return typeof raw === 'string' ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 收掉整个扩展进程组（#446 m7）：子进程以 `detached: true` 启动（自成一组），只 SIGTERM 直接子进程会把它拉起的
 * 孙进程留在后台——扩展重启一次多一批孤儿。`process.kill(-pid, sig)` 把整组一起收掉，与
 * `NodeExecutionEnv` / pi-env 对命令的处理同一个做法（见 `plugins/tool-timeout.ts` 的注释）。Windows 没有进程组
 * 语义，退回单进程 kill。
 */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // 进程组已经不存在（或根本没有成为组长）：落到单进程兜底。
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_HOST_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Reads a plugin `Response` body as text while enforcing `maxBytes` of UTF-8 payload.
 * `content-length` is checked first so an oversized response is rejected before it is buffered.
 */
async function readLimitedResponseText(
  res: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const tooLarge = `扩展工具响应超过上限（${Math.round(maxBytes / 1024)} KiB）`;
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, error: tooLarge };
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text, 'utf8') > maxBytes ? { ok: false, error: tooLarge } : { ok: true, text };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: tooLarge };
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released by cancel() */
    }
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

/**
 * Caps the total text handed to the model at `maxBytes`, appending a truncation marker to the last
 * partially-kept text block. Image blocks are kept as-is (the body itself is capped by the response read).
 */
function truncateLlmBlocksToBytes(blocks: LlmBlock[], maxBytes: number): LlmBlock[] {
  const out: LlmBlock[] = [];
  let used = 0;
  for (const block of blocks) {
    if (block.type !== 'text') {
      out.push(block);
      continue;
    }
    const bytes = Buffer.byteLength(block.text, 'utf8');
    if (used + bytes <= maxBytes) {
      out.push(block);
      used += bytes;
      continue;
    }
    const room = maxBytes - used;
    if (room > 0) {
      const cut = Buffer.from(block.text, 'utf8').subarray(0, room).toString('utf8');
      out.push({ type: 'text', text: `${cut}\n\n（输出已截断）` });
    } else {
      out.push({ type: 'text', text: '（输出已截断）' });
    }
    break;
  }
  return out;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(raw),
  });
  res.end(raw);
}

function appendReminderToMessage(message: Message, reminder: string): Message {
  if (message.role === 'user') {
    if (typeof message.content === 'string') {
      const prefix = message.content.length > 0 ? `${message.content}\n\n` : '';
      return { ...message, content: `${prefix}${reminder}` } satisfies UserMessage;
    }
    const nextContent: UserMessage['content'] = [
      ...message.content,
      { type: 'text', text: `\n\n${reminder}` } satisfies TextContent,
    ];
    return { ...message, content: nextContent } satisfies UserMessage;
  }
  if (message.role === 'toolResult') {
    const nextContent: ToolResultMessage['content'] = [
      ...message.content,
      { type: 'text', text: `\n\n${reminder}` } satisfies TextContent,
    ];
    return { ...message, content: nextContent } satisfies ToolResultMessage;
  }
  return message;
}

function sanitizeReminderText(text: string): string {
  return neutralizeIdentityPrefixes(neutralizeProtocolTags(text)).replace(
    EXTENSION_REMINDER_TAG_RE,
    (_m, slash: string, tag: string) => `< ${slash}${tag.toLowerCase()}`,
  );
}

function sanitizeLlmBlocks(raw: unknown): LlmBlock[] {
  if (!Array.isArray(raw)) return [];
  const out: LlmBlock[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === 'text' && typeof obj.text === 'string') {
      out.push({ type: 'text', text: obj.text });
    } else if (obj.type === 'image' && typeof obj.data === 'string' && typeof obj.mimeType === 'string') {
      out.push({ type: 'image', data: obj.data, mimeType: obj.mimeType });
    }
  }
  return out;
}

function extractBlocksFromPanelState(value: unknown): UiBlock[] {
  if (Array.isArray(value)) return value as UiBlock[];
  if (value && typeof value === 'object' && Array.isArray((value as { blocks?: unknown }).blocks)) {
    return (value as { blocks: UiBlock[] }).blocks;
  }
  return [];
}

function isValidCardStatus(raw: unknown): raw is ExtCardStatus {
  return typeof raw === 'string' && VALID_CARD_STATUSES.has(raw as ExtCardStatus);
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
  private readonly hostTokenToExtId = new Map<string, string>();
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
      await this.stopProcess(dirName);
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
      await this.stopProcess(dirName);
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
      await this.stopProcess(dirName);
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
      await this.stopProcess(dirName);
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
    if (this.processes.has(extId) || this.startingPromises.has(extId)) {
      await this.stopProcess(extId);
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
      if (manifest.runtime === 'node' && manifest.daemon && this.started && !this.stopping) {
        // Non-blocking async daemon boot
        void this.ensureProcess(extId).catch((error) => {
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
    await this.stopProcess(extId);
    this.records.delete(extId);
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
      await this.ensureProcess(extId);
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
      if (record.manifest.runtime === 'node' && record.manifest.daemon && this.started && !this.stopping) {
        void this.ensureProcess(extId).catch((error) => {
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
      await this.stopProcess(extId);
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
      const proc = await this.ensureProcess(extId);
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

      const proc = await this.ensureProcess(extId);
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
      const proc = await this.ensureProcess(extId);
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
      const proc = await this.ensureProcess(extId);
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
    for (const [registeredToken, extId] of this.hostTokenToExtId) {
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

  private async ensureProcess(extId: string): Promise<RunningProcess> {
    const existing = this.processes.get(extId);
    if (existing && !existing.stopping) return existing;

    const inflight = this.startingPromises.get(extId);
    if (inflight) return inflight;

    const promise = this.spawnProcess(extId).finally(() => {
      if (this.startingPromises.get(extId) === promise) {
        this.startingPromises.delete(extId);
      }
    });
    this.startingPromises.set(extId, promise);
    return promise;
  }

  private async spawnProcess(extId: string): Promise<RunningProcess> {
    if (this.stopping) {
      throw new Error(`Extension host is stopping; refusing to spawn '${extId}'`);
    }
    const record = this.records.get(extId);
    if (!record?.manifest || record.manifest.runtime !== 'node' || !record.manifest.entry) {
      throw new Error(`Extension '${extId}' is not a runnable node extension`);
    }
    if (record.status === 'tripped') {
      throw new Error(`Extension '${extId}' has tripped its crash circuit breaker`);
    }
    if (!this.db.getRegistry(extId)?.enabled || record.status === 'disabled') {
      throw new Error(`Extension '${extId}' is disabled`);
    }

    const entryPath = path.resolve(record.dir, record.manifest.entry);
    const relative = path.relative(record.dir, entryPath);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(entryPath)) {
      record.status = 'error';
      record.error = `Entry file not found: ${record.manifest.entry}`;
      throw new Error(record.error);
    }

    // Resolve symlinks to ensure the real entry file stays strictly inside the extension directory.
    let realDir: string;
    let realEntry: string;
    try {
      realDir = fs.realpathSync(record.dir);
      realEntry = fs.realpathSync(entryPath);
      const realRel = path.relative(realDir, realEntry);
      if (realRel.startsWith('..') || path.isAbsolute(realRel) || !fs.statSync(realEntry).isFile()) {
        throw new Error('Entry escapes extension directory');
      }
    } catch {
      record.status = 'error';
      record.error = `Entry file invalid or escapes extension directory: ${record.manifest.entry}`;
      throw new Error(record.error);
    }

    const isCancelled = (proc?: RunningProcess): boolean =>
      this.stopping ||
      Boolean(proc?.stopping) ||
      this.records.get(extId) !== record ||
      !this.db.getRegistry(extId)?.enabled ||
      record.status === 'disabled';

    await this.ensureHostServer();
    if (isCancelled()) {
      throw new Error(`Extension '${extId}' cancelled before spawn`);
    }

    // 端口先 bind 再 close 交给子进程（`allocateFreePort`），中间有个窗口：同机其他进程可以抢先监听这个端口，
    // 随后在下面的 `/health` 探测里拿到 `Bearer <extToken>`，还能冒充扩展收下工具调用。因此子进程必须回显父进程
    // 生成的 nonce（`PI_BOT_EXT_NONCE`）：回显对不上就换端口 + 换 token 重来，别继续把 token 发给抢占者（#446 m6）。
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.startExtensionProcess(record, extId, realDir, realEntry, isCancelled);
      } catch (error) {
        if (!(error instanceof PortOwnerMismatchError)) throw error;
        if (attempt >= MAX_SQUAT_RETRIES) {
          record.status = 'crashed';
          record.error = `扩展端口连续 ${attempt + 1} 次被其他进程抢占（/health 回显的启动 nonce 不匹配）`;
          throw new Error(record.error);
        }
        log.warn(`extension ${extId} ${error.message}; retrying on a fresh port (#${attempt + 1})`);
      }
    }
  }

  /**
   * 一次启动尝试：拿端口 → `spawn` 子进程 → 轮询 `/health` 直到它就绪。
   *
   * `/health` 正文必须回显 `nonce`：只认 200 不够，端口可能被同机其他进程抢先监听（#446 m6）。不回显 nonce 的
   * 旧式扩展直接启动失败并给出改法——没有回显就没有任何办法把它和抢占者区分开。
   */
  private async startExtensionProcess(
    record: LoadedExtensionRecord,
    extId: string,
    realDir: string,
    realEntry: string,
    isCancelled: (proc?: RunningProcess) => boolean,
  ): Promise<RunningProcess> {
    const port = await allocateFreePort();
    if (isCancelled()) {
      throw new Error(`Extension '${extId}' cancelled before spawn`);
    }

    const extToken = crypto.randomBytes(32).toString('hex');
    const hostToken = crypto.randomBytes(32).toString('hex');
    // 子进程必须在 `/health` 正文里原样回显它；父进程据此确认监听端口的确实是自己的子进程（#446 m6）。
    const nonce = crypto.randomBytes(16).toString('hex');
    const reg = this.db.getRegistry(extId);
    const config = this.resolveConfig(record.manifest, reg?.config ?? {});

    record.status = 'starting';
    record.error = undefined;

    // Scrub host secrets (PI_BOT_*, LLM API keys, cloud/git/npm tokens) before injecting extension env vars.
    const childEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (isBlockedMcpProcessEnvVar(k)) continue;
      childEnv[k] = v;
    }
    childEnv.PI_BOT_EXT_ID = extId;
    childEnv.PI_BOT_EXT_DIR = realDir;
    childEnv.PI_BOT_EXT_PORT = String(port);
    childEnv.PI_BOT_EXT_TOKEN = extToken;
    childEnv[EXT_NONCE_ENV] = nonce;
    childEnv.PI_BOT_HOST_URL = `http://127.0.0.1:${this.hostPort}`;
    childEnv.PI_BOT_HOST_TOKEN = hostToken;
    childEnv.PI_BOT_EXT_CONFIG = JSON.stringify(config);

    // `detached: true` 让子进程自成进程组，停止时才能用 `process.kill(-pid)` 连孙进程一起收掉（#446 m7）。
    const child = spawn(process.execPath, [realEntry], {
      cwd: realDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: true,
    });

    const proc: RunningProcess = {
      extId,
      child,
      port,
      extToken,
      hostToken,
      lastUsedAt: Date.now(),
      inFlight: 0,
      stopping: false,
    };

    this.hostTokenToExtId.set(hostToken, extId);
    this.processes.set(extId, proc);

    const capture = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const currentRecord = this.records.get(extId) ?? record;
      const lines = chunk.toString('utf8').split(/\r?\n/).filter((l) => l.length > 0);
      for (const line of lines) {
        currentRecord.logs.push(`[${stream}] ${line.slice(0, MAX_LOG_LINE_LEN)}`);
        if (currentRecord.logs.length > MAX_LOG_LINES) {
          currentRecord.logs.splice(0, currentRecord.logs.length - MAX_LOG_LINES);
        }
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => capture('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => capture('stderr', chunk));

    let exitedEarly = false;
    let exitInfo = '';
    let wakeWaiter: (() => void) | undefined;
    const handleTermination = (detail: string) => {
      if (exitedEarly) return;
      exitedEarly = true;
      exitInfo = detail;
      this.hostTokenToExtId.delete(hostToken);
      if (this.processes.get(extId) === proc) {
        this.processes.delete(extId);
      }
      // Clear inflight start slot before scheduling any daemon retry so fast backoffs spawn a fresh attempt.
      this.startingPromises.delete(extId);
      wakeWaiter?.();
      const currentRecord = this.records.get(extId);
      if (!proc.stopping && !this.stopping && currentRecord === record) {
        this.handleUnexpectedExit(currentRecord, exitInfo);
      }
    };
    child.on('error', (err) => {
      handleTermination(`spawn error: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      handleTermination(`code=${String(code)} signal=${String(signal)}`);
    });

    const abortSpawned = async (reason: string): Promise<never> => {
      proc.stopping = true;
      this.hostTokenToExtId.delete(hostToken);
      if (this.processes.get(extId) === proc) {
        this.processes.delete(extId);
      }
      await this.stopProcessesInParallel([proc], this.shutdownTimeoutMs);
      throw new Error(reason);
    };

    // Wait for /health to answer 200 OK
    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (exitedEarly) {
        throw new Error(`Extension '${extId}' exited before becoming healthy (${exitInfo})`);
      }
      if (isCancelled(proc)) {
        await abortSpawned(`Extension '${extId}' stopped during startup`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: { authorization: `Bearer ${extToken}` },
          signal: AbortSignal.timeout(500),
        });
        if (res.ok) {
          if (isCancelled(proc)) {
            await abortSpawned(`Extension '${extId}' stopped right after startup`);
          }
          const echoed = await readEchoedNonce(res);
          // 先验 nonce 再用这个进程：200 可能来自抢占同一端口的其他进程。
          if (echoed !== nonce) {
            proc.stopping = true;
            this.hostTokenToExtId.delete(hostToken);
            if (this.processes.get(extId) === proc) this.processes.delete(extId);
            await this.stopProcessesInParallel([proc], this.shutdownTimeoutMs);
            if (echoed === undefined) {
              throw new Error(
                `Extension '${extId}' /health 未回显启动 nonce：请在 /health 响应里返回 ` +
                  `{ "ok": true, "nonce": process.env.${EXT_NONCE_ENV} }（见 skills/plugin-author/references/host-protocol.md）`,
              );
            }
            throw new PortOwnerMismatchError(
              `/health answered 200 for extension '${extId}' but the startup nonce did not match`,
            );
          }
          record.status = 'running';
          record.crashCount = 0;
          record.error = undefined;
          return proc;
        }
      } catch (err) {
        if (err instanceof PortOwnerMismatchError) throw err;
        if (this.stopping || proc.stopping) throw err;
        // Still booting
      }
      if (exitedEarly) {
        throw new Error(`Extension '${extId}' exited before becoming healthy (${exitInfo})`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakeWaiter = undefined;
          resolve();
        }, 40);
        wakeWaiter = () => {
          clearTimeout(timer);
          wakeWaiter = undefined;
          resolve();
        };
      });
    }

    proc.stopping = true;
    this.hostTokenToExtId.delete(hostToken);
    if (this.processes.get(extId) === proc) {
      this.processes.delete(extId);
    }
    this.startingPromises.delete(extId);
    await this.stopProcessesInParallel([proc], this.shutdownTimeoutMs);
    const timeoutDetail = `startup health check timed out after ${this.startupTimeoutMs}ms`;
    if (!this.stopping && this.records.get(extId) === record && this.db.getRegistry(extId)?.enabled) {
      this.handleUnexpectedExit(record, timeoutDetail);
    } else {
      record.status = 'crashed';
      record.error = timeoutDetail;
    }
    throw new Error(record.error ?? timeoutDetail);
  }

  private handleUnexpectedExit(record: LoadedExtensionRecord, detail: string): void {
    record.crashCount += 1;
    record.lastCrashAt = Date.now();
    record.error = `Process exited unexpectedly (${detail})`;

    if (record.crashCount >= MAX_CONSECUTIVE_CRASHES) {
      record.status = 'tripped';
      log.error(`extension ${record.id} tripped circuit breaker after ${record.crashCount} crashes: ${detail}`);
      this.events.publish({
        type: 'notice',
        data: {
          level: 'error',
          message: `扩展「${record.manifest?.name ?? record.id}」连续异常退出 ${record.crashCount} 次，已自动熔断暂停运行。`,
        },
      });
      return;
    }

    record.status = 'crashed';
    if (record.manifest?.daemon) {
      const reg = this.db.getRegistry(record.id);
      if (!reg?.enabled) return;
      const delay = this.daemonBackoffMs[Math.min(record.crashCount - 1, this.daemonBackoffMs.length - 1)] ?? 30_000;
      log.warn(`daemon extension ${record.id} crashed (#${record.crashCount}), restarting in ${delay}ms`);
      record.retryTimer = setTimeout(() => {
        record.retryTimer = undefined;
        if (this.stopping || this.records.get(record.id) !== record) return;
        void this.ensureProcess(record.id).catch((error) => {
          log.warn(`daemon extension ${record.id} restart failed`, error);
        });
      }, delay);
      record.retryTimer.unref?.();
    }
  }

  private async stopProcess(extId: string): Promise<void> {
    const existing = this.processes.get(extId);
    if (existing) {
      existing.stopping = true;
    }
    const starting = this.startingPromises.get(extId);
    if (starting) {
      await Promise.race([
        starting.catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 250);
          t.unref?.();
        }),
      ]);
    }
    const proc = this.processes.get(extId);
    if (!proc) return;
    await this.stopProcessesInParallel([proc], this.shutdownTimeoutMs);
    if (this.processes.get(extId) === proc) {
      this.processes.delete(extId);
    }
    this.hostTokenToExtId.delete(proc.hostToken);
    const record = this.records.get(extId);
    if (record && record.status === 'running') {
      record.status = 'idle';
    }
  }

  private async stopProcessesInParallel(procs: RunningProcess[], deadlineMs: number): Promise<void> {
    if (procs.length === 0) return;
    const waits = procs.map(
      (proc) =>
        new Promise<void>((resolve) => {
          proc.stopping = true;
          if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
            resolve();
            return;
          }
          proc.child.once('exit', () => resolve());
          if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
            resolve();
            return;
          }
          // 整个进程组一起停：孙进程不会因为父进程收到 SIGTERM 就跟着退出（#446 m7）。
          killProcessTree(proc.child, 'SIGTERM');
        }),
    );

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timeoutHandle = setTimeout(() => {
        for (const proc of procs) {
          if (proc.child.exitCode === null && proc.child.signalCode === null) {
            killProcessTree(proc.child, 'SIGKILL');
          }
        }
        resolve();
      }, deadlineMs);
      timeoutHandle.unref?.();
    });

    await Promise.race([Promise.all(waits), timeout]);
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }

  private async reapIdleProcesses(): Promise<void> {
    if (this.stopping || this.reaping) return;
    this.reaping = true;
    try {
      const now = Date.now();
      for (const [extId, proc] of Array.from(this.processes.entries())) {
        const record = this.records.get(extId);
        if (record?.manifest?.daemon) continue;
        if (proc.inFlight > 0) continue;
        if (now - proc.lastUsedAt >= this.idleTimeoutMs) {
          log.info(`reaping idle extension subprocess ${extId}`);
          await this.stopProcess(extId);
        }
      }
    } finally {
      this.reaping = false;
    }
  }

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
