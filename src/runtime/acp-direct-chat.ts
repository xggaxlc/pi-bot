import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation, Harness } from '@earendil-works/pi-durable';
import { PATHS } from '../config.js';
import type {
  BeginEditQueueItemResult,
  LiveStateView,
  MessageReply,
  QueuedEditAnchor,
  QueuedSubmission,
  ReinsertQueueItemResult,
  ThreadAttachment,
} from '../contracts/thread.js';
import { visibleAttachments } from '../media/uploads-gc.js';
import { cleanUserMessageText } from './live-view-text.js';
import { displayMessage } from '../media/inbound-attachments.js';
import { loadAcpConfig } from '../domain/acp-config.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { McpServer } from '@agentclientprotocol/sdk';
import type { MemoryStore } from '../memory/store.js';
import { AcpPlatformBridge, type AcpBridgeSessionKind } from './acp-platform-bridge.js';
import { buildAcpPlatformSystemPrompt } from './acp-platform-prompt.js';
import type { RoutineCompletion } from './routine-outcome.js';
import {
  AcpClientError,
  AcpClientManager,
  globalAcpManager,
  registerAcpAuthCleanupHooks,
} from './acp-manager.js';
import { AppThread } from './docs.js';
import { shouldKeepQueuedImage, type QueueImageFilterOptions } from './conversation-queue.js';
import { conversationIdOf } from './ids.js';
import { writeQueueEditDraft } from './queue-edit-draft.js';
import { replyContext } from './message-reply.js';
import { sanitizeLiveToolArgs } from './live-view-entry-helpers.js';
import type { PluginServices } from './services.js';
import { isAssignmentSession, isRoutineWorkerSession, isSubagentSession, sessionTaskId } from './session-kind.js';

const log = createLogger('acp-direct');
const ctx = BACKGROUND_CONTEXT;
const LIVE_FLUSH_INTERVAL_MS = 60;
const ABORT_WAIT_TIMEOUT_MS = 5000;
const USAGE_CACHE_MAX = 256;

/**
 * 会话种类以**会话文档**为准（D230 / D231 / D260）：`thread.taskId` 是 `sched:` → 定时执行会话，`sa` → 分身，
 * 其他非空 → 工单会话，空 → 主对话。入队时记下的那个只是缓存，每轮开跑前重新看一次——重启后残留的
 * `running` 行、或者从别的入口（系统投递）塞进来的消息，都不会把工单 / 分身会话提权成主对话。
 */
function sessionKindOfTaskId(taskId: string): AcpBridgeSessionKind {
  const probe = { taskId };
  if (isRoutineWorkerSession(probe)) return 'routine';
  if (isSubagentSession(probe)) return 'subagent';
  if (isAssignmentSession(probe)) return 'assignment';
  return 'dm';
}

/** 会话里新消息该用哪种身份跑：读 `app.thread` 的 `taskId`。 */
async function sessionKindOfThread(
  harness: () => Harness,
  conversationId: string,
): Promise<{ sessionKind: AcpBridgeSessionKind; taskId?: string }> {
  const thread = await harness().snapshot(AppThread, conversationIdOf(conversationId), ctx);
  const taskId = sessionTaskId(thread).trim();
  return { sessionKind: sessionKindOfTaskId(taskId), ...(taskId ? { taskId } : {}) };
}

function realpathOrResolved(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isEqualOrChild(candidate: string, root: string): boolean {
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  const a = caseInsensitive ? candidate.toLowerCase() : candidate;
  const b = caseInsensitive ? root.toLowerCase() : root;
  const withSep = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
  return a === b || a.startsWith(withSep);
}

function isProtectedSecretsCwd(targetCwd: string): boolean {
  const secretsRoot = realpathOrResolved(PATHS.secrets);
  const authPassword = realpathOrResolved(path.join(PATHS.data, 'auth.password'));
  const resolved = realpathOrResolved(targetCwd);
  return isEqualOrChild(resolved, secretsRoot) || isEqualOrChild(resolved, authPassword);
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** 平台数据目录（`~/.pi-bot`）：Bot 配置、会话/任务库、凭据都在里面，外部智能体一律不许进。 */
function dataRoot(): string {
  return realpathOrResolved(PATHS.data);
}

const KNOWN_PLATFORM_TOOL_NAMES = new Set([
  'memory',
  'memory_files',
  'memory_search',
  'send_file',
  'env_list',
  'remote_bash',
  'list_bots',
  'list_tasks',
  'send_message',
  'assign_task',
  'message_task',
  'cancel_task',
  'report_to_user',
  'spawn_subagent',
  'cancel_subagent',
  'routine_list',
  'routine_create',
  'routine_update',
  'routine_pause',
  'routine_resume',
  'routine_delete',
  'routine_run_now',
  'routine_cancel_run',
  'routine_history',
  'routine_complete',
]);

const BUILTIN_ACP_TOOL_ALIASES: Readonly<Record<string, string>> = {
  // 计划与步骤更新
  update_steps: 'acp_plan',
  update_plan: 'acp_plan',
  todo_write: 'acp_plan',
  todo_update: 'acp_plan',
  write_todos: 'acp_plan',
  taskcreate: 'acp_plan',
  taskupdate: 'acp_plan',
  todo_read: 'todo_read',
  tasklist: 'todo_read',
  taskget: 'todo_read',
  // 提问与子智能体
  ask_question: 'acp_ask',
  askuserquestion: 'acp_ask',
  request_user_input: 'acp_ask',
  invoke_subagent: 'acp_subagent',
  delegate_subagent: 'acp_subagent',
  // 常见读写与检索工具
  list_dir: 'list_dir',
  list_directory: 'list_dir',
  ls: 'list_dir',
  glob: 'glob',
  find_by_name: 'glob',
  find_files: 'glob',
  grep: 'grep',
  grep_search: 'grep',
  search_files: 'grep',
  ripgrep: 'grep',
  read: 'read',
  read_file: 'read',
  view_file: 'read',
  write: 'write',
  write_file: 'write',
  write_to_file: 'write',
  create_file: 'write',
  edit: 'edit',
  edit_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  multiedit: 'edit',
  web_search: 'web_search',
  search_web: 'web_search',
  web_fetch: 'web_fetch',
  fetch_url: 'web_fetch',
  read_url_content: 'web_fetch',
  bash: 'bash',
  run_command: 'bash',
  shell: 'bash',
  command_status: 'bash',
  skill_list: 'skill_list',
  skill_read: 'skill_read',
  skill_save: 'skill_save',
  tool_search: 'tool_search',
};

function candidateToolTokens(raw?: string, allowWrapperTitle = false): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const base = allowWrapperTitle
    ? trimmed.replace(/^(?:Run|Call)\s+/i, '').trim()
    : trimmed;
  if (!base || (allowWrapperTitle && /\s/.test(base))) return [];
  const out: string[] = [base];
  const segments = base.split(/[/:]/).map((s) => s.trim()).filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    out.push(segments[i]!);
  }
  return out;
}

