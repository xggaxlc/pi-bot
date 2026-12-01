import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation, Harness } from '@earendil-works/pi-durable';
import { PATHS } from '../config.js';
import type { LiveStateView, QueuedSubmission, ThreadAttachment } from '../contracts/thread.js';
import { loadAcpConfig } from '../domain/acp-config.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import {
  AcpClientError,
  AcpClientManager,
  globalAcpManager,
  registerAcpAuthCleanupHooks,
} from './acp-manager.js';
import { AppThread } from './docs.js';
import { conversationIdOf } from './ids.js';
import { sanitizeLiveToolArgs } from './live-view-entry-helpers.js';

const log = createLogger('acp-direct');
const ctx = BACKGROUND_CONTEXT;
const LIVE_FLUSH_INTERVAL_MS = 60;
const ABORT_WAIT_TIMEOUT_MS = 5000;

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

/**
 * 将 ACP `ToolKind` 映射到已在 `TOOL_LABELS` 注册的中文工具名（确保工具标签门禁与 UI 展示一致）。
 */
export function mapAcpToolKindToRegisteredName(kind?: string): string {
  switch (kind) {
    case 'read':
      return 'read';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'execute':
      return 'bash';
    case 'search':
      return 'grep';
    case 'fetch':
      return 'web_fetch';
    default:
      return 'acp_run';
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

interface PendingDirectMessage {
  id: string;
  modelPrompt: string;
  mode: 'steer' | 'followUp';
  displayText: string;
  attachments?: ThreadAttachment[];
}

interface ActiveDirectConversation {
  botId: string;
  conversation: Conversation;
  queue: PendingDirectMessage[];
  currentAbort?: AbortController;
  cancelRequested: boolean;
  partial: string;
  partialThinking: string;
  toolOrder: string[];
  toolsById: Map<string, TrackedDirectTool>;
  flushTimer?: ReturnType<typeof setTimeout>;
  loopPromise?: Promise<void>;
  turnSettledResolvers: Array<() => void>;
}

export interface AcpDirectChatRunnerDeps {
  harness: () => Harness;
  store: DomainStore;
  manager?: AcpClientManager;
  customAcpPath?: string;
  onLiveUpdate: (conversationId: string, botId: string, live: LiveStateView) => void;
}

export interface AcpDirectSendInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  displayEntry: JsonValue;
  modelPrompt: string;
  displayText: string;
  attachments?: ThreadAttachment[];
  mode?: 'steer' | 'followUp' | 'interrupt';
}

export class AcpDirectChatRunner {
  private readonly manager: AcpClientManager;
  private readonly runs = new Map<string, ActiveDirectConversation>();
  private readonly sessionIds = new Map<string, string>();
  private readonly unhookCleanup: () => void;

  constructor(private readonly deps: AcpDirectChatRunnerDeps) {
    this.manager = deps.manager ?? globalAcpManager;
    this.unhookCleanup = registerAcpAuthCleanupHooks({
      onCloseAll: () => {
        void this.abortAll();
      },
    });
  }

  private buildLiveView(conversationId: string, run?: ActiveDirectConversation): LiveStateView {
    if (!run) {
      return {
        conversationId,
        running: false,
        partial: '',
        partialThinking: '',
        tools: [],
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
      origin: 'user',
      ...(item.attachments && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
    }));
    return {
      conversationId,
      running: true,
      partial: run.partial,
      partialThinking: run.partialThinking,
      tools,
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

  private resolveWorkingDir(bot: BotConfig, agentId: string): string {
    const cfg = loadAcpConfig(this.deps.customAcpPath).acpAgents?.[agentId];
    const configuredCwd = cfg?.cwd?.trim();
    if (configuredCwd) {
      if (isProtectedSecretsCwd(configuredCwd)) {
        throw new AcpClientError('runtime', '安全限制：禁止在平台凭据目录内运行外部 ACP 智能体');
      }
      return path.resolve(configuredCwd);
    }
    return this.deps.store.resolveCwd(bot);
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

  queuedUserMessageCount(conversationId: string): number {
    return this.runs.get(conversationId)?.queue.length ?? 0;
  }

  async sendMessage(
    input: AcpDirectSendInput,
  ): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
    const { conversation, conversationId, bot } = input;
    const submissionId = `acp-${crypto.randomUUID()}`;

    await conversation.submit(
      {
        type: 'write',
        entry: { kind: 'app.chat', data: input.displayEntry },
      },
      ctx,
    );

    const existing = this.runs.get(conversationId);
    const item: PendingDirectMessage = {
      id: submissionId,
      modelPrompt: input.modelPrompt,
      mode: input.mode === 'steer' ? 'steer' : 'followUp',
      displayText: input.displayText,
      attachments: input.attachments,
    };

    if (existing) {
      if (input.mode === 'interrupt') {
        existing.cancelRequested = true;
        existing.currentAbort?.abort();
        existing.queue.unshift(item);
      } else {
        existing.queue.push(item);
      }
      this.emitNow(conversationId, existing);
      return { conversationId, submissionId, interruptedTasks: 0 };
    }

    const active: ActiveDirectConversation = {
      botId: bot.id,
      conversation,
      queue: [item],
      cancelRequested: false,
      partial: '',
      partialThinking: '',
      toolOrder: [],
      toolsById: new Map(),
      turnSettledResolvers: [],
    };
    this.runs.set(conversationId, active);
    this.emitNow(conversationId, active);
    active.loopPromise = this.drainLoop(conversationId, active);
    return { conversationId, submissionId, interruptedTasks: 0 };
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
        const abortController = new AbortController();
        run.currentAbort = abortController;
        this.emitNow(conversationId, run);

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

    const runWithSession = async (sessionIdToUse?: string) => {
      return await this.manager.runPrompt({
        agentId,
        prompt: item.modelPrompt,
        cwd,
        sessionId: sessionIdToUse,
        model: bot.acpModel,
        thinkingLevel: bot.acpThinkingLevel,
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
          } else if (ev.type === 'tool_call') {
            if (firstChunkAt === undefined) firstChunkAt = Date.now();
            const serialized = serializePreviewArgs(ev.rawInput, ev.title);
            const existing = run.toolsById.get(ev.callId);
            const mappedName = mapAcpToolKindToRegisteredName(ev.kind);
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
              if (ev.status === 'completed') existing.status = 'done';
              else if (ev.status === 'failed') {
                existing.status = 'error';
                existing.isError = true;
              }
            }
            this.emitNow(conversationId, run);
          } else if (ev.type === 'tool_call_update') {
            const existing = run.toolsById.get(ev.callId);
            const mappedName = mapAcpToolKindToRegisteredName(ev.kind);
            if (!existing) {
              run.toolOrder.push(ev.callId);
              const title = ev.title || ev.name || '外部步骤';
              run.toolsById.set(ev.callId, {
                callId: ev.callId,
                toolName: mappedName,
                title,
                status: ev.status === 'failed' ? 'error' : ev.status === 'completed' ? 'done' : 'running',
                startedAt: Date.now(),
                output: ev.output,
                isError: ev.isError,
                args: serializePreviewArgs(undefined, title).args,
                inputObj: { title },
              });
            } else {
              if (ev.title) existing.title = ev.title;
              if (ev.kind) existing.toolName = mappedName;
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
      const finalText = result.text || (run.toolOrder.length > 0 ? '已完成外部操作。' : '');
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
              at: settledAt,
            },
          },
        },
        ctx,
      );
    } catch (error) {
      const isCancelled =
        run.cancelRequested ||
        abortController.signal.aborted ||
        (error instanceof AcpClientError && error.code === 'cancelled');

      if (isCancelled) {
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
                  at: Date.now(),
                },
              },
            },
            ctx,
          );
        } else {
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
    const oldSessionId = await this.readStoredSessionId(conversationId);
    if (oldSessionId && bot.acpAgentId) {
      await this.manager.evictSession(bot.acpAgentId, oldSessionId);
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
  }

  dispose(): void {
    this.unhookCleanup();
  }
}
