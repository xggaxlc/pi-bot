import type { DatabaseSync } from 'node:sqlite';
import type { SwarmMemberView } from '../../contracts/swarm.js';
import {
  SWARM_CYCLE_GUARD_MARKER,
  SWARM_LOOP_BREAKER_PREFIX,
  SWARM_PAIR_GUARD_MARKER,
  SWARM_PARENT_CHILD_GUARD_MARKER,
  countRecentPairwiseExchanges,
  formatLoopGuardPairTag,
  listRecentSwarmGuardRows,
  listSwarmMessageRows,
} from '../../db/swarms.js';
import { isDirectParentChildExchange } from './mentions.js';
import { PAIR_PING_PONG_LIMIT, PARENT_CHILD_PING_PONG_LIMIT, PEER_CYCLE_LIMIT } from './types.js';

export {
  SWARM_CYCLE_GUARD_MARKER,
  SWARM_LOOP_BREAKER_PREFIX,
  SWARM_PAIR_GUARD_MARKER,
  SWARM_PARENT_CHILD_GUARD_MARKER,
  formatLoopGuardPairTag,
};

/**
 * 统计「最近一次 coordinator / user 发言之后」连续发生的非父子成员互 @ 消息数。
 * 遇到 coordinator / user 发言停止；仅遇到 cycle 熔断标记保持熔断（pair/parent-child 不影响无关成员对）；
 * 直属父子消息豁免（不计数也不重置窗口）。
 */
export function countRecentPeerCycleMessages(
  db: DatabaseSync,
  swarmId: string,
  members: readonly SwarmMemberView[],
): number {
  const rows = listRecentSwarmGuardRows(db, swarmId, 64);
  let count = 0;
  for (const row of rows) {
    if (row.author === 'coordinator' || row.author === 'user') break;
    if (row.author === 'system') {
      if (row.body.includes(SWARM_CYCLE_GUARD_MARKER)) return Math.max(count, PEER_CYCLE_LIMIT);
      continue;
    }
    const peerTargets = row.mentions.filter(
      (target) => target !== 'coordinator' && target !== 'user' && target !== 'system',
    );
    if (peerTargets.length === 0) continue;
    const hasNonParentChildPeer = peerTargets.some(
      (target) => !isDirectParentChildExchange(members, row.author, target),
    );
    if (!hasNonParentChildPeer) continue;
    count += 1;
  }
  return count;
}

export interface LoopBreakerResult {
  allowedMentions: string[];
  blockedPeerWakes: string[];
  notices: string[];
}

/**
 * 树感知互 @ 熔断器：
 * - 非父子成员两两互 @ 上限 `PAIR_PING_PONG_LIMIT`（4），按精确无序对标记独立记账；
 * - 直属父子成员互 @ 上限 `PARENT_CHILD_PING_PONG_LIMIT`（10），按精确无序对标记独立记账；
 * - 非父子跨成员滑动窗口上限 `PEER_CYCLE_LIMIT`（8），拦截 3+ 节点循环（如 A → B → C → A）。
 */
export function evaluateSwarmLoopBreaker(input: {
  db: DatabaseSync;
  swarmId: string;
  author: string;
  mentions: readonly string[];
  members: readonly SwarmMemberView[];
}): LoopBreakerResult {
  const { db, swarmId, author, mentions, members } = input;
  const isWorkerAuthor = author !== 'user' && author !== 'system' && author !== 'coordinator';
  if (!isWorkerAuthor) {
    return { allowedMentions: [...mentions], blockedPeerWakes: [], notices: [] };
  }

  const allowedMentions: string[] = [];
  const blockedPair: string[] = [];
  const blockedParentChild: string[] = [];
  const blockedCycle: string[] = [];
  let peerCycleCount: number | undefined;

  for (const target of mentions) {
    if (target === 'coordinator') {
      allowedMentions.push(target);
      continue;
    }
    const directParentChild = isDirectParentChildExchange(members, author, target);
    const streak = countRecentPairwiseExchanges(db, swarmId, author, target);
    if (directParentChild) {
      if (streak >= PARENT_CHILD_PING_PONG_LIMIT) {
        blockedParentChild.push(target);
        continue;
      }
      allowedMentions.push(target);
      continue;
    }
    if (streak >= PAIR_PING_PONG_LIMIT) {
      blockedPair.push(target);
      continue;
    }
    if (peerCycleCount === undefined) {
      peerCycleCount = countRecentPeerCycleMessages(db, swarmId, members);
    }
    if (peerCycleCount >= PEER_CYCLE_LIMIT) {
      blockedCycle.push(target);
      continue;
    }
    allowedMentions.push(target);
  }

  const notices: string[] = [];
  for (const target of blockedPair) {
    notices.push(
      `${SWARM_PAIR_GUARD_MARKER} ${formatLoopGuardPairTag(author, target)} 成员 ${author} 与 ${target} 已连续互 @ ${PAIR_PING_PONG_LIMIT} 次，已拦截本次自动唤醒。请 @coordinator 确认是否继续。`,
    );
  }
  for (const target of blockedParentChild) {
    notices.push(
      `${SWARM_PARENT_CHILD_GUARD_MARKER} ${formatLoopGuardPairTag(author, target)} 父子成员 ${author} 与 ${target} 已连续互 @ ${PARENT_CHILD_PING_PONG_LIMIT} 次，已拦截本次自动唤醒。请 @coordinator 确认是否继续。`,
    );
  }
  if (blockedCycle.length > 0) {
    notices.push(
      `${SWARM_CYCLE_GUARD_MARKER} 成员间已连续发生 ${PEER_CYCLE_LIMIT} 次非父子互 @ 循环（本次拦截 ${author} → ${blockedCycle.join('、')}），已拦截本次自动唤醒。请 @coordinator 确认是否继续。`,
    );
  }

  return {
    allowedMentions,
    blockedPeerWakes: [...blockedPair, ...blockedParentChild, ...blockedCycle],
    notices,
  };
}

/**
 * 自最近一次 coordinator / user 发言以来是否已写过等价 loop-guard 提示：
 * cycle 提示按标记统一去重，pair/parent-child 按精确文本（含精确对标记）去重。
 */
export function hasRecentLoopGuardNotice(
  db: DatabaseSync,
  swarmId: string,
  beforeSeq: number,
  notice: string,
): boolean {
  const isCycleNotice = notice.startsWith(SWARM_CYCLE_GUARD_MARKER);
  const recentRows = listSwarmMessageRows(db, swarmId, {
    afterSeq: Math.max(0, beforeSeq - 65),
    upToSeq: Math.max(0, beforeSeq - 1),
    limit: 64,
  });
  for (let i = recentRows.length - 1; i >= 0; i -= 1) {
    const m = recentRows[i]!;
    if (m.author === 'coordinator' || m.author === 'user') break;
    if (m.author !== 'system') continue;
    if (isCycleNotice ? m.body.includes(SWARM_CYCLE_GUARD_MARKER) : m.body === notice) return true;
  }
  return false;
}