function extractKnownPlatformToolName(raw?: string, allowWrapperTitle = false): string | undefined {
  for (const token of candidateToolTokens(raw, allowWrapperTitle)) {
    if (KNOWN_PLATFORM_TOOL_NAMES.has(token)) return token;
    const stripped = token.replace(/^mcp_+pibot[-_]platform_+/i, '');
    if (KNOWN_PLATFORM_TOOL_NAMES.has(stripped)) return stripped;
  }
  return undefined;
}

function extractBuiltinOrMcpToolName(raw?: string, allowWrapperTitle = false): string | undefined {
  for (const token of candidateToolTokens(raw, allowWrapperTitle)) {
    const lower = token.toLowerCase();
    const mapped = BUILTIN_ACP_TOOL_ALIASES[lower];
    if (mapped) return mapped;
    // 非平台 MCP 工具（如 mcp__playwright__click）：保留 mcp_ 前缀走「外部工具调用」
    if (/^mcp_+/i.test(token) && !/^mcp_+pibot[-_]platform_+/i.test(token)) {
      return token.replace(/^mcp_+/i, 'mcp_');
    }
  }
  return undefined;
}

/**
 * 将 ACP `ToolKind`、内置工具名或平台 MCP 工具名映射到已在 `TOOL_LABELS` 注册的中文工具名
 * （直聊外部智能体自身的步骤不再误兜底成 `acp_run`「委派外部智能体」）。
 */
export function mapAcpToolKindToRegisteredName(kind?: string, name?: string, title?: string): string {
  const known = extractKnownPlatformToolName(name) ?? extractKnownPlatformToolName(title, true);
  if (known) return known;
  const builtin = extractBuiltinOrMcpToolName(name) ?? extractBuiltinOrMcpToolName(title, true);
  if (builtin) return builtin;
  switch (kind) {
    case 'read':
      return 'read';
    case 'edit':
      return 'edit';
    case 'delete':
      return 'acp_delete';
    case 'move':
      return 'acp_move';
    case 'execute':
      return 'bash';
    case 'search':
      return 'grep';
    case 'fetch':
      return 'web_fetch';
    case 'think':
      return 'acp_plan';
    case 'switch_mode':
      return 'acp_switch_mode';
    default:
      return 'acp_step';
  }
}

function serializePreviewArgs(rawInput: unknown, title?: string): { args?: string; inputObj?: Record<string, unknown> } {
  const obj: Record<string, unknown> = {};
  if (title) obj.title = title;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    for (const [k, v] of Object.entries(rawInput as Record<string, unknown>)) {
      if (v !== undefined) obj[k] = v;
    }
  } else if (rawInput !== undefined) {
    obj.input = rawInput;
  }
  if (Object.keys(obj).length === 0) return {};
  try {
    const raw = JSON.stringify(obj);
    return {
      args: raw.length > 240 ? `${raw.slice(0, 239)}…` : raw,
      inputObj: obj,
    };
  } catch {
    return {};
  }
}

function mergeTrackedToolInput(existing: TrackedDirectTool, rawInput: unknown): void {
  const merged = serializePreviewArgs(rawInput, existing.title);
  if (!merged.inputObj) return;
  existing.inputObj = { ...existing.inputObj, ...merged.inputObj };
  existing.args = serializePreviewArgs(existing.inputObj, existing.title).args;
}

interface TrackedDirectTool {
  callId: string;
  toolName: string;
  title: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  durationMs?: number;
  args?: string;
  inputObj?: Record<string, unknown>;
  output?: string;
  isError?: boolean;
}

export interface AcpSavedAttachment {
  name: string;
  kind: 'image' | 'text' | 'file';
  path: string;
  storedName: string;
  url: string;
  inlineImage?: { data: string; mimeType: string };
}

export interface AcpDeferredEntry {
  kind: string;
  data: JsonValue;
  requestId?: string;
}

interface PendingDirectMessage {
  id: string;
  modelPrompt: string;
  /** ACP v1 does not support mid-turn steer, so queued items are always followUp until executed. */
  mode: 'followUp';
  displayText: string;
  origin: 'user' | 'bot' | 'system';
  fromBotId?: string;
  deferredEntry?: AcpDeferredEntry;
  reply?: MessageReply;
  savedAttachments?: AcpSavedAttachment[];
  attachments?: ThreadAttachment[];
  images?: Array<{ data: string; mimeType: string }>;
  maxWallClockSec?: number;
}

interface ActiveDirectConversation {
  botId: string;
  conversation: Conversation;
  sessionKind: AcpBridgeSessionKind;
  taskId?: string;
  queue: PendingDirectMessage[];
  currentAbort?: AbortController;
  cancelRequested: boolean;
  partial: string;
  partialThinking: string;
  toolOrder: string[];
  toolsById: Map<string, TrackedDirectTool>;
  contextTokens?: number;
  contextWindow?: number;
  routineCompletion?: RoutineCompletion;
  lastTurnResult?: { ok: boolean; text: string; error?: string; cancelled?: boolean };
  flushTimer?: ReturnType<typeof setTimeout>;
  loopPromise?: Promise<void>;
  turnSettledResolvers: Array<() => void>;
}

export interface AcpDirectChatRunnerDeps {
  harness: () => Harness;
  store: DomainStore;
  memory?: MemoryStore;
  services?: () => PluginServices | undefined;
  manager?: AcpClientManager;
  customAcpPath?: string;
  onLiveUpdate: (conversationId: string, botId: string, live: LiveStateView) => void;
  onConversationContextTokens?: (conversationId: string, contextTokens: number) => void;
}

