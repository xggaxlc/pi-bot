import crypto from 'node:crypto';
import path from 'node:path';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation } from '@earendil-works/pi-durable';
import type {
  BeginEditQueueItemResult,
  LiveStateView,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
  ThreadAttachment,
} from '../../../contracts/thread.js';
import { visibleAttachments } from '../../../media/uploads-gc.js';
import { cleanUserMessageText } from '../../live-view-text.js';
import { displayMessage } from '../../../media/inbound-attachments.js';
import type { BotConfig } from '../../../domain/types.js';
import type { AcpBridgeSessionKind } from '../../acp-platform-bridge.js';
import {
  shouldKeepQueuedImage,
  type QueueImageFilterOptions,
} from '../../conversation-queue.js';
import { writeQueueEditDraft } from '../../queue-edit-draft.js';
import { errorMessage } from '../../errors.js';
import { replyContext } from '../../message-reply.js';
import {
  log,
  sessionKindOfThread,
  createTurnSettlement,
  settleTurnItem,
} from './shared.js';
import type {
  PendingDirectMessage,
  ActiveDirectConversation,
  AcpDirectSendInput,
} from './types.js';
import type { AcpDirectChatRunnerInternal } from './internal.js';

/** 任务 / 分身 / 定时执行会话：一轮等整条队列跑完才结算（插话、追加、interrupt 都属于同一轮）。 */
function sessionCarriesRound(kind: AcpBridgeSessionKind): boolean {
  return kind === 'assignment' || kind === 'subagent' || kind === 'routine';
}

export function getLiveState(this: AcpDirectChatRunnerInternal, conversationId: string): LiveStateView | undefined {
    const run = this.runs.get(conversationId);
    if (!run) return undefined;
    return this.projector.buildLiveView(conversationId, run);
  }

export function hasActiveRun(this: AcpDirectChatRunnerInternal, conversationId: string): boolean {
    return this.runs.has(conversationId);
  }

export function hasQueueItem(this: AcpDirectChatRunnerInternal, conversationId: string, submissionId: string): boolean {
    return Boolean(this.runs.get(conversationId)?.queue.some((item) => item.id === submissionId));
  }

export function queuedUserMessageCount(this: AcpDirectChatRunnerInternal, conversationId: string): number {
    return (
      this.runs.get(conversationId)?.queue.filter((item) => item.origin === 'user').length ?? 0
    );
  }

export async function trySteerActiveTurn(
    this: AcpDirectChatRunnerInternal,
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
  ): Promise<boolean> {
    if (
      !run.activeSessionId ||
      !run.activeAgentId ||
      run.cancelRequested ||
      run.clearQueueRequested ||
      run.currentAbort?.signal.aborted
    ) {
      return false;
    }
    const turnAbort = run.currentAbort;
    const steered = await this.manager.steerSession({
      agentId: run.activeAgentId,
      sessionId: run.activeSessionId,
      sessionScope: conversationId,
      prompt: item.modelPrompt,
      ...(item.images && item.images.length > 0 ? { images: item.images } : {}),
      ...(turnAbort ? { signal: turnAbort.signal } : {}),
    });
    if (!steered) return false;
    if (
      run.cancelRequested ||
      turnAbort?.signal.aborted ||
      this.runs.get(conversationId) !== run
    ) {
      return false;
    }
    try {
      await this.writeDeferredEntry(run, item, false);
    } catch (error) {
      log.warn(`writing steered ACP entry for ${conversationId} failed:`, error);
      if (item.persistedWake) {
        this.discardPersistedWake(
          item,
          `回合中注入成功但写入记录失败，避免重启重复执行：${errorMessage(error)}`,
          'fail',
        );
      }
    }
    settleTurnItem(item, { ok: true, text: '' });
    if (this.runs.get(conversationId) === run) {
      this.projector.emitNow(conversationId, run);
    }
    return true;
  }

export async function trySteerDirectInput(
    this: AcpDirectChatRunnerInternal,
    conversationId: string,
    item: PendingDirectMessage,
  ): Promise<'steered' | 'cancelled' | 'fallback'> {
    const existing = this.runs.get(conversationId);
    if (!existing) return 'fallback';
    const clearEpoch = existing.clearEpoch;
    if (await this.trySteerActiveTurn(conversationId, existing, item)) {
      return 'steered';
    }
    if (existing.clearQueueRequested || existing.clearEpoch !== clearEpoch) {
      settleTurnItem(item, { ok: false, text: '', cancelled: true });
      if (this.runs.get(conversationId) === existing) {
        this.projector.emitNow(conversationId, existing);
      }
      return 'cancelled';
    }
    return 'fallback';
  }

