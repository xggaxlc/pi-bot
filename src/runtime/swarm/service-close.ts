import { normalizeSwarmOverviewForStatus, sanitizeSwarmInlineText, type SwarmView } from '../../contracts/swarm.js';
import {
  appendSwarmMessageTx,
  cancelQueuedSwarmWakesForSwarm,
  getSwarmRow,
  listRunningSwarmWakes,
  listSwarmMemberRows,
  listSwarmRows,
  updateSwarmMemberStateRow,
  updateSwarmOverviewRow,
  updateSwarmStatusRow,
} from '../../db/swarms.js';
import type { WorkDecisionClosedReason } from '../../domain/types.js';
import { createLogger } from '../../log.js';
import { firstSentence } from '../../memory/journal.js';
import { neutralizeProtocolTags } from '../../security/external-content.js';
import { SWARM_COORDINATOR_DECISION_WORK_PREFIX } from '../collab-service/report.js';
import {
  tryWithSwarmMutationLock,
  withSwarmMutationLock,
  type SwarmControlContext,
} from './mutation-lock.js';
import type { SwarmRuntimeAbortPlan } from './router.js';
import { deliverSwarmDmNotice } from './dm-receipt.js';
import { resetCoordinatorFailureNotice } from './router-notices.js';

const log = createLogger('swarm');
const activeClosingSwarms = new WeakMap<object, Set<string>>();

/** 终态后对仍 open 的协调者决定卡（`swcoord:`）与自动暂停卡（`swarm:`）广播关闭事件（不写库，投影按终态现算）。 */
function broadcastTerminalSwarmDecisions(
  ctx: SwarmControlContext,
  swarmId: string,
  outcome: 'completed' | 'cancelled',
): void {
  const closedReason: WorkDecisionClosedReason = outcome === 'completed' ? 'completed' : 'stopped';
  const workIds = [`${SWARM_COORDINATOR_DECISION_WORK_PREFIX}${swarmId}`, `swarm:${swarmId}`];
  for (const workId of workIds) {
    try {
      for (const row of ctx.deps.db.listOpenWorkDecisions(workId)) {
        ctx.deps.events.publish({
          type: 'decision_resolved',
          data: {
            conversationId: row.parentConversationId,
            workId: row.workId,
            progressId: row.progressId,
            closedReason,
          },
        });
      }
    } catch (error) {
      log.warn(`broadcasting closed decision cards for ${workId} failed`, error);
    }
  }
}

