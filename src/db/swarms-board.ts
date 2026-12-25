import type { DatabaseSync } from 'node:sqlite';
import type { SwarmMessageKind, SwarmMessageView, SwarmVerdict } from '../contracts/swarm.js';
import { cachedPrepare } from '../util/db.js';
import {
  type SwarmCoordinatorWakeSummary,
  type SwarmRow,
  type SwarmWakeRow,
  advanceSwarmMemberWatermarksRow,
  getSwarmRow,
  mapMessageRow,
  mapWakeRow,
  parseMentions,
  runInTx,
} from './swarms-core.js';

// ---------------------------------------------------------------- messages

export interface AppendSwarmMessageInput {
  swarmId: string;
  author: string;
  kind: SwarmMessageKind;
  verdict?: SwarmVerdict;
  reviewed?: readonly string[];
  mentions: readonly string[];
  replyToSeq?: number;
  urgent?: boolean;
  body: string;
  now: number;
}

export function appendSwarmMessageTx(
  db: DatabaseSync,
  input: AppendSwarmMessageInput,
): { message: SwarmMessageView; swarm: SwarmRow } {
  return runInTx(db, () => {
    const countAsBot = input.author !== 'user' && input.author !== 'system' ? 1 : 0;
    cachedPrepare(
      db,
      `UPDATE swarms
       SET board_seq = board_seq + 1,
           bot_message_count = bot_message_count + ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(countAsBot, input.now, input.swarmId);
    const swarm = getSwarmRow(db, input.swarmId);
    if (!swarm) throw new Error(`Swarm 不存在: ${input.swarmId}`);
    const seq = swarm.boardSeq;
    const reviewedList = input.reviewed && input.reviewed.length > 0 ? [...input.reviewed] : undefined;
    cachedPrepare(
      db,
      `INSERT INTO swarm_messages (
        swarm_id, seq, author, kind, verdict, reviewed_json, mentions_json, reply_to_seq, urgent, body, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.swarmId,
      seq,
      input.author,
      input.kind,
      input.verdict ?? null,
      reviewedList ? JSON.stringify(reviewedList) : null,
      JSON.stringify([...input.mentions]),
      input.replyToSeq ?? null,
      input.urgent ? 1 : 0,
      input.body,
      input.now,
    );
    const message: SwarmMessageView = {
      swarmId: input.swarmId,
      seq,
      author: input.author,
      kind: input.kind,
      ...(input.verdict ? { verdict: input.verdict } : {}),
      ...(reviewedList ? { reviewed: reviewedList } : {}),
      mentions: [...input.mentions],
      ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
      urgent: Boolean(input.urgent),
      body: input.body,
      createdAt: input.now,
    };
    return { message, swarm };
  });
}

export function listSwarmMessageRows(
  db: DatabaseSync,
  swarmId: string,
  options: {
    afterSeq?: number;
    beforeSeq?: number;
    upToSeq?: number;
    tail?: boolean;
    limit?: number;
    author?: string;
    mentionsMember?: string;
  } = {},
): SwarmMessageView[] {
  const clauses: string[] = ['swarm_id = ?'];
  const params: Array<string | number> = [swarmId];
  if (typeof options.afterSeq === 'number' && Number.isFinite(options.afterSeq)) {
    clauses.push('seq > ?');
    params.push(options.afterSeq);
  }
  if (typeof options.beforeSeq === 'number' && Number.isFinite(options.beforeSeq)) {
    clauses.push('seq < ?');
    params.push(options.beforeSeq);
  }
  if (typeof options.upToSeq === 'number' && Number.isFinite(options.upToSeq)) {
    clauses.push('seq <= ?');
    params.push(options.upToSeq);
  }
  if (options.author) {
    clauses.push('author = ?');
    params.push(options.author);
  }
  if (options.mentionsMember) {
    // SQL 侧过滤（而不是先 LIMIT limit×4 再在内存里过滤）：大量消息后仍能命中 mentionsMe。
    clauses.push(
      "json_valid(mentions_json) AND EXISTS (SELECT 1 FROM json_each(mentions_json) AS mj WHERE mj.value = ?)",
    );
    params.push(options.mentionsMember);
  }
  const desc = options.tail === true || (typeof options.beforeSeq === 'number' && Number.isFinite(options.beforeSeq));
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const rows = db
    .prepare(`SELECT * FROM swarm_messages WHERE ${clauses.join(' AND ')} ORDER BY seq ${desc ? 'DESC' : 'ASC'} LIMIT ?`)
    .all(...params, limit) as Record<string, unknown>[];
  const mapped = rows.map(mapMessageRow);
  return desc ? mapped.reverse() : mapped;
}

export function getLastSwarmMessageRow(db: DatabaseSync, swarmId: string): SwarmMessageView | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM swarm_messages WHERE swarm_id = ? ORDER BY seq DESC LIMIT 1').get(
    swarmId,
  ) as Record<string, unknown> | undefined;
  return row ? mapMessageRow(row) : undefined;
}

