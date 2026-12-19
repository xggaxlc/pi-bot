import { randomBytes } from 'node:crypto';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { TaskId } from '@earendil-works/pi-durable';
import type { SwarmMemberView, SwarmMessageKind, SwarmMessageView, SwarmView } from '../../contracts/swarm.js';
import type { BotDb } from '../../db.js';
import {
  appendSwarmMessageTx,
  cancelQueuedSwarmWakesForSwarm,
  countRecentPairwiseExchanges,
  countRunningWorkerWakes,
  enqueueOrCoalesceSwarmWakeTx,
  getCoordinatorLastDeliveredSeq,
  getLastSwarmMessageRow,
  getSwarmMemberRow,
  getSwarmRow,
  hasQueuedWakeForMember,
  hasRunningWakeForMember,
  incrementSwarmAutoWakeCount,
  listQueuedSwarmWakes,
  listRunningSwarmWakes,
  listSwarmIdsWithQueuedWakes,
  listSwarmMemberRows,
  listSwarmMessageRows,
  listWorkingSwarmMemberRows,
  markSwarmWakeRunning,
  recordSteeredSwarmMessage,
  setSwarmWakeRuntimeTaskId,
  settleSwarmWake,
  toSwarmView,
  updateSwarmMemberStateRow,
  updateSwarmStatusRow,
} from '../../db/swarms.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { LIVE_HARNESS_STATES } from '../../db/retention-trash.js';
import { createLogger } from '../../log.js';
import { neutralizeIdentityPrefixes } from '../../security/external-content.js';
import { extractAndValidateMentions } from './mentions.js';
import {
  ALL_WORKERS_IDLE_TEXT,
  MAX_BOARD_BODY_CHARS,
  MAX_FALLBACK_BODY_CHARS,
  PAIR_PING_PONG_LIMIT,
  SWARM_TURN_TASK_NAME,
  swarmViewEvent,
  type SwarmPostInput,
  type SwarmPostResult,
  type SwarmRouterCallbacks,
  type SwarmServiceDeps,
} from './types.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

