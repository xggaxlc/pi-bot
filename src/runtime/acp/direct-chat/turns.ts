import crypto from 'node:crypto';
import type { AcpBridgeSessionKind } from '../../acp-platform-bridge.js';
import {
  log,
  sessionKindOfThread,
  createTurnSettlement,
  settleTurnItem,
  dropQueuedItemsAsCancelled,
} from './shared.js';
import type {
  PendingDirectMessage,
  DirectTurnResult,
  AcpDirectSendInput,
  AcpSystemInput,
  AcpWorkerTurnInput,
  AcpWorkerTurnOutcome,
} from './types.js';
import type { AcpDirectChatRunnerState } from './internal.js';
import { trySteerDirectInput } from './steer.js';
import { enqueueTurn } from './turn-loop.js';
import { discardPersistedWake, discardPendingWakeRetriesForConversation } from './wake-state.js';
export { drainLoop, writeDeferredEntry } from './turn-loop.js';
export { resolveTurnWaiters, recordCancelledNote, executeOneTurn } from './turn-execute.js';

const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 30 * 60_000;

export async function sendMessage(
    state: AcpDirectChatRunnerState,
    input: AcpDirectSendInput,
  ): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
    const { conversation, conversationId, bot } = input;
    const submissionId = `acp-${crypto.randomUUID()}`;

    const item: PendingDirectMessage = {
      id: submissionId,
      ...(input.clientSubmissionId ? { clientSubmissionId: input.clientSubmissionId } : {}),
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

    // 按会话文档反查会话种类，读不到才退回 `dm`。
    let sessionKind: AcpBridgeSessionKind = 'dm';
    let taskId: string | undefined;
    try {
      const resolved = await sessionKindOfThread(state.deps.harness, conversationId);
      sessionKind = resolved.sessionKind;
      taskId = resolved.taskId;
    } catch (error) {
      log.warn(`reading session kind of ${conversationId} failed; falling back to dm:`, error);
    }

    if (input.mode === 'steer') {
      const outcome = await trySteerDirectInput(state, conversationId, item);
      if (outcome !== 'fallback') return { conversationId, submissionId, interruptedTasks: 0 };
    }
    enqueueTurn(state, conversation, conversationId, bot, item, input.mode, sessionKind, taskId);
    return { conversationId, submissionId, interruptedTasks: 0 };
  }

export function enqueueSystemInput(state: AcpDirectChatRunnerState, input: AcpSystemInput): { conversationId: string; submissionId: string } {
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
    enqueueTurn(state,
      input.conversation,
      input.conversationId,
      input.bot,
      item,
      input.mode,
      input.sessionKind ?? 'dm',
    );
    return { conversationId: input.conversationId, submissionId };
  }

export async function deliverSystemInput(
    state: AcpDirectChatRunnerState,
    input: AcpSystemInput,
  ): Promise<{ conversationId: string; submissionId: string; delivery: 'steered' | 'queued' | 'interrupted' | 'cancelled' }> {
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
    if (input.mode === 'steer') {
      const outcome = await trySteerDirectInput(state, input.conversationId, item);
      if (outcome !== 'fallback') {
        return { conversationId: input.conversationId, submissionId, delivery: outcome };
      }
    }
    const hadActive = state.runs.has(input.conversationId);
    enqueueTurn(state,
      input.conversation,
      input.conversationId,
      input.bot,
      item,
      input.mode,
      input.sessionKind ?? 'dm',
    );
    return {
      conversationId: input.conversationId,
      submissionId,
      delivery: input.mode === 'interrupt' && hadActive ? 'interrupted' : 'queued',
    };
  }

