import type { DatabaseSync } from 'node:sqlite';
import type { SwarmDetailView, SwarmMemberActivity, SwarmMemberView, SwarmMessageView, SwarmView } from '../../contracts/swarm.js';
import type { SwarmMemberHeartbeat } from './activity.js';
import { attachMemberReviews, loadTotalRejectCount } from './review-state.js';
import { pinnedAcpModelName } from '../../contracts/acp-model-identity.js';
import {
  getSwarmCoordinatorWakeSummary,
  getSwarmMemberByConversationRow,
  getSwarmRow,
  listSwarmMemberRows,
  toSwarmView,
  type SwarmCoordinatorWakeSummary,
  type SwarmRow,
} from '../../db/swarms.js';
import { THINKING_LEVELS, type BotConfig, type ModelRef, type ThinkingLevel } from '../../domain/types.js';
import { effectiveThinkingLevel } from '../thread-instructions.js';
import { countOpenSwarmDecisions } from './decision-counts.js';
import { attachMemberSummaries } from './member-summary.js';
import { swarmViewEvent, type SwarmServiceDeps } from './types.js';

export interface SwarmCoordinatorModelFields {
  coordinatorAcpAgentId?: string;
  coordinatorModelProvider?: string;
  coordinatorModelId?: string;
  coordinatorModelName?: string;
  coordinatorThinkingLevel?: string;
}

/**
 * 解析协调者当前实际使用的模型与思考等级（只读派生，不新增数据库列）：
 * - ACP Bot（`bot.acpAgentId` 非空）：无论是独立工作会话（`swarm_coordinator`）、尚未创建，还是回退主对话（`dm`），
 *   `resolveTurnAcpModelAndThinking` 都不走线程覆写，直接读取主 Bot 的 `acpModel` / `acpThinkingLevel`。
 *   用户未指定时留空（前端显示「默认」，不编造模型名或 `'default'`）。
 * - 原生 Bot：独立工作会话与未创建/回退都跟随 `bot.model ?? models.defaultModelRef()`；
 *   思考等级仅在已知模型目录支持集合或 Bot 显式配置时返回，避免编造默认值。
 */
export function resolveCoordinatorModelFields(
  bot: BotConfig | undefined,
  models?: SwarmServiceDeps['models'],
): SwarmCoordinatorModelFields {
  if (!bot) return {};
  const acpAgentId = bot.acpAgentId?.trim() ?? '';
  if (acpAgentId) {
    const rawModel = bot.acpModel?.trim() ?? '';
    const acpModel = rawModel && rawModel !== 'default' ? rawModel : '';
    const acpModelName = acpModel ? pinnedAcpModelName(bot) : undefined;
    const acpThinkingLevel = bot.acpThinkingLevel?.trim() ?? '';
    return {
      coordinatorAcpAgentId: acpAgentId,
      ...(acpModel ? { coordinatorModelProvider: `acp:${acpAgentId}`, coordinatorModelId: acpModel } : {}),
      ...(acpModelName ? { coordinatorModelName: acpModelName } : {}),
      ...(acpThinkingLevel ? { coordinatorThinkingLevel: acpThinkingLevel } : {}),
    };
  }

  const effectiveModel = bot.model ?? models?.defaultModelRef();
  const modelProvider = effectiveModel?.provider?.trim() ?? '';
  const modelId = effectiveModel?.modelId?.trim() ?? '';
  const hasModel = Boolean(modelId);
  let thinkingLevel: ThinkingLevel | undefined;
  if (hasModel) {
    if (models) {
      const levels = models.supportedThinkingLevels(effectiveModel);
      if (levels.length > 0) {
        thinkingLevel = effectiveThinkingLevel(
          bot,
          effectiveModel,
          (ref) => models.supportedThinkingLevels(ref),
          (ref, level) => models.clampThinkingLevel(ref, level),
        );
      } else if (bot.thinkingLevel && THINKING_LEVELS.includes(bot.thinkingLevel)) {
        thinkingLevel = bot.thinkingLevel;
      }
    } else if (bot.thinkingLevel && THINKING_LEVELS.includes(bot.thinkingLevel)) {
      thinkingLevel = bot.thinkingLevel;
    }
  } else if (bot.thinkingLevel && THINKING_LEVELS.includes(bot.thinkingLevel)) {
    thinkingLevel = bot.thinkingLevel;
  }

  return {
    ...(hasModel && modelProvider ? { coordinatorModelProvider: modelProvider } : {}),
    ...(hasModel ? { coordinatorModelId: modelId } : {}),
    ...(thinkingLevel ? { coordinatorThinkingLevel: thinkingLevel } : {}),
  };
}

