import type { DatabaseSync } from 'node:sqlite';
import type { SwarmMemberView } from '../../contracts/swarm.js';
import {
  SWARM_CYCLE_GUARD_MARKER,
  SWARM_LOOP_BREAKER_PREFIX,
  SWARM_PAIR_GUARD_MARKER,
  SWARM_PARENT_CHILD_GUARD_MARKER,
  type SwarmGuardMessageRow,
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

const PAIR_TAG_RE = /\([^()\s↔]+\s↔\s[^()\s↔]+\)/;
const CYCLE_TAG_RE = /\([a-z0-9_,-]+\)/i;

function formatCycleTag(nodes: Iterable<string>): string {
  const sorted = [...new Set([...nodes].map((n) => n.trim().toLowerCase()).filter(Boolean))].sort();
  return `(${sorted.join(',')})`;
}

interface NonParentPeerEdge {
  author: string;
  targets: string[];
}

function collectNonParentPeerEdges(
  rows: readonly SwarmGuardMessageRow[],
  members: readonly SwarmMemberView[],
): { edges: NonParentPeerEdge[]; cycleTagsSeen: Set<string> } {
  const edges: NonParentPeerEdge[] = [];
  const cycleTagsSeen = new Set<string>();
  for (const row of rows) {
    if (row.author === 'coordinator' || row.author === 'user') break;
    if (row.author === 'system') {
      if (row.body.includes(SWARM_CYCLE_GUARD_MARKER)) {
        const tag = CYCLE_TAG_RE.exec(row.body)?.[0];
        if (tag) cycleTagsSeen.add(tag.toLowerCase());
      }
      continue;
    }
    const peerTargets = row.mentions.filter(
      (target) =>
        target !== 'coordinator' &&
        target !== 'user' &&
        target !== 'system' &&
        !isDirectParentChildExchange(members, row.author, target),
    );
    if (peerTargets.length === 0) continue;
    edges.push({ author: row.author, targets: peerTargets });
  }
  return { edges, cycleTagsSeen };
}

function findDirectedCycleNodes(
  edges: readonly NonParentPeerEdge[],
  fromAuthor: string,
  toTarget: string,
): Set<string> {
  const forward = new Map<string, Set<string>>();
  const reverse = new Map<string, Set<string>>();
  const addEdge = (u: string, v: string) => {
    if (!forward.has(u)) forward.set(u, new Set());
    forward.get(u)!.add(v);
    if (!reverse.has(v)) reverse.set(v, new Set());
    reverse.get(v)!.add(u);
  };
  for (const edge of edges) {
    for (const target of edge.targets) addEdge(edge.author, target);
  }
  addEdge(fromAuthor, toTarget);

  const bfs = (graph: Map<string, Set<string>>, start: string): Set<string> => {
    const visited = new Set<string>([start]);
    const queue = [start];
    for (let i = 0; i < queue.length; i += 1) {
      const curr = queue[i]!;
      for (const next of graph.get(curr) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return visited;
  };

  // 从 target 正向可达 且 能反向回到 author 的节点，正好构成覆盖边 (author -> target) 的全部有向环节点。
  const fromTarget = bfs(forward, toTarget);
  const toAuthor = bfs(reverse, fromAuthor);
  const cycleNodes = new Set<string>();
  for (const node of fromTarget) {
    if (toAuthor.has(node)) cycleNodes.add(node);
  }
  return cycleNodes;
}

/**
 * 统计「最近一次 coordinator / user 发言之后」指定有向环连通分量内的非父子成员互 @ 消息数。
 * 仅当存在 ≥3 节点闭环时才计入该环内消息；无环 DAG（如 w1..w10 → verifier）永不误报。
 */
export function evaluatePeerCycleForEdge(
  rows: readonly SwarmGuardMessageRow[],
  members: readonly SwarmMemberView[],
  author: string,
  target: string,
): { blocked: boolean; count: number; cycleTag?: string; cycleNodes?: string[] } {
  const { edges, cycleTagsSeen } = collectNonParentPeerEdges(rows, members);
  const cycleNodes = findDirectedCycleNodes(edges, author, target);
  if (cycleNodes.size < 3) return { blocked: false, count: 0 };
  const cycleTag = formatCycleTag(cycleNodes);
  if (cycleTagsSeen.has(cycleTag)) {
    return { blocked: true, count: PEER_CYCLE_LIMIT, cycleTag, cycleNodes: [...cycleNodes].sort() };
  }
  let count = 0;
  for (const edge of edges) {
    if (cycleNodes.has(edge.author) && edge.targets.some((t) => cycleNodes.has(t))) {
      count += 1;
    }
  }
  if (count >= PEER_CYCLE_LIMIT) {
    return { blocked: true, count, cycleTag, cycleNodes: [...cycleNodes].sort() };
  }
  return { blocked: false, count };
}

/** 兼容入口：仅在任意 ≥3 节点环达到上限时返回最大值（保留供旧调用方/诊断使用）。 */
export function countRecentPeerCycleMessages(
  db: DatabaseSync,
  swarmId: string,
  members: readonly SwarmMemberView[],
): number {
  const rows = listRecentSwarmGuardRows(db, swarmId, 64);
  const { edges, cycleTagsSeen } = collectNonParentPeerEdges(rows, members);
  if (cycleTagsSeen.size > 0) return PEER_CYCLE_LIMIT;
  let maxCount = 0;
  for (const edge of edges) {
    for (const target of edge.targets) {
      const res = evaluatePeerCycleForEdge(rows, members, edge.author, target);
      if (res.count > maxCount) maxCount = res.count;
    }
  }
  return maxCount;
}

export interface LoopBreakerResult {
  allowedMentions: string[];
  blockedPeerWakes: string[];
  notices: string[];
}

/**
 * 树感知互 @ 熔断器（每次评估仅查询一次最近 64 条板面消息）：
 * - 非父子成员两两互 @ 上限 `PAIR_PING_PONG_LIMIT`（6），按精确无序对标记独立记账；
 * - 直属父子成员互 @ 上限 `PARENT_CHILD_PING_PONG_LIMIT`（10），按精确无序对标记独立记账；
 * - 非父子 ≥3 节点有向环窗口上限 `PEER_CYCLE_LIMIT`（8），按环分量独立记账与熔断，不误伤无环星形/DAG 协作。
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

  const guardRows = listRecentSwarmGuardRows(db, swarmId, 64);
  const allowedMentions: string[] = [];
  const blockedPair: string[] = [];
  const blockedParentChild: string[] = [];
  const blockedCycles = new Map<string, string[]>();

  for (const target of mentions) {
    if (target === 'coordinator') {
      allowedMentions.push(target);
      continue;
    }
    const directParentChild = isDirectParentChildExchange(members, author, target);
    const streak = countRecentPairwiseExchanges(db, swarmId, author, target, guardRows);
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
    const cycleRes = evaluatePeerCycleForEdge(guardRows, members, author, target);
    if (cycleRes.blocked && cycleRes.cycleTag) {
      const existing = blockedCycles.get(cycleRes.cycleTag) ?? [];
      existing.push(target);
      blockedCycles.set(cycleRes.cycleTag, existing);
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
  const blockedCycleTargets: string[] = [];
  for (const [cycleTag, targets] of blockedCycles.entries()) {
    blockedCycleTargets.push(...targets);
    notices.push(
      `${SWARM_CYCLE_GUARD_MARKER} ${cycleTag} 成员间已连续发生 ${PEER_CYCLE_LIMIT} 次非父子互 @ 循环（本次拦截 ${author} → ${targets.join('、')}），已拦截本次自动唤醒。请 @coordinator 确认是否继续。`,
    );
  }

  return {
    allowedMentions,
    blockedPeerWakes: [...blockedPair, ...blockedParentChild, ...blockedCycleTargets],
    notices,
  };
}

/**
 * 自最近一次 coordinator / user 发言以来是否已写过等价 loop-guard 提示：
 * - pair / parent-child 按 marker + 无序对标记 `(x ↔ y)` 去重（反向发言不重复刷屏/扣预算）；
 * - cycle 按 marker + 环分量标记 `(a,b,c)` 去重。
 */
export function hasRecentLoopGuardNotice(
  db: DatabaseSync,
  swarmId: string,
  beforeSeq: number,
  notice: string,
): boolean {
  const recentRows = listSwarmMessageRows(db, swarmId, {
    afterSeq: Math.max(0, beforeSeq - 65),
    upToSeq: Math.max(0, beforeSeq - 1),
    limit: 64,
  });
  const pairMarker = notice.startsWith(SWARM_PAIR_GUARD_MARKER)
    ? SWARM_PAIR_GUARD_MARKER
    : notice.startsWith(SWARM_PARENT_CHILD_GUARD_MARKER)
      ? SWARM_PARENT_CHILD_GUARD_MARKER
      : undefined;
  const pairTag = pairMarker ? PAIR_TAG_RE.exec(notice)?.[0] : undefined;
  const isCycleNotice = notice.startsWith(SWARM_CYCLE_GUARD_MARKER);
  const cycleTag = isCycleNotice ? CYCLE_TAG_RE.exec(notice)?.[0]?.toLowerCase() : undefined;

  for (let i = recentRows.length - 1; i >= 0; i -= 1) {
    const m = recentRows[i]!;
    if (m.author === 'coordinator' || m.author === 'user') break;
    if (m.author !== 'system') continue;
    if (pairMarker && pairTag) {
      if (m.body.includes(pairMarker) && m.body.includes(pairTag)) return true;
      continue;
    }
    if (isCycleNotice) {
      if (m.body.includes(SWARM_CYCLE_GUARD_MARKER) && (!cycleTag || m.body.toLowerCase().includes(cycleTag))) {
        return true;
      }
      continue;
    }
    if (m.body === notice) return true;
  }
  return false;
}
