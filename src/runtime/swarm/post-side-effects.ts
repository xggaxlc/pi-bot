import type { DatabaseSync } from 'node:sqlite';
import type { SwarmMemberView, SwarmMessageView } from '../../contracts/swarm.js';
import { listSwarmMemberRows } from '../../db/swarms.js';
import { attachMemberSummaries, membersWithUpdatedSummary } from './member-summary.js';
import { affectedReviewMemberNames, attachMemberReviews } from './review-state.js';

/** Collect affected alive members whose summary or review state changed after a new board message. */
export function buildUnresolvedMentionHint(
  tokens: readonly string[],
  members: readonly Pick<SwarmMemberView, 'name' | 'state'>[],
): string {
  if (tokens.length === 0) return '';
  const roster = ['coordinator', ...members.filter((m) => m.state !== 'killed').map((m) => m.name)]
    .filter((name, idx, arr) => arr.indexOf(name) === idx)
    .join('、');
  return ` 正文中 ${tokens.map((token) => `@${token}`).join('、')} 未识别（不会唤醒成员）；当前可提及：${roster || '（暂无）'}。`;
}

export function collectMembersUpdatedByMessage(
  db: DatabaseSync,
  swarmId: string,
  message: SwarmMessageView,
): SwarmMemberView[] {
  const summaryUpdated = membersWithUpdatedSummary(db, swarmId, message);
  const byName = new Map<string, SwarmMemberView>();
  for (const m of summaryUpdated) byName.set(m.name, m);

  const allMembers = listSwarmMemberRows(db, swarmId);
  const reviewAffectedNames = affectedReviewMemberNames(allMembers, message);
  const missingSummaryMembers: SwarmMemberView[] = [];
  for (const m of allMembers) {
    if (m.state !== 'killed' && reviewAffectedNames.has(m.name) && !byName.has(m.name)) {
      missingSummaryMembers.push(m);
    }
  }
  if (missingSummaryMembers.length > 0) {
    for (const m of attachMemberSummaries(db, swarmId, missingSummaryMembers)) {
      byName.set(m.name, m);
    }
  }
  if (byName.size === 0) return [];

  const { members: withReviews } = attachMemberReviews(db, swarmId, allMembers);
  const reviewByName = new Map(withReviews.map((m) => [m.name, m.review]));
  const result: SwarmMemberView[] = [];
  for (const [name, member] of byName.entries()) {
    const review = reviewByName.get(name);
    result.push(review ? { ...member, review } : member);
  }
  return result;
}
