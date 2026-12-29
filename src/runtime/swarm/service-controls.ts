import type { SwarmListResponse, SwarmMemberView, SwarmOverviewGroupStatus, SwarmView } from '../../contracts/swarm.js';
import {
  appendSwarmMessageTx,
  cancelQueuedSwarmWakesForMember,
  extendSwarmDeadline,
  getSwarmCoordinatorWakeSummary,
  getSwarmRow,
  hasQueuedWakeForMember,
  hasRunningWakeForMember,
  listSwarmMemberRows,
  listSwarmRows,
  listSwarmRowsPaged,
  resetSwarmAutoWakeCount,
  resetSwarmBotMessageCount,
  updateSwarmMemberStateRow,
  updateSwarmOverviewRow,
  updateSwarmStatusRow,
  type SwarmListFilter,
} from '../../db/swarms.js';
import type { WorkDecisionAnswer } from '../../domain/types.js';
import { createLogger } from '../../log.js';
import { buildSwarmView } from './coordinator-model.js';
import { countOpenSwarmDecisions } from './decision-counts.js';
import { loadTotalRejectCountsBySwarm } from './review-state.js';
import { VERDICT_MEMBER_ONLY_ERROR } from './verdict.js';
import { resolveSwarmBudgets } from './member-spawn.js';
import { collectDescendantNames } from './member-tree.js';
import { extractAndValidateMentions, HAS_INLINE_MENTION_RE } from './mentions.js';
import {
  runDeferredSwarmRuntime,
  withDeferredSwarmRuntime,
  withSwarmMutationLock,
  type SwarmControlContext,
} from './mutation-lock.js';
import type { SwarmRuntimeAbortPlan } from './router.js';
import { pauseReasonText, resetCoordinatorFailureNotice } from './router-notices.js';
import { closeSwarmControl, stopSwarmsForBotControl } from './service-close.js';
import {
  MAX_BOARD_BODY_CHARS,
  SWARM_MAX_DEADLINE_MIN,
  type SwarmOverviewInput,
  type SwarmPostResult,
} from './types.js';

const OVERVIEW_GROUP_STATUSES = new Set<SwarmOverviewGroupStatus>(['pending', 'in_progress', 'done', 'blocked']);

export function updateOverviewControl(
  ctx: SwarmControlContext,
  input: SwarmOverviewInput,
): { ok: boolean; message: string; swarm?: SwarmView } {
  const swarm = getSwarmRow(ctx.deps.db.db, input.swarmId);
  if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
  if (swarm.status === 'closing') return { ok: false, message: 'Swarm正在收口中，无法更新概览。' };
  if (swarm.status === 'completed' || swarm.status === 'cancelled') return { ok: false, message: 'Swarm已结束，无法更新概览。' };
  if (Array.isArray(input.groups)) {
    for (const g of input.groups.slice(0, 12)) {
      if (!OVERVIEW_GROUP_STATUSES.has(g.status)) {
        return { ok: false, message: `无效的分组状态「${String(g.status)}」：可选 pending / in_progress / done / blocked。` };
      }
    }
  }
  const at = ctx.now();
  const nextSummary = input.summary !== undefined ? Array.from(input.summary.trim()).slice(0, 1000).join('') : swarm.overview?.summary;
  updateSwarmOverviewRow(ctx.deps.db.db, swarm.id, {
    ...(nextSummary ? { summary: nextSummary } : {}),
    groups: Array.isArray(input.groups)
      ? input.groups.slice(0, 12).map((g) => ({
          id: Array.from(String(g.id ?? '').trim() || 'group').slice(0, 64).join(''),
          title: Array.from(String(g.title ?? '').trim() || '未命名分组').slice(0, 120).join(''),
          status: g.status,
          ...(Array.isArray(g.members)
            ? { members: g.members.slice(0, 32).map((m) => Array.from(String(m).trim()).slice(0, 24).join('')).filter(Boolean) }
            : {}),
          ...(g.note?.trim() ? { note: Array.from(g.note.trim()).slice(0, 500).join('') } : {}),
        }))
      : (swarm.overview?.groups ?? []),
    updatedAt: at,
  }, at);
  ctx.router.publishEvent(swarm.id, 'updated');
  return { ok: true, message: '已更新Swarm概览。', swarm: ctx.router.viewOf(swarm.id) };
}

