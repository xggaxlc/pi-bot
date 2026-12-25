import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { defineTask, type Harness, type Task } from '@earendil-works/pi-durable';
import type { BotDb } from '../../db.js';
import {
  clearSwarmCoordinatorWorkConversation,
  getCoordinatorLastDeliveredSeq,
  getMemberLastPostSeqRow,
  getSwarmMemberRow,
  getSwarmRow,
  getSwarmWakeRow,
  hasMemberPostedSinceRow,
  listSteeredSwarmSeqs,
  listSwarmMemberRows,
  settleSwarmWake,
  settleSwarmWakeAndAdvanceTx,
  updateSwarmMemberStateRow,
} from '../../db/swarms.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { AppThread } from '../../domain/docs.js';
import type { DomainStore } from '../../domain/store.js';
import { createLogger } from '../../log.js';
import { errorMessage } from '../errors.js';
import { formatSwarmCoordinatorTaskId, formatSwarmTaskId } from '../session-kind.js';
import { readSessionAnswer, waitSubmissionIdleBounded } from '../session-probe.js';
import { formatCoordinatorKickoffContext } from './coordinator-kickoff.js';
import {
  formatBoardDelivery,
  hasNewAddressedSinceLastPost,
  hasUnreadMentionInRange,
  loadUnreadSwarmMessages,
} from './board-delivery.js';
import { resolveSwarmIdleTimeoutMs } from './member-spawn.js';
import { resetCoordinatorFailureNotice } from './router-notices.js';
import type { ThreadService } from '../threads.js';
import {
  SWARM_TURN_TASK_NAME,
  type SwarmActivitySubscriber,
  type SwarmAcpTurnHook,
  type SwarmAcpTurnHookInput,
  type SwarmAcpTurnHookOutcome,
  type SwarmRouterCallbacks,
  type SwarmTurnTaskCheckpoint,
  type SwarmTurnTaskInput,
} from './types.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

export type SwarmTurnTask = Task<SwarmTurnTaskInput, SwarmTurnTaskCheckpoint, { status: string }, object>;

/** ACP 回合钩子契约（定义在 types.ts，由 platform-wiring 注入）。 */
export type SwarmAcpTurnInput = SwarmAcpTurnHookInput;
export type SwarmAcpTurnOutcome = SwarmAcpTurnHookOutcome;
export type SwarmRunAcpTurn = SwarmAcpTurnHook;

export interface SwarmTurnTaskDeps {
  readonly db: BotDb;
  readonly store?: DomainStore;
  harness(): Harness;
  threads(): ThreadService;
  callbacks: SwarmRouterCallbacks;
  runAcpTurn?: SwarmRunAcpTurn;
  /** 原生回合的活动订阅（platform-wiring 接入；缺省时退化为无活动的墙钟超时）。 */
  subscribeActivity?: SwarmActivitySubscriber;
  now?: () => number;
  /** 测试覆盖：空闲超时 ms（不传则每轮按 `swarm.botId` 读设置 `swarm.idleTimeoutMin`）。 */
  turnTimeoutMs?: number;
}

/** Swarm 成员行上的 `acpAgentId`（空串/缺省 = 原生成员）。字段由 schema v18 引入，旧库/旧类型下安全读空。 */
export function acpAgentIdOfMember(member: { acpAgentId?: string } | null | undefined): string {
  return typeof member?.acpAgentId === 'string' ? member.acpAgentId.trim() : '';
}

/**
 * 等 ACP 回合结果，但 abort 时立即返回 `cancelled` 而不中止外部 ACP 回合。
 * 协调者会话即用户的 DM：暂停/收口 Swarm 不得打断用户与 ACP Bot 正在进行的对话。
 */
function awaitAcpTurnWithAbort(
  promise: Promise<SwarmAcpTurnOutcome>,
  signal: AbortSignal | undefined,
): Promise<SwarmAcpTurnOutcome> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.then(() => {}, () => {});
    return Promise.resolve({ status: 'cancelled', text: '' });
  }
  return new Promise<SwarmAcpTurnOutcome>((resolve) => {
    let done = false;
    const finish = (outcome: SwarmAcpTurnOutcome) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const onAbort = () => finish({ status: 'cancelled', text: '' });
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(finish, (error) => finish({ status: 'failed', text: '', error: errorMessage(error) }));
  });
}