export function buildSwarmView(
  deps: Pick<SwarmServiceDeps, 'store' | 'models'>,
  row: SwarmRow,
  members: readonly SwarmMemberView[],
  coordinator?: SwarmCoordinatorWakeSummary,
  extra?: {
    totalRejectCount?: number;
    openDecisionCount?: number;
    getHeartbeat?: (conversationId: string) => SwarmMemberHeartbeat | undefined;
  },
): SwarmView {
  const base = toSwarmView(row, members, coordinator);
  const coordModel = resolveCoordinatorModelFields(deps.store.getBot(row.botId), deps.models);
  const coordActive = row.status === 'active' && coordinator?.status === 'working';
  const coordHb =
    coordActive && row.coordinatorWorkConversationId
      ? extra?.getHeartbeat?.(row.coordinatorWorkConversationId)
      : undefined;
  return {
    ...base,
    ...coordModel,
    ...(extra?.totalRejectCount && extra.totalRejectCount > 0 ? { totalRejectCount: extra.totalRejectCount } : {}),
    ...(extra?.openDecisionCount && extra.openDecisionCount > 0 ? { openDecisionCount: extra.openDecisionCount } : {}),
    ...(coordHb
      ? { coordinatorLastActivityAt: coordHb.lastActivityAt, coordinatorHasActiveTool: coordHb.hasActiveTool }
      : {}),
  };
}

export function decorateSwarmMemberActivity(
  member: SwarmMemberView,
  swarmStatus: SwarmView['status'],
  getMemberActivity?: (conversationId: string) => SwarmMemberActivity | undefined,
  getMemberHeartbeat?: (conversationId: string) => SwarmMemberHeartbeat | undefined,
): SwarmMemberView {
  if (swarmStatus === 'active' && member.state === 'working') {
    const activity = getMemberActivity?.(member.conversationId);
    const heartbeat = getMemberHeartbeat?.(member.conversationId);
    if (!activity && !heartbeat && !('activity' in member) && !('lastActivityAt' in member) && !('hasActiveTool' in member)) {
      return member;
    }
    const { activity: _oldAct, lastActivityAt: _oldLast, hasActiveTool: _oldTool, ...base } = member;
    return {
      ...base,
      ...(activity ? { activity } : {}),
      ...(heartbeat ? { lastActivityAt: heartbeat.lastActivityAt, hasActiveTool: heartbeat.hasActiveTool } : {}),
    };
  }
  if (
    (!('activity' in member) || member.activity === undefined) &&
    (!('lastActivityAt' in member) || member.lastActivityAt === undefined) &&
    (!('hasActiveTool' in member) || member.hasActiveTool === undefined)
  ) {
    return member;
  }
  const { activity: _omit, lastActivityAt: _omitLast, hasActiveTool: _omitTool, ...rest } = member;
  return rest;
}

export function buildSwarmDetailView(
  deps: Pick<SwarmServiceDeps, 'db' | 'store' | 'models'>,
  row: SwarmRow,
  getMemberActivity?: (conversationId: string) => SwarmMemberActivity | undefined,
  getMemberHeartbeat?: (conversationId: string) => SwarmMemberHeartbeat | undefined,
  serverNow?: number,
): SwarmDetailView {
  const rawMembers = listSwarmMemberRows(deps.db.db, row.id);
  const withSummaries = attachMemberSummaries(deps.db.db, row.id, rawMembers);
  const { members: withReviews, totalRejectCount } = attachMemberReviews(deps.db.db, row.id, withSummaries);
  const members =
    getMemberActivity || getMemberHeartbeat
      ? withReviews.map((member) =>
          decorateSwarmMemberActivity(member, row.status, getMemberActivity, getMemberHeartbeat),
        )
      : withReviews;
  const coordinator = getSwarmCoordinatorWakeSummary(deps.db.db, row.id);
  return {
    ...buildSwarmView(deps, row, members, coordinator, {
      totalRejectCount: totalRejectCount || loadTotalRejectCount(deps.db.db, row.id),
      openDecisionCount: countOpenSwarmDecisions(deps.db, row.id, row.status),
      getHeartbeat: getMemberHeartbeat,
    }),
    members,
    ...(serverNow !== undefined ? { serverNow } : {}),
  };
}

export interface RouterSwarmViewDeps {
  db: SwarmServiceDeps['db'];
  events: SwarmServiceDeps['events'];
  now: () => number;
  coordinatorModel?: (botId: string) => SwarmCoordinatorModelFields;
  memberActivity?: (conversationId: string) => SwarmMemberActivity | undefined;
  memberHeartbeat?: (conversationId: string) => SwarmMemberHeartbeat | undefined;
}