export {
  closeSwarmControl,
  stopSwarmsForBotControl,
  runDeferredSwarmRuntime,
  withDeferredSwarmRuntime,
  withSwarmMutationLock,
  type SwarmControlContext,
};

const log = createLogger('swarm');

/** 恢复成功后关闭 `swarm:<id>` 上仍 open 的决定卡（避免旧卡再次点击重置预算/空唤醒）。 */
function closeOpenSwarmDecisionCards(ctx: SwarmControlContext, swarmId: string): number {
  try {
    const closed = ctx.deps.db.closeOpenWorkDecisions(`swarm:${swarmId}`);
    for (const row of closed) {
      ctx.deps.events.publish({
        type: 'decision_resolved',
        data: {
          conversationId: row.parentConversationId,
          workId: row.workId,
          progressId: row.progressId,
          closedReason: 'superseded',
        },
      });
    }
    return closed.length;
  } catch (error) {
    log.warn(`closing open decision cards for ${swarmId} failed`, error);
    return 0;
  }
}

/** 恢复成功后统一起效：重置协调者失败通知去重并关闭遗留决定卡。 */
function finalizeSwarmResume(ctx: SwarmControlContext, swarmId: string): number {
  resetCoordinatorFailureNotice(swarmId);
  return closeOpenSwarmDecisionCards(ctx, swarmId);
}

export async function postHumanSwarmMessage(
  ctx: SwarmControlContext,
  input: {
    swarmId: string;
    body: string;
    verdict?: unknown;
    reviewed?: unknown;
    mentions?: string[];
    urgent?: boolean;
    autoResume?: boolean;
  },
): Promise<SwarmPostResult> {
  if (input.verdict !== undefined || input.reviewed !== undefined) {
    return { ok: false, message: VERDICT_MEMBER_ONLY_ERROR };
  }
  const swarm = getSwarmRow(ctx.deps.db.db, input.swarmId);
  if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
  if (swarm.status === 'closing') {
    return { ok: false, message: 'Swarm正在收口中，无法继续插话。' };
  }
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

  const deferredRuntime: Array<() => Promise<void>> = [];
  try {
    return await withSwarmMutationLock(ctx.deps.db.db, swarm.id, async () => {
      const freshSwarm = getSwarmRow(ctx.deps.db.db, input.swarmId);
      if (!freshSwarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
      if (freshSwarm.status === 'closing') {
        return { ok: false, message: 'Swarm正在收口中，无法继续插话。' };
      }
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
        finalizeSwarmResume(ctx, freshSwarm.id);
      }
      const result = await ctx.router.postMessage(
        {
          swarmId: freshSwarm.id,
          author: 'user',
          kind: 'user_note',
          body: trimmedBody,
          mentions,
          urgent: input.urgent,
          skipAutoWakeBudget: true,
        },
        { deferredRuntime },
      );
      ctx.router.publishEvent(freshSwarm.id, 'updated');
      return result;
    });
  } finally {
    await runDeferredSwarmRuntime(deferredRuntime);
  }
}