export async function steerQueueItem(this: AcpDirectChatRunnerInternal, conversationId: string, submissionId: string): Promise<boolean> {
    const run = this.runs.get(conversationId);
    if (
      !run ||
      !run.activeSessionId ||
      !run.activeAgentId ||
      run.cancelRequested ||
      run.clearQueueRequested ||
      run.currentAbort?.signal.aborted
    ) {
      return false;
    }
    const clearEpoch = run.clearEpoch;
    const idx = run.queue.findIndex((item) => item.id === submissionId);
    if (idx < 0) return false;
    const candidate = run.queue[idx]!;
    if (candidate.origin === 'system' || candidate.persistedWake) return false;
    const [target] = run.queue.splice(idx, 1);
    this.projector.emitNow(conversationId, run);
    const steered = await this.trySteerActiveTurn(conversationId, run, target!);
    if (steered) return true;
    if (run.clearQueueRequested || run.clearEpoch !== clearEpoch) {
      this.discardPersistedWake(target!, '排队唤醒已取消');
      settleTurnItem(target!, { ok: false, text: '', cancelled: true });
      if (this.runs.get(conversationId) === run) {
        this.projector.emitNow(conversationId, run);
      }
    } else if (this.runs.get(conversationId) === run) {
      const restoreAt = Math.min(idx, run.queue.length);
      run.queue.splice(restoreAt, 0, target!);
      this.projector.emitNow(conversationId, run);
    } else {
      const bot = this.deps.store.getBot(run.botId);
      if (bot) {
        this.enqueueTurn(
          run.conversation,
          conversationId,
          bot,
          target!,
          'followUp',
          run.sessionKind,
          run.taskId,
        );
      }
    }
    return false;
  }

export async function beginEditQueueItem(this: AcpDirectChatRunnerInternal, conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult> {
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
    this.projector.emitNow(conversationId, run);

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

export async function reinsertEditedMessage(
    this: AcpDirectChatRunnerInternal,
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
      this.projector.emitNow(conversationId, existing);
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

export function cancelQueueItem(this: AcpDirectChatRunnerInternal, conversationId: string, submissionId: string): boolean {
    const run = this.runs.get(conversationId);
    if (!run) return false;
    const idx = run.queue.findIndex((item) => item.id === submissionId);
    if (idx < 0) return false;
    const [removed] = run.queue.splice(idx, 1);
    this.discardPersistedWake(removed!, '排队唤醒已取消');
    settleTurnItem(removed!, { ok: false, text: '', cancelled: true });
    this.projector.emitNow(conversationId, run);
    return true;
  }

export function editQueueItem(
    this: AcpDirectChatRunnerInternal,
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
    const entryImmutable = (item.deferredEntry?.data as { immutable?: unknown } | undefined)?.immutable === true;
    if (
      entryImmutable ||
      (item.persistedWake && this.deps.isImmutableWakeSource?.(item.persistedWake.sourceKind)) ||
      item.deferredEntry?.kind === 'app.kernel-channel-message' ||
      (item.deferredEntry?.kind && this.deps.isImmutableEntryKind?.(item.deferredEntry.kind))
    ) {
      return false;
    }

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

    this.projector.emitNow(conversationId, run);
    return true;
  }

export function syncDeferredEntry(
    this: AcpDirectChatRunnerInternal,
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

export async function interruptQueueItem(this: AcpDirectChatRunnerInternal, conversationId: string, submissionId: string): Promise<boolean> {
    const run = this.runs.get(conversationId);
    if (!run) return false;
    const idx = run.queue.findIndex((item) => item.id === submissionId);
    if (idx < 0) return false;
    const [target] = run.queue.splice(idx, 1);
    run.queue.unshift(target!);
    this.projector.emitNow(conversationId, run);
    await this.abort(conversationId);
    return true;
  }

export function enqueueTurn(
    this: AcpDirectChatRunnerInternal,
    conversation: Conversation,
    conversationId: string,
    bot: BotConfig,
    item: PendingDirectMessage,
    mode: 'steer' | 'followUp' | 'interrupt' | undefined,
    sessionKind: AcpBridgeSessionKind,
    taskId?: string,
  ): ActiveDirectConversation {
    const callerOwnsSettlement = Boolean(item.settlement);
    // 每条消息都带一份自己的结算（`runWorkerTurn` 提前建好自己那份；其它入口在这里补）。
    if (!item.settlement) item.settlement = createTurnSettlement();

    const existing = this.runs.get(conversationId);
    if (existing) {
      const carriesRound = sessionCarriesRound(existing.sessionKind);
      if (carriesRound && callerOwnsSettlement) {
        // 任务 / 分身 / 定时执行会话里的 worker turn：同一轮的所有并发等待方都在队列排空时统一按
        // lastItemResult 结算；这条消息自己留一份空结算（即时完成，没人等它）。
        existing.roundSettlements.push(item.settlement);
        item.settlement = createTurnSettlement();
      }
      if (mode === 'interrupt') {
        existing.cancelRequested = true;
        existing.currentAbort?.abort();
        existing.queue.unshift(item);
      } else {
        existing.queue.push(item);
      }
      this.projector.emitNow(conversationId, existing);
      return existing;
    }

    const carriesRound = sessionCarriesRound(sessionKind);
    const roundSettlement = carriesRound && callerOwnsSettlement ? item.settlement : undefined;
    if (roundSettlement) item.settlement = createTurnSettlement();
    const active: ActiveDirectConversation = {
      botId: bot.id,
      conversation,
      sessionKind,
      ...(taskId ? { taskId } : {}),
      queue: [item],
      roundSettlements: roundSettlement ? [roundSettlement] : [],
      holdCount: 0,
      idleWatchdogWakers: new Set(),
      cancelRequested: false,
      clearEpoch: 0,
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
