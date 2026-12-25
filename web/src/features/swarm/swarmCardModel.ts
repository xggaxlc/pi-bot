import type { SwarmMemberView, SwarmStatus } from '../../types';
import { evaluateMemberIdle, type SwarmIdleInfo } from './swarmIdle';

export const SWARM_CARD_MINI_MAX_MEMBERS = 6;

export interface MiniCardMemberItem {
  member: SwarmMemberView;
  idle: SwarmIdleInfo;
  priority: number;
}

export interface MiniCardSelection {
  workers: MiniCardMemberItem[];
  verifiers: MiniCardMemberItem[];
  hiddenCount: number;
  totalAlive: number;
}

function miniPriority(member: SwarmMemberView, idle: SwarmIdleInfo): number {
  if (idle.isIdle) return 0;
  if (member.review?.state === 'rejected') return 1;
  if (member.state === 'working') return 2;
  if (member.review?.state === 'pending_review') return 3;
  if (member.state === 'stopped' && member.error?.trim()) return 4;
  if (member.review?.state === 'passed') return 5;
  if (member.state === 'stopped') return 6;
  return 7;
}

/**
 * Pick at most `maxCount` (default 6) alive members for the main-chat mini card view.
 * Priority: idle-yellow > rejected > working > pending_review > failed > passed > waiting.
 * Ties place a verifier ahead of extra workers so the worker -> verifier -> coordinator chain stays visible.
 */
export function selectMiniCardMembers(
  members: readonly SwarmMemberView[],
  swarmStatus: SwarmStatus,
  nowMs: number,
  maxCount = SWARM_CARD_MINI_MAX_MEMBERS,
): MiniCardSelection {
  const alive = members.filter((m) => m.state !== 'killed');
  if (alive.length === 0) {
    return { workers: [], verifiers: [], hiddenCount: 0, totalAlive: 0 };
  }

  const scored: MiniCardMemberItem[] = alive.map((member) => {
    const idle = evaluateMemberIdle(member, swarmStatus, nowMs);
    return { member, idle, priority: miniPriority(member, idle) };
  });

  scored.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.member.role !== b.member.role) {
      return a.member.role === 'verifier' ? -1 : 1;
    }
    return a.member.name.localeCompare(b.member.name);
  });

  const cap = Math.max(0, maxCount);
  const picked = scored.slice(0, cap);
  const workers = picked
    .filter((item) => item.member.role !== 'verifier')
    .sort((a, b) => a.priority - b.priority || a.member.name.localeCompare(b.member.name));
  const verifiers = picked
    .filter((item) => item.member.role === 'verifier')
    .sort((a, b) => a.priority - b.priority || a.member.name.localeCompare(b.member.name));

  return {
    workers,
    verifiers,
    hiddenCount: Math.max(0, alive.length - picked.length),
    totalAlive: alive.length,
  };
}