export async function runWorkerTurn(state: AcpDirectChatRunnerState, input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome> {
    const submissionId = `acp-work-${crypto.randomUUID()}`;
    const idleTimeout = input.idleTimeout === true;
    // 非法/非有限值回退安全默认，避免 setTimeout(NaN) 触发 TimeoutNaNWarning 并 1ms 空转。
    const timeoutMs = Number.isFinite(input.timeoutMs)
      ? Math.max(idleTimeout ? 1 : 1000, Math.floor(input.timeoutMs))
      : idleTimeout
        ? DEFAULT_WORKER_IDLE_TIMEOUT_MS
        : 1000;
    const cancelOnTimeout = input.cancelOnTimeout !== false;
    // 调用方可能传「带 acpAgentId 的 bot 副本」（Swarm ACP 成员）：平台侧仍按 bot.id 归属，
    // 但这一轮选外部智能体用副本上的 acpAgentId。
    const agentIdOverride = input.bot.acpAgentId?.trim();
    const settlement = createTurnSettlement();
    const item: PendingDirectMessage = {
      id: submissionId,
      modelPrompt: input.modelPrompt,
      mode: 'followUp',
      displayText: input.displayText,
      origin: 'bot',
      fromBotId: input.fromBotId,
      settlement,
      ...(agentIdOverride ? { agentIdOverride } : {}),
      // 空闲模式由下面的看门狗负责：有流活动 / 新条目就续期，所以不能给这条加 maxWallClockSec 硬上限
      // （那会在固定墙钟处把仍在流式输出的回合杀掉，让活动续期失效）。墙钟模式保持原行为：
      // cancelOnTimeout 时给 manager 一个略大于 timeoutMs 的硬上限（+1s 余量），确保到点也能中止。
      ...(cancelOnTimeout && !idleTimeout ? { maxWallClockSec: Math.max(1, Math.ceil(timeoutMs / 1000)) + 1 } : {}),
      // 协调者 cancelOnTimeout:false 时禁掉 manager 空闲兜底（避免 runner 超时 10s 后被强杀）；
      // 其余空闲模式把窗口透传给 executeOneTurn → manager 作为比 runner 更晚的兜底。
      ...(idleTimeout && !cancelOnTimeout
        ? { disableIdleWatchdog: true }
        : idleTimeout
          ? { idleTimeoutMs: timeoutMs }
          : {}),
    };

    const active = enqueueTurn(state,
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
      // 清空队列里其余的消息并逐条结算 cancelled（并发等待的 worker 不会挂住），再中止当前回合。
      active.clearQueueRequested = true;
      active.clearEpoch += 1;
      active.discardPersistedOnExit = true;
      dropQueuedItemsAsCancelled(active, (dropped) => discardPersistedWake(state, dropped, '回合中止，排队唤醒已取消'));
      discardPendingWakeRetriesForConversation(state, input.conversationId, '回合中止，排队唤醒已取消');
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

    // 超时只唤醒这次等待（`cancelOnTimeout:false` 时循环与当前回合不受影响）。
    let waitDone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wakeTimeoutWait!: () => void;
    const timeoutWait = new Promise<'timeout'>((resolve) => {
      wakeTimeoutWait = () => resolve('timeout');
    });
    const removeOwnQueuedItem = () => {
      const idx = active.queue.findIndex((entry) => entry.id === item.id);
      if (idx >= 0) {
        const [removed] = active.queue.splice(idx, 1);
        settleTurnItem(removed!, { ok: false, text: '', cancelled: true });
        const roundIdx = active.roundSettlements.indexOf(settlement);
        if (roundIdx >= 0) {
          active.roundSettlements.splice(roundIdx, 1);
          settlement.resolve({ ok: false, text: '', cancelled: true });
        }
        state.projector.emitNow(input.conversationId, active);
      }
    };
    const fireTimeout = () => {
      if (waitDone || timedOut || externallyAborted) return;
      timedOut = true;
      if (cancelOnTimeout) {
        // 排队中且还没轮到自己时只摘除自身，绝不 stopRun() 误杀正在跑的前一条与其余队列。
        if (active.currentItem?.id === item.id) stopRun();
        else removeOwnQueuedItem();
      }
      wakeTimeoutWait();
    };
    let armIdleWatchdog: (() => void) | undefined;
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    if (idleTimeout) {
      // 空闲看门狗循环：hold 期间暂停，endHold/活动/通知刷新 lastActivityAt 并重新武装；
      // 连续空闲满 `timeoutMs` 才触发超时逻辑。
      const turnStartedAt = Date.now();
      armIdleWatchdog = () => {
        clearTimer();
        if (waitDone || timedOut || externallyAborted || active.holdCount > 0) return;
        const activityAt = Math.max(turnStartedAt, active.lastActivityAt ?? 0);
        const remaining = timeoutMs - Math.max(0, Date.now() - activityAt);
        if (remaining <= 0) {
          fireTimeout();
          return;
        }
        timer = setTimeout(() => {
          timer = undefined;
          armIdleWatchdog?.();
        }, remaining);
        timer.unref?.();
      };
      active.idleWatchdogWakers.add(armIdleWatchdog);
      armIdleWatchdog();
    } else {
      // 墙钟模式（默认，assignment / subagent / routine 的剩余墙钟预算）：到点就超时，活动不续期。
      timer = setTimeout(() => {
        timer = undefined;
        fireTimeout();
      }, timeoutMs);
      timer.unref?.();
    }

    let itemResult: DirectTurnResult | undefined;
    try {
      if (cancelOnTimeout) {
        // 只等自己这一条的结果：成功 / 失败 / abort 后 `drainLoop` 都会立即 settle 它；
        // 超时时正在跑的已被 stopRun() 中止，仍在排队的已被摘除并结算 cancelled。
        itemResult = await settlement.promise;
      } else {
        const winner = await Promise.race([
          settlement.promise.then((result) => ({ kind: 'settled' as const, result })),
          timeoutWait.then(() => ({ kind: 'timeout' as const })),
        ]);
        if (winner.kind === 'settled') {
          itemResult = winner.result;
        } else {
          // 超时只结束等待：若这条还没出队开跑，按 submissionId 只摘掉它自己（不影响正在执行的回合，
          // 其它用户消息不动），否则陈旧 wake 之后会被执行且水位不推进，造成重复投递。
          // 已开跑的保持不中断（只返回 timeout）。
          removeOwnQueuedItem();
        }
      }
    } finally {
      waitDone = true;
      if (armIdleWatchdog) active.idleWatchdogWakers.delete(armIdleWatchdog);
      clearTimer();
      input.signal?.removeEventListener('abort', onAbort);
    }

    if (timedOut) {
      return {
        status: 'timeout',
        text: '',
        error: cancelOnTimeout ? '任务超时，已停止。' : '任务超时。',
      };
    }
    if (externallyAborted || input.signal?.aborted || itemResult?.cancelled) {
      return { status: 'cancelled', text: itemResult?.text ?? '' };
    }
    if (itemResult?.ok) {
      return {
        status: 'completed',
        text: itemResult.text,
        ...(itemResult.routineCompletion ? { routineCompletion: itemResult.routineCompletion } : {}),
      };
    }
    return {
      status: 'failed',
      text: '',
      error: itemResult?.error || 'ACP 任务执行失败',
    };
  }