export interface AcpDirectSendInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  displayEntry: JsonValue;
  modelPrompt: string;
  displayText: string;
  reply?: MessageReply;
  savedAttachments?: AcpSavedAttachment[];
  attachments?: ThreadAttachment[];
  images?: Array<{ data: string; mimeType: string }>;
  mode?: 'steer' | 'followUp' | 'interrupt';
}

export interface AcpSystemInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  modelPrompt: string;
  displayText: string;
  mode: 'steer' | 'followUp' | 'interrupt';
  origin: 'user' | 'bot' | 'system';
  fromBotId?: string;
  sessionKind?: AcpBridgeSessionKind;
  deferredEntry?: AcpDeferredEntry;
}

export interface AcpWorkerTurnInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  modelPrompt: string;
  displayText: string;
  sessionKind: AcpBridgeSessionKind;
  taskId: string;
  fromBotId?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface AcpWorkerTurnOutcome {
  status: 'completed' | 'failed' | 'timeout' | 'cancelled';
  text: string;
  error?: string;
  routineCompletion?: RoutineCompletion;
}

export class AcpDirectChatRunner {
  private readonly manager: AcpClientManager;
  private readonly bridge?: AcpPlatformBridge;
  private readonly runs = new Map<string, ActiveDirectConversation>();
  private readonly sessionIds = new Map<string, string>();
  private readonly lastUsageByConversation = new Map<string, { used: number; size: number }>();
  private readonly unhookCleanup: () => void;

  constructor(private readonly deps: AcpDirectChatRunnerDeps) {
    this.manager = deps.manager ?? globalAcpManager;
    this.bridge = deps.services
      ? new AcpPlatformBridge(deps.services, {
          onRoutineComplete: (conversationId, completion) => {
            const active = this.runs.get(conversationId);
            if (active) active.routineCompletion = completion;
          },
          // `send_file` 的相对路径根要与智能体自己的 cwd 一致，所以桥得读同一份 `acp.json`。
          ...(deps.customAcpPath ? { acpConfigPath: deps.customAcpPath } : {}),
        })
      : undefined;
    this.unhookCleanup = registerAcpAuthCleanupHooks({
      onCloseAll: () => {
        void this.abortAll();
      },
    });
  }

  private rememberUsage(conversationId: string, used: number, size: number): void {
    this.lastUsageByConversation.delete(conversationId);
    this.lastUsageByConversation.set(conversationId, { used, size });
    if (this.lastUsageByConversation.size > USAGE_CACHE_MAX) {
      const oldest = this.lastUsageByConversation.keys().next().value;
      if (oldest !== undefined) this.lastUsageByConversation.delete(oldest);
    }
  }

