import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { defineTask, type Harness, type Task } from '@earendil-works/pi-durable';
import type { BotDb } from '../../db.js';
import {
  advanceSwarmMemberWatermarksRow,
  getCoordinatorLastDeliveredSeq,
  getSwarmMemberRow,
  getSwarmRow,
  getSwarmWakeRow,
  hasMemberPostedSinceRow,
  listSteeredSwarmSeqs,
  listSwarmMessageRows,
  settleSwarmWake,
  updateSwarmMemberStateRow,
} from '../../db/swarms.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import type { DomainStore } from '../../domain/store.js';
import { createLogger } from '../../log.js';
import { renderPrompt } from '../../prompts/render.js';
import { neutralizeIdentityPrefixes } from '../../security/external-content.js';
import { errorMessage } from '../errors.js';
import { formatSwarmTaskId } from '../session-kind.js';
import { readSessionAnswer, waitSubmissionBounded } from '../session-probe.js';
import { neutralizeBoardBody } from './mentions.js';
import type { ThreadService } from '../threads.js';
import {
  MAX_DELIVERY_BYTES,
  MAX_DELIVERY_MESSAGES,
  SWARM_TURN_TASK_NAME,
  SWARM_TURN_TIMEOUT_MS,
  type SwarmRouterCallbacks,
  type SwarmTurnTaskCheckpoint,
  type SwarmTurnTaskInput,
} from './types.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

export type SwarmTurnTask = Task<SwarmTurnTaskInput, SwarmTurnTaskCheckpoint, { status: string }, object>;

/** ACP 回合钩子：由 platform-wiring 注入，内部调 conversation-service 的 `runAcpWorkerTurn`。 */
export interface SwarmAcpTurnInput {
  conversationId: string;
  botId: string;
  acpAgentId: string;
  modelPrompt: string;
  displayText: string;
  sessionKind: 'dm' | 'swarm';
  taskId?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  cancelOnTimeout?: boolean;
  fromBotId?: string;
}

export interface SwarmAcpTurnOutcome {
  status: 'completed' | 'failed' | 'timeout' | 'cancelled';
  text: string;
  error?: string;
}

export type SwarmRunAcpTurn = (input: SwarmAcpTurnInput) => Promise<SwarmAcpTurnOutcome>;

/** Swarm 的可选运行时钩子（由 platform-wiring 注入）：ACP 回合与 ACP 中止。 */
export interface SwarmServiceHooks {
  runAcpTurn?: SwarmRunAcpTurn;
  abortAcpConversation?: (conversationId: string) => Promise<void>;
}

export interface SwarmTurnTaskDeps {
  readonly db: BotDb;
  readonly store?: DomainStore;
  harness(): Harness;
  threads(): ThreadService;
  callbacks: SwarmRouterCallbacks;
  runAcpTurn?: SwarmRunAcpTurn;
  now?: () => number;
  turnTimeoutMs?: number;
}

