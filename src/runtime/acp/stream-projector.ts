import type { ModelRef, ThinkingLevel } from '../../domain/types.js';
import type { LiveStateView, QueuedSubmission, ThreadAttachment } from '../../contracts/thread.js';
import type { AcpPromptStreamEvent } from '../acp-manager.js';
import { sanitizeLiveToolArgs } from '../live-view/entry-helpers.js';
import { unwrapDeferExecuteToolInput } from './deferred-tool.js';
import {
  mapAcpToolKindToRegisteredName,
  mergeTrackedToolInput,
  serializePreviewArgs,
} from './tool-mapping.js';
import {
  isShellToolCall,
  parseExitCodeOnlyOutput,
  shellTerminalFailure,
  shouldReplaceToolOutput,
} from './tool-result-fidelity.js';

const LIVE_FLUSH_INTERVAL_MS = 60;
const USAGE_CACHE_MAX = 256;

function shouldUpdateTrackedToolName(
  current: string,
  next: string,
  evKind?: string,
  evName?: string,
): boolean {
  if (next !== 'acp_step') {
    if (next === 'mcp_call' && current !== 'acp_step' && current !== 'mcp_call') {
      return false;
    }
    if (current === 'acp_compact' && next === 'acp_plan' && !evName?.trim()) {
      return false;
    }
    return true;
  }
  return Boolean(evKind && evKind !== 'other');
}

function shouldStoreInitialToolOutput(tool: TrackedDirectTool, output: string, kind?: string): boolean {
  if (output.trim() !== '' && parseExitCodeOnlyOutput(output) === undefined) return true;
  if (!isShellToolCall({ toolName: tool.toolName, rawName: tool.rawName, kind, inputObj: tool.inputObj }) && kind) {
    return true;
  }
  return !(output.trim() === '' || parseExitCodeOnlyOutput(output) === 0);
}

function applyToolResultFidelity(
  tool: TrackedDirectTool,
  ev: { status?: string; kind?: string; name?: string; rawInput?: unknown; isError?: boolean },
  output: string | undefined,
): void {
  if (tool.isError) {
    tool.status = 'error';
    return;
  }
  if (
    ev.isError ||
    shellTerminalFailure({
      status: ev.status === 'failed' ? 'failed' : ev.status ?? (tool.status === 'done' ? 'completed' : undefined),
      output: output ?? tool.output,
      kind: ev.kind,
      name: ev.name,
      toolName: tool.toolName,
      rawName: tool.rawName,
      rawInput: ev.rawInput,
      inputObj: tool.inputObj,
    })
  ) {
    tool.isError = true;
    tool.status = 'error';
  }
}

export interface TrackedDirectTool {
  callId: string;
  toolName: string;
  rawName?: string;
  title: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  durationMs?: number;
  args?: string;
  inputObj?: Record<string, unknown>;
  output?: string;
  isError?: boolean;
}

export interface ProjectableQueueItem {
  id: string;
  clientSubmissionId?: string;
  displayText: string;
  mode: 'followUp';
  origin: 'user' | 'bot' | 'system';
  fromBotId?: string;
  attachments?: ThreadAttachment[];
}

export interface ProjectableDirectRun {
  botId: string;
  queue: ReadonlyArray<ProjectableQueueItem>;
  partial: string;
  partialThinking: string;
  statusHint?: string;
  toolOrder: string[];
  toolsById: Map<string, TrackedDirectTool>;
  contextTokens?: number;
  contextWindow?: number;
  model?: ModelRef;
  thinkingLevel?: ThinkingLevel;
  flushTimer?: ReturnType<typeof setTimeout>;
  /** 最近一次 ACP 流事件的时刻（ms）；空闲看门狗据此续期（见 `runWorkerTurn`）。 */
  lastActivityAt?: number;
}

