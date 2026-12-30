import type { JsonValue } from '@earendil-works/chord/json';
import type { AcpRunPromptResult, AcpTurnTokenUsage } from '../../acp-manager.js';
import type {
  AcpStreamProjectorHooks,
  TrackedDirectTool,
} from '../stream-projector.js';
import { ctx, log, turnRequestIdOf } from './shared.js';
import type { ActiveDirectConversation, DirectTurnResult } from './types.js';

export interface FinalizeSuccessInput {
  result: AcpRunPromptResult;
  model?: string;
  tokenUsage?: AcpTurnTokenUsage;
  durationMs: number;
  ttftMs?: number;
  usage?: { used: number; size: number };
  settledAt: number;
}

export interface FinalizeCancelledInput {
  startedAt: number;
  usage?: { used: number; size: number };
}

/**
 * Serializes incremental `app.acp-reply` and `app.acp-tool` writes for a single ACP direct turn
 * so persisted entries stay strictly interleaved in event occurrence order.
 */
export class AcpTurnTranscript {
  private writeChain: Promise<void> = Promise.resolve();
  private firstWriteError: { error: unknown } | undefined;
  private readonly seenToolIds = new Set<string>();
  private readonly persistedToolIds = new Set<string>();
  private flushedReplyCount = 0;
  private flushedTextCount = 0;
  private flushedText = '';
  private lastFlushedText = '';
  private producedOutput = false;
  /** Last settled non-plan/non-compact tool outcome: a failed final tool without any reply must not look completed. */
  private lastFailedTool: { title: string; output: string } | undefined;

  readonly projectorHooks: AcpStreamProjectorHooks;

  constructor(
    private readonly run: ActiveDirectConversation,
    private readonly agentId: string,
    private readonly resolveDispatchTaskId?: (tool: TrackedDirectTool) => string | undefined,
  ) {
    this.projectorHooks = {
      // ACP protocol premise: `completed`/`failed` is the tool output terminal state; late updates are ignored.
      shouldSkipToolEvent: (callId) => this.persistedToolIds.has(callId),
      beforeToolEvent: (_conversationId, run, ev) => {
        this.seenToolIds.add(ev.callId);
        this.producedOutput = true;
        const isNewCall = !run.toolsById.has(ev.callId);
        const isTerminal = ev.status === 'completed' || ev.status === 'failed';
        // Only flush at material boundaries so in-progress updates do not split the same text segment.
        if (isNewCall || isTerminal) {
          this.flushTextSegment();
        }
      },
      onToolUpdated: (_conversationId, _run, tool, ev) => {
        this.seenToolIds.add(tool.callId);
        this.producedOutput = true;
        const isTerminal =
          ev.status === 'completed' ||
          ev.status === 'failed' ||
          tool.status === 'done' ||
          tool.status === 'error';
        if (!isTerminal) return false;
        return this.persistTool(tool);
      },
    };
  }

  hasProducedOutput(): boolean {
    return (
      this.producedOutput ||
      this.flushedReplyCount > 0 ||
      this.seenToolIds.size > 0 ||
      this.persistedToolIds.size > 0 ||
      this.run.partial.length > 0 ||
      this.run.partialThinking.length > 0 ||
      this.run.toolOrder.length > 0
    );
  }

  fullText(): string {
    return this.flushedText + this.run.partial;
  }

  totalToolCount(): number {
    return this.seenToolIds.size;
  }

  private enqueueWrite(entry: { kind: string; data: JsonValue }): void {
    this.writeChain = this.writeChain.then(async () => {
      try {
        await this.run.conversation.submit({ type: 'write', entry }, ctx);
      } catch (error) {
        if (!this.firstWriteError) {
          this.firstWriteError = { error };
        }
        log.warn(`failed to persist ACP transcript entry (${entry.kind}):`, error);
      }
    });
  }

  private async writeFinal(entry: { kind: string; data: JsonValue }): Promise<void> {
    let finalError: unknown;
    this.writeChain = this.writeChain.then(async () => {
      try {
        await this.run.conversation.submit({ type: 'write', entry }, ctx);
      } catch (error) {
        finalError = error;
      }
    });
    await this.writeChain;
    if (finalError !== undefined) throw finalError;
  }

  async flushPendingWrites(): Promise<void> {
    await this.writeChain;
  }

