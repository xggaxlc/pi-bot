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
import { resolveSwarmBudgets } from './member-spawn.js';
import { extractAndValidateMentions, HAS_INLINE_MENTION_RE } from './mentions.js';
import type { SwarmStallMonitor } from './monitor.js';
import type { SwarmRouter } from './router.js';
import {
  MAX_BOARD_BODY_CHARS,
  SWARM_MAX_DEADLINE_MIN,
  type SwarmPostResult,
  type SwarmServiceDeps,
} from './types.js';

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
  const visited = new Set<string>([rootName]);
  const out: string[] = [];
  const queue = [rootName];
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

const activeCloseLocks = new WeakMap<object, Set<string>>();

function tryAcquireSwarmCloseLock(db: object, swarmId: string): boolean {
  let locked = activeCloseLocks.get(db);
  if (!locked) {
    locked = new Set();
    activeCloseLocks.set(db, locked);
  }
  if (locked.has(swarmId)) return false;
  locked.add(swarmId);
  return true;
}

function releaseSwarmCloseLock(db: object, swarmId: string): void {
  const locked = activeCloseLocks.get(db);
  if (!locked) return;
  locked.delete(swarmId);
  if (locked.size === 0) activeCloseLocks.delete(db);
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

  const at = ctx.now();
  ctx.monitor.clearSwarm(swarm.id);
  resetSwarmAutoWakeCount(ctx.deps.db.db, swarm.id, at);
  if (input.autoResume && swarm.status === 'paused') {
    if (swarm.pauseReason === 'board_limit' || swarm.botMessageCount >= swarm.maxBoardMessages) {
      resetSwarmBotMessageCount(ctx.deps.db.db, swarm.id, at);
    }
    if (swarm.deadlineAt !== undefined && at >= swarm.deadlineAt) {
      const fallbackDeadlineMs = resolveSwarmBudgets(swarm.botId, {}).deadlineMin * 60_000;
      extendSwarmDeadline(ctx.deps.db.db, swarm.id, at + fallbackDeadlineMs, at);
    }
    updateSwarmStatusRow(ctx.deps.db.db, swarm.id, { status: 'active', pauseReason: '', now: at });
  }
  const result = await ctx.router.postMessage({
    swarmId: swarm.id,
    author: 'user',
    kind: 'user_note',
    body: trimmedBody,
    mentions,
    urgent: input.urgent,
    skipAutoWakeBudget: true,
  });
  ctx.router.publishEvent(swarm.id, 'updated');
  return result;
}

export async function pauseSwarmControl(
  ctx: SwarmControlContext,
  swarmId: string,
  reason = 'user_paused',
  options?: { excludeMember?: string },
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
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
}

export async function resumeSwarmControl(
  ctx: SwarmControlContext,
  swarmId: string,
  options: { resetBudget?: boolean; extendDeadlineMs?: number } = {},
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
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
  const swarm = getSwarmRow(ctx.deps.db.db, input.swarmId);
  if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
  if (swarm.status === 'completed' || swarm.status === 'cancelled') {
    return {
      ok: false,
      message: `Swarm此前已${swarm.status === 'completed' ? '完成' : '取消'}，无法重复收口或取消。`,
      swarm: ctx.router.viewOf(swarm.id),
    };
  }
  if (!tryAcquireSwarmCloseLock(ctx.deps.db.db, swarm.id)) {
    return {
      ok: false,
      message: 'Swarm正在收口中，无法重复收口或取消。',
      swarm: ctx.router.viewOf(swarm.id),
    };
  }
  try {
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
  } finally {
    releaseSwarmCloseLock(ctx.deps.db.db, swarm.id);
  }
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
  const descendantNames = collectDescendantNames(allMembers, member.name);
  const aliveDescendants = descendantNames
    .map((name) => allMembers.find((m) => m.name === name))
    .filter((m): m is SwarmMemberView => Boolean(m && m.state !== 'killed'));
  // 自底向上中止与标记 killed，避免父级先死而下级继续消耗预算。
  const stopOrder = [...aliveDescendants.reverse(), member];
  const cascadedNames: string[] = [];
  let targetUpdated: SwarmMemberView = member;

  for (const target of stopOrder) {
    const isRoot = target.name === member.name;
    const targetReason = isRoot
      ? (input.reason ?? '').trim()
      : `父成员 ${member.name} 已终止（级联终止）`;
    cancelQueuedSwarmWakesForMember(ctx.deps.db.db, swarm.id, target.name, at);
    await ctx.router.abortRuntimeTasksForMember(swarm.id, target.name);
    ctx.deps.releaseApprovals?.(target.conversationId);
    await ctx.deps.cancelFollowUpsForConversation?.(target.conversationId).catch(() => {});
    await ctx.deps.stopBackgroundJobsForConversation?.(target.conversationId, targetReason || '成员已终止').catch(() => {});
    await ctx.router.abortAcpRun(target.conversationId);
    try {
      const conv = await ctx.deps.harness().conversation(conversationIdOf(target.conversationId), bgCtx);
      await conv?.abort(bgCtx);
    } catch {
      // best effort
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
    body: `成员 ${member.name} 已被终止${cascadeNote}${input.reason ? `（原因：${input.reason}）` : ''}。`,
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
}
