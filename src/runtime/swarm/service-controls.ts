import type { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { normalizeSwarmOverviewForStatus, type SwarmMemberView, type SwarmView } from '../../contracts/swarm.js';
import {
  appendSwarmMessageTx,
  cancelQueuedSwarmWakesForMember,
  cancelQueuedSwarmWakesForSwarm,
  extendSwarmDeadline,
  getSwarmRow,
  listRunningSwarmWakes,
  listSwarmMemberRows,
  resetSwarmAutoWakeCount,
  resetSwarmBotMessageCount,
  updateSwarmMemberStateRow,
  updateSwarmOverviewRow,
  updateSwarmStatusRow,
} from '../../db/swarms.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import type { WorkDecisionAnswer } from '../../domain/types.js';
import { createLogger } from '../../log.js';
import { resolveSwarmBudgets } from './member-spawn.js';
import { extractAndValidateMentions, HAS_INLINE_MENTION_RE } from './mentions.js';
import type { SwarmStallMonitor } from './monitor.js';
import type { SwarmRouter } from './router.js';
import {
  DEFAULT_MAX_CHILDREN_PER_MEMBER,
  DEFAULT_MAX_DEPTH,
  MAX_BOARD_BODY_CHARS,
  SWARM_MAX_DEADLINE_MIN,
  type SwarmPostResult,
  type SwarmServiceDeps,
} from './types.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

/** Cycle-safe BFS returning all descendants of `rootName` (top-down order). */
export function collectDescendantNames(
  members: readonly Pick<SwarmMemberView, 'name' | 'parentName'>[],
  rootName: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const m of members) {
    const parent = (m.parentName ?? '').trim().toLowerCase();
    if (!parent) continue;
    const list = childrenByParent.get(parent);
    if (list) list.push(m.name);
    else childrenByParent.set(parent, [m.name]);
  }
  const root = rootName.trim().toLowerCase();
  const visited = new Set<string>([root]);
  const out: string[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of childrenByParent.get(current) ?? []) {
      if (visited.has(child)) continue;
      visited.add(child);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}

const swarmMutationQueues = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Per-swarm FIFO async mutex shared by addMembers, killMemberControl, pauseSwarmControl,
 * resumeSwarmControl, closeSwarmControl, and autoResume status updates.
 * Note: callers inside the callback must NOT re-enter this lock for the same swarmId.
 * router.postMessage / router.pump never acquire this lock, so calling them inside is safe.
 */
async function runWithSwarmMutationLock<T>(
  db: object,
  swarmId: string,
  fn: () => Promise<T>,
  wait: boolean,
): Promise<T | undefined> {
  let queues = swarmMutationQueues.get(db);
  if (!queues) {
    queues = new Map();
    swarmMutationQueues.set(db, queues);
  }
  const prev = queues.get(swarmId);
  if (!wait && prev) return undefined;
  const waitOn = prev ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = waitOn.then(() => gate);
  queues.set(swarmId, tail);
  await waitOn;
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(swarmId) === tail) {
      queues.delete(swarmId);
      if (queues.size === 0) swarmMutationQueues.delete(db);
    }
  }
}

export async function withSwarmMutationLock<T>(
  db: object,
  swarmId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return (await runWithSwarmMutationLock(db, swarmId, fn, true)) as T;
}

/** Non-blocking variant for closeSwarmControl: concurrent close returns busy instead of queueing forever. */
export async function tryWithSwarmMutationLock<T>(
  db: object,
  swarmId: string,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  return await runWithSwarmMutationLock(db, swarmId, fn, false);
}

export interface SwarmControlContext {
  readonly deps: SwarmServiceDeps;
  readonly router: SwarmRouter;
  readonly monitor: SwarmStallMonitor;
  now(): number;
}

