import type { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Harness, TaskId } from '@earendil-works/pi-durable';
import type { SwarmMemberView } from '../../contracts/swarm.js';
import {
  cancelQueuedSwarmWakesForSwarm,
  getSwarmMemberRow,
  getSwarmRow,
  listRunningSwarmWakes,
  listSwarmMemberRows,
  settleSwarmWake,
  updateSwarmMemberStateRow,
} from '../../db/swarms.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { createLogger } from '../../log.js';
import { parseRuntimeTaskId } from './router-reconcile.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

export interface SwarmRuntimeAbortPlan {
  /** Unattributed wake tasks (or legacy plans without per-member ownership); still aborted. */
  runtimeTaskIds: TaskId[];
  members: Array<{
    conversationId: string;
    abortConversation: boolean;
    /** Running wake tasks belonging to this member/coordinator; aborted before conv.abort & restoreStopped. */
    runtimeTaskIds?: TaskId[];
    memberName?: string;
    isCoordinator?: boolean;
    logAbortError?: boolean;
    restoreStopped?: { swarmId: string; memberName: string; at: number; publish: boolean };
  }>;
  backgroundJobStops?: Array<{
    conversationId: string;
    reason: string;
  }>;
}

export interface SwarmPostMessageOptions {
  /**
   * Callers that already hold the per-swarm mutation lock must pass a collector here so runtime
   * aborts (conv.abort / abortTask / abortAcpRun), pause decision-card writes, and pump starts are
   * deferred until after the lock has been released.
   */
  deferredRuntime?: Array<() => Promise<void>>;
}

export interface SwarmAbortPrepareHooks {
  releaseApprovals?(conversationId: string): void;
  cancelFollowUpsForConversation?(conversationId: string): Promise<number>;
  onMemberStopped(member: SwarmMemberView): void;
}

/**
 * Lock-safe half of abortActiveWork: performs only DB state transitions and non-blocking cleanup
 * (cancel queued wakes, settle running wakes, mark working members stopped, release approvals,
 * cancel follow-ups) and returns the runtime aborts (abortTask / abortAcpRun / conv.abort) that
 * the caller MUST execute after releasing the per-swarm mutation lock.
 */
