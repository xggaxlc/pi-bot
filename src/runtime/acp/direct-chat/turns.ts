import crypto from 'node:crypto';
import type { JsonValue } from '@earendil-works/chord/json';
import { AppThread } from '../../../domain/docs.js';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import type { AcpBridgeSessionKind, AcpBridgeSessionServers } from '../../acp-platform-bridge.js';
import { buildAcpPlatformSystemPrompt } from '../../acp-platform-prompt.js';
import { AcpClientError } from '../../acp-manager.js';
import { createAcpPermissionHandler } from '../permission-gate.js';
import { bindExternalMcpFingerprint, createTurnMcpServerResolver, evictIfExternalMcpDrifted } from './mcp-servers.js';
import { backfillAcpModelPin, writeModelFallbackNote } from './model-identity.js';
import { resolveAcpBotModelAndThinking } from '../protocol-options.js';
import { classifyAcpUsage } from '../usage-normalize.js';
import {
  log,
  ctx,
  sessionKindOfThread,
  createTurnSettlement,
  resolveTurnAcpModelAndThinking,
  settleTurnItem,
  dropQueuedItemsAsCancelled,
  turnRequestIdOf,
} from './shared.js';
import type {
  PendingDirectMessage, ActiveDirectConversation, DirectTurnResult,
  AcpDirectSendInput, AcpSystemInput, AcpWorkerTurnInput, AcpWorkerTurnOutcome,
} from './types.js';
import type { AcpDirectChatRunnerInternal } from './internal.js';
import { AcpTurnTranscript } from './transcript.js';
import { legacyAcpPromptSectionFallback, syncRunnerAcpPromptSections } from './prompt-sections-sync.js';
import { writePolicyDenyNote } from './policy-deny-note.js';

/** runner 空闲看门狗比 manager 小一档余量，保证超时结算走 runner 语义；manager 仍作兜底。 */
const IDLE_TIMEOUT_MANAGER_MARGIN_MS = 10_000;
const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 30 * 60_000;

function notifyIdleWatchdogs(run: ActiveDirectConversation): void {
  for (const wake of run.idleWatchdogWakers) wake();
}

function touchRunActivity(run: ActiveDirectConversation): void {
  run.lastActivityAt = Date.now();
  if (run.holdCount === 0) notifyIdleWatchdogs(run);
}

function beginRunHold(run: ActiveDirectConversation): void {
  run.holdCount += 1;
  notifyIdleWatchdogs(run);
}

function endRunHold(run: ActiveDirectConversation): void {
  if (run.holdCount <= 0) return;
  run.holdCount -= 1;
  if (run.holdCount === 0) {
    run.lastActivityAt = Date.now();
    notifyIdleWatchdogs(run);
  }
}

function fallbackUsage(run: ActiveDirectConversation): { used: number; size: number } | undefined {
  return run.contextTokens !== undefined && run.contextWindow !== undefined
    ? { used: run.contextTokens, size: run.contextWindow }
    : undefined;
}

async function writeAcpReplyError(run: ActiveDirectConversation, error: string, agentId?: string): Promise<DirectTurnResult> {
  const data = { ...turnRequestIdOf(run), text: '', error, ...(agentId ? { agentId } : {}), at: Date.now() };
  await run.conversation.submit({ type: 'write', entry: { kind: 'app.acp-reply', data } }, ctx);
  return { ok: false, text: '', error };
}

export async function sendMessage(
    this: AcpDirectChatRunnerInternal,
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
      const resolved = await sessionKindOfThread(this.deps.harness, conversationId);
      sessionKind = resolved.sessionKind;
      taskId = resolved.taskId;
    } catch (error) {
      log.warn(`reading session kind of ${conversationId} failed; falling back to dm:`, error);
    }

    if (input.mode === 'steer') {
      const outcome = await this.trySteerDirectInput(conversationId, item);
      if (outcome !== 'fallback') return { conversationId, submissionId, interruptedTasks: 0 };
    }
    this.enqueueTurn(conversation, conversationId, bot, item, input.mode, sessionKind, taskId);
    return { conversationId, submissionId, interruptedTasks: 0 };
  }

