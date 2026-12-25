import { sanitizeSwarmInlineText, type SwarmMemberView } from '../../contracts/swarm.js';
import { neutralizeIdentityPrefixes } from '../../security/external-content.js';
import type { SwarmRow } from '../../db/swarms.js';

/** 为成员初始 brief 附带短说明（`任务：...`）与 workDir 锚点（仅在显式提供时前置，保持旧调用兼容）。 */
export function formatMemberBriefBody(
  memberName: string,
  shardBrief: string,
  workDir?: string,
  memberTitle?: string,
): string {
  const dir = (workDir ?? '').trim();
  const title = (memberTitle ?? '').trim();
  const shouldPrependDir = dir !== '' && !shardBrief.includes(dir) && !/工作目录[：:]/.test(shardBrief);
  const withDir = shouldPrependDir ? `工作目录：${dir}\n\n${shardBrief}` : shardBrief;
  const body = title ? `任务：${title}\n${withDir}` : withDir;
  return `@${memberName} ${body}`;
}

/** 协调者独立工作会话（`swc:`）首轮冷启动上下文块：目标、环境、工作目录、成员花名册与概览。 */
export function formatCoordinatorKickoffContext(
  swarm: SwarmRow,
  members: readonly SwarmMemberView[],
): string {
  const lines = [
    `[Swarm 初始上下文]`,
    `Swarm：${sanitizeSwarmInlineText(swarm.title, 200) || swarm.id}（${swarm.id}）`,
    `目标：${sanitizeSwarmInlineText(swarm.goal, 2000)}`,
    `环境：${swarm.envId || 'local'}`,
  ];
  const workDir = swarm.workDir.trim();
  if (workDir) lines.push(`工作目录：${workDir}`);

  if (members.length === 0) {
    lines.push('成员：（暂无成员分身）');
  } else {
    lines.push('成员花名册：');
    for (const m of members) {
      const parent = m.parentName ? ` · 父:${m.parentName}` : '';
      lines.push(`- ${m.name} (${m.role}${parent}) [${m.state}]`);
    }
  }

  if (swarm.overview) {
    if (swarm.overview.summary?.trim()) {
      lines.push(`概览摘要：${swarm.overview.summary.trim()}`);
    }
    if (swarm.overview.groups.length > 0) {
      lines.push('工作组：');
      for (const g of swarm.overview.groups) {
        const groupMembers = g.members && g.members.length > 0 ? `（${g.members.join('、')}）` : '';
        lines.push(`- ${sanitizeSwarmInlineText(g.title, 200) || g.id} [${g.status}]${groupMembers}`);
      }
    }
  }
  return lines.join('\n');
}

/** 主对话有运行中的独立协调者 Swarm 时附带的 2 行防分裂提醒；无则空串。 */
export function formatActiveDmSwarmNote(swarm: SwarmRow | undefined, conversationId: string): string {
  if (!swarm) return '';
  if (swarm.status !== 'active') return '';
  if (swarm.coordinatorConversationId !== conversationId) return '';
  if (!swarm.coordinatorWorkConversationId.trim()) return '';
  const safeTitle = sanitizeSwarmInlineText(neutralizeIdentityPrefixes(swarm.title), 200) || swarm.id;
  return [
    `[Swarm 运行中] 当前主对话的 Swarm「${safeTitle}」（${swarm.id}）正由独立协调者工作会话驱动消息板循环。`,
    `请勿在主对话另起竞争性编排循环；若用户本条是中途指示，请用 swarm_post（@coordinator）转交，或仅做高层 pause / close。`,
  ].join('\n');
}