export async function prepareSwarmAbortActiveWork(
  db: DatabaseSync,
  swarmId: string,
  at: number,
  options: { excludeMember?: string; backgroundJobStopReason?: string } | undefined,
  hooks: SwarmAbortPrepareHooks,
): Promise<SwarmRuntimeAbortPlan> {
  cancelQueuedSwarmWakesForSwarm(db, swarmId, at);
  const runningWakes = listRunningSwarmWakes(db, swarmId);
  const membersSnapshot = listSwarmMemberRows(db, swarmId);
  // 在 await abortTask 之前快照 working 成员，防止 turn-task 提前改态导致漏掉 conv.abort。
  const workingNames = new Set(
    membersSnapshot.filter((m) => m.state === 'working').map((m) => m.name),
  );
  for (const wake of runningWakes) {
    workingNames.add(wake.memberName);
  }
  const exclude = options?.excludeMember;
  const bgReason = options?.backgroundJobStopReason;
  const plan: SwarmRuntimeAbortPlan = {
    runtimeTaskIds: [],
    members: [],
    ...(bgReason ? { backgroundJobStops: [] } : {}),
  };

  // 先按成员归属收集正在跑的唤醒任务并结算为 cancelled，再挂到各成员条目上以便并发中止；
  // 找不到归属的任务（如已删成员、或无独立工作会话的协调者唤醒）留在顶层 runtimeTaskIds 兜底中止。
  const taskIdsByMember = new Map<string, TaskId[]>();
  for (const wake of runningWakes) {
    if (exclude && wake.memberName === exclude) continue;
    const taskId = parseRuntimeTaskId(wake.runtimeTaskId);
    if (taskId !== undefined) {
      const existing = taskIdsByMember.get(wake.memberName);
      if (existing) existing.push(taskId);
      else taskIdsByMember.set(wake.memberName, [taskId]);
    }
    settleSwarmWake(db, wake.id, 'cancelled', at, '已中止');
  }

  // 协调者工作会话（`swc:`）与成员一样在中止/暂停时释放挂起的待审批与待跟进，避免永远悬挂。
  const workConversationId = getSwarmRow(db, swarmId)?.coordinatorWorkConversationId.trim() ?? '';
  if (workConversationId) {
    hooks.releaseApprovals?.(workConversationId);
    await hooks.cancelFollowUpsForConversation?.(workConversationId).catch(() => {});
    // 真正中止工作会话里正在跑的回合（含 swcoord 决定卡回答直接唤醒的回合）；协调者工具内自暂停保持豁免。
    if (exclude !== 'coordinator') {
      const coordTaskIds = taskIdsByMember.get('coordinator');
      taskIdsByMember.delete('coordinator');
      plan.members.push({
        conversationId: workConversationId,
        abortConversation: true,
        isCoordinator: true,
        ...(coordTaskIds && coordTaskIds.length > 0 ? { runtimeTaskIds: coordTaskIds } : {}),
      });
      if (bgReason) plan.backgroundJobStops?.push({ conversationId: workConversationId, reason: bgReason });
    }
  }

  for (const member of listSwarmMemberRows(db, swarmId)) {
    if (exclude && member.name === exclude) continue;
    const memberTaskIds = taskIdsByMember.get(member.name);
    taskIdsByMember.delete(member.name);
    const abortConversation =
      member.state !== 'killed' && (workingNames.has(member.name) || member.state === 'working');
    plan.members.push({
      conversationId: member.conversationId,
      abortConversation,
      ...(memberTaskIds && memberTaskIds.length > 0 ? { runtimeTaskIds: memberTaskIds } : {}),
      ...(abortConversation
        ? { restoreStopped: { swarmId, memberName: member.name, at, publish: true } }
        : {}),
    });
    if (bgReason && member.state !== 'killed') {
      plan.backgroundJobStops?.push({ conversationId: member.conversationId, reason: bgReason });
    }
    if (abortConversation) {
      const updated = updateSwarmMemberStateRow(db, swarmId, member.name, {
        state: 'stopped',
        activeWakeId: '',
        now: at,
      });
      if (updated) hooks.onMemberStopped(updated);
    }
    hooks.releaseApprovals?.(member.conversationId);
    await hooks.cancelFollowUpsForConversation?.(member.conversationId).catch(() => {});
  }

  for (const remainingTaskIds of taskIdsByMember.values()) {
    plan.runtimeTaskIds.push(...remainingTaskIds);
  }
  return plan;
}

/** Extract runtime task ids from running wakes of one member and settle those wakes as cancelled (DB only). */
export function collectRunningSwarmWakeAborts(
  db: DatabaseSync,
  swarmId: string,
  memberName: string,
  at: number,
): TaskId[] {
  const taskIds: TaskId[] = [];
  for (const wake of listRunningSwarmWakes(db, swarmId)) {
    if (wake.memberName !== memberName) continue;
    const taskId = parseRuntimeTaskId(wake.runtimeTaskId);
    if (taskId !== undefined) taskIds.push(taskId);
    settleSwarmWake(db, wake.id, 'cancelled', at, '已中止');
  }
  return taskIds;
}

export interface SwarmAbortExecuteHost {
  db: DatabaseSync;
  harness(): Harness;
  abortAcpRun(conversationId: string): Promise<void>;
  stopBackgroundJobsForConversation?(conversationId: string, reason?: string): Promise<unknown>;
  onMemberStopped?(swarmId: string, member: SwarmMemberView): void;
}