/** Swarm 成员行上的 `acpAgentId`（空串/缺省 = 原生成员）。字段由 schema v18 引入，旧库/旧类型下安全读空。 */
export function acpAgentIdOfMember(member: unknown): string {
  const raw = member && typeof member === 'object' ? (member as { acpAgentId?: unknown }).acpAgentId : undefined;
  return typeof raw === 'string' ? raw.trim() : '';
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
  messages: ReadonlyArray<{ seq: number; author: string; kind: string; body: string }>,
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
    const safeBody = neutralizeBoardBody(msg.body, neutralizeIdentityPrefixes);
    const block = `[#${msg.seq} ${msg.author} (${msg.kind})]\n${safeBody}`;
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
  const timeoutMs = Math.max(1_000, deps.turnTimeoutMs ?? SWARM_TURN_TIMEOUT_MS);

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
          }
          await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: { status: 'cancelled' } } }), ctx);
          return;
        }

        const targetConversationId = isCoordinator ? swarm.coordinatorConversationId : member!.conversationId;
        const afterSeq = isCoordinator
          ? Math.max(0, wake.fromSeq - 1, getCoordinatorLastDeliveredSeq(deps.db.db, swarmId))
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
          settleSwarmWake(deps.db.db, wakeId, 'done', emptyAt, '', isCoordinator ? afterSeq : undefined);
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
          }
          await deps.callbacks.onWakeSettled(swarmId, memberName);
          await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: { status: 'empty' } } }), ctx);
          return;
        }

        const formatted = formatBoardDelivery(swarmId, memberName, delivery, truncated);
        const fromSeq = delivery[0]!.seq;
        const toSeq = formatted.deliveredToSeq || delivery[delivery.length - 1]!.seq;
        const wakeEntryData = {
          swarmId,
          fromSeq,
          toSeq,
          count: delivery.filter((m) => m.seq <= toSeq).length,
          authors: formatted.authors,
          preview: formatted.preview,
        };

        // ACP 分支：协调者为 ACP Bot（swarm.botId 绑定了外部智能体）或成员行带 acpAgentId。
        const acpAgentId = isCoordinator
          ? (deps.store?.getBot(swarm.botId)?.acpAgentId ?? '').trim()
          : acpAgentIdOfMember(member);
        const isAcpTurn = acpAgentId !== '';

        let settledStatus: 'done' | 'failed' | 'cancelled' = 'done';
        let settledError = '';

        try {
          if (isAcpTurn) {
            const runAcpTurn = deps.runAcpTurn;
            if (!runAcpTurn) throw new Error('Swarm ACP 回合运行器未配置');
            const conversation = await deps.harness().conversation(conversationIdOf(targetConversationId), bgCtx);
            if (!conversation) throw new Error(`会话丢失: ${targetConversationId}`);
            // 同原生路径，把本轮板面增量作为 app.swarm-wake 落进会话（UI 的唤醒摘要用）。
            await conversation.submit(
              {
                type: 'write',
                requestId: wake.requestId,
                entry: { kind: 'app.swarm-wake', data: { ...wakeEntryData, at: now() } },
              },
              bgCtx,
            );
            const remainingMs = Math.max(1, timeoutMs - (now() - startedAt));
            const turnInput: SwarmAcpTurnInput = {
              conversationId: targetConversationId,
              botId: swarm.botId,
              acpAgentId,
              modelPrompt: formatted.content,
              displayText: formatted.preview || 'Swarm 板面唤醒',
              sessionKind: isCoordinator ? 'dm' : 'swarm',
              ...(isCoordinator ? {} : { taskId: formatSwarmTaskId(swarm.id, memberName) }),
              timeoutMs: remainingMs,
              // 协调者会话即用户的 DM：超时只结束等待，不能打断用户和 ACP Bot 的对话。
              cancelOnTimeout: !isCoordinator,
              ...(!isCoordinator && ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
            };
            const outcome = isCoordinator
              ? await awaitAcpTurnWithAbort(runAcpTurn(turnInput), ctx.abortSignal)
              : await runAcpTurn(turnInput);
            const wakeCancelled =
              Boolean(ctx.abortSignal?.aborted) || getSwarmWakeRow(deps.db.db, wakeId)?.status === 'cancelled';
            if (wakeCancelled) {
              settledStatus = 'cancelled';
              settledError = '已中止';
            } else if (outcome.status === 'timeout') {
              settledStatus = 'failed';
              settledError = '本轮执行超时，已停止。';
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
          } else {
            try {
              await deps.threads().ensureAgentChange(targetConversationId);
              await deps.threads().refreshMemory(targetConversationId);
            } catch (prepError) {
              log.warn(`swarm turn prep failed for ${swarmId}/${memberName}`, prepError);
            }
            const conversation = await deps.harness().conversation(conversationIdOf(targetConversationId), bgCtx);
            if (!conversation) throw new Error(`会话丢失: ${targetConversationId}`);

            const submission = await conversation.submit(
              {
                type: 'input',
                content: formatted.content,
                whenBusy: wake.urgent ? 'steer' : 'followUp',
                requestId: wake.requestId,
                entry: {
                  kind: 'app.swarm-wake',
                  data: { ...wakeEntryData, at: now() },
                },
              },
              bgCtx,
            );

            const remainingMs = Math.max(1, timeoutMs - (now() - startedAt));
            const waited = await waitSubmissionBounded(submission, runtime, ctx, remainingMs);
            const wakeCancelled =
              ctx.abortSignal?.aborted || getSwarmWakeRow(deps.db.db, wakeId)?.status === 'cancelled';
            if (wakeCancelled) {
              settledStatus = 'cancelled';
              settledError = '已中止';
            } else if (waited.timedOut) {
              settledStatus = 'failed';
              settledError = '本轮执行超时，已停止。';
              // 协调者会话即主对话，超时不得 abort 整条会话，以免打断用户前台生成或排队消息。
              if (!isCoordinator) {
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
          try {
            await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
          } catch {
            // 真实调度器下已有 durable abort mark 时 commit 会抛错，交由 abort hook 收尾。
          }
          return;
        }
        settleSwarmWake(
          deps.db.db,
          wakeId,
          settledStatus,
          doneAt,
          settledError,
          settledStatus === 'done' ? toSeq : undefined,
        );
        if (!isCoordinator) {
          // 仅在本轮成功送达（done）时推进水位；失败或取消保留原水位以便下次重投不丢消息。
          if (settledStatus === 'done') {
            advanceSwarmMemberWatermarksRow(deps.db.db, swarmId, memberName, toSeq, toSeq, doneAt);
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
      }
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
    },
  });
}