export function createSwarmTurnTask(deps: SwarmTurnTaskDeps): SwarmTurnTask {
  const now = () => (deps.now ? deps.now() : Date.now());

  return defineTask<SwarmTurnTaskInput, SwarmTurnTaskCheckpoint, { status: string }, object>({
    name: SWARM_TURN_TASK_NAME,
    version: 1,
    initial: () => ({ phase: 'run', startedAt: now() }),
    phases: {
      run: async (subject, runtime, ctx) => {
        const { swarmId, wakeId, memberName } = subject.input;
        const startedAt = subject.state.checkpoint.startedAt || now();

        const wake = getSwarmWakeRow(deps.db.db, wakeId);
        const swarm = getSwarmRow(deps.db.db, swarmId);
        const isCoordinator = memberName === 'coordinator';
        const member = isCoordinator ? undefined : getSwarmMemberRow(deps.db.db, swarmId, memberName);

        if (!wake || wake.status === 'cancelled' || wake.status === 'done' || wake.status === 'failed') {
          await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: { status: 'skipped' } } }), ctx);
          return;
        }
        if (!swarm || swarm.status !== 'active' || (!isCoordinator && (!member || member.state === 'killed'))) {
          settleSwarmWake(deps.db.db, wakeId, 'cancelled', now(), 'Swarm已暂停/结束或成员已终止');
          if (!isCoordinator && member && member.state === 'working') {
            const next = updateSwarmMemberStateRow(deps.db.db, swarmId, memberName, {
              state: 'stopped',
              activeWakeId: '',
              now: now(),
            });
            if (next) deps.callbacks.publishEvent(swarmId, 'member', { member: next });
          } else if (isCoordinator) {
            deps.callbacks.publishEvent(swarmId, 'updated');
          }
          await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: { status: 'cancelled' } } }), ctx);
          return;
        }

        const acpAgentId = isCoordinator
          ? (deps.store?.getBot(swarm.botId)?.acpAgentId ?? '').trim()
          : acpAgentIdOfMember(member);
        const isAcpTurn = acpAgentId !== '';
        const targetConversationId = isCoordinator
          ? swarm.coordinatorWorkConversationId || swarm.coordinatorConversationId
          : member!.conversationId;
        const dedicatedCoordinator = isCoordinator && targetConversationId !== swarm.coordinatorConversationId;
        // Snapshot current board head at turn start so stale queued ranges are caught up in one turn.
        const scanUpToSeq = Math.max(wake.toSeq, swarm.boardSeq);
        // 每轮实时读设置（按 swarm.botId 解析全局 + 单 Bot 覆写），改设置后下一轮生效；成员与服务端协调者共用。
        const idleTimeoutMs = resolveSwarmIdleTimeoutMs(swarm.botId, deps.turnTimeoutMs);
        const coordinatorPrevDelivered = isCoordinator ? getCoordinatorLastDeliveredSeq(deps.db.db, swarmId) : 0;
        const afterSeq = isCoordinator
          ? Math.max(0, wake.fromSeq - 1, coordinatorPrevDelivered)
          : member!.lastDeliveredSeq;
        const loaded = loadUnreadSwarmMessages(deps.db.db, swarmId, afterSeq, scanUpToSeq);
        const rawDelivery = loaded.rows;
        const steeredSeqs = isCoordinator
          ? new Set<number>()
          : listSteeredSwarmSeqs(deps.db.db, swarmId, memberName, afterSeq, scanUpToSeq);
        const delivery = steeredSeqs.size > 0
          ? rawDelivery.filter((msg) => !steeredSeqs.has(msg.seq))
          : rawDelivery;

        if (delivery.length === 0) {
          const emptyAt = now();
          const lastScannedSeq = rawDelivery.length > 0 ? rawDelivery[rawDelivery.length - 1]!.seq : 0;
          const coveredSeq = lastScannedSeq > 0 ? lastScannedSeq : (isCoordinator ? coordinatorPrevDelivered : member!.lastDeliveredSeq);
          const settledEmpty = settleSwarmWakeAndAdvanceTx(deps.db.db, {
            wakeId,
            swarmId,
            memberName,
            status: 'done',
            now: emptyAt,
            deliveredToSeq: isCoordinator ? coveredSeq : undefined,
            watermarkToSeq: lastScannedSeq,
            advanceMemberWatermark: !isCoordinator && lastScannedSeq > 0,
            cancelCoveredUpToSeq: coveredSeq,
          });
          if (!isCoordinator) {
            const next = updateSwarmMemberStateRow(deps.db.db, swarmId, memberName, {
              state: 'waiting',
              activeWakeId: '',
              now: emptyAt,
            });
            if (next) deps.callbacks.publishEvent(swarmId, 'member', { member: next });
            if (
              settledEmpty &&
              lastScannedSeq > 0 &&
              lastScannedSeq < scanUpToSeq &&
              hasUnreadMentionInRange(deps.db.db, swarmId, memberName, lastScannedSeq, scanUpToSeq)
            ) {
              deps.callbacks.enqueueContinuationWake?.(swarmId, memberName, lastScannedSeq + 1, scanUpToSeq, emptyAt);
            }
          } else {
            deps.callbacks.publishEvent(swarmId, 'updated');
          }
          await deps.callbacks.onWakeSettled(swarmId, memberName);
          await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: { status: 'empty' } } }), ctx);
          return;
        }

        const formatted = formatBoardDelivery(swarmId, memberName, delivery, {
          skippedHead: loaded.skippedHead,
        });
        let needsCoordinatorKickoff = false;
        if (dedicatedCoordinator) {
          const harness = deps.harness();
          if (typeof harness.snapshot === 'function') {
            try {
              const threadDoc = await harness.snapshot(AppThread, conversationIdOf(targetConversationId), bgCtx);
              needsCoordinatorKickoff = coordinatorPrevDelivered === 0 || threadDoc?.swarmKickoffDelivered !== true;
            } catch {
              needsCoordinatorKickoff = true;
            }
          } else {
            // Fallback for minimal mock harnesses without snapshot/commit.
            needsCoordinatorKickoff = coordinatorPrevDelivered === 0;
            if (!needsCoordinatorKickoff) {
              try {
                const existingConv = await harness.conversation(conversationIdOf(targetConversationId), bgCtx);
                const page = existingConv
                  ? await existingConv.entries({ order: 'descending' }, 1, undefined, bgCtx)
                  : undefined;
                if (page && page.items.length === 0) needsCoordinatorKickoff = true;
              } catch {
                // 读取历史失败时不阻断唤醒投递。
              }
            }
          }
        }
        const modelContent = needsCoordinatorKickoff
          ? `${formatCoordinatorKickoffContext(swarm, listSwarmMemberRows(deps.db.db, swarmId))}\n\n${formatted.content}`
          : formatted.content;
        const fromSeq = delivery[0]!.seq;
        const toSeq = formatted.deliveredToSeq || delivery[delivery.length - 1]!.seq;
        const lastRawSeq = rawDelivery.length > 0 ? rawDelivery[rawDelivery.length - 1]!.seq : toSeq;
        // Advance through the whole scanned batch (including trailing steered seqs and older downgraded/omitted entries)
        // so superseded messages never trigger redundant follow-up wakes.
        const watermarkToSeq = Math.max(afterSeq, toSeq, lastRawSeq);
        const wakeEntryData = {
          swarmId,
          fromSeq,
          toSeq,
          count: delivery.length,
          authors: formatted.authors,
          preview: formatted.preview,
        };

        let settledStatus: 'done' | 'failed' | 'cancelled' = 'done';
        let settledError = '';

        try {
          if (isAcpTurn) {
            const runAcpTurn = deps.runAcpTurn;
            if (!runAcpTurn) throw new Error('Swarm ACP 回合运行器未配置');
            const conversation = await deps.harness().conversation(conversationIdOf(targetConversationId), bgCtx);
            if (!conversation) {
              if (dedicatedCoordinator) {
                // 工作会话丢失自愈：清列回退主对话/下轮重建，结算 failed 而不是永久失败循环。
                clearSwarmCoordinatorWorkConversation(deps.db.db, swarmId, targetConversationId, now());
                settledStatus = 'failed';
                settledError = '协调者工作会话丢失';
                log.warn(`coordinator work conversation lost for ${swarmId}: ${targetConversationId}; cleared for retry`);
              } else {
                throw new Error(`会话丢失: ${targetConversationId}`);
              }
            } else {
              // 同原生路径，把本轮板面增量作为 app.swarm-wake 落进会话（UI 的唤醒摘要用）。
              await conversation.submit(
                {
                  type: 'write',
                  requestId: wake.requestId,
                  entry: { kind: 'app.swarm-wake', data: { ...wakeEntryData, at: now() } },
                },
                bgCtx,
              );
              const useDmCoordinator = isCoordinator && !dedicatedCoordinator;
              const turnInput: SwarmAcpTurnInput = {
                conversationId: targetConversationId,
                botId: swarm.botId,
                acpAgentId,
                modelPrompt: modelContent,
                displayText: formatted.preview || 'Swarm 板面唤醒',
                sessionKind: isCoordinator ? (dedicatedCoordinator ? 'swarm_coordinator' : 'dm') : 'swarm',
                ...(isCoordinator
                  ? dedicatedCoordinator
                    ? { taskId: formatSwarmCoordinatorTaskId(swarm.id) }
                    : {}
                  : { taskId: formatSwarmTaskId(swarm.id, memberName) }),
                // 空闲超时：每次有输出 / 工具调用 / 用量更新都会续期，连续无活动满窗才判超时。
                timeoutMs: idleTimeoutMs,
                // 回退主对话的协调者超时只结束等待，不能打断用户和 ACP Bot 的对话；独立工作会话/成员可真停。
                cancelOnTimeout: !useDmCoordinator,
                ...(!useDmCoordinator && ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
              };
              // 订阅 ACP 会话实时事件，使长 ACP 回合也向 SwarmActivityTracker 喂活跃度，避免 15–30 分钟误报停滞。
              const stopAcpActivity = deps.subscribeActivity
                ? deps.subscribeActivity(targetConversationId, () => {})
                : undefined;
              let outcome: Awaited<ReturnType<typeof runAcpTurn>>;
              try {
                outcome = useDmCoordinator
                  ? await awaitAcpTurnWithAbort(runAcpTurn(turnInput), ctx.abortSignal)
                  : await runAcpTurn(turnInput);
              } finally {
                stopAcpActivity?.();
              }
              const wakeCancelled =
                Boolean(ctx.abortSignal?.aborted) || getSwarmWakeRow(deps.db.db, wakeId)?.status === 'cancelled';
              if (wakeCancelled) {
                settledStatus = 'cancelled';
                settledError = '已中止';
              } else if (outcome.status === 'cancelled') {
                // ACP 回合自己返回 cancelled（被外部中止，但 turn task 的 abort 信号未置位）：按 cancelled 结算，
                // 不当作失败。
                settledStatus = 'cancelled';
                settledError = '已中止';
              } else if (outcome.status === 'timeout') {
                settledStatus = 'failed';
                // 回退主对话的协调者（cancelOnTimeout:false）只结束等待、不中断 DM；独立工作会话/成员会真正停止回合。
                settledError = useDmCoordinator ? '本轮等待超时（未中断会话）。' : '本轮执行超时，已停止。';
              } else if (outcome.status !== 'completed') {
                settledStatus = 'failed';
                settledError =
                  outcome.status === 'failed' && outcome.error
                    ? outcome.error
                    : '本轮未能完成（可能被中断或模型出错）。';
                log.warn(`swarm ACP turn failed for ${swarmId}/${memberName}`, outcome.error ?? outcome.status);
              } else if (!isCoordinator) {
                // 零发帖兜底：ACP 成员正常完成却忘了调 swarm_post 时，用本轮最终文本代发给 @coordinator。
                const isCancelledNow = () =>
                  Boolean(ctx.abortSignal?.aborted) || getSwarmWakeRow(deps.db.db, wakeId)?.status === 'cancelled';
                const posted = hasMemberPostedSinceRow(deps.db.db, swarmId, memberName, startedAt);
                if (!posted && !isCancelledNow()) {
                  const answer = outcome.text;
                  if (isCancelledNow()) {
                    settledStatus = 'cancelled';
                    settledError = '已中止';
                  } else if (answer.trim()) {
                    const lastOwnPostSeq = getMemberLastPostSeqRow(deps.db.db, swarmId, memberName);
                    if (hasNewAddressedSinceLastPost(delivery, memberName, lastOwnPostSeq)) {
                      await deps.callbacks.autoPostFallbackReply(swarmId, memberName, answer);
                    }
                  }
                } else if (isCancelledNow()) {
                  settledStatus = 'cancelled';
                  settledError = '已中止';
                }
              }
            }
          } else {
            try {
              await deps.threads().ensureAgentChange(targetConversationId);
              await deps.threads().refreshMemory(targetConversationId);
            } catch (prepError) {
              log.warn(`swarm turn prep failed for ${swarmId}/${memberName}`, prepError);
            }
            const conversation = await deps.harness().conversation(conversationIdOf(targetConversationId), bgCtx);
            if (!conversation) {
              if (dedicatedCoordinator) {
                // 工作会话丢失自愈：清列回退主对话/下轮重建，结算 failed 而不是永久失败循环。
                clearSwarmCoordinatorWorkConversation(deps.db.db, swarmId, targetConversationId, now());
                settledStatus = 'failed';
                settledError = '协调者工作会话丢失';
                log.warn(`coordinator work conversation lost for ${swarmId}: ${targetConversationId}; cleared for retry`);
              } else {
                throw new Error(`会话丢失: ${targetConversationId}`);
              }
            } else {
              const submission = await conversation.submit(
                {
                  type: 'input',
                  content: modelContent,
                  whenBusy: wake.urgent ? 'steer' : 'followUp',
                  requestId: wake.requestId,
                  entry: {
                    kind: 'app.swarm-wake',
                    data: { ...wakeEntryData, at: now() },
                  },
                },
                bgCtx,
              );

              const subscribeActivity = deps.subscribeActivity;
              const waited = await waitSubmissionIdleBounded(submission, runtime, ctx, idleTimeoutMs, {
                now,
                ...(subscribeActivity
                  ? {
                      subscribeActivity: (onActivity: () => void) =>
                        subscribeActivity(targetConversationId, onActivity),
                    }
                  : {}),
              });
              const wakeCancelled =
                ctx.abortSignal?.aborted || getSwarmWakeRow(deps.db.db, wakeId)?.status === 'cancelled';
              if (wakeCancelled) {
                settledStatus = 'cancelled';
                settledError = '已中止';
              } else if (waited.timedOut) {
                settledStatus = 'failed';
                // 主对话协调者超时仅 abort 本条 wake submission，不能打断用户会话；独立工作会话/成员可 abort 自己的回合。
                settledError =
                  isCoordinator && !dedicatedCoordinator
                    ? '本轮等待超时（已取消本条唤醒，未中断会话）。'
                    : '本轮执行超时，已停止。';
                if (!isCoordinator || dedicatedCoordinator) {
                  try {
                    await conversation.abort(bgCtx);
                  } catch (abortError) {
                    log.warn(`aborting timed-out swarm turn ${swarmId}/${memberName} failed`, abortError);
                  }
                }
              } else if (!waited.settled || waited.settled.status === 'unanswered') {
                settledStatus = 'failed';
                settledError = '本轮未能完成（可能被中断或模型出错）。';
              } else if (!isCoordinator) {
                // 零发帖兜底：分身正常完成却忘了调 swarm_post 时，服务端自动把本轮回复摘要代发给 @coordinator。
                const isCancelledNow = () =>
                  Boolean(ctx.abortSignal?.aborted) || getSwarmWakeRow(deps.db.db, wakeId)?.status === 'cancelled';
                const posted = hasMemberPostedSinceRow(deps.db.db, swarmId, memberName, startedAt);
                if (!posted && !isCancelledNow()) {
                  const answer = await readSessionAnswer(
                    { conversationById: (id) => deps.harness().conversation(conversationIdOf(id), bgCtx) },
                    targetConversationId,
                    bgCtx,
                  );
                  if (isCancelledNow()) {
                    settledStatus = 'cancelled';
                    settledError = '已中止';
                  } else if (answer.trim()) {
                    const lastOwnPostSeq = getMemberLastPostSeqRow(deps.db.db, swarmId, memberName);
                    if (hasNewAddressedSinceLastPost(delivery, memberName, lastOwnPostSeq)) {
                      await deps.callbacks.autoPostFallbackReply(swarmId, memberName, answer);
                    }
                  }
                } else if (isCancelledNow()) {
                  settledStatus = 'cancelled';
                  settledError = '已中止';
                }
              }
            }
          }
        } catch (error) {
          if (ctx.abortSignal?.aborted) {
            settledStatus = 'cancelled';
            settledError = '已取消';
          } else {
            settledStatus = 'failed';
            settledError = errorMessage(error);
            log.warn(`swarm turn failed for ${swarmId}/${memberName}`, error);
          }
        }

        const doneAt = now();
        if (ctx.abortSignal?.aborted) {
          // abort 时禁止零发帖兜底、推进水位、置 waiting 或触发 onWakeSettled，成员状态交由 abort hook 收尾。
          settleSwarmWake(deps.db.db, wakeId, 'cancelled', doneAt, '已中止');
          if (isCoordinator) deps.callbacks.publishEvent(swarmId, 'updated');
          try {
            await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
          } catch {
            // 真实调度器下已有 durable abort mark 时 commit 会抛错，交由 abort hook 收尾。
          }
          return;
        }
        // 仅在本轮成功送达（done）时原子推进水位并取消已被覆盖的排队 wake；失败或取消保留原状态以便重试。
        const settledOk = settleSwarmWakeAndAdvanceTx(deps.db.db, {
          wakeId,
          swarmId,
          memberName,
          status: settledStatus,
          now: doneAt,
          error: settledError,
          deliveredToSeq: settledStatus === 'done' ? watermarkToSeq : undefined,
          watermarkToSeq,
          advanceMemberWatermark: !isCoordinator && settledStatus === 'done',
          cancelCoveredUpToSeq: settledStatus === 'done' ? watermarkToSeq : undefined,
        });
        if (!isCoordinator) {
          const fresh = getSwarmMemberRow(deps.db.db, swarmId, memberName);
          if (fresh && fresh.state !== 'killed') {
            const nextState = settledStatus === 'done' ? 'waiting' : 'stopped';
            const updated = updateSwarmMemberStateRow(deps.db.db, swarmId, memberName, {
              state: nextState,
              activeWakeId: '',
              error: settledStatus === 'done' || settledStatus === 'cancelled' ? '' : settledError,
              now: doneAt,
            });
            if (updated) deps.callbacks.publishEvent(swarmId, 'member', { member: updated });
          }
        } else {
          deps.callbacks.publishEvent(swarmId, 'updated');
        }

        if (settledOk && isCoordinator && settledStatus === 'done') {
          resetCoordinatorFailureNotice(swarmId);
          const harness = deps.harness();
          if (dedicatedCoordinator && needsCoordinatorKickoff && typeof harness.commit === 'function') {
            try {
              await harness.commit(async (tx) => {
                const doc = await tx.doc(AppThread, conversationIdOf(targetConversationId));
                doc.swarmKickoffDelivered = true;
              }, bgCtx);
            } catch (markerError) {
              log.warn(`marking swarm kickoff delivered for ${swarmId} failed`, markerError);
            }
          }
        }
        if (settledOk && settledStatus === 'failed') {
          await deps.callbacks.notifyWakeFailure?.(swarmId, memberName, settledError, { dedicatedCoordinator });
        }
        if (
          settledOk &&
          settledStatus === 'done' &&
          watermarkToSeq < scanUpToSeq &&
          hasUnreadMentionInRange(deps.db.db, swarmId, memberName, watermarkToSeq, scanUpToSeq)
        ) {
          deps.callbacks.enqueueContinuationWake?.(swarmId, memberName, watermarkToSeq + 1, scanUpToSeq, doneAt);
        }

        await deps.callbacks.onWakeSettled(swarmId, memberName);
        await runtime.commit(
          () => ({ status: 'terminal', outcome: { status: 'completed', result: { status: settledStatus } } }),
          ctx,
        );
      },
    },
    abort: async (subject, runtime, ctx) => {
      const { swarmId, wakeId, memberName } = subject.input;
      const at = now();
      settleSwarmWake(deps.db.db, wakeId, 'cancelled', at, '已中止');
      if (memberName !== 'coordinator') {
        const fresh = getSwarmMemberRow(deps.db.db, swarmId, memberName);
        if (fresh && fresh.state === 'working') {
          const updated = updateSwarmMemberStateRow(deps.db.db, swarmId, memberName, {
            state: 'stopped',
            activeWakeId: '',
            now: at,
          });
          if (updated) deps.callbacks.publishEvent(swarmId, 'member', { member: updated });
        }
      } else {
        deps.callbacks.publishEvent(swarmId, 'updated');
      }
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
    },
  });
}