  private flushTextSegment(): void {
    const rawText = this.run.partial;
    const rawThinking = this.run.partialThinking;
    const hasText = rawText.trim().length > 0;
    const hasThinking = rawThinking.trim().length > 0;
    if (!hasText && !hasThinking) {
      if (rawText || rawThinking) {
        this.producedOutput = true;
        this.run.partial = '';
        this.run.partialThinking = '';
      }
      return;
    }
    this.producedOutput = true;
    const text = hasText ? rawText : '';
    this.run.partial = '';
    this.run.partialThinking = '';
    this.flushedReplyCount += 1;
    if (hasText) {
      this.flushedTextCount += 1;
      this.flushedText += rawText;
      this.lastFlushedText = rawText;
    }
    // Accepted trade-off (P2-8): each non-empty flushed segment increments unread like native `pi.assistant`.
    // Metadata-only trailing replies carry empty `text` and do not count as unread.
    this.enqueueWrite({
      kind: 'app.acp-reply',
      data: {
        text,
        ...(hasThinking ? { thinking: rawThinking } : {}),
        agentId: this.agentId,
        at: Date.now(),
      },
    });
  }

  private persistTool(tool: TrackedDirectTool, settledAt = Date.now(), markIncomplete = false): boolean {
    if (this.persistedToolIds.has(tool.callId)) return false;
    this.seenToolIds.add(tool.callId);
    this.persistedToolIds.add(tool.callId);
    this.producedOutput = true;
    const durationMs = tool.durationMs ?? Math.max(0, settledAt - tool.startedAt);
    // Only mark still-running tools as errors on cancel/error paths; on normal success some agents omit completed.
    const isError = tool.isError === true || (markIncomplete && tool.status === 'running');
    const taskId = !isError ? this.resolveDispatchTaskId?.(tool) : undefined;
    if (tool.toolName !== 'acp_plan' && tool.toolName !== 'acp_compact') {
      this.lastFailedTool = isError
        ? { title: tool.title || tool.toolName || '外部步骤', output: tool.output ?? '' }
        : undefined;
    }
    this.enqueueWrite({
      kind: 'app.acp-tool',
      data: {
        callId: tool.callId,
        toolName: tool.toolName,
        title: tool.title,
        output: tool.output ?? '',
        ...(isError ? { isError: true } : {}),
        ...(taskId ? { taskId } : {}),
        durationMs,
        ...(tool.inputObj ? { input: tool.inputObj as JsonValue } : {}),
        at: settledAt,
      },
    });
    return true;
  }

  private flushRemainingTools(settledAt = Date.now(), markIncomplete = false): void {
    const remaining = [...this.run.toolOrder];
    for (const callId of remaining) {
      const tool = this.run.toolsById.get(callId);
      if (tool) this.persistTool(tool, settledAt, markIncomplete);
    }
    this.run.toolOrder = [];
    this.run.toolsById.clear();
  }

  async finalizeSuccess(input: FinalizeSuccessInput): Promise<DirectTurnResult> {
    const { result, model, tokenUsage, durationMs, ttftMs, usage, settledAt } = input;
    this.flushRemainingTools(settledAt);
    await this.flushPendingWrites();
    if (this.firstWriteError) {
      throw this.firstWriteError.error;
    }
    const totalToolCount = this.totalToolCount();
    const fallback = totalToolCount > 0 ? '已完成外部操作。' : '';
    const summary = this.run.routineCompletion?.summary;
    const hasPartialText = this.run.partial.trim().length > 0;
    const hasPartialThinking = this.run.partialThinking.trim().length > 0;
    if (
      this.lastFailedTool &&
      !summary?.trim() &&
      !result.text?.trim() &&
      !hasPartialText &&
      this.flushedTextCount === 0
    ) {
      const { title, output } = this.lastFailedTool;
      return this.finalizeError(
        `智能体在「${title}」失败后直接结束，没有给出结果：${output.slice(0, 200)}`,
        usage,
      );
    }
    const accumulatedText = this.fullText();
    let entryText: string;
    let entryThinking: string;
    if (this.flushedReplyCount === 0) {
      entryText = result.text || summary || fallback;
      entryThinking = result.thinking ?? '';
    } else {
      if (hasPartialText) {
        entryText = this.run.partial;
      } else if (this.flushedTextCount === 0 && result.text) {
        entryText = result.text;
      } else if (summary && summary.trim() !== this.lastFlushedText.trim()) {
        entryText = summary;
      } else if (this.flushedTextCount === 0 && fallback) {
        entryText = fallback;
      } else {
        entryText = '';
      }
      entryThinking = hasPartialThinking ? this.run.partialThinking : '';
    }
    this.run.partial = '';
    this.run.partialThinking = '';

    await this.writeFinal({
      kind: 'app.acp-reply',
      data: {
        ...turnRequestIdOf(this.run),
        text: entryText,
        ...(entryThinking ? { thinking: entryThinking } : {}),
        agentId: this.agentId,
        sessionId: result.sessionId,
        ...(model ? { model } : {}),
        ...(tokenUsage
          ? {
              usage: {
                input: tokenUsage.inputTokens,
                output: tokenUsage.outputTokens,
                cacheRead: tokenUsage.cachedReadTokens,
                cacheWrite: tokenUsage.cachedWriteTokens,
              },
            }
          : {}),
        stopReason: result.stopReason,
        durationMs,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(totalToolCount > 0 ? { toolCallCount: totalToolCount } : {}),
        ...(usage ? { contextTokens: usage.used, contextWindow: usage.size } : {}),
        at: settledAt,
      },
    });

    const fullText = result.text || accumulatedText || summary || fallback;
    return {
      ok: true,
      text: fullText,
      ...(this.run.routineCompletion ? { routineCompletion: this.run.routineCompletion } : {}),
    };
  }