export function enqueueSystemInput(this: AcpDirectChatRunnerInternal, input: AcpSystemInput): { conversationId: string; submissionId: string } {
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

export async function deliverSystemInput(
    this: AcpDirectChatRunnerInternal,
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
      const outcome = await this.trySteerDirectInput(input.conversationId, item);
      if (outcome !== 'fallback') {
        return { conversationId: input.conversationId, submissionId, delivery: outcome };
      }
    }
    const hadActive = this.runs.has(input.conversationId);
    this.enqueueTurn(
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

export async function runWorkerTurn(this: AcpDirectChatRunnerInternal, input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome> {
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
      // 清空队列里其余的消息并逐条结算 cancelled（并发等待的 worker 不会挂住），再中止当前回合。
      active.clearQueueRequested = true;
      active.clearEpoch += 1;
      active.discardPersistedOnExit = true;
      dropQueuedItemsAsCancelled(active, (dropped) => this.discardPersistedWake(dropped, '回合中止，排队唤醒已取消'));
      this.discardPendingWakeRetriesForConversation(input.conversationId, '回合中止，排队唤醒已取消');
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
        this.projector.emitNow(input.conversationId, active);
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

export function resolveTurnWaiters(this: AcpDirectChatRunnerInternal, run: ActiveDirectConversation): void {
    const waiters = run.turnSettledResolvers.splice(0, run.turnSettledResolvers.length);
    for (const resolve of waiters) resolve();
  }

export async function drainLoop(this: AcpDirectChatRunnerInternal, conversationId: string, run: ActiveDirectConversation): Promise<void> {
    let currentItem: PendingDirectMessage | undefined;
    let lastItemResult: DirectTurnResult | undefined;
    try {
      while (run.queue.length > 0 && this.runs.get(conversationId) === run) {
        const nextItem = run.queue.shift()!;
        currentItem = nextItem;
        run.currentItem = nextItem;
        run.cancelRequested = false;
        run.clearQueueRequested = false;
        run.discardPersistedOnExit = false;
        run.lastActivityAt = Date.now();
        run.partial = '';
        run.partialThinking = '';
        run.statusHint = undefined;
        run.toolOrder = [];
        run.toolsById.clear();
        run.routineCompletion = undefined;
        const abortController = new AbortController();
        run.currentAbort = abortController;
        this.projector.emitNow(conversationId, run);

        let itemResult: DirectTurnResult;
        try {
          if (nextItem.persistedWake && !this.isPersistedWakeActionable(nextItem.persistedWake)) {
            this.discardPersistedWake(nextItem, '来源记录已取消或结束');
            itemResult = { ok: false, text: '', cancelled: true };
          } else {
            await this.writeDeferredEntry(run, nextItem);
            if (run.cancelRequested || abortController.signal.aborted) {
              itemResult = await this.recordCancelledNote(run);
            } else {
              itemResult = await this.executeOneTurn(conversationId, run, nextItem, abortController);
            }
          }
        } catch (error) {
          log.warn(`ACP direct turn error for ${conversationId}:`, error);
          itemResult = {
            ok: false,
            text: '',
            error: error instanceof Error ? error.message : String(error),
          };
        }
        settleTurnItem(nextItem, itemResult);
        lastItemResult = itemResult;
        currentItem = undefined;
        run.currentItem = undefined;
        run.currentAbort = undefined;
        this.resolveTurnWaiters(run);
      }
    } catch (error) {
      log.warn(`ACP direct loop error for ${conversationId}:`, error);
      if (currentItem) {
        const failure = {
          ok: false,
          text: '',
          error: error instanceof Error ? error.message : String(error),
        };
        settleTurnItem(currentItem, failure);
        lastItemResult = failure;
        currentItem = undefined;
        run.currentItem = undefined;
        run.currentAbort = undefined;
      }
    } finally {
      if (currentItem) {
        const cancelled = { ok: false, text: '', cancelled: true };
        settleTurnItem(currentItem, cancelled);
        lastItemResult = cancelled;
        run.currentItem = undefined;
        run.currentAbort = undefined;
      }
      dropQueuedItemsAsCancelled(run, run.discardPersistedOnExit ? (dropped) => this.discardPersistedWake(dropped, '排队唤醒已取消') : undefined);
      // 任务 / 分身 / 定时执行会话的一轮：整条队列跑完才结算（旧语义），以最后一条的结果收尾。
      if (run.roundSettlements.length > 0) {
        const settlements = run.roundSettlements.splice(0, run.roundSettlements.length);
        const outcome = lastItemResult ?? { ok: false, text: '', cancelled: true };
        for (const settlement of settlements) settlement.resolve(outcome);
      }
      this.projector.clearFlushTimer(run);
      this.resolveTurnWaiters(run);
      if (this.runs.get(conversationId) === run) {
        this.runs.delete(conversationId);
        this.projector.emitNow(conversationId, undefined, run.botId);
      }
    }
  }

export async function writeDeferredEntry(
    this: AcpDirectChatRunnerInternal,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    retryOnFailure = true,
  ): Promise<void> {
    if (!item.deferredEntry) return;
    const raw = item.deferredEntry.data;
    const data =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? ({ ...(raw as Record<string, JsonValue>), at: Date.now() } as JsonValue)
        : raw;
    if (item.persistedWake && run.discardPersistedOnExit) { this.discardPersistedWake(item, '会话已重置，排队唤醒已取消'); return; }
    try {
      await run.conversation.submit({ type: 'write', ...(item.deferredEntry.requestId ? { requestId: item.deferredEntry.requestId } : {}), entry: { kind: item.deferredEntry.kind, data } }, ctx);
      if (item.persistedWake) this.completePersistedWake(item.persistedWake);
    } catch (error) {
      if (item.persistedWake) this.handlePersistedWakeWriteError(run, item, error, retryOnFailure);
      throw error;
    }
  }

export async function recordCancelledNote(
    this: AcpDirectChatRunnerInternal,
    run: ActiveDirectConversation,
    returnText = run.partial,
  ): Promise<DirectTurnResult> {
    await run.conversation.submit(
      { type: 'write', entry: { kind: 'app.note', data: { ...turnRequestIdOf(run), turnCancelled: true, text: '已停止外部 ACP 智能体执行', level: 'warn', at: Date.now() } } },
      ctx,
    );
    return { ok: false, text: returnText, cancelled: true };
  }

export async function executeOneTurn(
    this: AcpDirectChatRunnerInternal,
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    abortController: AbortController,
  ): Promise<DirectTurnResult> {
    const storedBot = this.deps.store.getBot(run.botId);
    // 每轮在 dropOwnerAcpPrefs 前按会话文档刷新身份，避免过期缓存错放工具或继承 owner 配置。
    const session = await sessionKindOfThread(this.deps.harness, conversationId).catch((error) => {
      log.warn(`reading session kind of ${conversationId} failed; using the queued one:`, error);
      return { sessionKind: run.sessionKind, ...(run.taskId ? { taskId: run.taskId } : {}) };
    });
    run.sessionKind = session.sessionKind;
    const turnTaskId = session.taskId ?? run.taskId;
    // 外部智能体可用覆写值（Swarm 成员）；平台侧仍归属原 Bot。
    // 同引擎 Swarm 成员继承主 Bot 的 acpModel/acpThinkingLevel；跨引擎（或原生成员宿主）仍清空以防模型 ID 不匹配。
    const overrideAgentId = item.agentIdOverride?.trim() || undefined;
    const dropOwnerAcpPrefs =
      overrideAgentId !== undefined && overrideAgentId !== storedBot?.acpAgentId?.trim();
    const bot =
      storedBot && dropOwnerAcpPrefs
        ? {
            ...storedBot,
            ...(overrideAgentId ? { acpAgentId: overrideAgentId } : {}),
            acpModel: undefined,
            acpThinkingLevel: undefined,
          }
        : storedBot;
    const agentId = bot?.acpAgentId?.trim();
    if (!bot || !agentId) {
      return await writeAcpReplyError(run, '该智能体未绑定有效的外部 ACP 智能体');
    }

    let cwd: string;
    let threadDoc: { cwd?: string; parentName?: string; title?: string; model?: { provider?: string; modelId?: string }; modelName?: string; thinkingLevel?: string; acpPromptSnapshots?: Record<string, string> } | undefined;
    let threadCwd: string | undefined;
    let threadParentName: string | undefined;
    let threadTitle: string | undefined;
    try {
      // 会话线程的 `cwd`（如 Swarm 成员的独立 worktree）优先于智能体配置 / Bot 工作区；边界校验与配置 cwd 同一套。
      threadDoc = await this.deps.harness()
        .snapshot(AppThread, conversationIdOf(conversationId), ctx)
        .catch(() => undefined);
      threadCwd = typeof threadDoc?.cwd === 'string' && threadDoc.cwd.trim() ? threadDoc.cwd.trim() : undefined;
      threadParentName =
        typeof threadDoc?.parentName === 'string' ? threadDoc.parentName.trim().toLowerCase() : undefined;
      threadTitle = typeof threadDoc?.title === 'string' && threadDoc.title.trim() ? threadDoc.title.trim() : undefined;
      cwd = this.resolveWorkingDir(bot, agentId, threadCwd);
    } catch (err) {
      return await writeAcpReplyError(run, err instanceof Error ? err.message : String(err), agentId);
    }

    const transcript = new AcpTurnTranscript(run, agentId, (tool) =>
      this.bridge?.consumeDispatchTaskId(conversationId, tool.toolName, tool.output, tool.inputObj),
    );
    const startedAt = Date.now();
    let firstChunkAt: number | undefined;
    const markFirstChunk = () => {
      if (firstChunkAt === undefined) firstChunkAt = Date.now();
    };
    let storedSessionId = await this.readStoredSessionId(conversationId);
    const services = this.deps.services?.();
    let bridgeServers: AcpBridgeSessionServers | undefined;
    if (this.bridge && services) {
      try {
        bridgeServers = await this.bridge.getOrCreateSessionServers({ botId: bot.id, conversationId, sessionKind: session.sessionKind, agentId });
        // 等审批的远程命令要跟着这一轮的中止一起收，不能等满 5 分钟。
        this.bridge.trackTurnAbort(conversationId, abortController.signal);
      } catch (err) {
        log.warn(`failed to start ACP platform MCP bridge for ${conversationId}:`, err);
      }
    }

    let policyDenyNotified = false;
    const rawPermissionHandler = services
      ? createAcpPermissionHandler({
          services,
          botId: bot.id,
          agentId,
          conversationId,
          cwd,
          sessionKind: session.sessionKind,
          customAcpPath: this.deps.customAcpPath,
          signal: abortController.signal,
          onPolicyDeny: (displayTool) => {
            if (policyDenyNotified) return;
            policyDenyNotified = true;
            return writePolicyDenyNote(run, displayTool);
          },
          onPlatformToolApproved: (tool, args, meta) => this.bridge?.recordOneShotApproval({ conversationId, botId: bot.id, agentId, approvalId: meta?.approvalId }, tool, args),
        })
      : undefined;
    const permissionHandler = rawPermissionHandler
      ? async (params: Parameters<typeof rawPermissionHandler>[0]) => {
          beginRunHold(run);
          try {
            return await rawPermissionHandler(params);
          } finally {
            endRunHold(run);
          }
        }
      : undefined;

    const acpStatus = this.manager.listStatuses?.(this.deps.customAcpPath).find((a) => a.id === agentId);
    const acpModelPin = backfillAcpModelPin(this.deps.store, bot.id, agentId, acpStatus?.models);
    const turnAcp = resolveTurnAcpModelAndThinking({ sessionKind: session.sessionKind, agentId, bot: { ...bot, acpModelPin }, threadDoc, acpStatus });
    const acpCtx = { botId: bot.id, conversationId, sessionKind: session.sessionKind, agentId };
    const pluginSync = await syncRunnerAcpPromptSections({
      harness: this.deps.harness, conversationId, context: acpCtx, seenSnapshots: threadDoc?.acpPromptSnapshots,
      legacyFallback: legacyAcpPromptSectionFallback(threadDoc),
      listSections: this.deps.listPromptSections, fallbackListSections: (c) => services?.kernelAcpTools?.listPromptSectionsForContext(c) ?? [],
    });
    const buildSystemPrompt = () =>
      buildAcpPlatformSystemPrompt({
        bot, store: this.deps.store, memory: this.deps.memory, sessionKind: session.sessionKind,
        taskId: turnTaskId, fromBotId: item.fromBotId, isWorktree: Boolean(threadCwd),
        ...(threadParentName !== undefined ? { parentName: threadParentName } : {}),
        ...(threadTitle ? { threadTitle } : {}),
        ...(pluginSync.extraSections.length > 0 ? { extraSections: pluginSync.extraSections } : {}),
        ...(session.sessionKind === 'dm' && acpStatus?.models?.length ? { acpModels: acpStatus.models } : {}),
      });
    let persistChain: Promise<void> = Promise.resolve();
    const initialAcp = resolveAcpBotModelAndThinking(
      { acpAgentId: agentId, acpModel: turnAcp.acpModel, acpThinkingLevel: turnAcp.acpThinkingLevel },
      turnAcp.noThinkingSupported && acpStatus ? { ...acpStatus, defaultThinkingLevel: undefined } : acpStatus,
    );
    run.model = initialAcp.model;
    run.thinkingLevel = initialAcp.thinkingLevel;
    const persistDiscoveredSessionId = (sid: string) => {
      if (!sid) return;
      run.activeAgentId = agentId;
      run.activeSessionId = sid;
      bindExternalMcpFingerprint(
        conversationId,
        agentId,
        sid,
        services ? { botId: bot.id, taskId: turnTaskId ?? '', audit: (entry) => services.db.audit(entry) } : undefined,
      );
      if (sid === storedSessionId) return;
      storedSessionId = sid;
      persistChain = persistChain
        .then(() => this.persistSessionId(conversationId, sid))
        .catch((err) => {
          log.warn(`persisting discovered ACP sessionId for ${conversationId} failed:`, err);
        });
    };

    const resolveTurnMcpServers = createTurnMcpServerResolver(
      run, conversationId, bridgeServers, undefined, agentId, { botSecurity: bot.security },
    );
    const runWithSession = async (sessionIdToUse?: string) => {
      touchRunActivity(run);
      await evictIfExternalMcpDrifted(this.manager, conversationId, agentId, sessionIdToUse, bot.security);
      return await this.manager.runPrompt({
        agentId,
        prompt: sessionIdToUse ? `${pluginSync.prefix}${item.modelPrompt}` : item.modelPrompt,
        cwd,
        sessionId: sessionIdToUse,
        sessionScope: conversationId,
        onSessionId: persistDiscoveredSessionId,
        onStatusHint: (hint) => this.projector.setStatusHint(conversationId, run, hint),
        model: turnAcp.acpModel,
        ...(turnAcp.acpModelName ? { modelName: turnAcp.acpModelName } : {}),
        onModelResolved: (fallback) => void writeModelFallbackNote(conversationId, run, fallback),
        thinkingLevel: turnAcp.acpThinkingLevel,
        ...(item.maxWallClockSec ? { maxWallClockSec: item.maxWallClockSec } : {}),
        // 协调者 cancelOnTimeout:false 禁用 manager 空闲兜底；其余空闲模式加余量保证 runner 先判超时。
        ...(item.disableIdleWatchdog
          ? { disableIdleWatchdog: true }
          : item.idleTimeoutMs !== undefined
            ? { idleTimeoutMs: item.idleTimeoutMs + IDLE_TIMEOUT_MANAGER_MARGIN_MS }
            : {}),
        ...(!sessionIdToUse ? { systemPromptAppend: buildSystemPrompt() } : {}),
        resolveMcpServers: resolveTurnMcpServers,
        ...(permissionHandler ? { onPermissionRequest: permissionHandler } : {}),
        sessionKind: session.sessionKind,
        bindActivity: (control) => {
          let localHolds = 0;
          const wrapped = {
            touch: () => {
              touchRunActivity(run);
              control.touch();
            },
            beginHold: () => {
              localHolds += 1;
              beginRunHold(run);
              control.beginHold();
            },
            endHold: () => {
              if (localHolds > 0) {
                localHolds -= 1;
                endRunHold(run);
              }
              control.endHold();
            },
          };
          const unbindBridge = this.bridge?.trackTurnActivity(conversationId, wrapped);
          return () => {
            unbindBridge?.();
            while (localHolds > 0) {
              localHolds -= 1;
              endRunHold(run);
            }
          };
        },
        onActivity: () => {
          touchRunActivity(run);
        },
        ...(item.images && item.images.length > 0 ? { images: item.images } : {}),
        signal: abortController.signal,
        customPath: this.deps.customAcpPath,
        onUpdate: (ev) => {
          this.projector.applyUpdate(conversationId, run, ev, markFirstChunk, transcript.projectorHooks);
        },
      });
    };

    const finalizeTurnCancelled = async (usage?: { used: number; size: number }): Promise<DirectTurnResult> => {
      const cancelled = await transcript.finalizeCancelled({ startedAt, usage });
      if (cancelled) return cancelled;
      return await this.recordCancelledNote(run, transcript.fullText());
    };

    try {
      const hadStoredSession = Boolean(storedSessionId);
      let result;
      try {
        result = await runWithSession(storedSessionId);
      } catch (firstErr) {
        const canRetryFresh =
          hadStoredSession &&
          !run.cancelRequested &&
          !abortController.signal.aborted &&
          !transcript.hasProducedOutput() &&
          !run.partial &&
          !run.partialThinking &&
          run.toolOrder.length === 0 &&
          firstErr instanceof AcpClientError &&
          firstErr.code === 'runtime';
        if (!canRetryFresh) throw firstErr;
        await persistChain;
        await this.persistSessionId(conversationId, undefined);
        storedSessionId = undefined;
        run.activeSessionId = undefined;
        result = await runWithSession(undefined);
      }

      if (result.sessionId) {
        persistDiscoveredSessionId(result.sessionId);
      }
      await persistChain;
      await pluginSync.delivered();

      const reportedModel = result.model ?? turnAcp.acpModel;
      try {
        this.deps.onAcpTurnUsage?.({
          botId: bot.id,
          conversationId,
          agentId,
          sessionId: result.sessionId,
          ...(reportedModel ? { model: reportedModel } : {}),
          ...(result.tokenUsage ? { tokenUsage: result.tokenUsage } : {}),
          ...(result.tokenUsageSource ? { tokenUsageSource: result.tokenUsageSource } : {}),
          // 优先沿用上游三态与 clamp/raised/unfolded 留痕；缺失时才按 tokenUsage + issues 本地回退。
          ...(result.tokenUsageIssues?.length ? { tokenUsageIssues: result.tokenUsageIssues } : {}),
          tokenUsageStatus: result.tokenUsageStatus ?? classifyAcpUsage(result.tokenUsage, result.tokenUsageIssues),
          stopReason: result.stopReason,
        });
      } catch (usageError) {
        log.warn(`recording ACP usage for ${conversationId} failed:`, usageError);
      }

      const settledAt = Date.now();
      const durationMs = Math.max(0, settledAt - startedAt);
      const ttftMs = firstChunkAt !== undefined ? Math.max(0, firstChunkAt - startedAt) : undefined;
      const usage = result.usage ?? fallbackUsage(run);
      if (usage) {
        this.projector.recordUsage(conversationId, usage.used, usage.size);
      }
      if (result.stopReason === 'cancelled' || run.cancelRequested || abortController.signal.aborted) {
        return await finalizeTurnCancelled(usage);
      }
      const perTurnTokenUsage =
        result.tokenUsage &&
        (result.tokenUsageSource === 'usage_update' || result.tokenUsageSource === 'prompt_response_turn')
          ? result.tokenUsage
          : undefined;
      return await transcript.finalizeSuccess({
        result, model: reportedModel, ...(perTurnTokenUsage ? { tokenUsage: perTurnTokenUsage } : {}),
        durationMs, ttftMs, usage, settledAt,
      });
    } catch (error) {
      const isCancelled =
        run.cancelRequested ||
        abortController.signal.aborted ||
        (error instanceof AcpClientError && error.code === 'cancelled');

      if (isCancelled) {
        const usage = fallbackUsage(run);
        return await finalizeTurnCancelled(usage);
      }

      const message = error instanceof Error ? error.message : String(error);
      return await transcript.finalizeError(message);
    } finally {
      await persistChain;
      this.projector.setStatusHint(conversationId, run, undefined);
      run.activeSessionId = undefined;
      run.activeAgentId = undefined;
      this.bridge?.clearTurnAbort(conversationId, abortController.signal);
    }
  }
