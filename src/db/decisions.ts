import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';
import type {
  StoredWorkDecisionClosedReason,
  WorkDecision,
  WorkDecisionAnswer,
  WorkDecisionQuestionAnswer,
} from '../domain/types.js';

function decodeStoredOption(raw: unknown): {
  optionId?: string;
  optionIds?: string[];
  answers?: WorkDecisionQuestionAnswer[];
} {
  const value = raw === null || raw === undefined ? '' : String(raw);
  if (!value) return {};
  if (value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value) as { answers?: unknown };
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.answers)) {
        const answers = parsed.answers.filter(
          (item): item is WorkDecisionQuestionAnswer =>
            Boolean(item) && typeof item === 'object' && typeof (item as { questionId?: unknown }).questionId === 'string',
        );
        return answers.length > 0 ? { answers } : {};
      }
    } catch {
      // Malformed JSON falls back to literal optionId.
    }
  }
  if (value.startsWith('[')) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        const optionIds = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
        return optionIds.length > 0 ? { optionIds } : {};
      }
    } catch {
      // Malformed JSON falls back to literal optionId.
    }
  }
  return { optionId: value };
}

function encodeStoredOption(answer: {
  optionId?: string;
  optionIds?: string[];
  answers?: WorkDecisionQuestionAnswer[];
}): string {
  if (answer.answers && answer.answers.length > 0) {
    return JSON.stringify({ answers: answer.answers });
  }
  if (answer.optionIds && answer.optionIds.length > 0) {
    return JSON.stringify(answer.optionIds);
  }
  return answer.optionId ?? '';
}

function sameOptionIds(a?: readonly string[], b?: readonly string[]): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every((id, index) => id === right[index]);
}

function sameSingleAnswer(
  a: { optionId?: string; optionIds?: string[]; text?: string },
  b: { optionId?: string; optionIds?: string[]; text?: string },
): boolean {
  return (a.optionId ?? '') === (b.optionId ?? '') && (a.text ?? '') === (b.text ?? '') && sameOptionIds(a.optionIds, b.optionIds);
}

function sameQuestionAnswers(
  a?: readonly WorkDecisionQuestionAnswer[],
  b?: readonly WorkDecisionQuestionAnswer[],
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  if (left.length === 0) return true;
  const byId = new Map(right.map((item) => [item.questionId, item]));
  if (byId.size !== right.length) return false;
  return left.every((item) => {
    const other = byId.get(item.questionId);
    return other ? sameSingleAnswer(item, other) : false;
  });
}

export function sameDecisionAnswer(
  a: { optionId?: string; optionIds?: string[]; text?: string; answers?: WorkDecisionQuestionAnswer[] },
  b: { optionId?: string; optionIds?: string[]; text?: string; answers?: WorkDecisionQuestionAnswer[] },
): boolean {
  return sameSingleAnswer(a, b) && sameQuestionAnswers(a.answers, b.answers);
}

/** The one column value behind `storedClosedReason`; anything else in there is treated as「没关」. */
function storedClosedReasonOf(raw: unknown): StoredWorkDecisionClosedReason | undefined {
  const value = String(raw ?? '');
  if (value === 'superseded') return 'superseded';
  if (value === 'answered_by_text') return 'answered_by_text';
  return undefined;
}