  private buildLiveView(conversationId: string, run?: ActiveDirectConversation): LiveStateView {
    const cachedUsage = this.lastUsageByConversation.get(conversationId);
    const contextTokens = run?.contextTokens ?? cachedUsage?.used;
    const contextWindow = run?.contextWindow ?? cachedUsage?.size;
    if (!run) {
      return {
        conversationId,
        running: false,
        partial: '',
        partialThinking: '',
        tools: [],
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        compactions: [],
        compactionFailure: null,
      };
    }
    const tools: LiveStateView['tools'] = run.toolOrder
      .map((callId) => run.toolsById.get(callId))
      .filter((t): t is TrackedDirectTool => Boolean(t))
      .map((t) => {
        const preview = sanitizeLiveToolArgs(t.inputObj);
        return {
          callId: t.callId,
          name: t.toolName,
          status: t.status,
          ...(preview.args ? { args: preview.args } : {}),
          ...(preview.truncated ? { argsTruncated: true } : {}),
          ...(preview.truncated && preview.chars > 0 ? { argsChars: preview.chars } : {}),
          ...(t.output !== undefined ? { output: t.output } : {}),
        };
      });
    const queue: QueuedSubmission[] = run.queue.map((item) => ({
      id: item.id,
      text: item.displayText,
      mode: item.mode,
      origin: item.origin,
      ...(item.origin === 'bot' && item.fromBotId ? { from: item.fromBotId } : {}),
      ...(item.attachments && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
    }));
    return {
      conversationId,
      running: true,
      partial: run.partial,
      partialThinking: run.partialThinking,
      tools,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(queue.length > 0 ? { queue } : {}),
      compactions: [],
      compactionFailure: null,
    };
  }

  private emitNow(conversationId: string, run?: ActiveDirectConversation, overrideBotId?: string): void {
    if (run?.flushTimer) {
      clearTimeout(run.flushTimer);
      run.flushTimer = undefined;
    }
    const botId = run?.botId ?? overrideBotId ?? '';
    if (!botId) return;
    this.deps.onLiveUpdate(conversationId, botId, this.buildLiveView(conversationId, run));
  }

  private scheduleEmit(conversationId: string, run: ActiveDirectConversation): void {
    if (run.flushTimer) return;
    run.flushTimer = setTimeout(() => {
      run.flushTimer = undefined;
      if (this.runs.get(conversationId) === run) {
        this.deps.onLiveUpdate(conversationId, run.botId, this.buildLiveView(conversationId, run));
      }
    }, LIVE_FLUSH_INTERVAL_MS);
    run.flushTimer.unref?.();
  }

  /**
   * 外部智能体在哪个目录里跑（P0 边界）：默认是 Bot 自己的工作区；配置了 `cwd` 就必须
   * **在平台数据目录（`~/.pi-bot`）之外**——唯一的例外是本 Bot 自己的工作区。
   *
   * 以前只挡 `secrets/` 和 `auth.json`，于是 `cwd` 指到别的 Bot 的 home、`bots/`、`runtime.db` 所在目录，
   * 都能把平台的配置、会话库和别的 Bot 的记忆摊给外部进程。这里按目录前缀判（含真身，符号链接绕不过去），
   * 不存在 / 不是目录也直接报错，不做「悄悄换成工作区」的降级。
   */
  private resolveWorkingDir(bot: BotConfig, agentId: string): string {
    const ownWorkspace = realpathOrResolved(this.deps.store.resolveCwd(bot));
    const cfg = loadAcpConfig(this.deps.customAcpPath).acpAgents?.[agentId];
    const configuredCwd = cfg?.cwd?.trim();
    if (!configuredCwd) return ownWorkspace;

    // 先判边界、再看存不存在：指到凭据目录 / 数据目录里的路径，哪怕目录还没建起来也是违规。
    const target = realpathOrResolved(configuredCwd);
    if (isProtectedSecretsCwd(target)) {
      throw new AcpClientError('runtime', '安全限制：禁止在平台凭据目录内运行外部 ACP 智能体');
    }
    if (isEqualOrChild(target, dataRoot()) && !isEqualOrChild(target, ownWorkspace)) {
      throw new AcpClientError(
        'runtime',
        `安全限制：外部 ACP 智能体的工作目录必须在平台数据目录之外，只有本 Bot 自己的工作区例外：${target}`,
      );
    }
    if (!isDirectory(target)) {
      throw new AcpClientError('runtime', `安全限制：外部 ACP 智能体的工作目录不存在或不是目录：${target}`);
    }
    return target;
  }

  private async readStoredSessionId(conversationId: string): Promise<string | undefined> {
    const cached = this.sessionIds.get(conversationId);
    if (cached) return cached;
    const doc = await this.deps.harness().snapshot(AppThread, conversationIdOf(conversationId), ctx);
    const stored = typeof doc?.acpSessionId === 'string' && doc.acpSessionId.trim()
      ? doc.acpSessionId.trim()
      : undefined;
    if (stored) this.sessionIds.set(conversationId, stored);
    return stored;
  }

  private async persistSessionId(conversationId: string, sessionId: string | undefined): Promise<void> {
    if (sessionId) this.sessionIds.set(conversationId, sessionId);
    else this.sessionIds.delete(conversationId);

    const cid = conversationIdOf(conversationId);
    await this.deps.harness().commit(async (tx) => {
      const doc = await tx.doc(AppThread, cid);
      if (sessionId) {
        doc.acpSessionId = sessionId;
      } else if ('acpSessionId' in doc) {
        delete doc.acpSessionId;
      }
    }, ctx);
  }

  getLiveState(conversationId: string): LiveStateView | undefined {
    const run = this.runs.get(conversationId);
    if (!run) return undefined;
    return this.buildLiveView(conversationId, run);
  }

  hasActiveRun(conversationId: string): boolean {
    return this.runs.has(conversationId);
  }

  hasQueueItem(conversationId: string, submissionId: string): boolean {
    return Boolean(this.runs.get(conversationId)?.queue.some((item) => item.id === submissionId));
  }

  queuedUserMessageCount(conversationId: string): number {
    return (
      this.runs.get(conversationId)?.queue.filter((item) => item.origin === 'user').length ?? 0
    );
  }

  /** ACP v1 cannot inject prompts mid-turn; queued ACP messages cannot switch into steer mode. */
  steerQueueItem(_conversationId: string, _submissionId: string): boolean {
    return false;
  }

  async beginEditQueueItem(conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult> {
    const run = this.runs.get(conversationId);
    if (!run) return { ok: false, reason: 'already_placed' };
    const idx = run.queue.findIndex((item) => item.id === submissionId);
    if (idx < 0) return { ok: false, reason: 'already_placed' };
    const target = run.queue[idx]!;
    if (target.origin !== 'user') return { ok: false, reason: 'not_editable' };

    const leadingIds = run.queue.slice(0, idx).map((item) => item.id);
    const trailingIds = run.queue.slice(idx + 1).map((item) => item.id);
    const attachments = visibleAttachments(target.attachments);
    const text = cleanUserMessageText(target.displayText);
    // ACP 的排队项只活在内存里，撤出后在页面上同样只靠输入框撑着：先落服务端留底再 splice，
    // 关页面 / 响应丢失之后还能从 `live.pendingQueueEdit` 恢复（N1）。
    await writeQueueEditDraft(this.deps.harness, conversationId, {
      submissionId: target.id,
      text,
      mode: 'followUp',
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(target.reply ? { reply: target.reply } : {}),
      anchor: { leadingIds, trailingIds },
    });
    run.queue.splice(idx, 1);
    this.emitNow(conversationId, run);

    return {
      ok: true,
      item: {
        submissionId: target.id,
        conversationId,
        text,
        mode: 'followUp',
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(target.reply ? { reply: target.reply } : {}),
        anchor: { leadingIds, trailingIds },
      },
    };
  }

  async reinsertEditedMessage(
    input: AcpDirectSendInput & { anchor?: QueuedEditAnchor; onlyIfBusy?: boolean },
  ): Promise<ReinsertQueueItemResult> {
    const { conversation, conversationId, bot } = input;
    const existing = this.runs.get(conversationId);
    if (!existing && input.onlyIfBusy) {
      return { ok: true, state: 'idle_rejected', conversationId };
    }

    const submissionId = `acp-${crypto.randomUUID()}`;
    const item: PendingDirectMessage = {
      id: submissionId,
      modelPrompt: input.modelPrompt,
      mode: 'followUp',
      displayText: input.displayText,
      origin: 'user',
      deferredEntry: { kind: 'app.chat', data: input.displayEntry },
      ...(input.reply ? { reply: input.reply } : {}),
      ...(input.savedAttachments ? { savedAttachments: input.savedAttachments } : {}),
      attachments: input.attachments,
      images: input.images,
    };

    if (existing) {
      let insertAt = existing.queue.length;
      const anchor = input.anchor;
      if (anchor) {
        // 降级顺序与 Pi 队列一致（N3）：原后继之前 → 原前驱之后 → 队尾。
        if (anchor.trailingIds.length > 0) {
          const trailingSet = new Set(anchor.trailingIds);
          const tIdx = existing.queue.findIndex((entry) => trailingSet.has(entry.id));
          if (tIdx >= 0) insertAt = tIdx;
        }
        if (insertAt === existing.queue.length && anchor.leadingIds.length > 0) {
          const leadingSet = new Set(anchor.leadingIds);
          for (let i = existing.queue.length - 1; i >= 0; i -= 1) {
            if (leadingSet.has(existing.queue[i]!.id)) {
              insertAt = i + 1;
              break;
            }
          }
        }
      }
      existing.queue.splice(insertAt, 0, item);
      this.emitNow(conversationId, existing);
      return {
        ok: true,
        state: 'queued',
        conversationId,
        submissionId,
        mode: 'followUp',
      };
    }

    let sessionKind: AcpBridgeSessionKind = 'dm';
    let taskId: string | undefined;
    try {
      const resolved = await sessionKindOfThread(this.deps.harness, conversationId);
      sessionKind = resolved.sessionKind;
      taskId = resolved.taskId;
    } catch (error) {
      log.warn(`reading session kind of ${conversationId} failed; falling back to dm:`, error);
    }

    this.enqueueTurn(conversation, conversationId, bot, item, 'followUp', sessionKind, taskId);
    return {
      ok: true,
      state: 'started',
      conversationId,
      submissionId,
      mode: 'followUp',
    };
  }

  cancelQueueItem(conversationId: string, submissionId: string): boolean {
    const run = this.runs.get(conversationId);
    if (!run) return false;
    const idx = run.queue.findIndex((item) => item.id === submissionId);
    if (idx < 0) return false;
    run.queue.splice(idx, 1);
    this.emitNow(conversationId, run);
    return true;
  }

  editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: QueueImageFilterOptions,
  ): boolean {
    const next = text.trim();
    if (!next) return false;
    const run = this.runs.get(conversationId);
    if (!run) return false;
    const item = run.queue.find((entry) => entry.id === submissionId);
    if (!item) return false;

    if (item.savedAttachments) {
      const kept = item.savedAttachments.filter(
        (att) => att.kind !== 'image' || shouldKeepQueuedImage(att.name, att.storedName, att.url, options),
      );
      item.savedAttachments = kept;
      const nextAttachments = kept.map(({ name, kind, url }) => ({ name, kind, url }));
      item.attachments = nextAttachments.length > 0 ? nextAttachments : undefined;
      const keptImages = kept.flatMap((att) => (att.inlineImage ? [att.inlineImage] : []));
      item.images = keptImages.length > 0 ? keptImages : undefined;
      const display = displayMessage(
        next,
        kept.map(({ name, kind }) => ({ name, kind })),
      );
      const attachmentsNote =
        kept.length > 0 ? `\n\n附件本地路径：\n${kept.map((att) => `- ${att.path}`).join('\n')}` : '';
      item.displayText = display;
      item.modelPrompt = `${item.reply ? replyContext(item.reply) : ''}${next}${attachmentsNote}`;
      this.syncDeferredEntry(item, display, item.attachments);
    } else {
      const keptAttachments = (item.attachments ?? []).filter(
        (att) => att.kind !== 'image' || shouldKeepQueuedImage(att.name, path.basename(att.url), att.url, options),
      );
      item.attachments = keptAttachments.length > 0 ? keptAttachments : undefined;
      const display = displayMessage(
        next,
        keptAttachments.map(({ name, kind }) => ({ name, kind: kind === 'image' ? ('image' as const) : ('file' as const) })),
      );
      item.displayText = display;
      item.modelPrompt = `${item.reply ? replyContext(item.reply) : ''}${next}`;
      this.syncDeferredEntry(item, display, item.attachments);
    }

    this.emitNow(conversationId, run);
    return true;
  }

  private syncDeferredEntry(
    item: PendingDirectMessage,
    text: string,
    attachments?: ThreadAttachment[],
  ): void {
    const raw = item.deferredEntry?.data;
    if (!item.deferredEntry || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const nextData: Record<string, JsonValue> = { ...(raw as Record<string, JsonValue>), text };
    if (attachments && attachments.length > 0) {
      nextData.attachments = attachments.map((att) => ({
        name: att.name,
        kind: att.kind,
        url: att.url,
      })) as unknown as JsonValue;
    } else {
      delete nextData.attachments;
    }
    item.deferredEntry = { ...item.deferredEntry, data: nextData };
  }

  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    const run = this.runs.get(conversationId);
    if (!run) return false;
    const idx = run.queue.findIndex((item) => item.id === submissionId);
    if (idx < 0) return false;
    const [target] = run.queue.splice(idx, 1);
    run.queue.unshift(target!);
    this.emitNow(conversationId, run);
    await this.abort(conversationId);
    return true;
  }

  private enqueueTurn(
    conversation: Conversation,
    conversationId: string,
    bot: BotConfig,
    item: PendingDirectMessage,
    mode: 'steer' | 'followUp' | 'interrupt' | undefined,
    sessionKind: AcpBridgeSessionKind,
    taskId?: string,
  ): ActiveDirectConversation {
    const existing = this.runs.get(conversationId);
    if (existing) {
      if (mode === 'interrupt') {
        existing.cancelRequested = true;
        existing.currentAbort?.abort();
        existing.queue.unshift(item);
      } else {
        existing.queue.push(item);
      }
      this.emitNow(conversationId, existing);
      return existing;
    }

    const active: ActiveDirectConversation = {
      botId: bot.id,
      conversation,
      sessionKind,
      ...(taskId ? { taskId } : {}),
      queue: [item],
      cancelRequested: false,
      partial: '',
      partialThinking: '',
      toolOrder: [],
      toolsById: new Map(),
      turnSettledResolvers: [],
    };
    this.runs.set(conversationId, active);
    // Let drainLoop shift the first item and emit live state synchronously before any await,
    // avoiding a momentary phantom queued badge when the conversation was idle.
    active.loopPromise = this.drainLoop(conversationId, active);
    return active;
  }

  async sendMessage(
    input: AcpDirectSendInput,
  ): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
    const { conversation, conversationId, bot } = input;
    const submissionId = `acp-${crypto.randomUUID()}`;

    const item: PendingDirectMessage = {
      id: submissionId,
      modelPrompt: input.modelPrompt,
      mode: 'followUp',
      displayText: input.displayText,
      origin: 'user',
      deferredEntry: { kind: 'app.chat', data: input.displayEntry },
      ...(input.reply ? { reply: input.reply } : {}),
      ...(input.savedAttachments ? { savedAttachments: input.savedAttachments } : {}),
      attachments: input.attachments,
      images: input.images,
    };

    // P0：会话种类不能写死 `dm`——用户在工单 / 分身 / 定时执行会话里插一句话，那条路径以前会把 ACP 工具的
    // DM 全集（派单、开分身、改定时任务）重新发给模型。按会话文档反查，读不到才退回 `dm`。
    let sessionKind: AcpBridgeSessionKind = 'dm';
    let taskId: string | undefined;
    try {
      const resolved = await sessionKindOfThread(this.deps.harness, conversationId);
      sessionKind = resolved.sessionKind;
      taskId = resolved.taskId;
    } catch (error) {
      log.warn(`reading session kind of ${conversationId} failed; falling back to dm:`, error);
    }

    this.enqueueTurn(conversation, conversationId, bot, item, input.mode, sessionKind, taskId);
    return { conversationId, submissionId, interruptedTasks: 0 };
  }