export async function postHumanSwarmMessage(
  ctx: SwarmControlContext,
  input: {
    swarmId: string;
    body: string;
    mentions?: string[];
    urgent?: boolean;
    autoResume?: boolean;
  },
): Promise<SwarmPostResult> {
  const swarm = getSwarmRow(ctx.deps.db.db, input.swarmId);
  if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
  if (swarm.status === 'completed' || swarm.status === 'cancelled') {
    return { ok: false, message: 'Swarm已结束，无法继续插话。' };
  }
  const trimmedBody = (input.body ?? '').trim();
  if (!trimmedBody) return { ok: false, message: '消息内容不能为空。' };
  const charLen = Array.from(trimmedBody).length;
  if (charLen > MAX_BOARD_BODY_CHARS) {
    return {
      ok: false,
      message: `消息超出 ${MAX_BOARD_BODY_CHARS} 字上限（当前 ${charLen} 字）。长日志或 diff 请写入文件，消息板只贴路径与摘要。`,
    };
  }
  const hasInlineMention = HAS_INLINE_MENTION_RE.test(trimmedBody);
  const mentions =
    input.mentions && input.mentions.length > 0
      ? input.mentions
      : hasInlineMention
        ? undefined
        : ['coordinator'];
  const members = listSwarmMemberRows(ctx.deps.db.db, swarm.id);
  const mentionRes = extractAndValidateMentions({
    body: trimmedBody,
    explicitMentions: mentions,
    author: 'user',
    members,
  });
  if (!mentionRes.ok) return { ok: false, message: mentionRes.error };

  return await withSwarmMutationLock(ctx.deps.db.db, swarm.id, async () => {
    const freshSwarm = getSwarmRow(ctx.deps.db.db, input.swarmId);
    if (!freshSwarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
    if (freshSwarm.status === 'completed' || freshSwarm.status === 'cancelled') {
      return { ok: false, message: 'Swarm已结束，无法继续插话。' };
    }
    const freshMembers = listSwarmMemberRows(ctx.deps.db.db, freshSwarm.id);
    const freshMentionRes = extractAndValidateMentions({
      body: trimmedBody,
      explicitMentions: mentions,
      author: 'user',
      members: freshMembers,
    });
    if (!freshMentionRes.ok) return { ok: false, message: freshMentionRes.error };

    const at = ctx.now();
    ctx.monitor.clearSwarm(freshSwarm.id);
    resetSwarmAutoWakeCount(ctx.deps.db.db, freshSwarm.id, at);
    if (input.autoResume && freshSwarm.status === 'paused') {
      if (freshSwarm.pauseReason === 'board_limit' || freshSwarm.botMessageCount >= freshSwarm.maxBoardMessages) {
        resetSwarmBotMessageCount(ctx.deps.db.db, freshSwarm.id, at);
      }
      if (freshSwarm.deadlineAt !== undefined && at >= freshSwarm.deadlineAt) {
        const fallbackDeadlineMs = resolveSwarmBudgets(freshSwarm.botId, {}).deadlineMin * 60_000;
        extendSwarmDeadline(ctx.deps.db.db, freshSwarm.id, at + fallbackDeadlineMs, at);
      }
      updateSwarmStatusRow(ctx.deps.db.db, freshSwarm.id, { status: 'active', pauseReason: '', now: at });
    }
    const result = await ctx.router.postMessage({
      swarmId: freshSwarm.id,
      author: 'user',
      kind: 'user_note',
      body: trimmedBody,
      mentions,
      urgent: input.urgent,
      skipAutoWakeBudget: true,
    });
    ctx.router.publishEvent(freshSwarm.id, 'updated');
    return result;
  });
}

export async function pauseSwarmControl(
  ctx: SwarmControlContext,
  swarmId: string,
  reason = 'user_paused',
  options?: { excludeMember?: string },
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
  return await withSwarmMutationLock(ctx.deps.db.db, swarmId, async () => {
    const swarm = getSwarmRow(ctx.deps.db.db, swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${swarmId} 不存在。` };
    if (swarm.status === 'completed' || swarm.status === 'cancelled') {
      return { ok: false, message: 'Swarm已结束，无法暂停。' };
    }
    const at = ctx.now();
    ctx.monitor.clearSwarm(swarmId);
    updateSwarmStatusRow(ctx.deps.db.db, swarmId, { status: 'paused', pauseReason: reason, now: at });
    await ctx.router.abortActiveWork(swarmId, at, options);
    const { message } = appendSwarmMessageTx(ctx.deps.db.db, {
      swarmId,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: 'Swarm已暂停。',
      now: at,
    });
    ctx.router.publishEvent(swarmId, 'message', { message });
    return { ok: true, message: '已暂停Swarm。', swarm: ctx.router.viewOf(swarmId) };
  });
}

export async function resumeSwarmControl(
  ctx: SwarmControlContext,
  swarmId: string,
  options: { resetBudget?: boolean; extendDeadlineMs?: number } = {},
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
  return await withSwarmMutationLock(ctx.deps.db.db, swarmId, async () => {
    const swarm = getSwarmRow(ctx.deps.db.db, swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${swarmId} 不存在。` };
    if (swarm.status === 'completed' || swarm.status === 'cancelled') {
      return { ok: false, message: 'Swarm已结束，无法恢复。' };
    }
    const at = ctx.now();
    const hitBoardLimit = swarm.pauseReason === 'board_limit' || swarm.botMessageCount >= swarm.maxBoardMessages;
    const hitWakeLimit = swarm.pauseReason === 'auto_wake_limit' || swarm.autoWakeCount >= swarm.maxAutoWakes;
    if (!options.resetBudget) {
      if (hitBoardLimit) {
        return { ok: false, message: '消息板 Bot 发言次数已达上限，请传 resetBudget: true 重置预算后恢复。' };
      }
      if (hitWakeLimit) {
        return { ok: false, message: '连续自动唤醒次数已达上限，请传 resetBudget: true 重置预算后恢复。' };
      }
    }

    const resetParts: string[] = [];
    if (options.resetBudget) {
      resetSwarmAutoWakeCount(ctx.deps.db.db, swarmId, at);
      resetParts.push('自动唤醒预算已重置');
      if (hitBoardLimit) {
        resetSwarmBotMessageCount(ctx.deps.db.db, swarmId, at);
        resetParts.push('Bot 发言计数已重置');
      }
    }
    if (typeof options.extendDeadlineMs === 'number' && options.extendDeadlineMs > 0) {
      const clampedMs = Number.isFinite(options.extendDeadlineMs)
        ? Math.max(60_000, Math.min(SWARM_MAX_DEADLINE_MIN * 60_000, Math.floor(options.extendDeadlineMs)))
        : SWARM_MAX_DEADLINE_MIN * 60_000;
      extendSwarmDeadline(ctx.deps.db.db, swarmId, at + clampedMs, at);
      resetParts.push('截止时间已顺延');
    } else if (swarm.deadlineAt !== undefined && at >= swarm.deadlineAt) {
      const fallbackDeadlineMs = resolveSwarmBudgets(swarm.botId, {}).deadlineMin * 60_000;
      extendSwarmDeadline(ctx.deps.db.db, swarmId, at + fallbackDeadlineMs, at);
      resetParts.push('截止时间已续期');
    }
    ctx.monitor.clearSwarm(swarmId);
    updateSwarmStatusRow(ctx.deps.db.db, swarmId, { status: 'active', pauseReason: '', now: at });
    const resumeBody = resetParts.length > 0 ? `Swarm已恢复运行，${resetParts.join('、')}。` : 'Swarm已恢复运行。';
    const { message } = appendSwarmMessageTx(ctx.deps.db.db, {
      swarmId,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: resumeBody,
      now: at,
    });
    ctx.router.publishEvent(swarmId, 'message', { message });
    // 暂停时会清掉 queued wake；若恢复后既无排队也无在跑唤醒，补排协调者唤醒避免静默卡死。
    ctx.router.enqueueCoordinatorWakeIfIdle(swarmId, message.seq, at);
    await ctx.router.pump(swarmId);
    return { ok: true, message: '已恢复Swarm。', swarm: ctx.router.viewOf(swarmId) };
  });
}

export async function closeSwarmControl(
  ctx: SwarmControlContext,
  input: {
    swarmId: string;
    outcome?: 'completed' | 'cancelled';
    summary?: string;
    excludeMember?: string;
  },
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
  const locked = await tryWithSwarmMutationLock(ctx.deps.db.db, input.swarmId, async () => {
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
    cancelQueuedSwarmWakesForSwarm(ctx.deps.db.db, swarm.id, at);
    const membersSnapshot = listSwarmMemberRows(ctx.deps.db.db, swarm.id);
    const workingNames = new Set(
      membersSnapshot.filter((m) => m.state === 'working').map((m) => m.name),
    );
    for (const wake of listRunningSwarmWakes(ctx.deps.db.db, swarm.id)) {
      workingNames.add(wake.memberName);
    }
    if (input.excludeMember !== 'coordinator') {
      await ctx.router.abortRuntimeTasksForMember(swarm.id, 'coordinator');
    }

    for (const member of listSwarmMemberRows(ctx.deps.db.db, swarm.id)) {
      if (input.excludeMember && member.name === input.excludeMember) continue;
      await ctx.router.abortRuntimeTasksForMember(swarm.id, member.name);
      ctx.deps.releaseApprovals?.(member.conversationId);
      await ctx.deps.cancelFollowUpsForConversation?.(member.conversationId).catch(() => {});
      await ctx.deps.stopBackgroundJobsForConversation?.(member.conversationId, 'Swarm已结束').catch(() => {});
      // 无条件清成员 ACP 队列（abortAcpIfActive O(1)），兜住状态短暂不一致残留的排队 wake；不碰协调者 DM。
      await ctx.router.abortAcpRun(member.conversationId);
      if (member.state !== 'killed' && (workingNames.has(member.name) || member.state === 'working')) {
        try {
          const conv = await ctx.deps.harness().conversation(conversationIdOf(member.conversationId), bgCtx);
          await conv?.abort(bgCtx);
        } catch {
          // best effort
        }
        updateSwarmMemberStateRow(ctx.deps.db.db, swarm.id, member.name, {
          state: 'stopped',
          activeWakeId: '',
          now: at,
        });
      }
    }

    ctx.monitor.clearSwarm(swarm.id);
    // CAS 只允许非终态进入终态：即使绕过进程内锁（多进程/旧数据）也不能覆盖已落地的终态或写第二条收口消息。
    const finalized = updateSwarmStatusRow(
      ctx.deps.db.db,
      swarm.id,
      {
        status: outcome,
        pauseReason: '',
        closedAt: at,
        now: at,
      },
      { fromStatuses: ['active', 'paused', 'closing'] },
    );
    if (!finalized) {
      const latest = getSwarmRow(ctx.deps.db.db, swarm.id);
      if (!latest) return { ok: false, message: `Swarm ${swarm.id} 不存在。` };
      return {
        ok: false,
        message: `Swarm此前已${latest.status === 'completed' ? '完成' : '取消'}，无法重复收口或取消。`,
        swarm: ctx.router.viewOf(swarm.id),
      };
    }
    // 状态置为终态后 updateOverview 会拒绝后续写入；此时重读最新行，避免旧快照覆盖并发概览更新。
    const latestSwarm = getSwarmRow(ctx.deps.db.db, swarm.id);
    const summaryText = (input.summary ?? '').trim();
    const summaryChars = Array.from(summaryText);
    const clippedCloseSummary =
      summaryChars.length > 1000 ? `${summaryChars.slice(0, 1000).join('')}…` : summaryText;
    const normalizedOverview = normalizeSwarmOverviewForStatus(outcome, latestSwarm?.overview);
    if ((normalizedOverview && normalizedOverview.groups.length > 0) || clippedCloseSummary) {
      updateSwarmOverviewRow(
        ctx.deps.db.db,
        swarm.id,
        {
          ...(normalizedOverview ?? { groups: [], updatedAt: at }),
          ...(clippedCloseSummary ? { closeSummary: clippedCloseSummary } : {}),
          updatedAt: at,
        },
        at,
      );
    }
    const { message } = appendSwarmMessageTx(ctx.deps.db.db, {
      swarmId: swarm.id,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: `Swarm已${outcome === 'completed' ? '收口完成' : '取消'}${summaryText ? `：${summaryText}` : '。'}`,
      now: at,
    });
    ctx.router.publishEvent(swarm.id, 'message', { message });
    ctx.router.publishEvent(swarm.id, 'updated');
    return { ok: true, message: `Swarm已${outcome === 'completed' ? '完成并收口' : '取消'}。`, swarm: ctx.router.viewOf(swarm.id) };
  });
  if (locked === undefined) {
    return {
      ok: false,
      message: 'Swarm正在收口或成员变更中，无法重复收口或取消。',
      swarm: ctx.router.viewOf(input.swarmId),
    };
  }
  return locked;
}

export async function handleSwarmDecisionAnswerControl(
  ctx: SwarmControlContext,
  swarmId: string,
  answer: WorkDecisionAnswer,
): Promise<{ ok: boolean; error?: string }> {
  if (answer.optionId === 'resume_reset') {
    const res = await resumeSwarmControl(ctx, swarmId, { resetBudget: true });
    return res.ok ? { ok: true } : { ok: false, error: res.message };
  }
  if (answer.optionId === 'close_swarm') {
    const res = await closeSwarmControl(ctx, { swarmId, outcome: 'completed', summary: '用户通过决定卡结束Swarm' });
    return res.ok ? { ok: true } : { ok: false, error: res.message };
  }
  if (answer.text?.trim()) {
    const res = await postHumanSwarmMessage(ctx, { swarmId, body: answer.text.trim(), autoResume: true });
    return res.ok ? { ok: true } : { ok: false, error: res.message };
  }
  // stay_paused: 保持暂停，不额外操作。
  return { ok: true };
}

export async function killMemberControl(
  ctx: SwarmControlContext,
  input: {
    swarmId: string;
    name: string;
    reason?: string;
    actorName?: string;
  },
): Promise<{ ok: boolean; message: string; member?: SwarmMemberView; killedDescendants?: string[] }> {
  return await withSwarmMutationLock(ctx.deps.db.db, input.swarmId, async () => {
  const swarm = getSwarmRow(ctx.deps.db.db, input.swarmId);
  if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
  if (swarm.status === 'completed' || swarm.status === 'cancelled') {
    return { ok: false, message: 'Swarm已结束，无法再终止成员。' };
  }
  const allMembers = listSwarmMemberRows(ctx.deps.db.db, swarm.id);
  const member = allMembers.find((m) => m.name === input.name);
  if (!member) return { ok: false, message: `成员「${input.name}」不存在。` };
  const actorName = (input.actorName ?? '').trim().toLowerCase();
  if (actorName && actorName !== 'coordinator') {
    const ownDescendants = new Set(collectDescendantNames(allMembers, actorName));
    if (!ownDescendants.has(member.name)) {
      return {
        ok: false,
        message: `无权终止成员「${member.name}」：成员只能终止自己拉起的下级成员。`,
      };
    }
  }
  if (member.state === 'killed') {
    return { ok: true, message: `成员「${member.name}」此前已被终止。`, member, killedDescendants: [] };
  }

  const at = ctx.now();
  const trimmedReason = (input.reason ?? '').trim();
  const descendantNames = collectDescendantNames(allMembers, member.name);
  const aliveDescendants = descendantNames
    .map((name) => allMembers.find((m) => m.name === name))
    .filter((m): m is SwarmMemberView => Boolean(m && m.state !== 'killed'));
  // 自底向上中止与标记 killed，避免父级先死而下级继续消耗预算；持 per-swarm 变更锁阻断并发 add，
  // 并先清空整棵子树的排队 wake，防止中止间隙被新唤醒。
  const stopOrder = [...aliveDescendants.reverse(), member];
  for (const target of stopOrder) {
    cancelQueuedSwarmWakesForMember(ctx.deps.db.db, swarm.id, target.name, at);
  }
  const cascadedNames: string[] = [];
  let targetUpdated: SwarmMemberView = member;

  for (const target of stopOrder) {
    const isRoot = target.name === member.name;
    const targetReason = isRoot
      ? trimmedReason
      : `父成员 ${member.name} 已终止（级联终止）`;
    await ctx.router.abortRuntimeTasksForMember(swarm.id, target.name);
    ctx.deps.releaseApprovals?.(target.conversationId);
    await ctx.deps.cancelFollowUpsForConversation?.(target.conversationId).catch(() => {});
    await ctx.deps.stopBackgroundJobsForConversation?.(target.conversationId, targetReason || '成员已终止').catch(() => {});
    await ctx.router.abortAcpRun(target.conversationId);
    try {
      const conv = await ctx.deps.harness().conversation(conversationIdOf(target.conversationId), bgCtx);
      await conv?.abort(bgCtx);
    } catch (error) {
      log.warn(`aborting killed swarm member ${target.name} conversation failed`, error);
    }
    const updated = updateSwarmMemberStateRow(ctx.deps.db.db, swarm.id, target.name, {
      state: 'killed',
      activeWakeId: '',
      error: targetReason,
      killedAt: at,
      now: at,
    })!;
    ctx.router.publishEvent(swarm.id, 'member', { member: updated });
    if (isRoot) targetUpdated = updated;
    else cascadedNames.push(target.name);
  }

  const cascadeNote = cascadedNames.length > 0 ? `（同时级联终止下级：${cascadedNames.join('、')}）` : '';
  const { message } = appendSwarmMessageTx(ctx.deps.db.db, {
    swarmId: swarm.id,
    author: 'system',
    kind: 'system',
    mentions: [],
    body: `成员 ${member.name} 已被终止${cascadeNote}${trimmedReason ? `（原因：${trimmedReason}）` : ''}。`,
    now: at,
  });
  ctx.router.publishEvent(swarm.id, 'message', { message });
  await ctx.router.onWakeSettled(swarm.id, member.name);
  return {
    ok: true,
    message: `已终止成员「${member.name}」${cascadeNote}。`,
    member: targetUpdated,
    killedDescendants: cascadedNames,
  };
  });
}
/** Re-read swarm state, parent liveness, hierarchy/room budgets and fork source before/after every addMembers await. */
export function inspectMemberInsertState(input: {
  db: DatabaseSync;
  swarmId: string;
  memberName: string;
  parentName: string;
  forkTarget: string;
  createdMembers: readonly SwarmMemberView[];
}): { ok: true; childDepth: number; boardSeq: number } | { ok: false; message: string } {
  const { db, swarmId, memberName, parentName, forkTarget, createdMembers } = input;
  const current = getSwarmRow(db, swarmId);
  const createdNote = createdMembers.length > 0 ? `（此前已创建：${createdMembers.map((m) => m.name).join('、')}）` : '';
  if (!current || current.status !== 'active') {
    const statusLabel = current?.status ?? 'missing';
    return {
      ok: false,
      message: `Swarm当前状态为 ${statusLabel}，已取消写入成员「${memberName}」${createdNote}`,
    };
  }
  const rows = listSwarmMemberRows(db, swarmId);
  const alive = rows.filter((m) => m.state !== 'killed');
  let insertDepth = 1;
  if (parentName) {
    const parent = rows.find((m) => m.name === parentName);
    if (!parent || parent.state === 'killed') {
      return {
        ok: false,
        message: `父成员「${parentName}」不存在或已被终止，已取消写入下级成员「${memberName}」。`,
      };
    }
    const maxDepth = current.maxDepth ?? DEFAULT_MAX_DEPTH;
    const maxChildren = current.maxChildrenPerMember ?? DEFAULT_MAX_CHILDREN_PER_MEMBER;
    const parentDepth = Math.max(1, parent.depth ?? 1);
    insertDepth = parentDepth + 1;
    if (insertDepth > maxDepth) {
      return {
        ok: false,
        message: `已达 Swarm 最大分裂层级 ${maxDepth}（当前成员「${parent.name}」位于第 ${parentDepth} 层，已取消写入「${memberName}」）。`,
      };
    }
    const directChildren = alive.filter(
      (m) => (m.parentName ?? '').trim().toLowerCase() === parent.name,
    ).length;
    if (directChildren >= maxChildren) {
      return {
        ok: false,
        message: `超出单成员下级上限 ${maxChildren}（当前「${parent.name}」已有 ${directChildren} 个存活下级，已取消写入「${memberName}」）。`,
      };
    }
    if (forkTarget) {
      const src = rows.find((m) => m.name === forkTarget);
      if (!src) return { ok: false, message: `fork 来源「${forkTarget}」不存在。` };
      if (src.state === 'killed') {
        return { ok: false, message: `fork 来源「${forkTarget}」已被终止，不能继承其会话上下文。` };
      }
      const allowedForkSources = new Set([parentName, ...collectDescendantNames(rows, parentName)]);
      if (!allowedForkSources.has(forkTarget)) {
        return {
          ok: false,
          message: `无权 fork 成员「${forkTarget}」：成员仅允许 fork 自己或自己子树内的存活成员。`,
        };
      }
    }
  }
  if (alive.length >= current.maxMembers) {
    return {
      ok: false,
      message: `超出成员上限 ${current.maxMembers}（当前存活 ${alive.length}，已取消写入「${memberName}」）。`,
    };
  }
  if (rows.some((m) => m.name === memberName)) {
    return { ok: false, message: `成员「${memberName}」已存在，已取消重复写入。` };
  }
  return { ok: true, childDepth: insertDepth, boardSeq: current.boardSeq };
}
