import type { DatabaseSync } from 'node:sqlite';
import type {
  SwarmMemberReviewSummary,
  SwarmMemberView,
  SwarmMessageView,
  SwarmReviewState,
  SwarmVerdict,
} from '../../contracts/swarm.js';
import { parseMentions } from '../../db/swarms.js';
import { cachedPrepare } from '../../util/db.js';
import { isAutoFallbackMessage } from './mentions.js';

interface ReviewMessageRow {
  seq?: unknown;
  author?: unknown;
  kind?: unknown;
  mentions_json?: unknown;
  verdict?: unknown;
  reviewed_json?: unknown;
  body?: unknown;
}

interface WorkerAccumulator {
  state?: SwarmReviewState;
  rejectCount: number;
  rejectCountByVerifier: Map<string, number>;
  lastResetSeq?: number;
  lastVerdictSeq?: number;
  lastVerdictBy?: string;
  lastFailBy?: string;
}

export interface SwarmReviewSnapshot {
  byMember: Map<string, SwarmMemberReviewSummary>;
  totalRejectCount: number;
}

function normalizeVerdict(raw: unknown): SwarmVerdict | undefined {
  return raw === 'pass' || raw === 'fail' ? raw : undefined;
}

/**
 * Compute per-member review summaries and total reject count from ALL relevant DB messages
 * (`kind IN ('verdict', 'handoff', 'update', 'brief')`, ascending seq). Uses partial index `idx_swarm_messages_review`.
 */
export function computeSwarmReviewSnapshot(
  members: readonly Pick<SwarmMemberView, 'name' | 'role'>[],
  rows: readonly ReviewMessageRow[],
): SwarmReviewSnapshot {
  const byNameLower = new Map<string, Pick<SwarmMemberView, 'name' | 'role'>>();
  const verifierNames = new Set<string>();
  const workerAcc = new Map<string, WorkerAccumulator>();
  const authorCounts = new Map<string, { passCount: number; failCount: number }>();

  for (const m of members) {
    const key = m.name.trim().toLowerCase();
    byNameLower.set(key, m);
    if (m.role === 'verifier') verifierNames.add(key);
    else workerAcc.set(key, { rejectCount: 0, rejectCountByVerifier: new Map() });
  }

  for (const row of rows) {
    const kind = String(row.kind ?? '');
    const authorRaw = String(row.author ?? '');
    const authorKey = authorRaw.trim().toLowerCase();
    const mentions = parseMentions(row.mentions_json);
    const body = String(row.body ?? '');

    if (isAutoFallbackMessage({ author: authorRaw, kind, mentions, body })) {
      continue;
    }

    if (kind === 'brief') {
      for (const target of mentions) {
        const key = target.trim().toLowerCase();
        const acc = workerAcc.get(key);
        if (acc && acc.state === 'passed') {
          acc.state = undefined;
          acc.lastResetSeq = Number(row.seq ?? 0);
        }
      }
      continue;
    }

    if (kind === 'handoff' || kind === 'update') {
      const acc = workerAcc.get(authorKey);
      if (!acc || acc.state !== 'rejected') continue;
      const handedToReviewer = mentions.some((target) => {
        const key = target.trim().toLowerCase();
        return verifierNames.has(key) || (acc.lastFailBy !== undefined && key === acc.lastFailBy);
      });
      if (handedToReviewer) {
        acc.state = 'pending_review';
      }
      continue;
    }

    if (kind === 'verdict') {
      const verdict = normalizeVerdict(row.verdict);
      if (!verdict) continue;
      const seq = Number(row.seq ?? 0);
      if (byNameLower.has(authorKey)) {
        const counts = authorCounts.get(authorKey) ?? { passCount: 0, failCount: 0 };
        if (verdict === 'pass') counts.passCount += 1;
        else counts.failCount += 1;
        authorCounts.set(authorKey, counts);
      }

      const reviewedRaw = parseMentions(row.reviewed_json);
      const uniqueTargets = new Set(reviewedRaw.map((name) => name.trim().toLowerCase()).filter(Boolean));
      for (const targetKey of uniqueTargets) {
        const acc = workerAcc.get(targetKey);
        if (!acc) continue;
        if (verdict === 'fail') {
          acc.rejectCount += 1;
          if (authorKey) {
            acc.rejectCountByVerifier.set(authorKey, (acc.rejectCountByVerifier.get(authorKey) ?? 0) + 1);
          }
          acc.state = 'rejected';
          acc.lastVerdictSeq = seq;
          acc.lastVerdictBy = authorRaw;
          acc.lastFailBy = authorKey;
        } else {
          acc.state = 'passed';
          acc.lastVerdictSeq = seq;
          acc.lastVerdictBy = authorRaw;
          acc.lastFailBy = undefined;
        }
      }
    }
  }

  const byMember = new Map<string, SwarmMemberReviewSummary>();
  let totalRejectCount = 0;
  for (const m of members) {
    const key = m.name.trim().toLowerCase();
    if (m.role === 'verifier') {
      const counts = authorCounts.get(key);
      if (counts && (counts.passCount > 0 || counts.failCount > 0)) {
        byMember.set(m.name, {
          rejectCount: 0,
          passCount: counts.passCount,
          failCount: counts.failCount,
        });
      }
      continue;
    }
    const acc = workerAcc.get(key);
    if (!acc) continue;
    totalRejectCount += acc.rejectCount;
    if (acc.rejectCount > 0 || acc.state || acc.lastResetSeq !== undefined) {
      const rejectCountByVerifier =
        acc.rejectCountByVerifier.size > 0
          ? Object.fromEntries(acc.rejectCountByVerifier.entries())
          : undefined;
      byMember.set(m.name, {
        ...(acc.state ? { state: acc.state } : {}),
        rejectCount: acc.rejectCount,
        ...(rejectCountByVerifier ? { rejectCountByVerifier } : {}),
        ...(acc.lastResetSeq !== undefined ? { lastResetSeq: acc.lastResetSeq } : {}),
        ...(acc.lastVerdictSeq !== undefined ? { lastVerdictSeq: acc.lastVerdictSeq } : {}),
        ...(acc.lastVerdictBy ? { lastVerdictBy: acc.lastVerdictBy } : {}),
      });
    }
  }
  return { byMember, totalRejectCount };
}