export async function closeSwarmControl(
  ctx: SwarmControlContext,
  input: {
    swarmId: string;
    outcome?: 'completed' | 'cancelled';
    summary?: string;
    excludeMember?: string;
    /** 删 Bot / 主对话取消等必须收口的路径等待锁，而不是 busy 直接放弃。 */
    waitForLock?: boolean;
    /** 批量删 Bot 等场景传 false，避免向即将删除的 DM 写收口通知。 */
    notifyDm?: boolean;
    /** 独立工作会话收口时是否投递回执唤醒主 Bot 做总结；默认 true（手动 UI/主对话收口仍不唤醒）。 */
    wakeDm?: boolean;
  },
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
  let runtimePlan: SwarmRuntimeAbortPlan | undefined;
  const runLocked = async () => {
    const swarm = getSwarmRow(ctx.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
    if (swarm.status === 'completed' || swarm.status === 'cancelled') {
      return {
        ok: false,
        message: `Swarm此前已${swarm.status === 'completed' ? '完成' : '取消'}，无法重复收口或取消。`,
        swarm: ctx.router.viewOf(swarm.id),
      };
    }
    const outcome: 'completed' | 'cancelled' = input.outcome === 'cancelled' ? 'cancelled' : 'completed';
    const at = ctx.now();
    const closingSet = activeClosingSwarms.get(ctx.deps.db.db);
    if (closingSet?.has(swarm.id)) {
      return { ok: false, message: 'Swarm正在收口中，请稍候。', swarm: ctx.router.viewOf(swarm.id) };
    }
    // 两阶段收口：先 CAS 到 closing，清理期间状态闸/路由/pump 立即拒绝新发帖、加成员与派发；
    // 清理完成后再 CAS closing → 目标终态。phase1 抛错时回滚 closing 并清理已登记标记，避免卡死在 closing。
    const prevStatus = swarm.status;
    const prevPauseReason = swarm.pauseReason;
    let weClaimedClosing = false;
    if (swarm.status !== 'closing') {
      const claimed = updateSwarmStatusRow(
        ctx.deps.db.db,
        swarm.id,
        { status: 'closing', pauseReason: '', now: at },
        { fromStatuses: ['active', 'paused'] },
      );
      if (!claimed) {
        const latest = getSwarmRow(ctx.deps.db.db, swarm.id);
        if (!latest) return { ok: false, message: `Swarm ${swarm.id} 不存在。` };
        if (latest.status === 'completed' || latest.status === 'cancelled') {
          return {
            ok: false,
            message: `Swarm此前已${latest.status === 'completed' ? '完成' : '取消'}，无法重复收口或取消。`,
            swarm: ctx.router.viewOf(swarm.id),
          };
        }
        return { ok: false, message: 'Swarm正在收口中，请稍候。', swarm: ctx.router.viewOf(swarm.id) };
      }
      weClaimedClosing = true;
    }
    let addedActiveClosing = false;
    try {
      cancelQueuedSwarmWakesForSwarm(ctx.deps.db.db, swarm.id, at);
      const membersSnapshot = listSwarmMemberRows(ctx.deps.db.db, swarm.id);
      const workingNames = new Set(
        membersSnapshot.filter((m) => m.state === 'working').map((m) => m.name),
      );
      for (const wake of listRunningSwarmWakes(ctx.deps.db.db, swarm.id)) {
        workingNames.add(wake.memberName);
      }
      const plan: SwarmRuntimeAbortPlan = { runtimeTaskIds: [], members: [] };
      const bgJobStops: Array<{ conversationId: string; reason: string }> = [];
      runtimePlan = plan;
      const coordTaskIds =
        input.excludeMember !== 'coordinator'
          ? ctx.router.collectRunningWakeAbortsForMember(swarm.id, 'coordinator', at)
          : [];

      for (const member of listSwarmMemberRows(ctx.deps.db.db, swarm.id)) {
        if (input.excludeMember && member.name === input.excludeMember) continue;
        const memberTaskIds = ctx.router.collectRunningWakeAbortsForMember(swarm.id, member.name, at);
        try {
          ctx.deps.releaseApprovals?.(member.conversationId);
        } catch (error) {
          log.warn(`releasing approvals for swarm member ${member.conversationId} during close failed`, error);
        }
        await ctx.deps.cancelFollowUpsForConversation?.(member.conversationId).catch(() => {});
        bgJobStops.push({ conversationId: member.conversationId, reason: 'Swarm已结束' });
        const abortConversation =
          member.state !== 'killed' && (workingNames.has(member.name) || member.state === 'working');
        plan.members.push({
          conversationId: member.conversationId,
          abortConversation,
          ...(memberTaskIds.length > 0 ? { runtimeTaskIds: memberTaskIds } : {}),
          ...(abortConversation
            ? { restoreStopped: { swarmId: swarm.id, memberName: member.name, at, publish: false } }
            : {}),
        });
        if (abortConversation) {
          updateSwarmMemberStateRow(ctx.deps.db.db, swarm.id, member.name, {
            state: 'stopped',
            activeWakeId: '',
            now: at,
          });
        }
      }

      const workConversationId = swarm.coordinatorWorkConversationId.trim();
      if (workConversationId) {
        try {
          ctx.deps.releaseApprovals?.(workConversationId);
        } catch (error) {
          log.warn(`releasing approvals for swarm coordinator ${workConversationId} during close failed`, error);
        }
        await ctx.deps.cancelFollowUpsForConversation?.(workConversationId).catch(() => {});
        bgJobStops.push({ conversationId: workConversationId, reason: 'Swarm已结束' });
        if (input.excludeMember !== 'coordinator') {
          plan.members.push({
            conversationId: workConversationId,
            abortConversation: true,
            isCoordinator: true,
            ...(coordTaskIds.length > 0 ? { runtimeTaskIds: coordTaskIds } : {}),
          });
        }
      } else if (coordTaskIds.length > 0) {
        plan.runtimeTaskIds.push(...coordTaskIds);
      }

      ctx.monitor.clearSwarm(swarm.id);
      let activeSet = activeClosingSwarms.get(ctx.deps.db.db);
      if (!activeSet) {
        activeSet = new Set<string>();
        activeClosingSwarms.set(ctx.deps.db.db, activeSet);
      }
      activeSet.add(swarm.id);
      addedActiveClosing = true;
      return {
        ready: true as const,
        swarmId: swarm.id,
        botId: swarm.botId,
        title: swarm.title,
        coordinatorConversationId: swarm.coordinatorConversationId,
        workConversationId,
        outcome,
        at,
        bgJobStops,
      };
    } catch (error) {
      if (addedActiveClosing) {
        const activeSet = activeClosingSwarms.get(ctx.deps.db.db);
        activeSet?.delete(swarm.id);
        if (activeSet && activeSet.size === 0) activeClosingSwarms.delete(ctx.deps.db.db);
      }
      if (weClaimedClosing) {
        try {
          updateSwarmStatusRow(
            ctx.deps.db.db,
            swarm.id,
            { status: prevStatus, pauseReason: prevPauseReason, now: ctx.now() },
            { fromStatuses: ['closing'] },
          );
          ctx.router.publishEvent(swarm.id, 'updated');
        } catch (rollbackError) {
          log.warn(`rolling back closing state for swarm ${swarm.id} failed`, rollbackError);
        }
      }
      throw error;
    }
  };
  type Phase1Result =
    | { ready: false; result: { ok: boolean; message: string; swarm?: SwarmView } }
    | {
        ready: true;
        swarmId: string;
        botId: string;
        title: string;
        coordinatorConversationId: string;
        workConversationId: string;
        outcome: 'completed' | 'cancelled';
        at: number;
        bgJobStops: Array<{ conversationId: string; reason: string }>;
      };
  let phase1Locked: Phase1Result | undefined;
  try {
    phase1Locked = await (input.waitForLock
      ? withSwarmMutationLock(ctx.deps.db.db, input.swarmId, async (): Promise<Phase1Result> => {
          const res = await runLocked();
          return res.ready === true ? res : { ready: false, result: res };
        })
      : tryWithSwarmMutationLock(ctx.deps.db.db, input.swarmId, async (): Promise<Phase1Result> => {
          const res = await runLocked();
          return res.ready === true ? res : { ready: false, result: res };
        }));
  } catch (error) {
    if (runtimePlan && (runtimePlan.runtimeTaskIds.length > 0 || runtimePlan.members.length > 0)) {
      await ctx.router.executeRuntimeAbortPlan(runtimePlan);
    }
    throw error;
  }
  if (phase1Locked === undefined) {
    return {
      ok: false,
      message: 'Swarm正在收口或成员变更中，无法重复收口或取消。',
      swarm: ctx.router.viewOf(input.swarmId),
    };
  }
  if (!phase1Locked.ready) {
    return phase1Locked.result;
  }

  // 在锁外停止后台作业（此时状态仍为 closing，阻断新写入且不阻塞变更锁）；
  // 运行时 abort（conv.abort / abortTask / abortAcpRun）放在终态落库并释放锁之后，避免与等待锁的成员工具互锁。
  let finalizedRes: {
    ok: boolean;
    message: string;
    swarm?: SwarmView;
    dmNotice?: {
      botId: string;
      dmConversationId: string;
      title: string;
      clippedCloseSummary: string;
      hasWorkSession: boolean;
    };
  };
  try {
    for (const bg of phase1Locked.bgJobStops) {
      await ctx.deps.stopBackgroundJobsForConversation?.(bg.conversationId, bg.reason).catch((error) => {
        log.warn(`stopping background jobs for swarm conversation ${bg.conversationId} during close failed`, error);
      });
    }

    finalizedRes = await withSwarmMutationLock(ctx.deps.db.db, phase1Locked.swarmId, async () => {
    const { swarmId, outcome, at, workConversationId } = phase1Locked;
    // CAS 只允许 closing 进入终态：即使绕过进程内锁（多进程/旧数据）也不能覆盖已落地的终态或写第二条收口消息。
    const finalized = updateSwarmStatusRow(
      ctx.deps.db.db,
      swarmId,
      {
        status: outcome,
        pauseReason: '',
        closedAt: at,
        now: at,
      },
      { fromStatuses: ['closing'] },
    );
    if (!finalized) {
      const latest = getSwarmRow(ctx.deps.db.db, swarmId);
      if (!latest) return { ok: false as const, message: `Swarm ${swarmId} 不存在。` };
      return {
        ok: false as const,
        message: `Swarm此前已${latest.status === 'completed' ? '完成' : '取消'}，无法重复收口或取消。`,
        swarm: ctx.router.viewOf(swarmId),
      };
    }
    // 状态置为终态后 updateOverview 会拒绝后续写入；此时重读最新行，避免旧快照覆盖并发概览更新。
    const latestSwarm = getSwarmRow(ctx.deps.db.db, swarmId);
    const summaryText = (input.summary ?? '').trim();
    const summaryChars = Array.from(summaryText);
    const clippedCloseSummary =
      summaryChars.length > 1000 ? `${summaryChars.slice(0, 1000).join('')}…` : summaryText;
    const normalizedOverview = normalizeSwarmOverviewForStatus(outcome, latestSwarm?.overview);
    if ((normalizedOverview && normalizedOverview.groups.length > 0) || clippedCloseSummary) {
      updateSwarmOverviewRow(
        ctx.deps.db.db,
        swarmId,
        {
          ...(normalizedOverview ?? { groups: [], updatedAt: at }),
          ...(clippedCloseSummary ? { closeSummary: clippedCloseSummary } : {}),
          updatedAt: at,
        },
        at,
      );
    }
    const { message } = appendSwarmMessageTx(ctx.deps.db.db, {
      swarmId,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: `Swarm已${outcome === 'completed' ? '收口完成' : '取消'}${summaryText ? `：${summaryText}` : '。'}`,
      now: at,
    });
    ctx.router.publishEvent(swarmId, 'message', { message });
    ctx.router.publishEvent(swarmId, 'updated');
    resetCoordinatorFailureNotice(swarmId);
    broadcastTerminalSwarmDecisions(ctx, swarmId, outcome);
    return {
      ok: true as const,
      message: `Swarm已${outcome === 'completed' ? '完成并收口' : '取消'}。`,
      swarm: ctx.router.viewOf(swarmId),
      dmNotice:
        input.notifyDm !== false
          ? {
              botId: latestSwarm?.botId ?? phase1Locked.botId,
              dmConversationId: latestSwarm?.coordinatorConversationId ?? phase1Locked.coordinatorConversationId,
              title: latestSwarm?.title ?? phase1Locked.title,
              clippedCloseSummary,
              hasWorkSession: Boolean(workConversationId || latestSwarm?.coordinatorWorkConversationId?.trim()),
            }
          : undefined,
    };
    });
  } finally {
    const activeSet = activeClosingSwarms.get(ctx.deps.db.db);
    activeSet?.delete(phase1Locked.swarmId);
    if (activeSet && activeSet.size === 0) activeClosingSwarms.delete(ctx.deps.db.db);
    if (runtimePlan) await ctx.router.executeRuntimeAbortPlan(runtimePlan);
  }
  if (!finalizedRes.ok) return finalizedRes;
  // M-d：收口完成给发起 Bot 的 journal 留一句时间线（归开 Swarm 的 Bot）。走 Platform.appendJournal，
  // 顺带累计整合活动；onceKey 防重放。失败只丢一行历史，绝不影响收口结果。
  if (phase1Locked.outcome === 'completed') {
    try {
      const safeTitle = sanitizeSwarmInlineText(phase1Locked.title, 60) || phase1Locked.swarmId;
      const summaryLine = firstSentence(neutralizeProtocolTags((input.summary ?? '').trim()));
      ctx.deps.appendJournal?.({
        botId: phase1Locked.botId,
        text: summaryLine ? `Swarm「${safeTitle}」收口完成：${summaryLine}` : `Swarm「${safeTitle}」收口完成。`,
        src: `swarm/${phase1Locked.swarmId}`,
        onceKey: `journaled:swarm:${phase1Locked.swarmId}`,
      });
    } catch (error) {
      log.warn(`appending the journal line for swarm ${phase1Locked.swarmId} failed`, error);
    }
  }
  if (finalizedRes.dmNotice) {
    const { botId, dmConversationId, title, clippedCloseSummary, hasWorkSession } = finalizedRes.dmNotice;
    const safeTitle = sanitizeSwarmInlineText(title, 200) || phase1Locked.swarmId;
    const summaryNote = clippedCloseSummary ? `：${clippedCloseSummary}` : '';
    const shouldWakeDm =
      Boolean(phase1Locked.workConversationId) && (input.wakeDm ?? input.excludeMember === 'coordinator');
    const wakePrompt = shouldWakeDm
      ? [
          `<event kind="swarm_closed" swarm="${phase1Locked.swarmId}" outcome="${phase1Locked.outcome}">`,
          `Swarm「${neutralizeProtocolTags(safeTitle)}」已${phase1Locked.outcome === 'completed' ? '收口完成' : '取消'}。`,
          clippedCloseSummary
            ? `收口摘要：\n${neutralizeProtocolTags(clippedCloseSummary)}`
            : '（无额外收口摘要，可按需调用 swarm({ action: "status" }) 查看）',
          '请基于以上结论向用户做简洁清晰的中文汇报，并同步更新你当前对话的待办状态（如有）。',
          '</event>',
        ].join('\n')
      : undefined;
    await deliverSwarmDmNotice({
      deps: ctx.deps,
      botId,
      dmConversationId,
      text: `Swarm「${safeTitle}」已${phase1Locked.outcome === 'completed' ? '收口完成' : '取消'}${summaryNote}（详情见 Swarm 面板 / 协调者会话记录）`,
      at: phase1Locked.at,
      requestId: `swarm:${phase1Locked.swarmId}:closed-notice`,
      ...(wakePrompt ? { wakePrompt } : {}),
      swarmNotice: {
        swarmId: phase1Locked.swarmId,
        event: 'closed',
        outcome: phase1Locked.outcome,
        ...(clippedCloseSummary ? { summary: clippedCloseSummary } : {}),
        hasWorkSession,
        at: phase1Locked.at,
      },
    });
  }
  return { ok: true, message: finalizedRes.message, swarm: finalizedRes.swarm };
}

export async function stopSwarmsForBotControl(
  ctx: SwarmControlContext,
  botId: string,
  summary = 'Bot 已删除，Swarm 自动取消',
): Promise<number> {
  let closed = 0;
  const attempted = new Set<string>();
  while (true) {
    const rows = listSwarmRows(ctx.deps.db.db, {
      botId,
      status: ['active', 'paused', 'closing'],
      limit: 200,
    });
    if (rows.length === 0) break;
    let progressed = false;
    for (const row of rows) {
      if (attempted.has(row.id)) continue;
      attempted.add(row.id);
      // 删 Bot 必须收口：等待持锁的 add/kill/pause 结束（而非 try-lock busy 直接放弃），只有成功才计数。
      const res = await closeSwarmControl(ctx, {
        swarmId: row.id,
        outcome: 'cancelled',
        summary,
        waitForLock: true,
        notifyDm: false,
      });
      if (res.ok) {
        closed += 1;
        progressed = true;
        continue;
      }
      const latest = getSwarmRow(ctx.deps.db.db, row.id);
      if (latest && (latest.status === 'completed' || latest.status === 'cancelled')) {
        progressed = true;
      }
    }
    if (!progressed || rows.length < 200) break;
  }
  return closed;
}