export interface AcpStreamProjectorDeps {
  onLiveUpdate: (conversationId: string, botId: string, live: LiveStateView) => void;
  onConversationContextTokens?: (conversationId: string, contextTokens: number) => void;
  isCurrentRun: (conversationId: string, run: ProjectableDirectRun) => boolean;
}

export type AcpToolStreamEvent = Extract<AcpPromptStreamEvent, { type: 'tool_call' | 'tool_call_update' }>;

export interface AcpStreamProjectorHooks {
  /**
   * Return true to ignore events for a tool call that has already been persisted.
   * ACP protocol premise: `completed`/`failed` is terminal, so late updates for the same callId are ignored.
   */
  shouldSkipToolEvent?: (callId: string) => boolean;
  /** Called synchronously before applying a tool event; callers flush pending text/thinking at material boundaries. */
  beforeToolEvent?: (conversationId: string, run: ProjectableDirectRun, ev: AcpToolStreamEvent) => void;
  /** Called synchronously after updating a tracked tool; return true to remove it from live view tools. */
  onToolUpdated?: (
    conversationId: string,
    run: ProjectableDirectRun,
    tool: TrackedDirectTool,
    ev: AcpToolStreamEvent,
  ) => boolean;
}

// Accepted trade-off (P2-6): live removal happens synchronously while transcript persistence runs asynchronously
// through `writeChain`, leaving a few-millisecond window before the committed entry appears in the view.
function removeTrackedTool(run: ProjectableDirectRun, callId: string): void {
  run.toolsById.delete(callId);
  const idx = run.toolOrder.indexOf(callId);
  if (idx >= 0) run.toolOrder.splice(idx, 1);
}

export class AcpStreamProjector {
  private readonly lastUsageByConversation = new Map<string, { used: number; size: number }>();

  constructor(private readonly deps: AcpStreamProjectorDeps) {}

  rememberUsage(conversationId: string, used: number, size: number): void {
    this.lastUsageByConversation.delete(conversationId);
    this.lastUsageByConversation.set(conversationId, { used, size });
    if (this.lastUsageByConversation.size > USAGE_CACHE_MAX) {
      const oldest = this.lastUsageByConversation.keys().next().value;
      if (oldest !== undefined) this.lastUsageByConversation.delete(oldest);
    }
  }

  recordUsage(conversationId: string, used: number, size: number): void {
    this.rememberUsage(conversationId, used, size);
    this.deps.onConversationContextTokens?.(conversationId, used);
  }

  clearUsage(conversationId: string): void {
    this.lastUsageByConversation.delete(conversationId);
  }