  enqueueSystemInput(input: AcpSystemInput): { conversationId: string; submissionId: string } {
    const submissionId = `acp-${crypto.randomUUID()}`;
    const item: PendingDirectMessage = {
      id: submissionId,
      modelPrompt: input.modelPrompt,
      mode: 'followUp',
      displayText: input.displayText,
      origin: input.origin,
      fromBotId: input.fromBotId,
      ...(input.deferredEntry ? { deferredEntry: input.deferredEntry } : {}),
    };
    this.enqueueTurn(
      input.conversation,
      input.conversationId,
      input.bot,
      item,
      input.mode,
      input.sessionKind ?? 'dm',
    );
    return { conversationId: input.conversationId, submissionId };
  }

  async runWorkerTurn(input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome> {
    const submissionId = `acp-work-${crypto.randomUUID()}`;
    const timeoutMs = Math.max(1000, Math.floor(input.timeoutMs));
    const item: PendingDirectMessage = {
      id: submissionId,
      modelPrompt: input.modelPrompt,
      mode: 'followUp',
      displayText: input.displayText,
      origin: 'bot',
      fromBotId: input.fromBotId,
      maxWallClockSec: Math.max(1, Math.ceil(timeoutMs / 1000)) + 1,
    };

    const active = this.enqueueTurn(
      input.conversation,
      input.conversationId,
      input.bot,
      item,
      'followUp',
      input.sessionKind,
      input.taskId,
    );

    let timedOut = false;
    let externallyAborted = Boolean(input.signal?.aborted);

    const stopRun = () => {
      active.queue.length = 0;
      active.cancelRequested = true;
      active.currentAbort?.abort();
    };

    const onAbort = () => {
      externallyAborted = true;
      stopRun();
    };

    if (externallyAborted) {
      stopRun();
    } else {
      input.signal?.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      stopRun();
    }, timeoutMs);
    timer.unref?.();

    try {
      await active.loopPromise;
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
    }

    if (timedOut) {
      return { status: 'timeout', text: '', error: '任务超时，已停止。' };
    }
    if (externallyAborted || input.signal?.aborted || active.lastTurnResult?.cancelled) {
      return { status: 'cancelled', text: active.lastTurnResult?.text ?? '' };
    }
    if (active.lastTurnResult?.ok) {
      return {
        status: 'completed',
        text: active.lastTurnResult.text,
        ...(active.routineCompletion ? { routineCompletion: active.routineCompletion } : {}),
      };
    }
    return {
      status: 'failed',
      text: '',
      error: active.lastTurnResult?.error || 'ACP 任务执行失败',
    };
  }