/** Build SwarmView for live router events/returns, reusing precomputed reject counts when available. */
export function buildRouterSwarmView(
  deps: Pick<RouterSwarmViewDeps, 'db' | 'coordinatorModel' | 'memberHeartbeat'>,
  swarmId: string,
  precomputedTotalRejectCount?: number,
): SwarmView | undefined {
  const row = getSwarmRow(deps.db.db, swarmId);
  if (!row) return undefined;
  const members = listSwarmMemberRows(deps.db.db, swarmId);
  const coordinator = getSwarmCoordinatorWakeSummary(deps.db.db, swarmId);
  const totalRejectCount = precomputedTotalRejectCount ?? loadTotalRejectCount(deps.db.db, swarmId);
  const openDecisionCount = countOpenSwarmDecisions(deps.db, swarmId, row.status);
  const coordHb =
    row.status === 'active' && coordinator.status === 'working' && row.coordinatorWorkConversationId
      ? deps.memberHeartbeat?.(row.coordinatorWorkConversationId)
      : undefined;
  return {
    ...toSwarmView(row, members, coordinator),
    ...deps.coordinatorModel?.(row.botId),
    ...(totalRejectCount > 0 ? { totalRejectCount } : {}),
    ...(openDecisionCount > 0 ? { openDecisionCount } : {}),
    ...(coordHb ? { coordinatorLastActivityAt: coordHb.lastActivityAt, coordinatorHasActiveTool: coordHb.hasActiveTool } : {}),
  };
}

/** Publish a Swarm event, enriching derived summary/review fields unless already enriched upstream. */
export function publishRouterSwarmEvent(
  deps: RouterSwarmViewDeps,
  swarmId: string,
  kind: 'updated' | 'member' | 'message',
  extra?: { member?: SwarmMemberView; message?: SwarmMessageView; derivedMember?: boolean },
): void {
  const enriched =
    extra?.member && !extra.derivedMember
      ? enrichSwarmMemberDerived(deps.db.db, swarmId, extra.member)
      : undefined;
  const view = buildRouterSwarmView(deps, swarmId, enriched?.totalRejectCount);
  if (!view) return;
  const serverNow = deps.now();
  const wireExtra = extra?.message ? { message: extra.message } : {};
  const decoratedExtra = extra?.member
    ? {
        ...wireExtra,
        serverNow,
        member: decorateSwarmMemberActivity(
          enriched?.member ?? extra.member,
          view.status,
          deps.memberActivity,
          deps.memberHeartbeat,
        ),
      }
    : { ...wireExtra, serverNow };
  deps.events.publish(swarmViewEvent(kind, view, decoratedExtra));
}

export type { ModelRef };

/** Recompute derived summary and review fields for a single member from DB, stripping any stale values first. */
export function enrichSwarmMemberDerived(
  db: DatabaseSync,
  swarmId: string,
  member: SwarmMemberView,
): { member: SwarmMemberView; totalRejectCount: number } {
  const { summary: _oldSummary, review: _oldReview, ...base } = member;
  const withSummary = attachMemberSummaries(db, swarmId, [base])[0] ?? base;
  const allMembers = listSwarmMemberRows(db, swarmId);
  const { members: withReviews, totalRejectCount } = attachMemberReviews(db, swarmId, allMembers);
  const review = withReviews.find((m) => m.name === member.name)?.review;
  return {
    member: review ? { ...withSummary, review } : withSummary,
    totalRejectCount,
  };
}

export function publishSwarmMemberActivity(
  deps: Pick<SwarmServiceDeps, 'db'>,
  router: { publishEvent(swarmId: string, kind: 'member', extra: { member: SwarmMemberView }): void },
  conversationId: string,
  activity: SwarmMemberActivity | undefined,
): boolean {
  const member = getSwarmMemberByConversationRow(deps.db.db, conversationId);
  if (!member || member.state !== 'working') return false;
  const swarm = getSwarmRow(deps.db.db, member.swarmId);
  if (!swarm || swarm.status !== 'active') return false;
  router.publishEvent(swarm.id, 'member', { member: activity ? { ...member, activity } : member });
  return true;
}

export function publishSwarmMemberHeartbeat(
  deps: Pick<SwarmServiceDeps, 'db'>,
  router: { publishEvent(swarmId: string, kind: 'member' | 'updated', extra?: { member?: SwarmMemberView }): void },
  conversationId: string,
  heartbeat: SwarmMemberHeartbeat,
  getSwarmByWorkConversation: (cid: string) => SwarmRow | undefined,
): void {
  const member = getSwarmMemberByConversationRow(deps.db.db, conversationId);
  if (member) {
    if (member.state !== 'working') return;
    const swarm = getSwarmRow(deps.db.db, member.swarmId);
    if (!swarm || swarm.status !== 'active') return;
    router.publishEvent(swarm.id, 'member', {
      member: {
        ...member,
        lastActivityAt: heartbeat.lastActivityAt,
        hasActiveTool: heartbeat.hasActiveTool,
      },
    });
    return;
  }
  const swarm = getSwarmByWorkConversation(conversationId);
  if (swarm && swarm.status === 'active') {
    router.publishEvent(swarm.id, 'updated');
  }
}
