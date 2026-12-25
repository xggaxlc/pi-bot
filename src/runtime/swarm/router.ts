import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { SwarmMemberActivity, SwarmMemberView, SwarmMessageKind, SwarmMessageView, SwarmView } from '../../contracts/swarm.js';
import type { SwarmMemberHeartbeat } from './activity.js';
import type { BotDb } from '../../db.js';
import {
  appendSwarmMessageTx,
  countRunningWorkerWakes,
  enqueueOrCoalesceSwarmWakeTx,
  getCoordinatorLastDeliveredSeq,
  getLastSwarmMessageRow,
  getSwarmMemberRow,
  getSwarmCoordinatorWakeSummary,
  getSwarmRow,
  hasQueuedWakeForMember,
  hasRunningWakeForMember,
  incrementSwarmAutoWakeCount,
  listQueuedSwarmWakes,
  listRunningSwarmWakes,
  listSwarmMemberRows,
  markSwarmWakeRunning,
  recordSteeredSwarmMessage,
  setSwarmWakeRuntimeTaskId,
  settleSwarmWake,
  toSwarmView,
  updateSwarmMemberStateRow,
  updateSwarmStatusRow,
} from '../../db/swarms.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { createLogger } from '../../log.js';
import { renderPrompt } from '../../prompts/render.js';
import {
  extractAndValidateMentions,
  fallbackRecipientOf,
  findUnresolvedMentionTokens,
  neutralizeAutoFallbackMarker,
  neutralizeSwarmBoardBody,
} from './mentions.js';
import { decorateSwarmMemberActivity, type SwarmCoordinatorModelFields } from './coordinator-model.js';
import { evaluateSwarmLoopBreaker, hasRecentLoopGuardNotice } from './loop-breaker.js';
import { buildUnresolvedMentionHint, collectMembersUpdatedByMessage } from './post-side-effects.js';
import { loadTotalRejectCount } from './review-state.js';
import { validateAndResolveVerdict } from './verdict.js';
import { parseRuntimeTaskId, reconcileSwarmOnBoot } from './router-reconcile.js';
import { newWakeId, resolveCoordinatorTarget } from './router-utils.js';
import {
  enqueueContinuationWake,
  notifyWakeFailure,
  pauseReasonText,
  writePauseDecisionCard,
  type SwarmNoticeHost,
} from './router-notices.js';
import {
  collectRunningSwarmWakeAborts,
  executeSwarmRuntimeAbortPlan,
  prepareSwarmAbortActiveWork,
  type SwarmPostMessageOptions,
  type SwarmRuntimeAbortPlan,
} from './runtime-abort.js';
export type { SwarmPostMessageOptions, SwarmRuntimeAbortPlan } from './runtime-abort.js';
import { acpAgentIdOfMember } from './turn-task.js';
import {
  ALL_WORKERS_IDLE_PREFIX,
  MAX_BOARD_BODY_CHARS,
  MAX_FALLBACK_BODY_CHARS,
  allWorkersIdleText,
  swarmViewEvent,
  type SwarmPostInput,
  type SwarmPostResult,
  type SwarmRouterCallbacks,
  type SwarmServiceDeps,
} from './types.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

export class SwarmRouter {
  private readonly pumping = new Set<string>();
  private readonly repump = new Set<string>();
  private readonly lastIdleNotifiedSeq = new Map<string, number>();
  private stopping = false;

  readonly callbacks: SwarmRouterCallbacks;

  constructor(
    private readonly deps: Pick<
      SwarmServiceDeps,
      'db' | 'events' | 'harness' | 'now' | 'releaseApprovals' | 'cancelFollowUpsForConversation' | 'stopBackgroundJobsForConversation' | 'abortAcpConversation'
    > & {
      hasBot?: (botId: string) => boolean;
      coordinatorTarget?: (swarmId: string) => Promise<string>;
      coordinatorModel?: (botId: string) => SwarmCoordinatorModelFields;
      memberActivity?: (conversationId: string) => SwarmMemberActivity | undefined;
      memberHeartbeat?: (conversationId: string) => SwarmMemberHeartbeat | undefined;
    },
    private readonly createTurnTask: (ownerConversationId: string, input: { swarmId: string; wakeId: string; memberName: string }) => Promise<string>,
  ) {
    this.callbacks = {
      onWakeSettled: (swarmId, memberName) => this.onWakeSettled(swarmId, memberName),
      autoPostFallbackReply: (swarmId, memberName, text) => this.autoPostFallbackReply(swarmId, memberName, text),
      publishEvent: (swarmId, kind, extra) => this.publishEvent(swarmId, kind, extra),
      enqueueContinuationWake: (swarmId, memberName, fromSeq, toSeq, at) =>
        enqueueContinuationWake(this.noticeHost(), swarmId, memberName, fromSeq, toSeq, at),
      notifyWakeFailure: (swarmId, memberName, error, options) =>
        notifyWakeFailure(this.noticeHost(), swarmId, memberName, error, options),
    };
  }