/** Runtime half of an abort plan. Callers must not hold the per-swarm mutation lock. */
export async function executeSwarmRuntimeAbortPlan(
  plan: SwarmRuntimeAbortPlan,
  host: SwarmAbortExecuteHost,
): Promise<void> {
  const harness = host.harness();
  const abortWakeTask = async (taskId: TaskId): Promise<void> => {
    try {
      await harness.abortTask(taskId, bgCtx);
    } catch (error) {
      log.warn(`aborting swarm wake task ${taskId} failed`, error);
    }
  };

  // 未归属到具体成员的唤醒任务（或旧式只填顶层 runtimeTaskIds 的调用）并发中止，失败只记 warn。
  if (plan.runtimeTaskIds.length > 0) {
    await Promise.allSettled(plan.runtimeTaskIds.map((taskId) => abortWakeTask(taskId)));
  }

  // 按会话分组后台作业停止项，保证每个成员内部严格「停唤醒任务 → 停对话 → restoreStopped → 停后台任务」。
  const bgStopsByConversation = new Map<string, Array<{ conversationId: string; reason: string }>>();
  for (const bg of plan.backgroundJobStops ?? []) {
    const existing = bgStopsByConversation.get(bg.conversationId);
    if (existing) existing.push(bg);
    else bgStopsByConversation.set(bg.conversationId, [bg]);
  }

  const stopBgJobs = async (conversationId: string): Promise<void> => {
    const stops = bgStopsByConversation.get(conversationId);
    if (!stops) return;
    bgStopsByConversation.delete(conversationId);
    for (const bg of stops) {
      try {
        await host.stopBackgroundJobsForConversation?.(bg.conversationId, bg.reason);
      } catch (error) {
        log.warn(`stopping background jobs for swarm conversation ${bg.conversationId} failed`, error);
      }
    }
  };

  const stopTarget = async (target: SwarmRuntimeAbortPlan['members'][number]): Promise<void> => {
    // 1. 先停该成员自己的唤醒任务（abortTask 会 join 正在跑的 run，必须在 restoreStopped 之前完成）。
    if (target.runtimeTaskIds && target.runtimeTaskIds.length > 0) {
      await Promise.allSettled(target.runtimeTaskIds.map((taskId) => abortWakeTask(taskId)));
    }
    // 2. 无条件清成员 ACP 队列（abortAcpIfActive O(1)），兜住状态短暂不一致残留的排队 wake；不碰协调者 DM。
    await host.abortAcpRun(target.conversationId);
    if (target.abortConversation) {
      try {
        const conv = await harness.conversation(conversationIdOf(target.conversationId), bgCtx);
        await conv?.abort(bgCtx);
      } catch (error) {
        if (target.logAbortError) {
          log.warn(`aborting killed swarm member ${target.memberName ?? target.conversationId} conversation failed`, error);
        }
      }
      const restore = target.restoreStopped;
      if (restore) {
        // turn-task may have written waiting during abortTask; keep the paused/closed member stopped,
        // but never overwrite a concurrent kill or a fresh wake started by resume.
        const fresh = getSwarmMemberRow(host.db, restore.swarmId, restore.memberName);
        if (fresh && fresh.state === 'waiting') {
          const updated = updateSwarmMemberStateRow(host.db, restore.swarmId, restore.memberName, {
            state: 'stopped',
            activeWakeId: '',
            now: restore.at,
          });
          if (updated && restore.publish) host.onMemberStopped?.(restore.swarmId, updated);
        }
      }
    }
    // 3. 先中止活跃回合再停后台作业，避免等待作业退出期间回合又拉起新作业；且全部在锁外执行，失败只记 warn。
    await stopBgJobs(target.conversationId);
  };

  // 按连续段执行：协调者保持在原相对位置串行执行；相邻的普通成员并发停止，单个失败或卡慢不阻塞其他成员。
  let hasFirstError = false;
  let firstError: unknown;
  const captureError = (error: unknown) => {
    if (!hasFirstError) {
      hasFirstError = true;
      firstError = error;
    }
  };

  let idx = 0;
  while (idx < plan.members.length) {
    const current = plan.members[idx]!;
    if (current.isCoordinator) {
      try {
        await stopTarget(current);
      } catch (error) {
        captureError(error);
      }
      idx += 1;
      continue;
    }
    const batch: SwarmRuntimeAbortPlan['members'] = [];
    while (idx < plan.members.length && !plan.members[idx]!.isCoordinator) {
      batch.push(plan.members[idx]!);
      idx += 1;
    }
    const settled = await Promise.allSettled(batch.map((target) => stopTarget(target)));
    for (const outcome of settled) {
      if (outcome.status === 'rejected') captureError(outcome.reason);
    }
  }

  for (const remainingConversationId of bgStopsByConversation.keys()) {
    await stopBgJobs(remainingConversationId);
  }

  if (hasFirstError) throw firstError;
}