function newWakeId(): string {
  return `wk_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

function parseRuntimeTaskId(raw: string): TaskId | undefined {
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) return undefined;
  return num as TaskId;
}

function pauseReasonText(reason: string): string {
  switch (reason) {
    case 'auto_wake_limit':
      return '连续自动唤醒次数已达上限，Swarm已自动暂停。';
    case 'board_limit':
      return '消息板 Bot 发言次数已达上限，Swarm已自动暂停。';
    case 'deadline':
      return 'Swarm已到达截止时间，已自动暂停。';
    case 'stop_all':
      return '已随「全部停止」暂停Swarm。';
    case 'topic_reset':
      return '主对话重置前已自动暂停Swarm。';
    default:
      return 'Swarm已暂停。';
  }
}

export class SwarmRouter {
  private readonly pumping = new Set<string>();
  private readonly repump = new Set<string>();
  private readonly lastIdleNotifiedSeq = new Map<string, number>();
  private stopping = false;

  readonly callbacks: SwarmRouterCallbacks;

  constructor(
    private readonly deps: Pick<
      SwarmServiceDeps,
      'db' | 'events' | 'harness' | 'now' | 'releaseApprovals' | 'cancelFollowUpsForConversation'
    >,
    private readonly createTurnTask: (ownerConversationId: string, input: { swarmId: string; wakeId: string; memberName: string }) => Promise<string>,
  ) {
    this.callbacks = {
      onWakeSettled: (swarmId, memberName) => this.onWakeSettled(swarmId, memberName),
      autoPostFallbackReply: (swarmId, memberName, text) => this.autoPostFallbackReply(swarmId, memberName, text),
      publishEvent: (swarmId, kind, extra) => this.publishEvent(swarmId, kind, extra),
    };
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  coordinatorDeliveredSeq(swarmId: string): number {
    return getCoordinatorLastDeliveredSeq(this.deps.db.db, swarmId);
  }

  stop(): void {
    this.stopping = true;
  }

  viewOf(swarmId: string): SwarmView | undefined {
    const row = getSwarmRow(this.deps.db.db, swarmId);
    if (!row) return undefined;
    const members = listSwarmMemberRows(this.deps.db.db, swarmId);
    return toSwarmView(row, members);
  }

  publishEvent(
    swarmId: string,
    kind: 'updated' | 'member' | 'message',
    extra?: { member?: SwarmMemberView; message?: SwarmMessageView },
  ): void {
    const view = this.viewOf(swarmId);
    if (!view) return;
    this.deps.events.publish(swarmViewEvent(kind, view, extra));
  }

  private async writePauseDecisionCard(swarmId: string, conversationId: string, reason: string, at: number): Promise<void> {
    try {
      const harness = this.deps.harness();
      const conversation = await harness.conversation(conversationIdOf(conversationId), bgCtx);
      if (!conversation) return;
      const workId = `swarm:${swarmId}`;
      const text = `${pauseReasonText(reason)} 请选择下一步：`;
      const resumeLabel =
        reason === 'board_limit'
          ? '继续运行（重置发言计数与唤醒预算）'
          : reason === 'deadline'
            ? '续期并继续运行'
            : '继续运行（重置唤醒预算）';
      const submission = await conversation.submit(
        {
          type: 'write',
          entry: {
            kind: 'app.work-progress',
            data: {
              workId,
              kind: 'decision',
              text,
              options: [
                { id: 'resume_reset', label: resumeLabel, recommended: true },
                { id: 'stay_paused', label: '保持暂停，我去消息板插话' },
                { id: 'close_swarm', label: '收口并结束Swarm' },
              ],
              allowCustom: true,
              at,
            } as unknown as JsonValue,
          },
        },
        bgCtx,
      );
      const settled = (await submission.wait(bgCtx)) as { entry?: unknown };
      const progressId = settled.entry === undefined || settled.entry === null ? '' : String(settled.entry);
      if (progressId) {
        this.deps.db.insertWorkDecision({
          progressId,
          workId,
          parentConversationId: conversationId,
          askerConversationId: conversationId,
          createdAt: at,
        });
        this.deps.db.supersedeWorkDecisions(workId, progressId);
      }
    } catch (error) {
      log.warn(`writing swarm pause decision card failed for ${swarmId}`, error);
    }
  }

  async abortActiveWork(swarmId: string, at: number, options?: { excludeMember?: string }): Promise<void> {
    cancelQueuedSwarmWakesForSwarm(this.deps.db.db, swarmId, at);
    const runningWakes = listRunningSwarmWakes(this.deps.db.db, swarmId);
    const harness = this.deps.harness();
    const exclude = options?.excludeMember;

    for (const wake of runningWakes) {
      if (exclude && wake.memberName === exclude) continue;
      const taskId = parseRuntimeTaskId(wake.runtimeTaskId);
      if (taskId !== undefined) {
        try {
          await harness.abortTask(taskId, bgCtx);
        } catch (error) {
          log.warn(`aborting swarm wake task ${wake.runtimeTaskId} failed`, error);
        }
      }
      settleSwarmWake(this.deps.db.db, wake.id, 'cancelled', at, '已中止');
    }

    for (const member of listSwarmMemberRows(this.deps.db.db, swarmId)) {
      if (exclude && member.name === exclude) continue;
      if (member.state === 'working') {
        try {
          const conv = await harness.conversation(conversationIdOf(member.conversationId), bgCtx);
          await conv?.abort(bgCtx);
        } catch {
          // best effort
        }
        const updated = updateSwarmMemberStateRow(this.deps.db.db, swarmId, member.name, {
          state: 'stopped',
          activeWakeId: '',
          now: at,
        });
        if (updated) this.publishEvent(swarmId, 'member', { member: updated });
      }
      this.deps.releaseApprovals?.(member.conversationId);
      await this.deps.cancelFollowUpsForConversation?.(member.conversationId).catch(() => {});
    }
  }

  async pauseWithDecisionCard(
    swarmId: string,
    reason: string,
    options?: { excludeMember?: string },
  ): Promise<SwarmView | undefined> {
    const at = this.now();
    const swarm = getSwarmRow(this.deps.db.db, swarmId);
    if (!swarm) return undefined;
    if (swarm.status === 'completed' || swarm.status === 'cancelled') return this.viewOf(swarmId);

    updateSwarmStatusRow(this.deps.db.db, swarmId, { status: 'paused', pauseReason: reason, now: at });
    await this.abortActiveWork(swarmId, at, options);

    const { message } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: pauseReasonText(reason),
      now: at,
    });
    this.publishEvent(swarmId, 'message', { message });
    await this.writePauseDecisionCard(swarmId, swarm.coordinatorConversationId, reason, at);
    return this.viewOf(swarmId);
  }

  async postMessage(input: SwarmPostInput): Promise<SwarmPostResult> {
    const at = this.now();
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };

    const isHuman = input.author === 'user';
    const isSystem = input.author === 'system';
    if (!isHuman && !isSystem && swarm.status !== 'active') {
      return { ok: false, message: `Swarm当前状态为 ${swarm.status}，暂时不能发消息。` };
    }
    if (isHuman && (swarm.status === 'completed' || swarm.status === 'cancelled')) {
      return { ok: false, message: 'Swarm已结束，无法继续插话。' };
    }

    const body = (input.body ?? '').trim();
    if (!body) return { ok: false, message: '消息内容不能为空。' };
    const charLen = Array.from(body).length;
    if (charLen > MAX_BOARD_BODY_CHARS) {
      return {
        ok: false,
        message: `消息超出 ${MAX_BOARD_BODY_CHARS} 字上限（当前 ${charLen} 字）。长日志或 diff 请写入文件，消息板只贴路径与摘要。`,
      };
    }

    const members = listSwarmMemberRows(this.deps.db.db, swarm.id);
    const mentionRes = extractAndValidateMentions({
      body,
      explicitMentions: input.mentions,
      author: input.author,
      members,
    });
    if (!mentionRes.ok) return { ok: false, message: mentionRes.error };

    // 护栏 1：两个非协调者分身之间连续互 @ 上限（PAIR_PING_PONG_LIMIT = 4）。
    const isWorkerAuthor = !isHuman && !isSystem && input.author !== 'coordinator';
    const blockedPeerWakes: string[] = [];
    const allowedMentions: string[] = [];
    for (const target of mentionRes.mentions) {
      if (isWorkerAuthor && target !== 'coordinator') {
        const streak = countRecentPairwiseExchanges(this.deps.db.db, swarm.id, input.author, target);
        if (streak >= PAIR_PING_PONG_LIMIT) {
          blockedPeerWakes.push(target);
          continue;
        }
      }
      allowedMentions.push(target);
    }

    const kind: SwarmMessageKind =
      input.kind ?? (isHuman ? 'user_note' : isSystem ? 'system' : input.author === 'coordinator' ? 'update' : 'update');

    const { message, swarm: updatedSwarm } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId: swarm.id,
      author: input.author,
      kind,
      mentions: allowedMentions,
      replyToSeq: input.replyToSeq,
      urgent: Boolean(input.urgent),
      body,
      now: at,
    });
    this.publishEvent(swarm.id, 'message', { message });

    const shouldChargeWakeBudget =
      Boolean(input.chargeAutoWakeBudget) || (!isHuman && !isSystem && !input.skipAutoWakeBudget);
    const excludeMember = isWorkerAuthor ? input.author : undefined;
    let hitWakeLimit = false;
    let lastAutoWakes = updatedSwarm.autoWakeCount;

    if (blockedPeerWakes.length > 0) {
      const notice = `成员 ${input.author} 与 ${blockedPeerWakes.join('、')} 已连续互 @ ${PAIR_PING_PONG_LIMIT} 次，已拦截本次自动唤醒。请 @coordinator 确认是否继续。`;
      const recentRows = listSwarmMessageRows(this.deps.db.db, swarm.id, {
        afterSeq: Math.max(0, message.seq - 65),
        upToSeq: Math.max(0, message.seq - 1),
        limit: 64,
      });
      let dupNotice = false;
      for (let i = recentRows.length - 1; i >= 0; i -= 1) {
        const m = recentRows[i]!;
        if (m.author === 'coordinator' || m.author === 'user') break;
        if (m.author === 'system' && m.body === notice) {
          dupNotice = true;
          break;
        }
      }
      if (!dupNotice) {
        const sys = appendSwarmMessageTx(this.deps.db.db, {
          swarmId: swarm.id,
          author: 'system',
          kind: 'system',
          mentions: ['coordinator'],
          body: notice,
          now: at,
        });
        this.publishEvent(swarm.id, 'message', { message: sys.message });
        const { coalesced } = this.enqueueWakeInternal(swarm.id, 'coordinator', sys.message.seq, sys.message.seq, false, at);
        if (!coalesced) {
          lastAutoWakes = incrementSwarmAutoWakeCount(this.deps.db.db, swarm.id, 1, at);
          if (lastAutoWakes >= updatedSwarm.maxAutoWakes) hitWakeLimit = true;
        }
      }
    }

    // 护栏 2：Bot 板面消息总数上限与截止时间（仅 Bot 发言计数）。
    if (!isHuman && !isSystem) {
      if (updatedSwarm.botMessageCount >= updatedSwarm.maxBoardMessages) {
        await this.pauseWithDecisionCard(swarm.id, 'board_limit', { excludeMember });
        return {
          ok: true,
          message: `消息已发出（#${message.seq}），但已触达 Bot 消息上限（${updatedSwarm.maxBoardMessages}），Swarm已暂停等待用户拍板。`,
          entry: message,
          paused: true,
          pauseReason: 'board_limit',
          ...(blockedPeerWakes.length > 0 ? { blockedPeerWakes } : {}),
        };
      }
      if (updatedSwarm.deadlineAt !== undefined && at >= updatedSwarm.deadlineAt) {
        await this.pauseWithDecisionCard(swarm.id, 'deadline', { excludeMember });
        return {
          ok: true,
          message: `消息已发出（#${message.seq}），但Swarm已到达截止时间，已暂停等待用户拍板。`,
          entry: message,
          paused: true,
          pauseReason: 'deadline',
          ...(blockedPeerWakes.length > 0 ? { blockedPeerWakes } : {}),
        };
      }
    }

    // 为所有被 @ 的目标入队（或合并已有 queued 唤醒）并统一记账，不在循环中途 break 丢弃剩余目标。
    for (const target of allowedMentions) {
      const targetMember = target === 'coordinator' ? undefined : members.find((m) => m.name === target);
      if (target !== 'coordinator' && (!targetMember || targetMember.state === 'killed')) continue;

      // 如果目标正在 working 且显式 urgent: true，直接尝试 steer 插话，不再额外占用并发槽位。
      if (target !== 'coordinator' && targetMember?.state === 'working' && input.urgent) {
        const steered = await this.tryUrgentSteer(swarm.id, targetMember.conversationId, target, message, at);
        if (steered) {
          recordSteeredSwarmMessage(this.deps.db.db, {
            id: newWakeId(),
            swarmId: swarm.id,
            memberName: target,
            seq: message.seq,
            now: at,
          });
          if (shouldChargeWakeBudget) {
            lastAutoWakes = incrementSwarmAutoWakeCount(this.deps.db.db, swarm.id, 1, at);
            if (lastAutoWakes >= updatedSwarm.maxAutoWakes) hitWakeLimit = true;
          }
          continue;
        }
      }

      const fromSeq =
        target === 'coordinator'
          ? Math.max(1, this.coordinatorDeliveredSeq(swarm.id) + 1)
          : Math.max(1, targetMember!.lastDeliveredSeq + 1);
      const { coalesced } = this.enqueueWakeInternal(
        swarm.id,
        target,
        Math.min(fromSeq, message.seq),
        message.seq,
        Boolean(input.urgent),
        at,
      );

      // 护栏 3：无人类介入连续自动唤醒上限（人类消息、系统提示、初始化 brief、合并唤醒不扣；switchModel wake 显式计入）。
      if (shouldChargeWakeBudget && !coalesced) {
        lastAutoWakes = incrementSwarmAutoWakeCount(this.deps.db.db, swarm.id, 1, at);
        if (lastAutoWakes >= updatedSwarm.maxAutoWakes) {
          hitWakeLimit = true;
        }
      }
    }

    if (hitWakeLimit) {
      await this.pauseWithDecisionCard(swarm.id, 'auto_wake_limit', { excludeMember });
      return {
        ok: true,
        message: `消息已发出（#${message.seq}），但连续自动唤醒次数已达上限（${lastAutoWakes}/${updatedSwarm.maxAutoWakes}），Swarm已暂停等待用户拍板。`,
        entry: message,
        paused: true,
        pauseReason: 'auto_wake_limit',
        ...(blockedPeerWakes.length > 0 ? { blockedPeerWakes } : {}),
      };
    }

    if (updatedSwarm.status === 'active') {
      void this.pump(swarm.id);
    }

    const suffix =
      blockedPeerWakes.length > 0
        ? `；因连续互 @ 上限已拦截对 ${blockedPeerWakes.join('、')} 的唤醒并通知 @coordinator`
        : '';
    return {
      ok: true,
      message: `已发布消息 #${message.seq}${allowedMentions.length > 0 ? `（已安排唤醒：${allowedMentions.join('、')}）` : ''}${suffix}。`,
      entry: message,
      ...(blockedPeerWakes.length > 0 ? { blockedPeerWakes } : {}),
    };
  }

  private enqueueWakeInternal(
    swarmId: string,
    memberName: string,
    fromSeq: number,
    toSeq: number,
    urgent: boolean,
    at: number,
  ) {
    return enqueueOrCoalesceSwarmWakeTx(this.deps.db.db, {
      id: newWakeId(),
      swarmId,
      memberName,
      fromSeq,
      toSeq,
      urgent,
      now: at,
    });
  }

  private async tryUrgentSteer(
    swarmId: string,
    conversationId: string,
    memberName: string,
    message: SwarmMessageView,
    at: number,
  ): Promise<boolean> {
    try {
      const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), bgCtx);
      if (!conversation) return false;
      const safeBody = neutralizeIdentityPrefixes(message.body);
      const content = `[紧急插话 #${message.seq} ${message.author}]\n${safeBody}`;
      await conversation.submit(
        {
          type: 'input',
          content,
          whenBusy: 'steer',
          requestId: `swarm:${swarmId}:${memberName}:steer:${message.seq}`,
          entry: {
            kind: 'app.swarm-wake',
            data: {
              swarmId,
              fromSeq: message.seq,
              toSeq: message.seq,
              count: 1,
              authors: [message.author],
              preview: message.body.replace(/\s+/g, ' ').trim().slice(0, 120),
              at,
            },
          },
        },
        bgCtx,
      );
      return true;
    } catch (error) {
      log.warn(`urgent steer failed for ${swarmId}/${memberName}; falling back to queue`, error);
      return false;
    }
  }

  async autoPostFallbackReply(swarmId: string, memberName: string, rawText: string): Promise<void> {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const points = Array.from(trimmed);
    const clipped =
      points.length > MAX_FALLBACK_BODY_CHARS
        ? `${points.slice(0, MAX_FALLBACK_BODY_CHARS).join('')}…\n（正文已截断，完整内容请查看该分身会话。）`
        : trimmed;
    const body = `@coordinator [自动代发] 分身 ${memberName} 本轮结束未主动发帖，以下是最终回复摘要：\n\n${clipped}`;
    await this.postMessage({
      swarmId,
      author: memberName,
      kind: 'update',
      mentions: ['coordinator'],
      body,
      isAutoFallback: true,
    });
  }

  async pump(swarmId: string): Promise<void> {
    if (this.stopping) return;
    if (this.pumping.has(swarmId)) {
      this.repump.add(swarmId);
      return;
    }
    this.pumping.add(swarmId);
    try {
      let again = true;
      while (again && !this.stopping) {
        again = false;
        const swarm = getSwarmRow(this.deps.db.db, swarmId);
        if (!swarm || swarm.status !== 'active') break;
        if (swarm.deadlineAt !== undefined && this.now() >= swarm.deadlineAt) {
          await this.pauseWithDecisionCard(swarmId, 'deadline');
          break;
        }
        const queued = listQueuedSwarmWakes(this.deps.db.db, swarmId);
        if (queued.length === 0) break;

        let runningWorkers = countRunningWorkerWakes(this.deps.db.db, swarmId);
        const coordinatorBusy = hasRunningWakeForMember(this.deps.db.db, swarmId, 'coordinator');

        for (const wake of queued) {
          if (wake.memberName === 'coordinator') {
            if (coordinatorBusy) continue;
            if (hasRunningWakeForMember(this.deps.db.db, swarmId, 'coordinator')) continue;
            await this.dispatchWake(swarm.coordinatorConversationId, wake.id, swarmId, 'coordinator', wake.toSeq);
            continue;
          }

          if (runningWorkers >= swarm.maxConcurrent) continue;
          const member = getSwarmMemberRow(this.deps.db.db, swarmId, wake.memberName);
          if (!member || member.state === 'killed') {
            settleSwarmWake(this.deps.db.db, wake.id, 'cancelled', this.now(), '成员已终止');
            continue;
          }
          if (hasRunningWakeForMember(this.deps.db.db, swarmId, wake.memberName) || member.state === 'working') {
            continue;
          }
          const started = await this.dispatchWake(
            swarm.coordinatorConversationId,
            wake.id,
            swarmId,
            wake.memberName,
            wake.toSeq,
          );
          if (started) runningWorkers += 1;
        }

        if (this.repump.delete(swarmId)) again = true;
      }
    } finally {
      this.pumping.delete(swarmId);
      this.repump.delete(swarmId);
    }
  }

  private async dispatchWake(
    ownerConversationId: string,
    wakeId: string,
    swarmId: string,
    memberName: string,
    _toSeq: number,
  ): Promise<boolean> {
    const at = this.now();
    if (!markSwarmWakeRunning(this.deps.db.db, wakeId, at)) return false;

    if (memberName !== 'coordinator') {
      const updated = updateSwarmMemberStateRow(this.deps.db.db, swarmId, memberName, {
        state: 'working',
        activeWakeId: wakeId,
        incrementWakeCount: true,
        error: '',
        now: at,
      });
      if (updated) this.publishEvent(swarmId, 'member', { member: updated });
    } else {
      this.publishEvent(swarmId, 'updated');
    }

    try {
      const taskId = await this.createTurnTask(ownerConversationId, { swarmId, wakeId, memberName });
      const attached = setSwarmWakeRuntimeTaskId(this.deps.db.db, wakeId, String(taskId));
      if (!attached) {
        // createTurnTask 期间 wake 已被暂停/终止：立即中止刚创建的运行时任务，防止幽灵运行。
        const parsed = parseRuntimeTaskId(String(taskId));
        if (parsed !== undefined) {
          try {
            await this.deps.harness().abortTask(parsed, bgCtx);
          } catch (abortErr) {
            log.warn(`aborting stale swarm wake task ${taskId} failed`, abortErr);
          }
        }
        return false;
      }
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log.warn(`failed to start swarm turn task for ${swarmId}/${memberName}`, error);
      settleSwarmWake(this.deps.db.db, wakeId, 'failed', this.now(), msg);
      if (memberName !== 'coordinator') {
        const updated = updateSwarmMemberStateRow(this.deps.db.db, swarmId, memberName, {
          state: 'stopped',
          activeWakeId: '',
          error: msg,
          now: this.now(),
        });
        if (updated) this.publishEvent(swarmId, 'member', { member: updated });
      }
      return false;
    }
  }

  async onWakeSettled(swarmId: string, memberName: string): Promise<void> {
    if (this.stopping) return;
    await this.pump(swarmId);

    if (memberName === 'coordinator') return;
    const swarm = getSwarmRow(this.deps.db.db, swarmId);
    if (!swarm || swarm.status !== 'active') return;
    const alive = listSwarmMemberRows(this.deps.db.db, swarmId).filter((m) => m.state !== 'killed');
    if (alive.length === 0) return;
    const allIdle = alive.every((m) => m.state === 'waiting' || m.state === 'stopped');
    if (!allIdle) return;
    if (countRunningWorkerWakes(this.deps.db.db, swarmId) > 0) return;
    const remainingQueued = listQueuedSwarmWakes(this.deps.db.db, swarmId);
    if (remainingQueued.length > 0) return;
    if (hasRunningWakeForMember(this.deps.db.db, swarmId, 'coordinator')) return;
    if (hasQueuedWakeForMember(this.deps.db.db, swarmId, 'coordinator')) return;

    const lastNotified = this.lastIdleNotifiedSeq.get(swarmId) ?? 0;
    if (swarm.boardSeq <= lastNotified) return;
    const lastMsg = getLastSwarmMessageRow(this.deps.db.db, swarmId);
    if (lastMsg?.author === 'system' && lastMsg.body === ALL_WORKERS_IDLE_TEXT) return;

    const at = this.now();
    const { message } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId,
      author: 'system',
      kind: 'system',
      mentions: ['coordinator'],
      body: ALL_WORKERS_IDLE_TEXT,
      now: at,
    });
    this.lastIdleNotifiedSeq.set(swarmId, message.seq);
    this.publishEvent(swarmId, 'message', { message });
    const fromSeq = Math.max(1, this.coordinatorDeliveredSeq(swarmId) + 1);
    this.enqueueWakeInternal(swarmId, 'coordinator', Math.min(fromSeq, message.seq), message.seq, false, at);
    await this.pump(swarmId);
  }

  async notifyCoordinatorStall(swarmId: string, body: string): Promise<void> {
    if (this.stopping) return;
    const swarm = getSwarmRow(this.deps.db.db, swarmId);
    if (!swarm || swarm.status !== 'active') return;
    const at = this.now();
    const { message } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId,
      author: 'system',
      kind: 'system',
      mentions: ['coordinator'],
      body,
      now: at,
    });
    this.publishEvent(swarmId, 'message', { message });
    const fromSeq = Math.max(1, this.coordinatorDeliveredSeq(swarmId) + 1);
    this.enqueueWakeInternal(swarmId, 'coordinator', Math.min(fromSeq, message.seq), message.seq, false, at);
    await this.pump(swarmId);
  }

  enqueueCoordinatorWakeIfIdle(swarmId: string, toSeq: number, at: number): boolean {
    if (listQueuedSwarmWakes(this.deps.db.db, swarmId).length > 0) return false;
    if (listRunningSwarmWakes(this.deps.db.db, swarmId).length > 0) return false;
    const fromSeq = Math.max(1, this.coordinatorDeliveredSeq(swarmId) + 1);
    this.enqueueWakeInternal(swarmId, 'coordinator', Math.min(fromSeq, toSeq), toSeq, false, at);
    return true;
  }

  async abortRuntimeTasksForMember(swarmId: string, memberName: string): Promise<void> {
    const running = listRunningSwarmWakes(this.deps.db.db, swarmId).filter((w) => w.memberName === memberName);
    const harness = this.deps.harness();
    for (const wake of running) {
      const taskId = parseRuntimeTaskId(wake.runtimeTaskId);
      if (taskId !== undefined) {
        try {
          await harness.abortTask(taskId, bgCtx);
        } catch (error) {
          log.warn(`aborting swarm wake task ${wake.runtimeTaskId} failed`, error);
        }
      }
      settleSwarmWake(this.deps.db.db, wake.id, 'cancelled', this.now(), '已中止');
    }
  }

  async reconcileOnBoot(): Promise<{ failed: number; resumed: number }> {
    const result = { failed: 0, resumed: 0 };
    const harness = this.deps.harness();
    if (!harness) return result;
    try {
      const inspection = await harness.inspect(bgCtx);
      const inspected = new Map(inspection.tasks.map((task) => [String(task.record.id), task]));
      const running = listRunningSwarmWakes(this.deps.db.db);
      const touchedSwarms = new Set<string>();
      const at = this.now();

      for (const wake of running) {
        const found = wake.runtimeTaskId ? inspected.get(wake.runtimeTaskId) : undefined;
        const alive =
          found &&
          (LIVE_HARNESS_STATES as readonly string[]).includes(found.state.kind) &&
          found.record.kind === SWARM_TURN_TASK_NAME;
        if (alive) continue;

        settleSwarmWake(this.deps.db.db, wake.id, 'failed', at, '启动对账：唤醒任务在运行时侧已不存在');
        result.failed += 1;
        touchedSwarms.add(wake.swarmId);
        if (wake.memberName !== 'coordinator') {
          const member = getSwarmMemberRow(this.deps.db.db, wake.swarmId, wake.memberName);
          if (member && member.state === 'working') {
            updateSwarmMemberStateRow(this.deps.db.db, wake.swarmId, wake.memberName, {
              state: 'stopped',
              activeWakeId: '',
              error: '启动对账：进程重启导致该轮中断，可继续 @ 唤醒',
              now: at,
            });
          }
        }
      }

      // 对账孤儿 working 成员：没有 running wake 支撑的 working 成员必须重置为 stopped，防止永久卡死。
      for (const item of listWorkingSwarmMemberRows(this.deps.db.db)) {
        if (hasRunningWakeForMember(this.deps.db.db, item.swarmId, item.name)) continue;
        updateSwarmMemberStateRow(this.deps.db.db, item.swarmId, item.name, {
          state: 'stopped',
          activeWakeId: '',
          error: '启动对账：未找到运行中的唤醒任务，已重置为 stopped',
          now: at,
        });
        touchedSwarms.add(item.swarmId);
        result.failed += 1;
      }

      for (const swarmId of touchedSwarms) {
        const swarm = getSwarmRow(this.deps.db.db, swarmId);
        if (swarm && swarm.status === 'active') {
          const { message } = appendSwarmMessageTx(this.deps.db.db, {
            swarmId,
            author: 'system',
            kind: 'system',
            mentions: ['coordinator'],
            body: '服务重启对账完成：部分运行中分身已标记为 stopped，请检查消息板进展决定是否重新 @ 唤醒。',
            now: at,
          });
          this.publishEvent(swarmId, 'message', { message });
          this.enqueueWakeInternal(swarmId, 'coordinator', message.seq, message.seq, false, at);
        }
      }

      for (const swarmId of listSwarmIdsWithQueuedWakes(this.deps.db.db)) {
        const swarm = getSwarmRow(this.deps.db.db, swarmId);
        if (swarm?.status === 'active') {
          await this.pump(swarmId);
          result.resumed += 1;
        }
      }
    } catch (error) {
      log.warn('swarm boot reconciliation failed', error);
    }
    return result;
  }
}

export type { BotDb };