  private resolveTurnWaiters(run: ActiveDirectConversation): void {
    const waiters = run.turnSettledResolvers.splice(0, run.turnSettledResolvers.length);
    for (const resolve of waiters) resolve();
  }

  private async drainLoop(conversationId: string, run: ActiveDirectConversation): Promise<void> {
    try {
      while (run.queue.length > 0 && this.runs.get(conversationId) === run) {
        const nextItem = run.queue.shift()!;
        run.cancelRequested = false;
        run.partial = '';
        run.partialThinking = '';
        run.toolOrder = [];
        run.toolsById.clear();
        run.routineCompletion = undefined;
        const abortController = new AbortController();
        run.currentAbort = abortController;
        this.emitNow(conversationId, run);

        await this.writeDeferredEntry(run, nextItem);
        if (run.cancelRequested || abortController.signal.aborted) {
          await this.recordCancelledNote(run);
          run.currentAbort = undefined;
          this.resolveTurnWaiters(run);
          continue;
        }

        await this.executeOneTurn(conversationId, run, nextItem, abortController);

        run.currentAbort = undefined;
        this.resolveTurnWaiters(run);
      }
    } catch (error) {
      log.warn(`ACP direct loop error for ${conversationId}:`, error);
    } finally {
      if (run.flushTimer) {
        clearTimeout(run.flushTimer);
        run.flushTimer = undefined;
      }
      this.resolveTurnWaiters(run);
      if (this.runs.get(conversationId) === run) {
        this.runs.delete(conversationId);
        this.emitNow(conversationId, undefined, run.botId);
      }
    }
  }

  private async writeDeferredEntry(
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
  ): Promise<void> {
    if (!item.deferredEntry) return;
    const raw = item.deferredEntry.data;
    const data =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? ({ ...(raw as Record<string, JsonValue>), at: Date.now() } as JsonValue)
        : raw;
    await run.conversation.submit(
      {
        type: 'write',
        ...(item.deferredEntry.requestId ? { requestId: item.deferredEntry.requestId } : {}),
        entry: { kind: item.deferredEntry.kind, data },
      },
      ctx,
    );
  }

