import type { SwarmDetailView, SwarmMemberActivity, SwarmMemberView, SwarmView } from '../../contracts/swarm.js';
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
import { attachMemberSummaries } from './member-summary.js';
import type { SwarmServiceDeps } from './types.js';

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
  extra?: { totalRejectCount?: number; getHeartbeat?: (conversationId: string) => SwarmMemberHeartbeat | undefined },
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
      getHeartbeat: getMemberHeartbeat,
    }),
    members,
    ...(serverNow !== undefined ? { serverNow } : {}),
  };
}

export type { ModelRef };

export function publishSwarmMemberActivity(
  deps: Pick<SwarmServiceDeps, 'db'>,
  router: { publishEvent(swarmId: string, kind: 'member', extra: { member: SwarmMemberView }): void },
  conversationId: string,
  activity: SwarmMemberActivity | undefined,
): void {
  const member = getSwarmMemberByConversationRow(deps.db.db, conversationId);
  if (!member || member.state !== 'working') return;
  const swarm = getSwarmRow(deps.db.db, member.swarmId);
  if (!swarm || swarm.status !== 'active') return;
  const withSummary = attachMemberSummaries(deps.db.db, member.swarmId, [member])[0] ?? member;
  const allMembers = listSwarmMemberRows(deps.db.db, member.swarmId);
  const withReview =
    attachMemberReviews(deps.db.db, member.swarmId, allMembers).members.find((m) => m.name === member.name) ??
    withSummary;
  const merged: SwarmMemberView = { ...withReview, ...(withSummary.summary ? { summary: withSummary.summary } : {}) };
  router.publishEvent(swarm.id, 'member', { member: activity ? { ...merged, activity } : merged });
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
    const withSummary = attachMemberSummaries(deps.db.db, member.swarmId, [member])[0] ?? member;
    const allMembers = listSwarmMemberRows(deps.db.db, member.swarmId);
    const withReview =
      attachMemberReviews(deps.db.db, member.swarmId, allMembers).members.find((m) => m.name === member.name) ??
      withSummary;
    router.publishEvent(swarm.id, 'member', {
      member: {
        ...withReview,
        ...(withSummary.summary ? { summary: withSummary.summary } : {}),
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
