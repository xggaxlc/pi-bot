import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { defineTask, type Harness, type Task } from '@earendil-works/pi-durable';
import type { BotDb } from '../../db.js';
import {
  advanceSwarmMemberWatermarksRow,
  clearSwarmCoordinatorWorkConversation,
  getCoordinatorLastDeliveredSeq,
  getSwarmMemberRow,
  getSwarmRow,
  getSwarmWakeRow,
  hasMemberPostedSinceRow,
  listSteeredSwarmSeqs,
  listSwarmMemberRows,
  listSwarmMessageRows,
  settleSwarmWake,
  updateSwarmMemberStateRow,
} from '../../db/swarms.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { AppThread } from '../../domain/docs.js';
import type { DomainStore } from '../../domain/store.js';
import { createLogger } from '../../log.js';
import { renderPrompt } from '../../prompts/render.js';
import { errorMessage } from '../errors.js';
import { formatSwarmCoordinatorTaskId, formatSwarmTaskId } from '../session-kind.js';
import { readSessionAnswer, waitSubmissionIdleBounded } from '../session-probe.js';
import { formatCoordinatorKickoffContext } from './coordinator-kickoff.js';
import { DM_RELAY_MARKER, isDmRelayMessage, neutralizeSwarmBoardBody } from './mentions.js';
import { formatVerdictHeaderTag } from './verdict.js';
import { resolveSwarmIdleTimeoutMs } from './member-spawn.js';
import { resetCoordinatorFailureNotice } from './router-notices.js';
import type { ThreadService } from '../threads.js';
import {
  MAX_DELIVERY_BYTES,
  MAX_DELIVERY_MESSAGES,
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

function formatBoardDelivery(
  swarmId: string,
  memberName: string,
  messages: ReadonlyArray<{ seq: number; author: string; kind: string; mentions: readonly string[]; body: string }>,
  truncated: boolean,
): { content: string; deliveredToSeq: number; authors: string[]; preview: string } {
  const lines: string[] = [];
  let bytes = 0;
  let deliveredToSeq = 0;
  const authorSet = new Set<string>();
  let actuallyTruncated = truncated;

  for (const msg of messages) {
    if (lines.length >= MAX_DELIVERY_MESSAGES) {
      actuallyTruncated = true;
      break;
    }
    const safeBody = neutralizeSwarmBoardBody(msg.body);
    const relayTag = isDmRelayMessage(msg) ? ` ${DM_RELAY_MARKER}` : '';
    const block = `[#${msg.seq} ${msg.author} (${formatVerdictHeaderTag(msg)})]${relayTag}\n${safeBody}`;
    const blockBytes = Buffer.byteLength(block, 'utf8');
    if (lines.length > 0 && bytes + blockBytes > MAX_DELIVERY_BYTES) {
      actuallyTruncated = true;
      break;
    }
    lines.push(block);
    bytes += blockBytes;
    deliveredToSeq = Math.max(deliveredToSeq, msg.seq);
    authorSet.add(msg.author);
  }

  if (actuallyTruncated) {
    lines.push(`\n（还有更多未读板面消息，请调用 swarm_read({ afterSeq: ${deliveredToSeq} }) 按需翻页查看。）`);
  }

  const content = renderPrompt('events/swarm-board', {
    swarm: { id: swarmId, member: memberName, body: lines.join('\n\n') },
  });
  const firstBody = messages[0]?.body.replace(/\s+/g, ' ').trim() ?? '';
  const preview = firstBody.length > 120 ? `${firstBody.slice(0, 120)}…` : firstBody;
  return { content, deliveredToSeq, authors: [...authorSet], preview };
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
        const wakeToSeq = wake.toSeq;
        // 每轮实时读设置（按 swarm.botId 解析全局 + 单 Bot 覆写），改设置后下一轮生效；成员与服务端协调者共用。
        const idleTimeoutMs = resolveSwarmIdleTimeoutMs(swarm.botId, deps.turnTimeoutMs);
        const coordinatorPrevDelivered = isCoordinator ? getCoordinatorLastDeliveredSeq(deps.db.db, swarmId) : 0;
        const afterSeq = isCoordinator
          ? Math.max(0, wake.fromSeq - 1, coordinatorPrevDelivered)
          : member!.lastDeliveredSeq;
        const rows = listSwarmMessageRows(deps.db.db, swarmId, {
          afterSeq,
          upToSeq: wake.toSeq,
          limit: MAX_DELIVERY_MESSAGES + 1,
        });
        const truncated = rows.length > MAX_DELIVERY_MESSAGES;
        const rawDelivery = rows.slice(0, MAX_DELIVERY_MESSAGES);
        const steeredSeqs = isCoordinator
          ? new Set<number>()
          : listSteeredSwarmSeqs(deps.db.db, swarmId, memberName, afterSeq, wake.toSeq);
        const delivery = steeredSeqs.size > 0
          ? rawDelivery.filter((msg) => !steeredSeqs.has(msg.seq))
          : rawDelivery;

        if (delivery.length === 0) {
          const emptyAt = now();
          const settledEmpty = settleSwarmWake(
            deps.db.db,
            wakeId,
            'done',
            emptyAt,
            '',
            isCoordinator ? afterSeq : undefined,
          );
          if (!isCoordinator) {
            const advanceTo = rawDelivery.length > 0 ? rawDelivery[rawDelivery.length - 1]!.seq : 0;
            if (advanceTo > 0) {
              advanceSwarmMemberWatermarksRow(deps.db.db, swarmId, memberName, advanceTo, advanceTo, emptyAt);
            }
            const next = updateSwarmMemberStateRow(deps.db.db, swarmId, memberName, {
              state: 'waiting',
              activeWakeId: '',
              now: emptyAt,
            });
            if (next) deps.callbacks.publishEvent(swarmId, 'member', { member: next });
            if (settledEmpty && advanceTo > 0 && advanceTo < wakeToSeq) {
              deps.callbacks.enqueueContinuationWake?.(swarmId, memberName, advanceTo + 1, wakeToSeq, emptyAt);
            }
          } else {
            deps.callbacks.publishEvent(swarmId, 'updated');
          }
          await deps.callbacks.onWakeSettled(swarmId, memberName);
          await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: { status: 'empty' } } }), ctx);
          return;
        }

        const formatted = formatBoardDelivery(swarmId, memberName, delivery, truncated);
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
        // 尾部若紧跟已 urgent steer 的消息，推进水位跳过这些消息，避免为全 steer 尾部再排空 continuation wake。
        let watermarkToSeq = toSeq;
        if (steeredSeqs.size > 0) {
          for (const msg of rawDelivery) {
            if (msg.seq <= toSeq) continue;
            if (!steeredSeqs.has(msg.seq)) break;
            watermarkToSeq = msg.seq;
          }
        }
        const wakeEntryData = {
          swarmId,
          fromSeq,
          toSeq,
          count: delivery.filter((m) => m.seq <= toSeq).length,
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
                    await deps.callbacks.autoPostFallbackReply(swarmId, memberName, answer);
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
                    await deps.callbacks.autoPostFallbackReply(swarmId, memberName, answer);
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
        const settledOk = settleSwarmWake(
          deps.db.db,
          wakeId,
          settledStatus,
          doneAt,
          settledError,
          settledStatus === 'done' ? watermarkToSeq : undefined,
        );
        if (!isCoordinator) {
          // 仅在本轮成功送达（done）时推进水位；失败或取消保留原水位以便下次重投不丢消息。
          if (settledStatus === 'done') {
            advanceSwarmMemberWatermarksRow(deps.db.db, swarmId, memberName, watermarkToSeq, watermarkToSeq, doneAt);
          }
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
        if (settledOk && settledStatus === 'done' && watermarkToSeq < wakeToSeq) {
          deps.callbacks.enqueueContinuationWake?.(swarmId, memberName, watermarkToSeq + 1, wakeToSeq, doneAt);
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