export async function pauseSwarmControl(
  ctx: SwarmControlContext,
  swarmId: string,
  reason = 'user_paused',
  options?: { excludeMember?: string },
): Promise<{ ok: boolean; message: string; swarm?: SwarmView; changed?: boolean }> {
  let runtimePlan: SwarmRuntimeAbortPlan | undefined;
  const result = await withSwarmMutationLock(ctx.deps.db.db, swarmId, async () => {
    const swarm = getSwarmRow(ctx.deps.db.db, swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${swarmId} 不存在。` };
    if (swarm.status === 'completed' || swarm.status === 'cancelled') {
      return { ok: false, message: 'Swarm已结束，无法暂停。' };
    }
    if (swarm.status === 'closing') {
      return { ok: false, message: 'Swarm正在收口中，无法暂停。' };
    }
    if (swarm.status === 'paused') {
      // 幂等：已是 paused 不再写系统消息/重置预算/发中止计划。
      return { ok: true, message: 'Swarm已处于暂停状态。', swarm: ctx.router.viewOf(swarmId), changed: false };
    }
    const at = ctx.now();
    ctx.monitor.clearSwarm(swarmId);
    updateSwarmStatusRow(ctx.deps.db.db, swarmId, { status: 'paused', pauseReason: reason, now: at });
    runtimePlan = await ctx.router.prepareAbortActiveWork(swarmId, at, {
      ...options,
      backgroundJobStopReason: 'Swarm已暂停',
    });
    const { message } = appendSwarmMessageTx(ctx.deps.db.db, {
      swarmId,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: pauseReasonText(reason),
      now: at,
    });
    ctx.router.publishEvent(swarmId, 'message', { message });
    return { ok: true, message: '已暂停Swarm。', swarm: ctx.router.viewOf(swarmId), changed: true };
  });
  if (runtimePlan) await ctx.router.executeRuntimeAbortPlan(runtimePlan);
  return result;
}

export async function resumeSwarmControl(
  ctx: SwarmControlContext,
  swarmId: string,
  options: { resetBudget?: boolean; extendDeadlineMs?: number } = {},
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
  const result = await withSwarmMutationLock(ctx.deps.db.db, swarmId, async () => {
    const swarm = getSwarmRow(ctx.deps.db.db, swarmId);
    if (!swarm) return { ok: false as const, message: `Swarm ${swarmId} 不存在。` };
    if (swarm.status === 'completed' || swarm.status === 'cancelled') {
      return { ok: false as const, message: 'Swarm已结束，无法恢复。' };
    }
    if (swarm.status === 'closing') {
      return { ok: false as const, message: 'Swarm正在收口中，无法恢复。' };
    }
    if (swarm.status === 'active') {
      // 幂等：已是 active 不再写系统消息、不重置预算/计数、不扩展截止时间；顺带关闭残留 open 决定卡。
      if (finalizeSwarmResume(ctx, swarmId) > 0) ctx.router.publishEvent(swarmId, 'updated');
      return { ok: true as const, message: 'Swarm正在运行中。' };
    }
    const at = ctx.now();
    const hitBoardLimit = swarm.pauseReason === 'board_limit' || swarm.botMessageCount >= swarm.maxBoardMessages;
    const hitWakeLimit = swarm.pauseReason === 'auto_wake_limit' || swarm.autoWakeCount >= swarm.maxAutoWakes;
    if (!options.resetBudget) {
      if (hitBoardLimit) {
        return { ok: false as const, message: '消息板 Bot 发言次数已达上限，请传 resetBudget: true 重置预算后恢复。' };
      }
      if (hitWakeLimit) {
        return { ok: false as const, message: '连续自动唤醒次数已达上限，请传 resetBudget: true 重置预算后恢复。' };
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
    const closedCount = finalizeSwarmResume(ctx, swarmId);
    ctx.router.publishEvent(swarmId, 'message', { message });
    // 暂停时会清掉 queued wake；若恢复后既无排队也无在跑唤醒，补排协调者唤醒避免静默卡死。
    ctx.router.enqueueCoordinatorWakeIfIdle(swarmId, message.seq, at);
    if (closedCount > 0) ctx.router.publishEvent(swarmId, 'updated');
    return {
      ok: true as const,
      message: resetParts.length > 0 ? `已恢复Swarm（${resetParts.join('、')}）。` : '已恢复Swarm。',
    };
  });
  if (!result.ok) return result;
  // pump 可能触发 deadline 分支 pauseWithDecisionCard → abortActiveWork，必须在释放变更锁之后执行。
  await ctx.router.pump(swarmId);
  return { ...result, swarm: ctx.router.viewOf(swarmId) };
}

export async function retryCoordinatorWakeControl(
  ctx: SwarmControlContext,
  swarmId: string,
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
  const deferredRuntime: Array<() => Promise<void>> = [];
  const result = await withDeferredSwarmRuntime(deferredRuntime, async () =>
    await withSwarmMutationLock(ctx.deps.db.db, swarmId, async () => {
      const swarm = getSwarmRow(ctx.deps.db.db, swarmId);
      if (!swarm) return { ok: false, message: `Swarm ${swarmId} 不存在。` };
      if (swarm.status !== 'active') {
        return { ok: false, message: '仅运行中的 Swarm 可重试唤醒协调者。', swarm: ctx.router.viewOf(swarmId) };
      }
      const at = ctx.now();
      if (swarm.deadlineAt !== undefined && at >= swarm.deadlineAt) {
        return {
          ok: false,
          message: 'Swarm 已到达截止时间，请先续期或恢复后再重试唤醒协调者。',
          swarm: ctx.router.viewOf(swarmId),
        };
      }
      if (hasRunningWakeForMember(ctx.deps.db.db, swarmId, 'coordinator')) {
        return { ok: true, message: '协调者正在运行中。', swarm: ctx.router.viewOf(swarmId) };
      }
      if (hasQueuedWakeForMember(ctx.deps.db.db, swarmId, 'coordinator')) {
        deferredRuntime.push(async () => {
          void ctx.router.pump(swarmId).catch((err) => {
            log.warn(`swarm pump failed for ${swarmId}`, err);
          });
        });
        return { ok: true, message: '协调者唤醒已在排队中。', swarm: ctx.router.viewOf(swarmId) };
      }
      ctx.monitor.clearSwarm(swarmId);
      resetCoordinatorFailureNotice(swarmId);
      const posted = await ctx.router.postMessage(
        {
          swarmId,
          author: 'system',
          kind: 'system',
          mentions: ['coordinator'],
          body: '用户触发重试唤醒协调者。',
          skipAutoWakeBudget: true,
        },
        { deferredRuntime },
      );
      ctx.router.publishEvent(swarmId, 'updated');
      if (!posted.ok || posted.paused) {
        return { ok: false, message: posted.message, swarm: ctx.router.viewOf(swarmId) };
      }
      return { ok: true, message: '已重新唤醒协调者。' };
    }),
  );
  if (!result.ok) return result;
  return { ...result, swarm: ctx.router.viewOf(swarmId) };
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
    const swarm = getSwarmRow(ctx.deps.db.db, swarmId);
    const outcome =
      swarm?.pauseReason === 'auto_wake_limit' ||
      swarm?.pauseReason === 'board_limit' ||
      swarm?.pauseReason === 'deadline'
        ? 'cancelled'
        : 'completed';
    const res = await closeSwarmControl(ctx, { swarmId, outcome, summary: '用户通过决定卡结束Swarm' });
    return res.ok ? { ok: true } : { ok: false, error: res.message };
  }
  if (answer.text?.trim()) {
    const res = await postHumanSwarmMessage(ctx, { swarmId, body: answer.text.trim(), autoResume: true });
    return res.ok ? { ok: true } : { ok: false, error: res.message };
  }
  // stay_paused: 保持暂停，不额外操作。
  return { ok: true };
}

type KillMemberResult = {
  ok: boolean;
  message: string;
  member?: SwarmMemberView;
  killedDescendants?: string[];
};

export async function killMemberControl(
  ctx: SwarmControlContext,
  input: {
    swarmId: string;
    name: string;
    reason?: string;
    actorName?: string;
  },
): Promise<KillMemberResult> {
  let runtimePlan: SwarmRuntimeAbortPlan | undefined;
  let settleWakeAfterLock: (() => Promise<void>) | undefined;
  let result: KillMemberResult = { ok: false, message: 'Swarm成员终止未完成。' };
  try {
    result = await withSwarmMutationLock(ctx.deps.db.db, input.swarmId, async () => {
      const swarm = getSwarmRow(ctx.deps.db.db, input.swarmId);
      if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
      if (swarm.status === 'completed' || swarm.status === 'cancelled') {
        return { ok: false, message: 'Swarm已结束，无法再终止成员。' };
      }
      if (swarm.status === 'closing') {
        return { ok: false, message: 'Swarm正在收口中，无法再终止成员。' };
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
      // 自底向上标记 killed，避免父级先死而下级继续消耗预算；持 per-swarm 变更锁阻断并发 add，
      // 并先清空整棵子树的排队 wake，防止中止间隙被新唤醒。
      const stopOrder = [...aliveDescendants.reverse(), member];
      for (const target of stopOrder) {
        cancelQueuedSwarmWakesForMember(ctx.deps.db.db, swarm.id, target.name, at);
      }
      const plan: SwarmRuntimeAbortPlan = { runtimeTaskIds: [], members: [], backgroundJobStops: [] };
      runtimePlan = plan;
      const cascadedNames: string[] = [];
      let targetUpdated: SwarmMemberView = member;

      for (const target of stopOrder) {
        const isRoot = target.name === member.name;
        const targetReason = isRoot
          ? trimmedReason
          : `父成员 ${member.name} 已终止（级联终止）`;
        const targetTaskIds = ctx.router.collectRunningWakeAbortsForMember(swarm.id, target.name, at);
        ctx.deps.releaseApprovals?.(target.conversationId);
        await ctx.deps.cancelFollowUpsForConversation?.(target.conversationId).catch(() => {});
        plan.backgroundJobStops?.push({ conversationId: target.conversationId, reason: targetReason || '成员已终止' });
        plan.members.push({
          conversationId: target.conversationId,
          abortConversation: true,
          ...(targetTaskIds.length > 0 ? { runtimeTaskIds: targetTaskIds } : {}),
          memberName: target.name,
          logAbortError: true,
        });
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
      settleWakeAfterLock = async () => {
        await ctx.router.onWakeSettled(swarm.id, member.name);
      };
      return {
        ok: true,
        message: `已终止成员「${member.name}」${cascadeNote}。`,
        member: targetUpdated,
        killedDescendants: cascadedNames,
      };
    });
  } finally {
    if (runtimePlan) await ctx.router.executeRuntimeAbortPlan(runtimePlan);
  }
  if (settleWakeAfterLock) await settleWakeAfterLock();
  return result;
}

export function listSwarmsView(ctx: SwarmControlContext, filter: SwarmListFilter = {}): SwarmView[] {
  const rows = listSwarmRows(ctx.deps.db.db, filter);
  const rejectCounts = loadTotalRejectCountsBySwarm(ctx.deps.db.db, rows.map((r) => r.id));
  return rows.map((row) =>
    buildSwarmView(ctx.deps, row, listSwarmMemberRows(ctx.deps.db.db, row.id), getSwarmCoordinatorWakeSummary(ctx.deps.db.db, row.id), {
      totalRejectCount: rejectCounts.get(row.id) ?? 0,
      openDecisionCount: countOpenSwarmDecisions(ctx.deps.db, row.id, row.status),
    }),
  );
}

export function listSwarmsPagedView(ctx: SwarmControlContext, filter: SwarmListFilter = {}): SwarmListResponse {
  const page = listSwarmRowsPaged(ctx.deps.db.db, filter);
  const rejectCounts = loadTotalRejectCountsBySwarm(ctx.deps.db.db, page.rows.map((r) => r.id));
  const swarms = page.rows.map((row) =>
    buildSwarmView(ctx.deps, row, listSwarmMemberRows(ctx.deps.db.db, row.id), getSwarmCoordinatorWakeSummary(ctx.deps.db.db, row.id), {
      totalRejectCount: rejectCounts.get(row.id) ?? 0,
      openDecisionCount: countOpenSwarmDecisions(ctx.deps.db, row.id, row.status),
    }),
  );
  return { swarms, nextCursor: page.nextCursor, counts: page.counts };
}
