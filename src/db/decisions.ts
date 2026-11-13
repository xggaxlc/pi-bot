import type { DatabaseSync } from 'node:sqlite';
import type { WorkDecision, WorkDecisionAnswer } from '../domain/types.js';

export function toWorkDecision(row: Record<string, unknown>): WorkDecision {
  const answeredAt = row.answered_at === null || row.answered_at === undefined ? undefined : Number(row.answered_at);
  const optionId = row.answer_option_id === null || row.answer_option_id === undefined ? '' : String(row.answer_option_id);
  const text = row.answer_text === null || row.answer_text === undefined ? '' : String(row.answer_text);
  return {
    progressId: String(row.progress_id),
    workId: String(row.work_id),
    parentConversationId: String(row.parent_conversation_id),
    askerConversationId: String(row.asker_conversation_id),
    superseded: String(row.closed_reason ?? '') === 'superseded',
    answer:
      answeredAt === undefined
        ? undefined
        : { ...(optionId ? { optionId } : {}), ...(text ? { text } : {}), at: answeredAt },
    createdAt: Number(row.created_at),
  };
}

export interface InsertWorkDecisionInput {
  progressId: string;
  workId: string;
  parentConversationId: string;
  askerConversationId: string;
  createdAt: number;
}

export interface WorkDecisionAnswerInput {
  optionId?: string;
  text?: string;
  at: number;
}

export interface AnswerWorkDecisionResult {
  status: 'inserted' | 'same' | 'other';
  answer?: WorkDecisionAnswer;
}

/** One decision card. The primary key is the `app.work-progress` entry id, without any prefix. */
export function insertWorkDecision(db: DatabaseSync, row: InsertWorkDecisionInput): void {
  db.prepare(
    `INSERT INTO work_decisions (
       progress_id, work_id, parent_conversation_id, asker_conversation_id, created_at
     ) VALUES (?, ?, ?, ?, ?)`,
  ).run(row.progressId, row.workId, row.parentConversationId, row.askerConversationId, row.createdAt);
}

export function getWorkDecision(db: DatabaseSync, progressId: string): WorkDecision | undefined {
  const row = db.prepare('SELECT * FROM work_decisions WHERE progress_id = ?').get(progressId) as
    | Record<string, unknown>
    | undefined;
  return row ? toWorkDecision(row) : undefined;
}

/**
 * A newer decision on the same work replaces the unanswered ones: mark them `superseded`.
 *
 * An answered row is never touched (the answer is the record). Returns the number of rows closed; the caller
 * logs a failure instead of failing `report_to_user`.
 */
export function supersedeWorkDecisions(db: DatabaseSync, workId: string, keepProgressId: string): number {
  const result = db
    .prepare(
      `UPDATE work_decisions SET closed_reason = 'superseded'
       WHERE work_id = ? AND progress_id <> ? AND answered_at IS NULL AND closed_reason = ''`,
    )
    .run(workId, keepProgressId);
  return Number(result.changes ?? 0);
}

/**
 * Record an answer inside one `BEGIN IMMEDIATE`, so 「读已有答案 → 没有就写」 is one step across processes.
 *
 * The row keeps its first answer forever: a second, different answer comes back `other` (409) instead of
 * overwriting. `undefined` = no such card.
 */
export function answerWorkDecision(
  db: DatabaseSync,
  progressId: string,
  answer: WorkDecisionAnswerInput,
): AnswerWorkDecisionResult | undefined {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .prepare('SELECT answer_option_id, answer_text, answered_at FROM work_decisions WHERE progress_id = ?')
      .get(progressId) as { answer_option_id?: unknown; answer_text?: unknown; answered_at?: unknown } | undefined;
    if (!row) {
      db.exec('ROLLBACK');
      return undefined;
    }
    if (row.answered_at !== null && row.answered_at !== undefined) {
      const existing: WorkDecisionAnswer = {
        ...(String(row.answer_option_id ?? '') ? { optionId: String(row.answer_option_id) } : {}),
        ...(String(row.answer_text ?? '') ? { text: String(row.answer_text) } : {}),
        at: Number(row.answered_at),
      };
      const same = (existing.optionId ?? '') === (answer.optionId ?? '') && (existing.text ?? '') === (answer.text ?? '');
      db.exec('COMMIT');
      return { status: same ? 'same' : 'other', answer: existing };
    }
    db.prepare(
      `UPDATE work_decisions SET answer_option_id = ?, answer_text = ?, answered_at = ? WHERE progress_id = ?`,
    ).run(answer.optionId ?? '', answer.text ?? '', answer.at, progressId);
    db.exec('COMMIT');
    return { status: 'inserted', answer: { ...answer } };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction is already gone; the original error is the one worth reporting.
    }
    throw error;
  }
}

/** Roll back a card whose answer could not be delivered (`submit` threw). */
export function deleteWorkDecision(db: DatabaseSync, progressId: string): void {
  db.prepare('DELETE FROM work_decisions WHERE progress_id = ?').run(progressId);
}

/** Last time a `progress` / `plan_change` was written for this bucket, or `undefined`. */
export function lastProgressAt(db: DatabaseSync, bucket: string): number | undefined {
  const row = db.prepare('SELECT last_at FROM work_progress_rate WHERE bucket = ?').get(bucket) as
    | { last_at?: unknown }
    | undefined;
  return row === undefined ? undefined : Number(row.last_at);
}

export function markProgressAt(db: DatabaseSync, bucket: string, at: number): void {
  db.prepare(
    `INSERT INTO work_progress_rate (bucket, last_at) VALUES (?, ?)
     ON CONFLICT(bucket) DO UPDATE SET last_at = excluded.last_at`,
  ).run(bucket, at);
}