export function getMemberLastPostSeqRow(
  db: DatabaseSync,
  swarmId: string,
  memberName: string,
): number {
  const row = cachedPrepare(
    db,
    "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM swarm_messages WHERE swarm_id = ? AND author = ?",
  ).get(swarmId, memberName) as { max_seq?: number } | undefined;
  return Number(row?.max_seq ?? 0);
}

export function hasMemberPostedSinceRow(
  db: DatabaseSync,
  swarmId: string,
  memberName: string,
  sinceMs: number,
): boolean {
  const row = cachedPrepare(
    db,
    'SELECT 1 AS hit FROM swarm_messages WHERE swarm_id = ? AND author = ? AND created_at >= ? LIMIT 1',
  ).get(swarmId, memberName, sinceMs) as { hit?: number } | undefined;
  return row?.hit === 1;
}

export const SWARM_LOOP_BREAKER_PREFIX = '[loop-guard';
export const SWARM_PAIR_GUARD_MARKER = '[loop-guard:pair]';
export const SWARM_PARENT_CHILD_GUARD_MARKER = '[loop-guard:parent-child]';
export const SWARM_CYCLE_GUARD_MARKER = '[loop-guard:cycle]';

const LEGACY_PAIR_GUARD_RE = /^成员\s+([a-z0-9_-]+)\s+与\s+([a-z0-9_、-]+)\s+已连续互 @/i;

/** 无序精确成员对标记（`MEMBER_NAME_RE` 不含括号/空格/箭头，零碰撞）。 */
export function formatLoopGuardPairTag(memberA: string, memberB: string): string {
  const [x, y] = [memberA.trim().toLowerCase(), memberB.trim().toLowerCase()].sort();
  return `(${x} ↔ ${y})`;
}

export interface SwarmGuardMessageRow {
  author: string;
  mentions: string[];
  body: string;
}

/** 读取最近 N 条板面消息（倒序）供互 @ 熔断与循环窗口检测复用。 */
export function listRecentSwarmGuardRows(
  db: DatabaseSync,
  swarmId: string,
  limit = 64,
): SwarmGuardMessageRow[] {
  const rows = cachedPrepare(
    db,
    'SELECT author, mentions_json, body FROM swarm_messages WHERE swarm_id = ? ORDER BY seq DESC LIMIT ?',
  ).all(swarmId, limit) as { author: string; mentions_json: string; body: string }[];
  return rows.map((row) => ({
    author: row.author,
    mentions: parseMentions(row.mentions_json),
    body: row.body,
  }));
}

/**
 * 统计两个非协调者分身之间在「最近一次协调者或用户发言之后」的连续互 @ 次数。
 * 遇到 `coordinator` / `user` 发言或非本对分身互发即截断；用于防两人死循环。
 */