  async finalizeCancelled(input: FinalizeCancelledInput): Promise<DirectTurnResult | undefined> {
    const now = Date.now();
    this.flushRemainingTools(now, true);
    const rawText = this.run.partial;
    const rawThinking = this.run.partialThinking;
    const hasPartialText = rawText.trim().length > 0;
    const hasPartialThinking = rawThinking.trim().length > 0;
    const hasFlushedOrTool =
      this.flushedReplyCount > 0 || this.seenToolIds.size > 0 || this.persistedToolIds.size > 0;
    const shouldWriteCancelledMeta =
      hasPartialText || hasPartialThinking || hasFlushedOrTool || Boolean(input.usage);
    const fullText = this.flushedText + rawText;
    this.run.partial = '';
    this.run.partialThinking = '';
    if (!shouldWriteCancelledMeta) {
      await this.flushPendingWrites();
      if (this.firstWriteError) {
        throw this.firstWriteError.error;
      }
      return undefined;
    }
    await this.writeFinal({
      kind: 'app.acp-reply',
      data: {
        ...turnRequestIdOf(this.run),
        text: hasPartialText ? rawText : '',
        ...(hasPartialThinking ? { thinking: rawThinking } : {}),
        agentId: this.agentId,
        stopReason: 'cancelled',
        durationMs: Math.max(0, now - input.startedAt),
        ...(input.usage ? { contextTokens: input.usage.used, contextWindow: input.usage.size } : {}),
        at: now,
      },
    });
    if (this.firstWriteError) {
      throw this.firstWriteError.error;
    }
    return { ok: false, text: fullText, cancelled: true };
  }

  /** 智能体自行中止：先把还没落盘的工具和正文按中断保留，再写失败原因。 */
  async finalizeAgentAbort(
    message: string,
    usage?: { used: number; size: number },
  ): Promise<DirectTurnResult> {
    this.flushRemainingTools(Date.now(), true);
    this.flushTextSegment();
    return this.finalizeError(message, usage);
  }

  async finalizeError(
    message: string,
    usage?: { used: number; size: number },
  ): Promise<DirectTurnResult> {
    const now = Date.now();
    this.flushRemainingTools(now, true);
    this.run.partial = '';
    this.run.partialThinking = '';
    await this.flushPendingWrites();
    const firstErrMsg = this.firstWriteError
      ? this.firstWriteError.error instanceof Error
        ? this.firstWriteError.error.message
        : String(this.firstWriteError.error)
      : undefined;
    const errorMessage =
      firstErrMsg && !message.includes(firstErrMsg)
        ? `${message}（另有消息写入失败：${firstErrMsg}）`
        : message;
    await this.writeFinal({
      kind: 'app.acp-reply',
      data: {
        ...turnRequestIdOf(this.run),
        text: '',
        error: errorMessage,
        agentId: this.agentId,
        ...(usage ? { contextTokens: usage.used, contextWindow: usage.size } : {}),
        at: now,
      },
    });
    return { ok: false, text: '', error: errorMessage };
  }
}