  private noticeHost(): SwarmNoticeHost {
    return {
      db: this.deps.db,
      now: () => this.now(),
      publishEvent: (swarmId, kind, extra) => this.publishEvent(swarmId, kind, extra),
      coordinatorDeliveredSeq: (swarmId) => this.coordinatorDeliveredSeq(swarmId),
      enqueueWake: (swarmId, memberName, fromSeq, toSeq, urgent, at) =>
        this.enqueueWakeInternal(swarmId, memberName, fromSeq, toSeq, urgent, at),
      harness: () => this.deps.harness(),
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
    const coordinator = getSwarmCoordinatorWakeSummary(this.deps.db.db, swarmId);
    const totalRejectCount = loadTotalRejectCount(this.deps.db.db, swarmId);
    const coordHb = row.status === 'active' && coordinator.status === 'working' && row.coordinatorWorkConversationId
      ? this.deps.memberHeartbeat?.(row.coordinatorWorkConversationId) : undefined;
    return {
      ...toSwarmView(row, members, coordinator),
      ...this.deps.coordinatorModel?.(row.botId),
      ...(totalRejectCount > 0 ? { totalRejectCount } : {}),
      ...(coordHb ? { coordinatorLastActivityAt: coordHb.lastActivityAt, coordinatorHasActiveTool: coordHb.hasActiveTool } : {}),
    };
  }

  publishEvent(swarmId: string, kind: 'updated' | 'member' | 'message', extra?: { member?: SwarmMemberView; message?: SwarmMessageView }): void {
    const view = this.viewOf(swarmId);
    if (!view) return;
    const serverNow = this.now();
    const decoratedExtra = extra?.member
      ? { ...extra, serverNow, member: decorateSwarmMemberActivity(extra.member, view.status, this.deps.memberActivity, this.deps.memberHeartbeat) }
      : { ...extra, serverNow };
    this.deps.events.publish(swarmViewEvent(kind, view, decoratedExtra));
  }

  /** 中断会话上的 ACP 回合（如果正在跑）。原生会话下为空操作，不抛错。 */
  async abortAcpRun(conversationId: string): Promise<void> {
    try {
      await this.deps.abortAcpConversation?.(conversationId);
    } catch (error) {
      log.warn(`aborting ACP run of swarm conversation ${conversationId} failed`, error);
    }
  }

  async prepareAbortActiveWork(swarmId: string, at: number, options?: { excludeMember?: string; backgroundJobStopReason?: string }): Promise<SwarmRuntimeAbortPlan> {
    return await prepareSwarmAbortActiveWork(this.deps.db.db, swarmId, at, options, {
      releaseApprovals: this.deps.releaseApprovals,
      cancelFollowUpsForConversation: this.deps.cancelFollowUpsForConversation,
      onMemberStopped: (member) => this.publishEvent(swarmId, 'member', { member }),
    });
  }

  async executeRuntimeAbortPlan(plan: SwarmRuntimeAbortPlan): Promise<void> {
    await executeSwarmRuntimeAbortPlan(plan, {
      db: this.deps.db.db,
      harness: () => this.deps.harness(),
      abortAcpRun: (conversationId) => this.abortAcpRun(conversationId),
      stopBackgroundJobsForConversation: this.deps.stopBackgroundJobsForConversation,
      onMemberStopped: (swarmId, member) => this.publishEvent(swarmId, 'member', { member }),
    });
  }

  collectRunningWakeAbortsForMember(swarmId: string, memberName: string, at: number): ReturnType<typeof collectRunningSwarmWakeAborts> {
    return collectRunningSwarmWakeAborts(this.deps.db.db, swarmId, memberName, at);
  }

  async abortActiveWork(swarmId: string, at: number, options?: { excludeMember?: string }): Promise<void> {
    const plan = await this.prepareAbortActiveWork(swarmId, at, options);
    await this.executeRuntimeAbortPlan(plan);
  }

  async pauseWithDecisionCard(
    swarmId: string,
    reason: string,
    options?: { excludeMember?: string },
    deferredRuntime?: Array<() => Promise<void>>,
  ): Promise<SwarmView | undefined> {
    const at = this.now();
    const swarm = getSwarmRow(this.deps.db.db, swarmId);
    if (!swarm) return undefined;
    if (swarm.status === 'completed' || swarm.status === 'cancelled') return this.viewOf(swarmId);

    // CAS 只允许 active → paused：并发的 pauseWithDecisionCard 只有一个成功，不覆盖 pauseReason、不重复写消息/决定卡；
    // 已 paused / closing / 终态直接返回当前视图。
    const paused = updateSwarmStatusRow(
      this.deps.db.db,
      swarmId,
      { status: 'paused', pauseReason: reason, now: at },
      { fromStatuses: ['active'] },
    );
    if (!paused) return this.viewOf(swarmId);
    const abortPlan = await this.prepareAbortActiveWork(swarmId, at, { ...options, backgroundJobStopReason: 'Swarm已暂停' });
    const isStillPaused = () => getSwarmRow(this.deps.db.db, swarmId)?.status === 'paused';
    const appendPauseMessage = () => {
      if (!isStillPaused()) return;
      const { message } = appendSwarmMessageTx(this.deps.db.db, {
        swarmId,
        author: 'system',
        kind: 'system',
        mentions: [],
        body: pauseReasonText(reason),
        now: at,
      });
      this.publishEvent(swarmId, 'message', { message });
    };
    if (deferredRuntime) {
      appendPauseMessage();
      deferredRuntime.push(async () => {
        await this.executeRuntimeAbortPlan(abortPlan);
        if (isStillPaused()) {
          await writePauseDecisionCard(
            { db: this.deps.db, harness: () => this.deps.harness() },
            swarmId, paused.coordinatorConversationId, reason, at,
          );
        }
      });
      return this.viewOf(swarmId);
    }
    await this.executeRuntimeAbortPlan(abortPlan);
    appendPauseMessage();
    if (isStillPaused()) {
      await writePauseDecisionCard(
        { db: this.deps.db, harness: () => this.deps.harness() },
        swarmId, paused.coordinatorConversationId, reason, at,
      );
    }
    return this.viewOf(swarmId);
  }

  async postMessage(input: SwarmPostInput, options?: SwarmPostMessageOptions): Promise<SwarmPostResult> {
    const at = this.now();
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };

    const isHuman = input.author === 'user';
    const isSystem = input.author === 'system';
    if (swarm.status === 'closing') {
      return { ok: false, message: 'Swarm正在收口中，暂时不能发消息。' };
    }
    if (!isHuman && !isSystem && swarm.status !== 'active') {
      return {
        ok: false,
        message: `Swarm当前状态为 ${swarm.status}，暂时不能发消息。${swarm.status === 'paused' ? '请先恢复运行（resume）后再发消息。' : ''}`,
      };
    }
    if (isHuman && (swarm.status === 'completed' || swarm.status === 'cancelled')) {
      return { ok: false, message: 'Swarm已结束，无法继续插话。' };
    }

    const rawBody = (input.body ?? '').trim();
    if (!rawBody) return { ok: false, message: '消息内容不能为空。' };
    const body = !input.isAutoFallback && !isHuman && !isSystem ? neutralizeAutoFallbackMarker(rawBody) : rawBody;
    const charLen = Array.from(body).length;
    if (charLen > MAX_BOARD_BODY_CHARS) {
      return {
        ok: false,
        message: `消息超出 ${MAX_BOARD_BODY_CHARS} 字上限（当前 ${charLen} 字）。长日志或 diff 请写入文件，消息板只贴路径与摘要。`,
      };
    }

    const members = listSwarmMemberRows(this.deps.db.db, swarm.id);
    const verdictRes = validateAndResolveVerdict({
      author: input.author, rawVerdict: input.verdict, rawReviewed: input.reviewed,
      body, explicitMentions: input.mentions, ignoreProseMentions: input.ignoreProseMentions, members,
    });
    if (!verdictRes.ok) return { ok: false, message: verdictRes.error };
    const mentionRes = extractAndValidateMentions({
      body, explicitMentions: input.mentions, author: input.author, members,
      ignoreProseMentions: input.ignoreProseMentions, allowSelfCoordinatorMention: input.allowSelfCoordinatorMention,
    });
    if (!mentionRes.ok) return { ok: false, message: mentionRes.error };

    // 护栏 1：树感知互 @ 熔断（平级 pair 6、直属父子 10、非父子循环窗口 8）。
    const { allowedMentions, blockedPeerWakes, notices: loopNotices } = evaluateSwarmLoopBreaker({
      db: this.deps.db.db,
      swarmId: swarm.id,
      author: input.author,
      mentions: mentionRes.mentions,
      members,
    });

    const kind: SwarmMessageKind =
      verdictRes.verdict !== undefined ? 'verdict' : input.kind ?? (isHuman ? 'user_note' : isSystem ? 'system' : 'update');
    const { message, swarm: updatedSwarm } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId: swarm.id, author: input.author, kind, verdict: verdictRes.verdict, reviewed: verdictRes.reviewed,
      mentions: allowedMentions, replyToSeq: input.replyToSeq, urgent: Boolean(input.urgent), body, now: at,
    });
    this.publishEvent(swarm.id, 'message', { message });
    for (const updated of collectMembersUpdatedByMessage(this.deps.db.db, swarm.id, message)) {
      this.publishEvent(swarm.id, 'member', { member: updated });
    }

    const shouldChargeWakeBudget =
      Boolean(input.chargeAutoWakeBudget) || (!isHuman && !isSystem && !input.skipAutoWakeBudget);
    const excludeMember = !isHuman && !isSystem ? input.author : undefined;
    let hitWakeLimit = false;
    let lastAutoWakes = updatedSwarm.autoWakeCount;

    for (const notice of loopNotices) {
      if (hasRecentLoopGuardNotice(this.deps.db.db, swarm.id, message.seq, notice)) continue;
      const sys = appendSwarmMessageTx(this.deps.db.db, {
        swarmId: swarm.id,
        author: 'system',
        kind: 'system',
        mentions: ['coordinator'],
        body: notice,
        now: at,
      });
      this.publishEvent(swarm.id, 'message', { message: sys.message });
      const fromSeq = Math.max(1, this.coordinatorDeliveredSeq(swarm.id) + 1);
      const { coalesced } = this.enqueueWakeInternal(
        swarm.id,
        'coordinator',
        Math.min(fromSeq, sys.message.seq),
        sys.message.seq,
        false,
        at,
      );
      if (!coalesced) {
        lastAutoWakes = incrementSwarmAutoWakeCount(this.deps.db.db, swarm.id, 1, at);
        if (lastAutoWakes >= updatedSwarm.maxAutoWakes) hitWakeLimit = true;
      }
    }

    // 护栏 2：Bot 板面消息总数上限与截止时间（仅 Bot 发言计数）。
    if (!isHuman && !isSystem) {
      if (updatedSwarm.botMessageCount >= updatedSwarm.maxBoardMessages) {
        await this.pauseWithDecisionCard(swarm.id, 'board_limit', { excludeMember }, options?.deferredRuntime);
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
        await this.pauseWithDecisionCard(swarm.id, 'deadline', { excludeMember }, options?.deferredRuntime);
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
      // ACP 成员的会话不走原生 submit（会由原生 runner 跑）：ACP v1 没有 steer，退化为排队唤醒。
      if (
        target !== 'coordinator' &&
        targetMember?.state === 'working' &&
        input.urgent &&
        acpAgentIdOfMember(targetMember) === ''
      ) {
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
      await this.pauseWithDecisionCard(swarm.id, 'auto_wake_limit', { excludeMember }, options?.deferredRuntime);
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
      if (updatedSwarm.deadlineAt !== undefined && at >= updatedSwarm.deadlineAt) {
        await this.pauseWithDecisionCard(swarm.id, 'deadline', { excludeMember }, options?.deferredRuntime);
        return {
          ok: true,
          message: `消息已发出（#${message.seq}），但Swarm已到达截止时间，已暂停等待用户拍板。`,
          entry: message,
          paused: true,
          pauseReason: 'deadline',
          ...(blockedPeerWakes.length > 0 ? { blockedPeerWakes } : {}),
        };
      }
      const startPump = () => {
        void this.pump(swarm.id).catch((err) => {
          log.warn(`swarm pump failed for ${swarm.id}`, err);
        });
      };
      if (options?.deferredRuntime) {
        options.deferredRuntime.push(async () => {
          startPump();
        });
      } else {
        startPump();
      }
    }

    const suffix =
      blockedPeerWakes.length > 0
        ? `；因连续互 @ 上限已拦截对 ${blockedPeerWakes.join('、')} 的唤醒并通知 @coordinator`
        : '';
    const unresolvedTokens = input.ignoreProseMentions ? [] : findUnresolvedMentionTokens({ body, author: input.author, members });
    const unresolvedHint = buildUnresolvedMentionHint(unresolvedTokens, members);
    const noWakeHint = allowedMentions.length === 0 && blockedPeerWakes.length === 0 ? ' 本条不会唤醒任何成员，请 @ 上级或具体成员。' : '';
    const verdictHint = verdictRes.hint ? ` ${verdictRes.hint}` : '';
    return {
      ok: true,
      message: `已发布消息 #${message.seq}${allowedMentions.length > 0 ? `（已安排唤醒：${allowedMentions.join('、')}）` : ''}${suffix}。${unresolvedHint}${noWakeHint}${verdictHint}`,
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
      const safeBody = neutralizeSwarmBoardBody(message.body);
      const content = renderPrompt('events/swarm-board', {
        swarm: {
          id: swarmId,
          member: memberName,
          body: `[紧急插话 #${message.seq} ${message.author}]\n${safeBody}`,
        },
      });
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
    const members = listSwarmMemberRows(this.deps.db.db, swarmId);
    const member = members.find((m) => m.name === memberName);
    if (member?.state === 'killed') return;
    const points = Array.from(trimmed);
    const safeTrimmed = neutralizeAutoFallbackMarker(trimmed);
    const clipped =
      points.length > MAX_FALLBACK_BODY_CHARS
        ? `${neutralizeAutoFallbackMarker(points.slice(0, MAX_FALLBACK_BODY_CHARS).join(''))}…\n（正文已截断，完整内容请查看该分身会话。）`
        : safeTrimmed;
    // 直属上级已终止或缺失（旧数据孤儿）时向上找最近存活祖先，找不到则回退 coordinator，避免 @killed 整个代发被拒。
    const recipient = fallbackRecipientOf(members, member);
    const body = `@${recipient} [自动代发] 分身 ${memberName} 本轮结束未主动发帖，以下是最终回复摘要：\n\n${clipped}`;
    await this.postMessage({
      swarmId,
      author: memberName,
      kind: 'update',
      mentions: [recipient],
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
            const target = await resolveCoordinatorTarget(this.deps.coordinatorTarget, swarmId, swarm.coordinatorConversationId);
            await this.dispatchWake(target, wake.id, swarmId, 'coordinator', wake.toSeq);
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
      } else {
        this.publishEvent(swarmId, 'updated');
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
    if (lastMsg?.author === 'system' && lastMsg.body.startsWith(ALL_WORKERS_IDLE_PREFIX)) return;

    const at = this.now();
    const stopped = alive
      .filter((m) => m.state === 'stopped')
      .map((m) => ({ name: m.name, error: m.error }));
    const { message } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId,
      author: 'system',
      kind: 'system',
      mentions: ['coordinator'],
      body: allWorkersIdleText(stopped),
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
    const taskIds = this.collectRunningWakeAbortsForMember(swarmId, memberName, this.now());
    const harness = this.deps.harness();
    for (const taskId of taskIds) {
      try {
        await harness.abortTask(taskId, bgCtx);
      } catch (error) {
        log.warn(`aborting swarm wake task ${taskId} failed`, error);
      }
    }
  }

  async reconcileOnBoot(): Promise<{ failed: number; resumed: number }> {
    return await reconcileSwarmOnBoot({
      db: this.deps.db,
      harness: () => this.deps.harness(),
      now: () => this.now(),
      bgCtx,
      hasBot: this.deps.hasBot,
      publishMessage: (swarmId, message) => this.publishEvent(swarmId, 'message', { message }),
      enqueueCoordinatorWake: (swarmId, seq, at) => {
        const fromSeq = Math.max(1, this.coordinatorDeliveredSeq(swarmId) + 1);
        this.enqueueWakeInternal(swarmId, 'coordinator', Math.min(fromSeq, seq), seq, false, at);
      },
      pump: (swarmId) => this.pump(swarmId),
    });
  }
}

export type { BotDb };