export function countRecentPairwiseExchanges(
  db: DatabaseSync,
  swarmId: string,
  memberA: string,
  memberB: string,
  prefetchedRows?: readonly SwarmGuardMessageRow[],
): number {
  const rows = prefetchedRows ?? listRecentSwarmGuardRows(db, swarmId, 64);
  let count = 0;
  let broken = false;
  const aLower = memberA.trim().toLowerCase();
  const bLower = memberB.trim().toLowerCase();
  const pairTag = formatLoopGuardPairTag(aLower, bLower);
  const escapedA = memberA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedB = memberB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentionARe = new RegExp(`(?<![a-z0-9_-])@${escapedA}(?![a-z0-9_-])`, 'i');
  const mentionBRe = new RegExp(`(?<![a-z0-9_-])@${escapedB}(?![a-z0-9_-])`, 'i');
  for (const row of rows) {
    const author = row.author;
    if (author === 'coordinator' || author === 'user') break;
    if (author === 'system') {
      if (row.body.includes(SWARM_PAIR_GUARD_MARKER) || row.body.includes(SWARM_PARENT_CHILD_GUARD_MARKER)) {
        if (row.body.includes(pairTag)) return Math.max(count, 64);
        continue;
      }
      if (row.body.includes(SWARM_CYCLE_GUARD_MARKER)) continue;
      const legacyMatch = LEGACY_PAIR_GUARD_RE.exec(row.body);
      if (legacyMatch) {
        const legacyAuthor = legacyMatch[1]!.toLowerCase();
        const legacyTargets = legacyMatch[2]!.split('、').map((s) => s.trim().toLowerCase());
        const hitsPair =
          (legacyAuthor === aLower && legacyTargets.includes(bLower)) ||
          (legacyAuthor === bLower && legacyTargets.includes(aLower));
        if (hitsPair) return Math.max(count, 64);
      }
      continue;
    }
    if (broken) continue;
    const mentions = row.mentions;
    const isAB = author === memberA && mentions.includes(memberB);
    const isBA = author === memberB && mentions.includes(memberA);
    if (isAB || isBA) {
      count += 1;
    } else if (
      (author === memberA && mentionBRe.test(row.body)) ||
      (author === memberB && mentionARe.test(row.body))
    ) {
      // 被拦截后落盘的同对 @ 消息（即使同时带了其他合法 mention），继续往前查以保持熔断不破口。
      continue;
    } else {
      broken = true;
    }
  }
  return count;
}

// ------------------------------------------------------------------- wakes

export function enqueueOrCoalesceSwarmWakeTx(
  db: DatabaseSync,
  input: {
    id: string;
    swarmId: string;
    memberName: string;
    fromSeq: number;
    toSeq: number;
    urgent?: boolean;
    now: number;
  },
): { wake: SwarmWakeRow; coalesced: boolean } {
  return runInTx(db, () => {
    const existing = cachedPrepare(
      db,
      `SELECT * FROM swarm_wakes
       WHERE swarm_id = ? AND member_name = ? AND status = 'queued'
       ORDER BY created_at ASC LIMIT 1`,
    ).get(input.swarmId, input.memberName) as Record<string, unknown> | undefined;
    if (existing) {
      const nextTo = Math.max(Number(existing.to_seq ?? 0), input.toSeq);
      const nextUrgent = Math.max(Number(existing.urgent ?? 0), input.urgent ? 1 : 0);
      cachedPrepare(db, 'UPDATE swarm_wakes SET to_seq = ?, urgent = ? WHERE id = ?').run(
        nextTo,
        nextUrgent,
        String(existing.id),
      );
      return { wake: getSwarmWakeRow(db, String(existing.id))!, coalesced: true };
    }
    const requestId = `swarm:${input.swarmId}:${input.memberName}:w:${input.id}`;
    cachedPrepare(
      db,
      `INSERT INTO swarm_wakes (
        id, swarm_id, member_name, from_seq, to_seq, urgent, status,
        request_id, runtime_task_id, error, created_at, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, '', '', ?, NULL, NULL)`,
    ).run(
      input.id,
      input.swarmId,
      input.memberName,
      input.fromSeq,
      input.toSeq,
      input.urgent ? 1 : 0,
      requestId,
      input.now,
    );
    return { wake: getSwarmWakeRow(db, input.id)!, coalesced: false };
  });
}

