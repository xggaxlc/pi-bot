import type { JsonValue } from '@earendil-works/chord/json';
import type { AcpRunPromptResult } from '../../acp-manager.js';
import type {
  AcpStreamProjectorHooks,
  TrackedDirectTool,
} from '../stream-projector.js';
import { ctx, log } from './shared.js';
import type { ActiveDirectConversation, DirectTurnResult } from './types.js';

export interface FinalizeSuccessInput {
  result: AcpRunPromptResult;
  model?: string;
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
  private readonly seenToolIds = new Set<string>();
  private readonly persistedToolIds = new Set<string>();
  private flushedReplyCount = 0;
  private flushedTextCount = 0;
  private flushedText = '';
  private lastFlushedText = '';
  private producedOutput = false;

  readonly projectorHooks: AcpStreamProjectorHooks;

  constructor(
    private readonly run: ActiveDirectConversation,
    private readonly agentId: string,
  ) {
    this.projectorHooks = {
      shouldSkipToolEvent: (callId) => this.persistedToolIds.has(callId),
      beforeToolEvent: (_conversationId, _run, ev) => {
        this.seenToolIds.add(ev.callId);
        this.producedOutput = true;
        this.flushTextSegment();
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

  private persistTool(tool: TrackedDirectTool, settledAt = Date.now()): boolean {
    if (this.persistedToolIds.has(tool.callId)) return false;
    this.seenToolIds.add(tool.callId);
    this.persistedToolIds.add(tool.callId);
    this.producedOutput = true;
    const durationMs = tool.durationMs ?? Math.max(0, settledAt - tool.startedAt);
    this.enqueueWrite({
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
    });
    return true;
  }

  private flushRemainingTools(settledAt = Date.now()): void {
    const remaining = [...this.run.toolOrder];
    for (const callId of remaining) {
      const tool = this.run.toolsById.get(callId);
      if (tool) this.persistTool(tool, settledAt);
    }
    this.run.toolOrder = [];
    this.run.toolsById.clear();
  }

  async finalizeSuccess(input: FinalizeSuccessInput): Promise<DirectTurnResult> {
    const { result, model, durationMs, ttftMs, usage, settledAt } = input;
    this.flushRemainingTools(settledAt);
    const totalToolCount = this.totalToolCount();
    const summary = this.run.routineCompletion?.summary;
    const hasPartialText = this.run.partial.trim().length > 0;
    const hasPartialThinking = this.run.partialThinking.trim().length > 0;
    let entryText: string;
    let entryThinking: string;
    if (this.flushedReplyCount === 0) {
      entryText = result.text || summary || (totalToolCount > 0 ? '已完成外部操作。' : '');
      entryThinking = result.thinking ?? '';
    } else {
      if (hasPartialText) {
        entryText = this.run.partial;
      } else if (this.flushedTextCount === 0 && result.text) {
        entryText = result.text;
      } else if (summary && summary.trim() !== this.lastFlushedText.trim()) {
        entryText = summary;
      } else if (this.flushedTextCount === 0 && totalToolCount > 0) {
        entryText = '已完成外部操作。';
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
        text: entryText,
        ...(entryThinking ? { thinking: entryThinking } : {}),
        agentId: this.agentId,
        sessionId: result.sessionId,
        ...(model ? { model } : {}),
        stopReason: result.stopReason,
        durationMs,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(totalToolCount > 0 ? { toolCallCount: totalToolCount } : {}),
        ...(usage ? { contextTokens: usage.used, contextWindow: usage.size } : {}),
        at: settledAt,
      },
    });

    const fullText = result.text || summary || (totalToolCount > 0 ? '已完成外部操作。' : '');
    return {
      ok: true,
      text: fullText,
      ...(this.run.routineCompletion ? { routineCompletion: this.run.routineCompletion } : {}),
    };
  }

  async finalizeCancelled(input: FinalizeCancelledInput): Promise<DirectTurnResult | undefined> {
    const now = Date.now();
    this.flushRemainingTools(now);
    const rawText = this.run.partial;
    const rawThinking = this.run.partialThinking;
    const hasPartialText = rawText.trim().length > 0;
    const hasPartialThinking = rawThinking.trim().length > 0;
    const fullText = this.flushedText + rawText;
    this.run.partial = '';
    this.run.partialThinking = '';
    if (!hasPartialText && !hasPartialThinking) {
      await this.flushPendingWrites();
      return undefined;
    }
    await this.writeFinal({
      kind: 'app.acp-reply',
      data: {
        text: hasPartialText ? rawText : '',
        ...(hasPartialThinking ? { thinking: rawThinking } : {}),
        agentId: this.agentId,
        stopReason: 'cancelled',
        durationMs: Math.max(0, now - input.startedAt),
        ...(input.usage ? { contextTokens: input.usage.used, contextWindow: input.usage.size } : {}),
        at: now,
      },
    });
    return { ok: false, text: fullText, cancelled: true };
  }

  async finalizeError(message: string): Promise<DirectTurnResult> {
    const now = Date.now();
    this.flushRemainingTools(now);
    this.run.partial = '';
    this.run.partialThinking = '';
    await this.writeFinal({
      kind: 'app.acp-reply',
      data: {
        text: '',
        error: message,
        agentId: this.agentId,
        at: now,
      },
    });
    return { ok: false, text: '', error: message };
  }
}