export function loadSwarmReviewSnapshot(
  db: DatabaseSync,
  swarmId: string,
  members: readonly Pick<SwarmMemberView, 'name' | 'role'>[],
): SwarmReviewSnapshot {
  if (members.length === 0) return { byMember: new Map(), totalRejectCount: 0 };
  const rows = cachedPrepare(
    db,
    `SELECT seq, author, kind, mentions_json, verdict, reviewed_json, body
     FROM swarm_messages
     WHERE swarm_id = ? AND kind IN ('verdict', 'handoff', 'update', 'brief')
     ORDER BY seq ASC`,
  ).all(swarmId) as ReviewMessageRow[];
  return computeSwarmReviewSnapshot(members, rows);
}

export function attachMemberReviews(
  db: DatabaseSync,
  swarmId: string,
  members: readonly SwarmMemberView[],
): { members: SwarmMemberView[]; totalRejectCount: number } {
  if (members.length === 0) return { members: [...members], totalRejectCount: 0 };
  const snapshot = loadSwarmReviewSnapshot(db, swarmId, members);
  const decorated = members.map((member) => {
    const review = snapshot.byMember.get(member.name);
    return review ? { ...member, review } : member;
  });
  return { members: decorated, totalRejectCount: snapshot.totalRejectCount };
}

/** Single-query total reject count per swarm for list/view hydration (zero N+1). */
export function loadTotalRejectCountsBySwarm(
  db: DatabaseSync,
  swarmIds: readonly string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  if (swarmIds.length === 0) return counts;
  const placeholders = swarmIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT swarm_id, reviewed_json
       FROM swarm_messages
       WHERE swarm_id IN (${placeholders}) AND kind = 'verdict' AND verdict = 'fail'`,
    )
    .all(...swarmIds) as Array<{ swarm_id?: unknown; reviewed_json?: unknown }>;
  for (const row of rows) {
    const swarmId = String(row.swarm_id ?? '');
    if (!swarmId) continue;
    const uniqueTargets = new Set(
      parseMentions(row.reviewed_json).map((name) => name.trim().toLowerCase()).filter(Boolean),
    );
    if (uniqueTargets.size === 0) continue;
    counts.set(swarmId, (counts.get(swarmId) ?? 0) + uniqueTargets.size);
  }
  return counts;
}

export function loadTotalRejectCount(db: DatabaseSync, swarmId: string): number {
  return loadTotalRejectCountsBySwarm(db, [swarmId]).get(swarmId) ?? 0;
}

/** Determine which members need their review summary refreshed over SSE after a new message. */
export function affectedReviewMemberNames(
  members: readonly Pick<SwarmMemberView, 'name' | 'role' | 'state'>[],
  message: Pick<SwarmMessageView, 'author' | 'kind' | 'mentions' | 'verdict' | 'reviewed' | 'body'>,
): Set<string> {
  const affected = new Set<string>();
  if (isAutoFallbackMessage(message)) return affected;
  const aliveByLower = new Map<string, string>();
  for (const m of members) {
    if (m.state !== 'killed') aliveByLower.set(m.name.trim().toLowerCase(), m.name);
  }
  if (message.kind === 'verdict' && message.verdict) {
    const author = aliveByLower.get(message.author.trim().toLowerCase());
    if (author) affected.add(author);
    for (const target of message.reviewed ?? []) {
      const hit = aliveByLower.get(target.trim().toLowerCase());
      if (hit) affected.add(hit);
    }
    return affected;
  }
  if (message.kind === 'handoff' || (message.kind === 'update' && message.mentions.length > 0)) {
    const author = aliveByLower.get(message.author.trim().toLowerCase());
    if (author) affected.add(author);
    return affected;
  }
  if (message.kind === 'brief') {
    for (const target of message.mentions) {
      const hit = aliveByLower.get(target.trim().toLowerCase());
      if (hit) affected.add(hit);
    }
  }
  return affected;
}