export function getSwarmWakeRow(db: DatabaseSync, id: string): SwarmWakeRow | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM swarm_wakes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapWakeRow(row) : undefined;
}

export function listQueuedSwarmWakes(db: DatabaseSync, swarmId: string): SwarmWakeRow[] {
  const rows = cachedPrepare(
    db,
    `SELECT * FROM swarm_wakes
     WHERE swarm_id = ? AND status = 'queued'
     ORDER BY urgent DESC, created_at ASC`,
  ).all(swarmId) as Record<string, unknown>[];
  return rows.map(mapWakeRow);
}

export function listRunningSwarmWakes(db: DatabaseSync, swarmId?: string): SwarmWakeRow[] {
  const rows = swarmId
    ? (cachedPrepare(db, "SELECT * FROM swarm_wakes WHERE swarm_id = ? AND status = 'running'").all(swarmId) as Record<
        string,
        unknown
      >[])
    : (cachedPrepare(db, "SELECT * FROM swarm_wakes WHERE status = 'running'").all() as Record<string, unknown>[]);
  return rows.map(mapWakeRow);
}

export function countRunningWorkerWakes(db: DatabaseSync, swarmId: string): number {
  const row = cachedPrepare(
    db,
    `SELECT COUNT(*) AS cnt FROM swarm_wakes
     WHERE swarm_id = ? AND status = 'running' AND member_name <> 'coordinator'`,
  ).get(swarmId) as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function hasRunningWakeForMember(db: DatabaseSync, swarmId: string, memberName: string): boolean {
  const row = cachedPrepare(
    db,
    `SELECT 1 AS hit FROM swarm_wakes
     WHERE swarm_id = ? AND member_name = ? AND status = 'running' LIMIT 1`,
  ).get(swarmId, memberName) as { hit?: number } | undefined;
  return row?.hit === 1;
}

export function hasQueuedWakeForMember(db: DatabaseSync, swarmId: string, memberName: string): boolean {
  const row = cachedPrepare(
    db,
    `SELECT 1 AS hit FROM swarm_wakes
     WHERE swarm_id = ? AND member_name = ? AND status = 'queued' LIMIT 1`,
  ).get(swarmId, memberName) as { hit?: number } | undefined;
  return row?.hit === 1;
}

function touchSwarmUpdatedAtForCoordinatorWake(db: DatabaseSync, wakeId: string, now: number): void {
  cachedPrepare(
    db,
    `UPDATE swarms SET updated_at = MAX(updated_at, ?)
     WHERE id = (SELECT swarm_id FROM swarm_wakes WHERE id = ? AND member_name = 'coordinator')`,
  ).run(now, wakeId);
}

export function markSwarmWakeRunning(db: DatabaseSync, wakeId: string, now: number): boolean {
  const info = cachedPrepare(
    db,
    "UPDATE swarm_wakes SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'",
  ).run(now, wakeId);
  const changed = Number(info.changes ?? 0) > 0;
  if (changed) touchSwarmUpdatedAtForCoordinatorWake(db, wakeId, now);
  return changed;
}

export function setSwarmWakeRuntimeTaskId(db: DatabaseSync, wakeId: string, runtimeTaskId: string): boolean {
  const info = cachedPrepare(
    db,
    "UPDATE swarm_wakes SET runtime_task_id = ? WHERE id = ? AND status = 'running'",
  ).run(runtimeTaskId, wakeId);
  return Number(info.changes ?? 0) > 0;
}

export function settleSwarmWake(
  db: DatabaseSync,
  wakeId: string,
  status: 'done' | 'failed' | 'cancelled',
  now: number,
  error = '',
  deliveredToSeq?: number,
): boolean {
  const hasDelivered =
    status === 'done' &&
    typeof deliveredToSeq === 'number' &&
    Number.isFinite(deliveredToSeq) &&
    deliveredToSeq >= 0;
  const info = hasDelivered
    ? cachedPrepare(
        db,
        `UPDATE swarm_wakes
         SET status = ?, error = ?, finished_at = ?, to_seq = ?
         WHERE id = ? AND status IN ('queued', 'running')`,
      ).run(status, error, now, Math.floor(deliveredToSeq), wakeId)
    : cachedPrepare(
        db,
        `UPDATE swarm_wakes
         SET status = ?, error = ?, finished_at = ?
         WHERE id = ? AND status IN ('queued', 'running')`,
      ).run(status, error, now, wakeId);
  const changed = Number(info.changes ?? 0) > 0;
  if (changed) touchSwarmUpdatedAtForCoordinatorWake(db, wakeId, now);
  return changed;
}

export function cancelCoveredQueuedSwarmWakes(
  db: DatabaseSync,
  swarmId: string,
  memberName: string,
  coveredUpToSeq: number,
  now: number,
): number {
  if (!Number.isFinite(coveredUpToSeq) || coveredUpToSeq < 0) return 0;
  const info = cachedPrepare(
    db,
    `UPDATE swarm_wakes
     SET status = 'cancelled', error = '已被本轮投递覆盖', finished_at = ?
     WHERE swarm_id = ? AND member_name = ? AND status = 'queued' AND to_seq <= ?`,
  ).run(now, swarmId, memberName, Math.floor(coveredUpToSeq));
  return Number(info.changes ?? 0);
}

/**
 * Atomically settle a wake, advance worker watermarks (when done), and cancel any queued wakes
 * whose to_seq is already covered by this delivery so concurrent new @mentions (to_seq > watermark) survive.
 */
export function settleSwarmWakeAndAdvanceTx(
  db: DatabaseSync,
  input: {
    wakeId: string;
    swarmId: string;
    memberName: string;
    status: 'done' | 'failed' | 'cancelled';
    now: number;
    error?: string;
    deliveredToSeq?: number;
    watermarkToSeq?: number;
    advanceMemberWatermark?: boolean;
    cancelCoveredUpToSeq?: number;
  },
): boolean {
  return runInTx(db, () => {
    const settledOk = settleSwarmWake(
      db,
      input.wakeId,
      input.status,
      input.now,
      input.error ?? '',
      input.status === 'done' ? input.deliveredToSeq : undefined,
    );
    if (!settledOk) return false;
    if (input.status === 'done') {
      if (input.advanceMemberWatermark && typeof input.watermarkToSeq === 'number' && input.watermarkToSeq > 0) {
        advanceSwarmMemberWatermarksRow(db, input.swarmId, input.memberName, input.watermarkToSeq, input.watermarkToSeq, input.now);
      }
      if (typeof input.cancelCoveredUpToSeq === 'number') {
        cancelCoveredQueuedSwarmWakes(db, input.swarmId, input.memberName, input.cancelCoveredUpToSeq, input.now);
      }
    }
    return true;
  });
}

export function cancelQueuedSwarmWakesForSwarm(db: DatabaseSync, swarmId: string, now: number): number {
  const info = cachedPrepare(
    db,
    "UPDATE swarm_wakes SET status = 'cancelled', finished_at = ? WHERE swarm_id = ? AND status = 'queued'",
  ).run(now, swarmId);
  return Number(info.changes ?? 0);
}

export function cancelQueuedSwarmWakesForMember(
  db: DatabaseSync,
  swarmId: string,
  memberName: string,
  now: number,
): number {
  const info = cachedPrepare(
    db,
    `UPDATE swarm_wakes SET status = 'cancelled', finished_at = ?
     WHERE swarm_id = ? AND member_name = ? AND status = 'queued'`,
  ).run(now, swarmId, memberName);
  return Number(info.changes ?? 0);
}

export function listSwarmIdsWithQueuedWakes(db: DatabaseSync): string[] {
  const rows = cachedPrepare(db, "SELECT DISTINCT swarm_id FROM swarm_wakes WHERE status = 'queued'").all() as {
    swarm_id: string;
  }[];
  return rows.map((row) => row.swarm_id);
}

export function getCoordinatorLastDeliveredSeq(db: DatabaseSync, swarmId: string): number {
  const row = cachedPrepare(
    db,
    `SELECT COALESCE(MAX(to_seq), 0) AS max_seq
     FROM swarm_wakes
     WHERE swarm_id = ? AND member_name = 'coordinator' AND status = 'done'`,
  ).get(swarmId) as { max_seq?: number } | undefined;
  return Number(row?.max_seq ?? 0);
}

/** 协调者运行摘要（仅从 swarm_wakes 派生，供 SwarmView/UI 展示）。 */
export function getSwarmCoordinatorWakeSummary(
  db: DatabaseSync,
  swarmId: string,
): SwarmCoordinatorWakeSummary {
  const running = cachedPrepare(
    db,
    "SELECT 1 AS hit FROM swarm_wakes WHERE swarm_id = ? AND member_name = 'coordinator' AND status = 'running' LIMIT 1",
  ).get(swarmId) as { hit?: number } | undefined;
  const latest = cachedPrepare(
    db,
    `SELECT id, status, error FROM swarm_wakes
     WHERE swarm_id = ? AND member_name = 'coordinator' AND status IN ('done', 'failed')
       AND request_id NOT LIKE '%:steer:%'
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).get(swarmId) as { id?: string; status?: string; error?: string } | undefined;
  const countRow = cachedPrepare(
    db,
    `SELECT COUNT(*) AS cnt FROM swarm_wakes
     WHERE swarm_id = ? AND member_name = 'coordinator'
       AND status IN ('running', 'done', 'failed', 'cancelled')
       AND started_at IS NOT NULL
       AND request_id NOT LIKE '%:steer:%'`,
  ).get(swarmId) as { cnt?: number } | undefined;
  const latestFailed = latest?.status === 'failed';
  return {
    status: running ? 'working' : latestFailed ? 'failed' : 'idle',
    lastError: latestFailed ? String(latest?.error ?? '') : '',
    wakeCount: Number(countRow?.cnt ?? 0),
    lastDeliveredSeq: getCoordinatorLastDeliveredSeq(db, swarmId),
    ...(latestFailed && latest?.id ? { latestFailedWakeId: String(latest.id) } : {}),
  };
}

export function recordSteeredSwarmMessage(
  db: DatabaseSync,
  input: { id: string; swarmId: string; memberName: string; seq: number; now: number },
): void {
  const requestId = `swarm:${input.swarmId}:${input.memberName}:steer:${input.seq}`;
  cachedPrepare(
    db,
    `INSERT OR IGNORE INTO swarm_wakes (
      id, swarm_id, member_name, from_seq, to_seq, urgent, status,
      request_id, runtime_task_id, error, created_at, started_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, 1, 'done', ?, '', '', ?, ?, ?)`,
  ).run(input.id, input.swarmId, input.memberName, input.seq, input.seq, requestId, input.now, input.now, input.now);
}

export function listSteeredSwarmSeqs(
  db: DatabaseSync,
  swarmId: string,
  memberName: string,
  afterSeq: number,
  upToSeq: number,
): Set<number> {
  const prefix = `swarm:${swarmId}:${memberName}:steer:%`;
  const rows = cachedPrepare(
    db,
    `SELECT from_seq FROM swarm_wakes
     WHERE swarm_id = ? AND member_name = ? AND status = 'done' AND urgent = 1
       AND from_seq = to_seq AND from_seq > ? AND from_seq <= ?
       AND request_id LIKE ?`,
  ).all(swarmId, memberName, afterSeq, upToSeq, prefix) as { from_seq: number }[];
  return new Set(rows.map((r) => Number(r.from_seq)));
}

export function listWorkingSwarmMemberRows(db: DatabaseSync): Array<{ swarmId: string; name: string }> {
  const rows = cachedPrepare(
    db,
    "SELECT swarm_id, name FROM swarm_members WHERE state = 'working'",
  ).all() as { swarm_id: string; name: string }[];
  return rows.map((r) => ({ swarmId: r.swarm_id, name: r.name }));
}