  private async recordCancelledNote(run: ActiveDirectConversation): Promise<void> {
    await run.conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'app.note',
          data: { text: '已停止外部 ACP 智能体执行', level: 'warn', at: Date.now() },
        },
      },
      ctx,
    );
    run.lastTurnResult = { ok: false, text: run.partial, cancelled: true };
  }

  private async executeOneTurn(
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    abortController: AbortController,
  ): Promise<void> {
    const bot = this.deps.store.getBot(run.botId);
    const agentId = bot?.acpAgentId?.trim();
    if (!bot || !agentId) {
      await run.conversation.submit(
        {
          type: 'write',
          entry: {
            kind: 'app.acp-reply',
            data: { text: '', error: '该智能体未绑定有效的外部 ACP 智能体', at: Date.now() },
          },
        },
        ctx,
      );
      return;
    }

    let cwd: string;
    try {
      cwd = this.resolveWorkingDir(bot, agentId);
    } catch (err) {
      await run.conversation.submit(
        {
          type: 'write',
          entry: {
            kind: 'app.acp-reply',
            data: {
              text: '',
              error: err instanceof Error ? err.message : String(err),
              agentId,
              at: Date.now(),
            },
          },
        },
        ctx,
      );
      return;
    }

    const startedAt = Date.now();
    let firstChunkAt: number | undefined;
    let storedSessionId = await this.readStoredSessionId(conversationId);
    // 每一轮都按会话文档重新定身份：入队时那个值只是缓存，它决定了这一轮能看到哪些工具。
    const session = await sessionKindOfThread(this.deps.harness, conversationId).catch((error) => {
      log.warn(`reading session kind of ${conversationId} failed; using the queued one:`, error);
      return { sessionKind: run.sessionKind, ...(run.taskId ? { taskId: run.taskId } : {}) };
    });
    run.sessionKind = session.sessionKind;
    const turnTaskId = session.taskId ?? run.taskId;
    let mcpServers: McpServer[] | undefined;
    if (this.bridge && this.deps.services?.()) {
      try {
        const server = await this.bridge.getOrCreateSessionServer({
          botId: bot.id,
          conversationId,
          sessionKind: session.sessionKind,
        });
        mcpServers = [server];
        // 等审批的远程命令要跟着这一轮的中止一起收，不能等满 5 分钟。
        this.bridge.trackTurnAbort(conversationId, abortController.signal);
      } catch (err) {
        log.warn(`failed to start ACP platform MCP bridge for ${conversationId}:`, err);
      }
    }

    const buildSystemPrompt = () =>
      buildAcpPlatformSystemPrompt({
        bot,
        store: this.deps.store,
        memory: this.deps.memory,
        sessionKind: session.sessionKind,
        taskId: turnTaskId,
        fromBotId: item.fromBotId,
      });

    const runWithSession = async (sessionIdToUse?: string) => {
      return await this.manager.runPrompt({
        agentId,
        prompt: item.modelPrompt,
        cwd,
        sessionId: sessionIdToUse,
        sessionScope: conversationId,
        model: bot.acpModel,
        thinkingLevel: bot.acpThinkingLevel,
        ...(item.maxWallClockSec ? { maxWallClockSec: item.maxWallClockSec } : {}),
        ...(!sessionIdToUse ? { systemPromptAppend: buildSystemPrompt() } : {}),
        ...(mcpServers ? { mcpServers } : {}),
        ...(this.bridge
          ? { bindActivity: (control) => this.bridge!.trackTurnActivity(conversationId, control) }
          : {}),
        ...(item.images && item.images.length > 0 ? { images: item.images } : {}),
        signal: abortController.signal,
        customPath: this.deps.customAcpPath,
        onUpdate: (ev) => {
          if (this.runs.get(conversationId) !== run) return;
          if (ev.type === 'text') {
            if (firstChunkAt === undefined) firstChunkAt = Date.now();
            run.partial += ev.text;
            this.scheduleEmit(conversationId, run);
          } else if (ev.type === 'thinking') {
            if (firstChunkAt === undefined) firstChunkAt = Date.now();
            run.partialThinking += ev.text;
            this.scheduleEmit(conversationId, run);
          } else if (ev.type === 'usage') {
            run.contextTokens = ev.used;
            run.contextWindow = ev.size;
            this.rememberUsage(conversationId, ev.used, ev.size);
            this.deps.onConversationContextTokens?.(conversationId, ev.used);
            this.scheduleEmit(conversationId, run);
          } else if (ev.type === 'tool_call') {
            if (firstChunkAt === undefined) firstChunkAt = Date.now();
            const serialized = serializePreviewArgs(ev.rawInput, ev.title);
            const existing = run.toolsById.get(ev.callId);
            const mappedName = mapAcpToolKindToRegisteredName(ev.kind, ev.name, ev.title);
            if (!existing) {
              run.toolOrder.push(ev.callId);
              run.toolsById.set(ev.callId, {
                callId: ev.callId,
                toolName: mappedName,
                title: ev.title || ev.name || '外部步骤',
                status: ev.status === 'failed' ? 'error' : ev.status === 'completed' ? 'done' : 'running',
                startedAt: Date.now(),
                args: serialized.args,
                inputObj: serialized.inputObj,
              });
            } else {
              existing.title = ev.title || existing.title;
              if (ev.rawInput !== undefined) mergeTrackedToolInput(existing, ev.rawInput);
              if (ev.status === 'completed') existing.status = 'done';
              else if (ev.status === 'failed') {
                existing.status = 'error';
                existing.isError = true;
              }
            }
            this.emitNow(conversationId, run);
          } else if (ev.type === 'tool_call_update') {
            const existing = run.toolsById.get(ev.callId);
            const mappedName = mapAcpToolKindToRegisteredName(ev.kind, ev.name, ev.title);
            if (!existing) {
              run.toolOrder.push(ev.callId);
              const title = ev.title || ev.name || '外部步骤';
              const serialized = serializePreviewArgs(ev.rawInput, title);
              run.toolsById.set(ev.callId, {
                callId: ev.callId,
                toolName: mappedName,
                title,
                status: ev.status === 'failed' ? 'error' : ev.status === 'completed' ? 'done' : 'running',
                startedAt: Date.now(),
                output: ev.output,
                isError: ev.isError,
                args: serialized.args,
                inputObj: serialized.inputObj ?? { title },
              });
            } else {
              if (ev.title) existing.title = ev.title;
              if (ev.rawInput !== undefined) mergeTrackedToolInput(existing, ev.rawInput); else if (ev.title && existing.inputObj) {
                existing.inputObj.title = ev.title;
              }
              if (ev.kind || ev.name || ev.title) {
                const updatedName = mapAcpToolKindToRegisteredName(ev.kind, ev.name, ev.title);
                if (updatedName !== 'acp_step' || ev.kind) existing.toolName = updatedName;
              }
              if (ev.output !== undefined) existing.output = ev.output;
              if (ev.isError) existing.isError = true;
              if (ev.status === 'failed') {
                existing.status = 'error';
                existing.isError = true;
                existing.durationMs = Math.max(0, Date.now() - existing.startedAt);
              } else if (ev.status === 'completed') {
                existing.status = 'done';
                existing.durationMs = Math.max(0, Date.now() - existing.startedAt);
              }
            }
            this.emitNow(conversationId, run);
          }
        },
      });
    };

    try {
      let result;
      try {
        result = await runWithSession(storedSessionId);
      } catch (firstErr) {
        const canRetryFresh =
          Boolean(storedSessionId) &&
          !run.partial &&
          !run.partialThinking &&
          run.toolOrder.length === 0 &&
          firstErr instanceof AcpClientError &&
          firstErr.code === 'runtime';
        if (!canRetryFresh) throw firstErr;
        await this.persistSessionId(conversationId, undefined);
        storedSessionId = undefined;
        result = await runWithSession(undefined);
      }

      if (result.sessionId && result.sessionId !== storedSessionId) {
        await this.persistSessionId(conversationId, result.sessionId);
      }

      const settledAt = Date.now();
      for (const callId of run.toolOrder) {
        const tool = run.toolsById.get(callId);
        if (!tool) continue;
        const durationMs = tool.durationMs ?? Math.max(0, settledAt - tool.startedAt);
        await run.conversation.submit(
          {
            type: 'write',
            entry: {
              kind: 'app.acp-tool',
              data: {
                callId: tool.callId,
                toolName: tool.toolName,
                title: tool.title,
                output: tool.output ?? '',
                ...(tool.isError ? { isError: true } : {}),
                durationMs,
                ...(tool.inputObj ? { input: tool.inputObj as JsonValue } : {}),
                at: settledAt,
              },
            },
          },
          ctx,
        );
      }

      const durationMs = Math.max(0, settledAt - startedAt);
      const ttftMs = firstChunkAt !== undefined ? Math.max(0, firstChunkAt - startedAt) : undefined;
      const finalText =
        result.text ||
        run.routineCompletion?.summary ||
        (run.toolOrder.length > 0 ? '已完成外部操作。' : '');
      const usage =
        result.usage ??
        (run.contextTokens !== undefined && run.contextWindow !== undefined
          ? { used: run.contextTokens, size: run.contextWindow }
          : undefined);
      if (usage) {
        this.rememberUsage(conversationId, usage.used, usage.size);
        this.deps.onConversationContextTokens?.(conversationId, usage.used);
      }
      await run.conversation.submit(
        {
          type: 'write',
          entry: {
            kind: 'app.acp-reply',
            data: {
              text: finalText,
              ...(result.thinking ? { thinking: result.thinking } : {}),
              agentId,
              sessionId: result.sessionId,
              ...(bot.acpModel ? { model: bot.acpModel } : {}),
              stopReason: result.stopReason,
              durationMs,
              ...(ttftMs !== undefined ? { ttftMs } : {}),
              ...(run.toolOrder.length > 0 ? { toolCallCount: run.toolOrder.length } : {}),
              ...(usage ? { contextTokens: usage.used, contextWindow: usage.size } : {}),
              at: settledAt,
            },
          },
        },
        ctx,
      );
      run.lastTurnResult = { ok: true, text: finalText };
    } catch (error) {
      const isCancelled =
        run.cancelRequested ||
        abortController.signal.aborted ||
        (error instanceof AcpClientError && error.code === 'cancelled');

      if (isCancelled) {
        const usage =
          run.contextTokens !== undefined && run.contextWindow !== undefined
            ? { used: run.contextTokens, size: run.contextWindow }
            : undefined;
        if (run.partial.trim()) {
          await run.conversation.submit(
            {
              type: 'write',
              entry: {
                kind: 'app.acp-reply',
                data: {
                  text: run.partial,
                  ...(run.partialThinking ? { thinking: run.partialThinking } : {}),
                  agentId,
                  stopReason: 'cancelled',
                  durationMs: Math.max(0, Date.now() - startedAt),
                  ...(usage ? { contextTokens: usage.used, contextWindow: usage.size } : {}),
                  at: Date.now(),
                },
              },
            },
            ctx,
          );
          run.lastTurnResult = { ok: false, text: run.partial, cancelled: true };
        } else {
          await this.recordCancelledNote(run);
        }
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      await run.conversation.submit(
        {
          type: 'write',
          entry: {
            kind: 'app.acp-reply',
            data: {
              text: '',
              error: message,
              agentId,
              at: Date.now(),
            },
          },
        },
        ctx,
      );
      run.lastTurnResult = { ok: false, text: '', error: message };
    } finally {
      this.bridge?.clearTurnAbort(conversationId, abortController.signal);
    }
  }

  async abort(conversationId: string): Promise<void> {
    const run = this.runs.get(conversationId);
    if (!run) return;
    run.cancelRequested = true;
    run.currentAbort?.abort();
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, ABORT_WAIT_TIMEOUT_MS);
      timer.unref?.();
      run.turnSettledResolvers.push(finish);
      if (!run.currentAbort) finish();
    });
  }

  async resetSession(conversationId: string, bot: BotConfig): Promise<void> {
    const run = this.runs.get(conversationId);
    if (run) {
      run.queue.length = 0;
      await this.abort(conversationId);
      await run.loopPromise?.catch(() => {});
    }
    this.lastUsageByConversation.delete(conversationId);
    this.bridge?.revokeConversation(conversationId);
    const oldSessionId = await this.readStoredSessionId(conversationId);
    if (oldSessionId && bot.acpAgentId) {
      await this.manager.evictSession(bot.acpAgentId, oldSessionId, conversationId);
    }
    await this.persistSessionId(conversationId, undefined);
  }

  async abortAll(): Promise<void> {
    const ids = [...this.runs.keys()];
    for (const id of ids) {
      const run = this.runs.get(id);
      if (run) {
        run.queue.length = 0;
      }
    }
    await Promise.all(ids.map((id) => this.abort(id)));
    await this.bridge?.dispose();
  }

  dispose(): void {
    this.unhookCleanup();
    void this.bridge?.dispose();
  }
}