export function toWorkDecision(row: Record<string, unknown>): WorkDecision {
  const answeredAt = row.answered_at === null || row.answered_at === undefined ? undefined : Number(row.answered_at);
  const optionChoice = decodeStoredOption(row.answer_option_id);
  const text = row.answer_text === null || row.answer_text === undefined ? '' : String(row.answer_text);
  const storedClosedReason = storedClosedReasonOf(row.closed_reason);
  return {
    progressId: String(row.progress_id),
    workId: String(row.work_id),
    parentConversationId: String(row.parent_conversation_id),
    askerConversationId: String(row.asker_conversation_id),
    ...(storedClosedReason ? { storedClosedReason } : {}),
    answer:
      answeredAt === undefined
        ? undefined
        : { ...optionChoice, ...(text ? { text } : {}), at: answeredAt },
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
  optionIds?: string[];
  text?: string;
  answers?: WorkDecisionQuestionAnswer[];
  at: number;
}

export interface AnswerWorkDecisionResult {
  status: 'inserted' | 'same' | 'other';
  answer?: WorkDecisionAnswer;
}

/** One decision card. The primary key is the `app.work-progress` entry id, without any prefix. */
export function insertWorkDecision(db: DatabaseSync, row: InsertWorkDecisionInput): void {
  cachedPrepare(
    db,
    `INSERT INTO work_decisions (
       progress_id, work_id, parent_conversation_id, asker_conversation_id, created_at
     ) VALUES (?, ?, ?, ?, ?)`,
  ).run(row.progressId, row.workId, row.parentConversationId, row.askerConversationId, row.createdAt);
}

export function getWorkDecision(db: DatabaseSync, progressId: string): WorkDecision | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM work_decisions WHERE progress_id = ?').get(progressId) as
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
  const result = cachedPrepare(
    db,
    `UPDATE work_decisions SET closed_reason = 'superseded'
       WHERE work_id = ? AND progress_id <> ? AND answered_at IS NULL AND closed_reason = ''`,
  ).run(workId, keepProgressId);
  return Number(result.changes ?? 0);
}

export interface ClosedWorkDecision {
  progressId: string;
  workId: string;
  parentConversationId: string;
}

/**
 * Close every still-open, unanswered decision card of one work item (e.g. swarm resume): mark them
 * `superseded` and return the rows so callers can broadcast `decision_resolved`.
 */
export function closeOpenWorkDecisions(db: DatabaseSync, workId: string): ClosedWorkDecision[] {
  const rows = cachedPrepare(
    db,
    `UPDATE work_decisions SET closed_reason = 'superseded'
       WHERE work_id = ? AND answered_at IS NULL AND closed_reason = ''
       RETURNING progress_id, work_id, parent_conversation_id`,
  ).all(workId) as unknown as Array<{ progress_id: unknown; work_id: unknown; parent_conversation_id: unknown }>;
  return rows.map((row) => ({
    progressId: String(row.progress_id),
    workId: String(row.work_id),
    parentConversationId: String(row.parent_conversation_id),
  }));
}

/** List still-open, unanswered decision cards of one work item without closing them (for terminal status broadcasts). */
export function listOpenWorkDecisions(db: DatabaseSync, workId: string): ClosedWorkDecision[] {
  const rows = cachedPrepare(
    db,
    `SELECT progress_id, work_id, parent_conversation_id FROM work_decisions
       WHERE work_id = ? AND answered_at IS NULL AND closed_reason = ''`,
  ).all(workId) as unknown as Array<{ progress_id: unknown; work_id: unknown; parent_conversation_id: unknown }>;
  return rows.map((row) => ({
    progressId: String(row.progress_id),
    workId: String(row.work_id),
    parentConversationId: String(row.parent_conversation_id),
  }));
}

export interface ClosedByTextDecision {
  progressId: string;
  workId: string;
}

/**
 * 用户在卡片所在会话里发了一条消息：这个会话里还 open 的卡一律算「已经用文字回复了」（D239）。
 *
 * 用户真实行为优先于卡片交互：卡片挂在那儿的时候，用户直接在对话框里把话说了，PM 也照着做了 —— 界面再留着
 * 「待你选择」就是骗人。只认 `parent_conversation_id`（卡片画在哪个会话），所以别的会话的卡不受影响；
 * 已经答过的卡不动（答案才是记录）。
 *
 * 返回被关掉的卡（`length` 就是条数）：调用方还要按 `progressId` / `workId` 广播 `decision_resolved`，
 * 光给个 count 就得多查一次。
 */