  buildLiveView(conversationId: string, run?: ProjectableDirectRun): LiveStateView {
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
        const deferred = unwrapDeferExecuteToolInput(t.rawName, t.inputObj);
        const preview = sanitizeLiveToolArgs(deferred ? deferred.params : t.inputObj);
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
      ...(item.clientSubmissionId ? { clientSubmissionId: item.clientSubmissionId } : {}),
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
      ...(run.statusHint ? { statusHint: run.statusHint } : {}),
      tools,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(run.model ? { model: run.model } : {}),
      ...(run.thinkingLevel ? { thinkingLevel: run.thinkingLevel } : {}),
      ...(queue.length > 0 ? { queue } : {}),
      compactions: [],
      compactionFailure: null,
    };
  }

  clearFlushTimer(run: ProjectableDirectRun): void {
    if (run.flushTimer) {
      clearTimeout(run.flushTimer);
      run.flushTimer = undefined;
    }
  }

  setStatusHint(conversationId: string, run: ProjectableDirectRun, hint: string | undefined): void {
    if (run.statusHint === hint) return;
    run.statusHint = hint;
    if (this.deps.isCurrentRun(conversationId, run)) this.emitNow(conversationId, run);
  }

  emitNow(conversationId: string, run?: ProjectableDirectRun, overrideBotId?: string): void {
    if (run) this.clearFlushTimer(run);
    const botId = run?.botId ?? overrideBotId ?? '';
    if (!botId) return;
    this.deps.onLiveUpdate(conversationId, botId, this.buildLiveView(conversationId, run));
  }

  scheduleEmit(conversationId: string, run: ProjectableDirectRun): void {
    if (run.flushTimer) return;
    run.flushTimer = setTimeout(() => {
      run.flushTimer = undefined;
      if (this.deps.isCurrentRun(conversationId, run)) {
        this.deps.onLiveUpdate(conversationId, run.botId, this.buildLiveView(conversationId, run));
      }
    }, LIVE_FLUSH_INTERVAL_MS);
    run.flushTimer.unref?.();
  }

  applyUpdate(
    conversationId: string,
    run: ProjectableDirectRun,
    ev: AcpPromptStreamEvent,
    onFirstChunk?: () => void,
    hooks?: AcpStreamProjectorHooks,
  ): void {
    if (!this.deps.isCurrentRun(conversationId, run)) return;
    // 任何流事件（text / thinking / usage / tool_call / tool_call_update）都算活动：刷新空闲超时基准。
    run.lastActivityAt = Date.now();
    if (ev.type === 'text') {
      onFirstChunk?.();
      run.partial += ev.text;
      this.scheduleEmit(conversationId, run);
    } else if (ev.type === 'thinking') {
      onFirstChunk?.();
      run.partialThinking += ev.text;
      this.scheduleEmit(conversationId, run);
    } else if (ev.type === 'usage') {
      run.contextTokens = ev.used;
      run.contextWindow = ev.size;
      this.recordUsage(conversationId, ev.used, ev.size);
      this.scheduleEmit(conversationId, run);
    } else if (ev.type === 'notice') {
      // 未知/未消费的 session/update 变体：只用于排障留痕（日志 + 事件），不进 live view、不渲染。
      // 这里显式吃掉：新事件类型永远不会意外落到下面的 tool_call 分支上。
      return;
    } else if (ev.type === 'tool_call') {
      if (hooks?.shouldSkipToolEvent?.(ev.callId)) return;
      onFirstChunk?.();
      hooks?.beforeToolEvent?.(conversationId, run, ev);
      const serialized = serializePreviewArgs(ev.rawInput, ev.title);
      const existing = run.toolsById.get(ev.callId);
      const mappedName = mapAcpToolKindToRegisteredName(ev.kind, ev.name, ev.title, ev.rawInput);
      if (!existing) {
        const now = Date.now();
        const isTerminal = ev.status === 'completed' || ev.status === 'failed';
        run.toolOrder.push(ev.callId);
        run.toolsById.set(ev.callId, {
          callId: ev.callId,
          toolName: mappedName,
          ...(ev.name ? { rawName: ev.name } : {}),
          title: ev.title || ev.name || '外部步骤',
          status: ev.status === 'failed' ? 'error' : ev.status === 'completed' ? 'done' : 'running',
          startedAt: now,
          ...(isTerminal ? { durationMs: 0 } : {}),
          ...(ev.status === 'failed' ? { isError: true } : {}),
          args: serialized.args,
          inputObj: serialized.inputObj,
        });
      } else {
        existing.title = ev.title || existing.title;
        if (ev.name) existing.rawName = ev.name;
        if (ev.rawInput !== undefined) mergeTrackedToolInput(existing, ev.rawInput);
        if (ev.kind || ev.name || ev.title || ev.rawInput !== undefined) {
          const refreshedName = mapAcpToolKindToRegisteredName(
            ev.kind,
            ev.name ?? existing.rawName,
            ev.title ?? existing.title,
            existing.inputObj ?? ev.rawInput,
          );
          if (shouldUpdateTrackedToolName(existing.toolName, refreshedName, ev.kind, ev.name)) {
            existing.toolName = refreshedName;
          }
        }
        if (ev.status === 'completed') {
          existing.status = 'done';
          existing.durationMs = Math.max(0, Date.now() - existing.startedAt);
        } else if (ev.status === 'failed') {
          existing.status = 'error';
          existing.isError = true;
          existing.durationMs = Math.max(0, Date.now() - existing.startedAt);
        }
      }
      const tracked = run.toolsById.get(ev.callId);
      if (tracked) {
        applyToolResultFidelity(tracked, ev, undefined);
      }
      if (tracked && hooks?.onToolUpdated?.(conversationId, run, tracked, ev)) {
        removeTrackedTool(run, ev.callId);
      }
      this.emitNow(conversationId, run);
    } else if (ev.type === 'tool_call_update') {
      if (hooks?.shouldSkipToolEvent?.(ev.callId)) return;
      onFirstChunk?.();
      hooks?.beforeToolEvent?.(conversationId, run, ev);
      const existing = run.toolsById.get(ev.callId);
      const mappedName = mapAcpToolKindToRegisteredName(ev.kind, ev.name, ev.title, ev.rawInput);
      if (!existing) {
        const now = Date.now();
        const isTerminal = ev.status === 'completed' || ev.status === 'failed';
        run.toolOrder.push(ev.callId);
        const title = ev.title || ev.name || '外部步骤';
        const serialized = serializePreviewArgs(ev.rawInput, title);
        run.toolsById.set(ev.callId, {
          callId: ev.callId,
          toolName: mappedName,
          ...(ev.name ? { rawName: ev.name } : {}),
          title,
          status: ev.status === 'failed' ? 'error' : ev.status === 'completed' ? 'done' : 'running',
          startedAt: now,
          ...(isTerminal ? { durationMs: 0 } : {}),
          ...(ev.isError || ev.status === 'failed' ? { isError: true } : {}),
          args: serialized.args,
          inputObj: serialized.inputObj ?? { title },
        });
        const created = run.toolsById.get(ev.callId)!;
        applyToolResultFidelity(created, ev, ev.output);
        if (ev.output !== undefined) {
          if (shouldStoreInitialToolOutput(created, ev.output, ev.kind)) created.output = ev.output;
        }
      } else {
        if (ev.title) existing.title = ev.title;
        if (ev.name) existing.rawName = ev.name;
        if (ev.rawInput !== undefined) mergeTrackedToolInput(existing, ev.rawInput); else if (ev.title && existing.inputObj) {
          existing.inputObj.title = ev.title;
        }
        if (ev.kind || ev.name || ev.title || ev.rawInput !== undefined) {
          const updatedName = mapAcpToolKindToRegisteredName(
            ev.kind,
            ev.name ?? existing.rawName,
            ev.title ?? existing.title,
            existing.inputObj ?? ev.rawInput,
          );
          if (shouldUpdateTrackedToolName(existing.toolName, updatedName, ev.kind, ev.name)) {
            existing.toolName = updatedName;
          }
        }
        if (
          ev.output !== undefined &&
          shouldReplaceToolOutput(
            existing.output,
            ev.output,
            isShellToolCall({
              kind: ev.kind,
              name: ev.name,
              rawName: existing.rawName,
              toolName: existing.toolName,
              rawInput: ev.rawInput,
              inputObj: existing.inputObj,
            }),
          )
        ) {
          existing.output = ev.output;
        }
        if (ev.isError) existing.isError = true;
        if (ev.status === 'failed') {
          existing.status = 'error';
          existing.isError = true;
          existing.durationMs = Math.max(0, Date.now() - existing.startedAt);
        } else if (ev.status === 'completed') {
          existing.status = 'done';
          existing.durationMs = Math.max(0, Date.now() - existing.startedAt);
        }
        applyToolResultFidelity(existing, ev, ev.output);
      }
      const tracked = run.toolsById.get(ev.callId);
      if (tracked && hooks?.onToolUpdated?.(conversationId, run, tracked, ev)) {
        removeTrackedTool(run, ev.callId);
      }
      this.emitNow(conversationId, run);
    }
  }
}
