import crypto from 'node:crypto';
import path from 'node:path';
import type { JsonValue } from '@earendil-works/chord/json';
import type {
  BeginEditQueueItemResult,
  LiveStateView,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
  ThreadAttachment,
} from '../../../contracts/thread.js';
import { visibleAttachments } from '../../../media/uploads-gc.js';
import { cleanUserMessageText } from '../../live-view/text.js';
import { displayMessage } from '../../../media/inbound-attachments.js';
import type { AcpBridgeSessionKind } from '../../acp-platform-bridge.js';
import {
  shouldKeepQueuedImage,
  type QueueImageFilterOptions,
} from '../../conversation-queue.js';
import { writeQueueEditDraft } from '../../queue-edit-draft.js';
import { replyContext } from '../../message-reply.js';
import { log, sessionKindOfThread, settleTurnItem } from './shared.js';
import type {
  PendingDirectMessage,
  AcpDirectSendInput,
} from './types.js';
import type { AcpDirectChatRunnerState } from './internal.js';
import { abort } from './session.js';
import { trySteerActiveTurn, trySteerDirectInput } from './steer.js';
import { enqueueTurn } from './turn-loop.js';
import { discardPersistedWake } from './wake-state.js';
export { trySteerActiveTurn, trySteerDirectInput };
export { enqueueTurn };

export function getLiveState(state: AcpDirectChatRunnerState, conversationId: string): LiveStateView | undefined {
    const run = state.runs.get(conversationId);
    if (!run) return undefined;
    return state.projector.buildLiveView(conversationId, run);
  }

export function hasActiveRun(state: AcpDirectChatRunnerState, conversationId: string): boolean {
    return state.runs.has(conversationId);
  }

export function hasQueueItem(state: AcpDirectChatRunnerState, conversationId: string, submissionId: string): boolean {
    return Boolean(state.runs.get(conversationId)?.queue.some((item) => item.id === submissionId));
  }

export function queuedUserMessageCount(state: AcpDirectChatRunnerState, conversationId: string): number {
    return (
      state.runs.get(conversationId)?.queue.filter((item) => item.origin === 'user').length ?? 0
    );
  }

export async function steerQueueItem(state: AcpDirectChatRunnerState, conversationId: string, submissionId: string): Promise<boolean> {
    const run = state.runs.get(conversationId);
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
    state.projector.emitNow(conversationId, run);
    const steered = await trySteerActiveTurn(state, conversationId, run, target!);
    if (steered) return true;
    if (run.clearQueueRequested || run.clearEpoch !== clearEpoch) {
      discardPersistedWake(state, target!, '排队唤醒已取消');
      settleTurnItem(target!, { ok: false, text: '', cancelled: true });
      if (state.runs.get(conversationId) === run) {
        state.projector.emitNow(conversationId, run);
      }
    } else if (state.runs.get(conversationId) === run) {
      const restoreAt = Math.min(idx, run.queue.length);
      run.queue.splice(restoreAt, 0, target!);
      state.projector.emitNow(conversationId, run);
    } else {
      const bot = state.deps.store.getBot(run.botId);
      if (bot) {
        enqueueTurn(state,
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

export async function beginEditQueueItem(state: AcpDirectChatRunnerState, conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult> {
    const run = state.runs.get(conversationId);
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
    await writeQueueEditDraft(state.deps.harness, conversationId, {
      submissionId: target.id,
      text,
      mode: 'followUp',
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(target.reply ? { reply: target.reply } : {}),
      anchor: { leadingIds, trailingIds },
    });
    run.queue.splice(idx, 1);
    state.projector.emitNow(conversationId, run);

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
    state: AcpDirectChatRunnerState,
    input: AcpDirectSendInput & { anchor?: QueuedEditAnchor; onlyIfBusy?: boolean },
  ): Promise<ReinsertQueueItemResult> {
    const { conversation, conversationId, bot } = input;
    const existing = state.runs.get(conversationId);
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
      state.projector.emitNow(conversationId, existing);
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
      const resolved = await sessionKindOfThread(state.deps.harness, conversationId);
      sessionKind = resolved.sessionKind;
      taskId = resolved.taskId;
    } catch (error) {
      log.warn(`reading session kind of ${conversationId} failed; falling back to dm:`, error);
    }

    enqueueTurn(state, conversation, conversationId, bot, item, 'followUp', sessionKind, taskId);
    return {
      ok: true,
      state: 'started',
      conversationId,
      submissionId,
      mode: 'followUp',
    };
  }

export function cancelQueueItem(state: AcpDirectChatRunnerState, conversationId: string, submissionId: string): boolean {
    const run = state.runs.get(conversationId);
    if (!run) return false;
    const idx = run.queue.findIndex((item) => item.id === submissionId);
    if (idx < 0) return false;
    const [removed] = run.queue.splice(idx, 1);
    discardPersistedWake(state, removed!, '排队唤醒已取消');
    settleTurnItem(removed!, { ok: false, text: '', cancelled: true });
    state.projector.emitNow(conversationId, run);
    return true;
  }

export function editQueueItem(
    state: AcpDirectChatRunnerState,
    conversationId: string,
    submissionId: string,
    text: string,
    options?: QueueImageFilterOptions,
  ): boolean {
    const next = text.trim();
    if (!next) return false;
    const run = state.runs.get(conversationId);
    if (!run) return false;
    const item = run.queue.find((entry) => entry.id === submissionId);
    if (!item) return false;
    const entryImmutable = (item.deferredEntry?.data as { immutable?: unknown } | undefined)?.immutable === true;
    if (
      entryImmutable ||
      (item.persistedWake && state.deps.isImmutableWakeSource?.(item.persistedWake.sourceKind)) ||
      item.deferredEntry?.kind === 'app.kernel-channel-message' ||
      (item.deferredEntry?.kind && state.deps.isImmutableEntryKind?.(item.deferredEntry.kind))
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
      syncDeferredEntry(state, item, display, item.attachments);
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
      syncDeferredEntry(state, item, display, item.attachments);
    }

    state.projector.emitNow(conversationId, run);
    return true;
  }

export function syncDeferredEntry(
    state: AcpDirectChatRunnerState,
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

export async function interruptQueueItem(state: AcpDirectChatRunnerState, conversationId: string, submissionId: string): Promise<boolean> {
    const run = state.runs.get(conversationId);
    if (!run) return false;
    const idx = run.queue.findIndex((item) => item.id === submissionId);
    if (idx < 0) return false;
    const [target] = run.queue.splice(idx, 1);
    run.queue.unshift(target!);
    state.projector.emitNow(conversationId, run);
    await abort(state, conversationId);
    return true;
  }