export function closeOpenDecisionsAnsweredByText(db: DatabaseSync, parentConversationId: string): ClosedByTextDecision[] {
  const rows = cachedPrepare(
    db,
    `UPDATE work_decisions SET closed_reason = 'answered_by_text'
       WHERE parent_conversation_id = ? AND answered_at IS NULL AND closed_reason = ''
         AND work_id NOT LIKE 'swcoord:%'
       RETURNING progress_id, work_id`,
  ).all(parentConversationId) as unknown as Array<{ progress_id: unknown; work_id: unknown }>;
  return rows.map((row) => ({ progressId: String(row.progress_id), workId: String(row.work_id) }));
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
    const row = cachedPrepare(
      db,
      'SELECT answer_option_id, answer_text, answered_at FROM work_decisions WHERE progress_id = ?',
    ).get(progressId) as { answer_option_id?: unknown; answer_text?: unknown; answered_at?: unknown } | undefined;
    if (!row) {
      db.exec('ROLLBACK');
      return undefined;
    }
    if (row.answered_at !== null && row.answered_at !== undefined) {
      const optionChoice = decodeStoredOption(row.answer_option_id);
      const existingText = String(row.answer_text ?? '');
      const existing: WorkDecisionAnswer = {
        ...optionChoice,
        ...(existingText ? { text: existingText } : {}),
        at: Number(row.answered_at),
      };
      const same = sameDecisionAnswer(existing, answer);
      db.exec('COMMIT');
      return { status: same ? 'same' : 'other', answer: existing };
    }
    cachedPrepare(
      db,
      `UPDATE work_decisions SET answer_option_id = ?, answer_text = ?, answered_at = ? WHERE progress_id = ?`,
    ).run(encodeStoredOption(answer), answer.text ?? '', answer.at, progressId);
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

/** Roll back the answer columns when delivery (`submit`) throws, keeping the card row for retries. */
export function clearWorkDecisionAnswer(db: DatabaseSync, progressId: string): void {
  cachedPrepare(
    db,
    `UPDATE work_decisions SET answer_option_id = '', answer_text = '', answered_at = NULL WHERE progress_id = ?`,
  ).run(progressId);
}

/** Roll back a card whose answer could not be delivered (`submit` threw). */
export function deleteWorkDecision(db: DatabaseSync, progressId: string): void {
  cachedPrepare(db, 'DELETE FROM work_decisions WHERE progress_id = ?').run(progressId);
}

/** Last time a `progress` / `plan_change` was written for this bucket, or `undefined`. */
export function lastProgressAt(db: DatabaseSync, bucket: string): number | undefined {
  const row = cachedPrepare(db, 'SELECT last_at FROM work_progress_rate WHERE bucket = ?').get(bucket) as
    | { last_at?: unknown }
    | undefined;
  return row === undefined ? undefined : Number(row.last_at);
}

export function markProgressAt(db: DatabaseSync, bucket: string, at: number): void {
  cachedPrepare(
    db,
    `INSERT INTO work_progress_rate (bucket, last_at) VALUES (?, ?)
     ON CONFLICT(bucket) DO UPDATE SET last_at = excluded.last_at`,
  ).run(bucket, at);
}

/** 主对话上还有未回答、未关闭的决定卡（只认 `work_id` 以 `dm:` 开头的卡，避免把已结束工单留下的卡算进来）。 */
export function hasOpenDmDecisionOnConversation(db: DatabaseSync, parentConversationId: string, after = -1): boolean {
  const row = cachedPrepare(
    db,
    `SELECT 1 FROM work_decisions
       WHERE parent_conversation_id = ? AND work_id LIKE 'dm:%' AND answered_at IS NULL AND closed_reason = '' AND created_at > ?
       LIMIT 1`,
  ).get(parentConversationId, after) as Record<string, unknown> | undefined;
  return row !== undefined;
}
