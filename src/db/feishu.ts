import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';

/**
 * Feishu group access, step 1.
 * - `feishu_bindings`: one app per bot. `epoch` grows on every (re)binding, so work accepted under an old owner or
 *   group is recognisable and never sent there. `topic_pending` is set together with a new owner and cleared once
 *   the main conversation has its new topic; until then nothing of the new owner runs.
 * - `feishu_bind_candidates`: @-mentions seen while waiting for a group from somebody who is not the expected
 *   owner. They never reach the bot; the logged-in web user may pick one ("this is me" / "make owner").
 * - `feishu_messages`: one row per accepted message, keyed by (bot, message) because one message can mention two
 *   bots of the same group. The reply is tracked on the same row.
 */
export function createFeishuSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS feishu_bindings (
      bot_id                 TEXT PRIMARY KEY,
      app_id                 TEXT NOT NULL UNIQUE,
      bot_open_id            TEXT NOT NULL DEFAULT '',
      expected_owner_open_id TEXT NOT NULL DEFAULT '',
      status                 TEXT NOT NULL CHECK (status IN ('waiting_group','active','suspended')),
      epoch                  INTEGER NOT NULL DEFAULT 0,
      owner_open_id          TEXT NOT NULL DEFAULT '',
      owner_name             TEXT NOT NULL DEFAULT '',
      previous_owner_open_id TEXT NOT NULL DEFAULT '',
      topic_pending          INTEGER NOT NULL DEFAULT 0,
      chat_id                TEXT NOT NULL DEFAULT '',
      chat_name              TEXT NOT NULL DEFAULT '',
      last_error             TEXT NOT NULL DEFAULT '',
      updated_at             INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS feishu_bind_candidates (
      bot_id         TEXT NOT NULL,
      message_id     TEXT NOT NULL,
      chat_id        TEXT NOT NULL,
      chat_name      TEXT NOT NULL DEFAULT '',
      refusal        TEXT NOT NULL DEFAULT '',
      sender_open_id TEXT NOT NULL,
      sender_name    TEXT NOT NULL DEFAULT '',
      preview        TEXT NOT NULL DEFAULT '',
      created_at     INTEGER NOT NULL,
      PRIMARY KEY (bot_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS feishu_messages (
      seq             INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id          TEXT NOT NULL,
      message_id      TEXT NOT NULL,
      chat_id         TEXT NOT NULL,
      epoch           INTEGER NOT NULL,
      sender_open_id  TEXT NOT NULL,
      sender_name     TEXT NOT NULL DEFAULT '',
      body            TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'received'
        CHECK (status IN ('received','submitted','ready','sending','sent','failed','unknown','dropped')),
      engine          TEXT NOT NULL DEFAULT '' CHECK (engine IN ('','native','acp')),
      gen             INTEGER NOT NULL DEFAULT 0,
      withdrawn_at    INTEGER NOT NULL DEFAULT 0,
      submitted_at    INTEGER NOT NULL DEFAULT 0,
      notice_at       INTEGER NOT NULL DEFAULT 0,
      outcome         TEXT NOT NULL DEFAULT '',
      reply_text      TEXT NOT NULL DEFAULT '',
      ready_at        INTEGER NOT NULL DEFAULT 0,
      parts_sent      INTEGER NOT NULL DEFAULT 0,
      as_new_message  INTEGER NOT NULL DEFAULT 0,
      attempts        INTEGER NOT NULL DEFAULT 0,
      ambiguous       INTEGER NOT NULL DEFAULT 0,
      first_sent_at   INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      error           TEXT NOT NULL DEFAULT '',
      created_at      INTEGER NOT NULL,
      UNIQUE (bot_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_feishu_messages_open ON feishu_messages(bot_id, status, seq);
  `);
}

// ------------------------------------------------------------------ bindings

export type FeishuBindingStatus = 'waiting_group' | 'active' | 'suspended';

export interface FeishuBindingRecord {
  botId: string;
  appId: string;
  botOpenId: string;
  expectedOwnerOpenId: string;
  status: FeishuBindingStatus;
  epoch: number;
  ownerOpenId: string;
  ownerName: string;
  topicPending: boolean;
  chatId: string;
  chatName: string;
  lastError: string;
  updatedAt: number;
}

function toBindingStatus(raw: unknown): FeishuBindingStatus {
  return raw === 'active' || raw === 'suspended' ? raw : 'waiting_group';
}

function toBinding(row: Record<string, unknown>): FeishuBindingRecord {
  return {
    botId: String(row.bot_id),
    appId: String(row.app_id),
    botOpenId: String(row.bot_open_id ?? ''),
    expectedOwnerOpenId: String(row.expected_owner_open_id ?? ''),
    status: toBindingStatus(row.status),
    epoch: Number(row.epoch ?? 0),
    ownerOpenId: String(row.owner_open_id ?? ''),
    ownerName: String(row.owner_name ?? ''),
    topicPending: Number(row.topic_pending ?? 0) === 1,
    chatId: String(row.chat_id ?? ''),
    chatName: String(row.chat_name ?? ''),
    lastError: String(row.last_error ?? ''),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function getFeishuBinding(db: DatabaseSync, botId: string): FeishuBindingRecord | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM feishu_bindings WHERE bot_id = ?').get(botId);
  return row ? toBinding(row) : undefined;
}

export function listFeishuBindings(db: DatabaseSync): FeishuBindingRecord[] {
  return cachedPrepare(db, 'SELECT * FROM feishu_bindings ORDER BY bot_id').all().map(toBinding);
}

/** A fresh app from the scan: waiting for the first @ in a group. `expectedOwnerOpenId` may be `''`. */
export function insertFeishuBinding(
  db: DatabaseSync,
  input: { botId: string; appId: string; botOpenId: string; expectedOwnerOpenId: string; now: number },
): void {
  cachedPrepare(
    db,
    `INSERT INTO feishu_bindings (bot_id, app_id, bot_open_id, expected_owner_open_id, status, updated_at)
     VALUES (?, ?, ?, ?, 'waiting_group', ?)`,
  ).run(input.botId, input.appId, input.botOpenId, input.expectedOwnerOpenId, input.now);
}

export type FeishuActivateResult = { kind: 'bound'; epoch: number } | { kind: 'lost' };

/** The message that bound the group: its words, or a fixed reply when `preset` is set. */
export type FeishuFirstMessage = Pick<FeishuMessageInput, 'messageId' | 'senderOpenId' | 'body' | 'preset'>;

/**
 * Makes a binding active, in one transaction with the message that caused it. `WHERE status = 'waiting_group'`
 * makes the first qualifying group win when the owner mentions the bot in several groups at once. A different owner
 * than the last one marks the new topic as pending in the same UPDATE, so a crash cannot separate the two.
 */
export function activateFeishuBinding(
  db: DatabaseSync,
  botId: string,
  owner: { openId: string; name: string },
  chat: { id: string; name: string },
  now: number,
  first?: FeishuFirstMessage,
): FeishuActivateResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = cachedPrepare(
      db,
      `UPDATE feishu_bindings SET status = 'active', epoch = epoch + 1,
         topic_pending = CASE
           WHEN owner_open_id NOT IN ('', ?1) OR (owner_open_id = '' AND previous_owner_open_id NOT IN ('', ?1)) THEN 1
           ELSE topic_pending END,
         owner_open_id = ?1, owner_name = ?2, previous_owner_open_id = '', expected_owner_open_id = ?1,
         chat_id = ?3, chat_name = ?4, last_error = '', updated_at = ?5
       WHERE bot_id = ?6 AND status = 'waiting_group' RETURNING epoch`,
    ).get(owner.openId, owner.name, chat.id, chat.name, now, botId);
    if (row) {
      cachedPrepare(db, 'DELETE FROM feishu_bind_candidates WHERE bot_id = ?').run(botId);
      if (first) insertFeishuMessage(db, { ...first, botId, chatId: chat.id, epoch: Number(row.epoch), now });
    }
    db.exec('COMMIT');
    return row ? { kind: 'bound', epoch: Number(row.epoch) } : { kind: 'lost' };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** The new topic of this binding is open. A binding made since then keeps its own mark; only `error` is taken back. */
export function clearFeishuTopicPending(db: DatabaseSync, botId: string, epoch: number, error: string): void {
  cachedPrepare(
    db,
    `UPDATE feishu_bindings SET topic_pending = 0, last_error = CASE WHEN last_error = ? THEN '' ELSE last_error END
     WHERE bot_id = ? AND epoch = ?`,
  ).run(error, botId, epoch);
}

/** Shown on the web while the new topic does not open; never hides another problem. */
export function setFeishuTopicError(db: DatabaseSync, botId: string, error: string): void {
  cachedPrepare(
    db,
    "UPDATE feishu_bindings SET last_error = ? WHERE bot_id = ? AND status = 'active' AND topic_pending = 1 AND last_error = ''",
  ).run(error, botId);
}

/** Why the expected owner's @ did not bind (shown on the web); the binding keeps waiting. */
export function setFeishuWaitingError(db: DatabaseSync, botId: string, error: string, now: number): void {
  cachedPrepare(
    db,
    "UPDATE feishu_bindings SET last_error = ?, updated_at = ? WHERE bot_id = ? AND status = 'waiting_group'",
  ).run(error.slice(0, 300), now, botId);
}

/**
 * Back to waiting, from `active` or `suspended` only: while already waiting, the expected owner (from the scan or an
 * earlier rebind) stays. The current owner is expected again unless the owner is being changed; then they are kept
 * only as the previous owner, to tell later whether somebody else took over.
 */
export function startFeishuRebind(db: DatabaseSync, botId: string, changeOwner: boolean, now: number): boolean {
  return (
    Number(
      cachedPrepare(
        db,
        `UPDATE feishu_bindings SET status = 'waiting_group',
           expected_owner_open_id = CASE WHEN ?1 THEN '' ELSE owner_open_id END,
           previous_owner_open_id = CASE WHEN ?1 THEN owner_open_id ELSE previous_owner_open_id END,
           owner_name = CASE WHEN ?1 THEN '' ELSE owner_name END,
           owner_open_id = CASE WHEN ?1 THEN '' ELSE owner_open_id END, last_error = '', updated_at = ?2
         WHERE bot_id = ?3 AND status IN ('active', 'suspended')`,
      ).run(changeOwner ? 1 : 0, now, botId).changes,
    ) === 1
  );
}

/** Only losing the bound group suspends the binding; another group never changes it. */
export function suspendFeishuBinding(db: DatabaseSync, botId: string, chatId: string, reason: string, now: number): boolean {
  return (
    Number(
      cachedPrepare(
        db,
        "UPDATE feishu_bindings SET status = 'suspended', last_error = ?, updated_at = ? WHERE bot_id = ? AND status = 'active' AND chat_id = ?",
      ).run(reason.slice(0, 300), now, botId, chatId).changes,
    ) === 1
  );
}

/** The bot is back in the bound group (the caller checked it): same owner, group and epoch as before. */
export function resumeFeishuBinding(db: DatabaseSync, botId: string, now: number): void {
  cachedPrepare(
    db,
    "UPDATE feishu_bindings SET status = 'active', last_error = '', updated_at = ? WHERE bot_id = ? AND status = 'suspended'",
  ).run(now, botId);
}

/** The owner renamed themselves in Feishu: display only, the role keeps following the open_id. */
export function updateFeishuOwnerName(db: DatabaseSync, botId: string, ownerOpenId: string, name: string): void {
  cachedPrepare(
    db,
    'UPDATE feishu_bindings SET owner_name = ? WHERE bot_id = ? AND owner_open_id = ? AND owner_name <> ?',
  ).run(name, botId, ownerOpenId, name);
}

/** Unbinding or deleting the bot: every row of every table goes. */
export function deleteFeishuBot(db: DatabaseSync, botId: string): void {
  cachedPrepare(db, 'DELETE FROM feishu_messages WHERE bot_id = ?').run(botId);
  cachedPrepare(db, 'DELETE FROM feishu_bind_candidates WHERE bot_id = ?').run(botId);
  cachedPrepare(db, 'DELETE FROM feishu_bindings WHERE bot_id = ?').run(botId);
}

// ------------------------------------------------------------------ candidates

export interface FeishuCandidateRecord {
  botId: string;
  messageId: string;
  chatId: string;
  chatName: string;
  refusal: string;
  senderOpenId: string;
  senderName: string;
  preview: string;
  createdAt: number;
}

function toCandidate(row: Record<string, unknown>): FeishuCandidateRecord {
  return {
    botId: String(row.bot_id),
    messageId: String(row.message_id),
    chatId: String(row.chat_id),
    chatName: String(row.chat_name ?? ''),
    refusal: String(row.refusal ?? ''),
    senderOpenId: String(row.sender_open_id),
    senderName: String(row.sender_name ?? ''),
    preview: String(row.preview ?? ''),
    createdAt: Number(row.created_at),
  };
}

/**
 * One candidate per sender, the newest, and at most `max` in all: the oldest goes first, so nobody can fill the list.
 * `false` = this message is already listed.
 */
export function putFeishuCandidate(db: DatabaseSync, c: FeishuCandidateRecord, max: number): boolean {
  if (cachedPrepare(db, 'SELECT 1 FROM feishu_bind_candidates WHERE bot_id = ? AND message_id = ?').get(c.botId, c.messageId)) return false;
  cachedPrepare(db, 'DELETE FROM feishu_bind_candidates WHERE bot_id = ? AND sender_open_id = ?').run(c.botId, c.senderOpenId);
  cachedPrepare(
    db,
    `DELETE FROM feishu_bind_candidates WHERE bot_id = ?1 AND rowid NOT IN
       (SELECT rowid FROM feishu_bind_candidates WHERE bot_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2)`,
  ).run(c.botId, max - 1);
  cachedPrepare(
    db,
    `INSERT INTO feishu_bind_candidates
       (bot_id, message_id, chat_id, chat_name, refusal, sender_open_id, sender_name, preview, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(c.botId, c.messageId, c.chatId, c.chatName, c.refusal, c.senderOpenId, c.senderName, c.preview, c.createdAt);
  return true;
}

/** Names and the group check arrive after the candidate is listed. It may be gone by then. */
export function describeFeishuCandidate(
  db: DatabaseSync,
  c: Pick<FeishuCandidateRecord, 'botId' | 'messageId' | 'senderName' | 'chatName' | 'refusal'>,
): void {
  cachedPrepare(
    db,
    'UPDATE feishu_bind_candidates SET sender_name = ?, chat_name = ?, refusal = ? WHERE bot_id = ? AND message_id = ?',
  ).run(c.senderName, c.chatName, c.refusal, c.botId, c.messageId);
}

export function listFeishuCandidates(db: DatabaseSync, botId: string, createdAfter: number): FeishuCandidateRecord[] {
  return cachedPrepare(
    db,
    'SELECT * FROM feishu_bind_candidates WHERE bot_id = ? AND created_at > ? ORDER BY created_at DESC',
  ).all(botId, createdAfter).map(toCandidate);
}

export function getFeishuCandidate(
  db: DatabaseSync,
  botId: string,
  messageId: string,
  createdAfter: number,
): FeishuCandidateRecord | undefined {
  const row = cachedPrepare(
    db,
    'SELECT * FROM feishu_bind_candidates WHERE bot_id = ? AND message_id = ? AND created_at > ?',
  ).get(botId, messageId, createdAfter);
  return row ? toCandidate(row) : undefined;
}

export function deleteFeishuCandidate(db: DatabaseSync, botId: string, messageId: string): boolean {
  return (
    Number(
      cachedPrepare(db, 'DELETE FROM feishu_bind_candidates WHERE bot_id = ? AND message_id = ?').run(botId, messageId).changes,
    ) === 1
  );
}

// ------------------------------------------------------------------ messages

export type FeishuMessageStatus = 'received' | 'submitted' | 'ready' | 'sending' | 'sent' | 'failed' | 'unknown' | 'dropped';
export type FeishuEngine = '' | 'native' | 'acp';

export interface FeishuMessageRecord {
  seq: number;
  botId: string;
  messageId: string;
  chatId: string;
  epoch: number;
  senderOpenId: string;
  senderName: string;
  body: string;
  status: FeishuMessageStatus;
  engine: FeishuEngine;
  gen: number;
  withdrawnAt: number;
  submittedAt: number;
  noticeAt: number;
  outcome: string;
  replyText: string;
  readyAt: number;
  partsSent: number;
  asNewMessage: boolean;
  attempts: number;
  ambiguous: boolean;
  firstSentAt: number;
  nextAttemptAt: number;
  error: string;
  createdAt: number;
}

export interface FeishuMessageInput {
  botId: string;
  messageId: string;
  chatId: string;
  epoch: number;
  senderOpenId: string;
  body: string;
  preset?: string;
  now: number;
}

const MESSAGE_STATUSES: readonly string[] = ['received', 'submitted', 'ready', 'sending', 'sent', 'failed', 'unknown', 'dropped'];

function toMessage(row: Record<string, unknown>): FeishuMessageRecord {
  const status = String(row.status);
  const engine = String(row.engine ?? '');
  return {
    seq: Number(row.seq),
    botId: String(row.bot_id),
    messageId: String(row.message_id),
    chatId: String(row.chat_id),
    epoch: Number(row.epoch),
    senderOpenId: String(row.sender_open_id),
    senderName: String(row.sender_name ?? ''),
    body: String(row.body ?? ''),
    status: (MESSAGE_STATUSES.includes(status) ? status : 'failed') as FeishuMessageStatus,
    engine: engine === 'native' || engine === 'acp' ? engine : '',
    gen: Number(row.gen ?? 0),
    withdrawnAt: Number(row.withdrawn_at ?? 0),
    submittedAt: Number(row.submitted_at ?? 0),
    noticeAt: Number(row.notice_at ?? 0),
    outcome: String(row.outcome ?? ''),
    replyText: String(row.reply_text ?? ''),
    readyAt: Number(row.ready_at ?? 0),
    partsSent: Number(row.parts_sent ?? 0),
    asNewMessage: Number(row.as_new_message ?? 0) === 1,
    attempts: Number(row.attempts ?? 0),
    ambiguous: Number(row.ambiguous ?? 0) === 1,
    firstSentAt: Number(row.first_sent_at ?? 0),
    nextAttemptAt: Number(row.next_attempt_at ?? 0),
    error: String(row.error ?? ''),
    createdAt: Number(row.created_at),
  };
}

/**
 * Durable before Feishu is acknowledged. `preset` rows (bare @, image only, binding confirmation) never reach the
 * bot: they are `ready` with a fixed outcome right away. `false` = Feishu delivered this message before.
 */
export function insertFeishuMessage(db: DatabaseSync, input: FeishuMessageInput): boolean {
  const res = cachedPrepare(
    db,
    `INSERT OR IGNORE INTO feishu_messages
       (bot_id, message_id, chat_id, epoch, sender_open_id, body, created_at, status, outcome, ready_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.botId, input.messageId, input.chatId, input.epoch, input.senderOpenId, input.body, input.now,
    input.preset ? 'ready' : 'received', input.preset ?? '', input.preset ? input.now : 0,
  );
  return Number(res.changes) === 1;
}

export function getFeishuMessage(db: DatabaseSync, botId: string, messageId: string): FeishuMessageRecord | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM feishu_messages WHERE bot_id = ? AND message_id = ?').get(botId, messageId);
  return row ? toMessage(row) : undefined;
}

export function listFeishuMessages(
  db: DatabaseSync,
  botId: string,
  statuses: readonly FeishuMessageStatus[],
): FeishuMessageRecord[] {
  return cachedPrepare(
    db,
    'SELECT * FROM feishu_messages WHERE bot_id = ? AND status IN (SELECT value FROM json_each(?)) ORDER BY seq',
  ).all(botId, JSON.stringify(statuses)).map(toMessage);
}

/** Bots that still have something to submit, settle or send, or a new topic to open. */
export function listFeishuBotsWithOpenMessages(db: DatabaseSync): string[] {
  return cachedPrepare(
    db,
    `SELECT bot_id FROM feishu_messages WHERE status IN ('received', 'submitted', 'ready', 'sending')
     UNION SELECT bot_id FROM feishu_bindings WHERE topic_pending = 1 AND status = 'active'`,
  ).all().map((row) => String(row.bot_id));
}

type MessagePatch = Partial<{
  status: FeishuMessageStatus;
  engine: FeishuEngine;
  senderName: string;
  gen: number;
  withdrawnAt: number;
  submittedAt: number;
  noticeAt: number;
  outcome: string;
  replyText: string;
  readyAt: number;
  partsSent: number;
  asNewMessage: boolean;
  attempts: number;
  ambiguous: boolean;
  firstSentAt: number;
  nextAttemptAt: number;
  error: string;
}>;

const PATCH_COLUMNS: Record<keyof MessagePatch, string> = {
  status: 'status',
  engine: 'engine',
  senderName: 'sender_name',
  gen: 'gen',
  withdrawnAt: 'withdrawn_at',
  submittedAt: 'submitted_at',
  noticeAt: 'notice_at',
  outcome: 'outcome',
  replyText: 'reply_text',
  readyAt: 'ready_at',
  partsSent: 'parts_sent',
  asNewMessage: 'as_new_message',
  attempts: 'attempts',
  ambiguous: 'ambiguous',
  firstSentAt: 'first_sent_at',
  nextAttemptAt: 'next_attempt_at',
  error: 'error',
};

/**
 * Compare-and-set on one row: applies `patch` only while the row still matches `where` (status, and the generation
 * when given). Every state change goes through here, so two passes can never both move the same row.
 */
export function updateFeishuMessage(
  db: DatabaseSync,
  key: { botId: string; messageId: string },
  where: { status: FeishuMessageStatus; gen?: number },
  patch: MessagePatch,
): boolean {
  const sets: string[] = [];
  const values: Array<string | number> = [];
  for (const [name, value] of Object.entries(patch) as Array<[keyof MessagePatch, MessagePatch[keyof MessagePatch]]>) {
    if (value === undefined) continue;
    sets.push(`${PATCH_COLUMNS[name]} = ?`);
    values.push(typeof value === 'boolean' ? (value ? 1 : 0) : name === 'error' ? String(value).slice(0, 300) : value);
  }
  if (sets.length === 0) return false;
  const gen = where.gen === undefined ? '' : ' AND gen = ?';
  const sql = `UPDATE feishu_messages SET ${sets.join(', ')} WHERE bot_id = ? AND message_id = ? AND status = ?${gen}`;
  const args = [...values, key.botId, key.messageId, where.status, ...(where.gen === undefined ? [] : [where.gen])];
  return Number(cachedPrepare(db, sql).run(...args).changes) === 1;
}

/** The withdrawal mark of the current generation (0 clears it). */
export function setFeishuWithdrawn(db: DatabaseSync, botId: string, messageId: string, gen: number, at: number): void {
  cachedPrepare(db, 'UPDATE feishu_messages SET withdrawn_at = ? WHERE bot_id = ? AND message_id = ? AND gen = ?')
    .run(at, botId, messageId, gen);
}

/** A send that was in flight when the process died has an unknown result: retry it with the same uuid. */
export function resetFeishuSendingOnBoot(db: DatabaseSync): void {
  db.exec("UPDATE feishu_messages SET status = 'ready', ambiguous = 1, next_attempt_at = 0 WHERE status = 'sending'");
}

/** Finished messages and stale candidates of all bots. Unfinished messages stay, however old. Returns how many went. */
export function pruneFeishu(db: DatabaseSync, before: { messages: number; candidates: number }): number {
  const messages = cachedPrepare(
    db,
    "DELETE FROM feishu_messages WHERE created_at < ? AND status IN ('sent', 'failed', 'unknown', 'dropped')",
  ).run(before.messages);
  const candidates = cachedPrepare(db, 'DELETE FROM feishu_bind_candidates WHERE created_at <= ?').run(before.candidates);
  return Number(messages.changes) + Number(candidates.changes);
}

// ------------------------------------------------------------------ ACP wake source

/** `<bot>:<message>`: `acp_pending_wakes.source_id`, and the middle of the request id. */
export function feishuSourceId(botId: string, messageId: string): string {
  return `${botId}:${messageId}`;
}

/** Feishu message ids never contain `:`, bot ids might: split at the last one. */
export function splitFeishuSourceId(sourceId: string): [botId: string, messageId: string] | undefined {
  const at = sourceId.lastIndexOf(':');
  return at > 0 ? [sourceId.slice(0, at), sourceId.slice(at + 1)] : undefined;
}

/**
 * A persisted ACP wake stays actionable only while its message is still `submitted` under the current binding: a
 * wake accepted for an earlier owner or group is not run, not even right after a crash in the middle of a rebind.
 */
export function isFeishuSourceSubmitted(db: DatabaseSync, sourceId: string): boolean {
  const key = splitFeishuSourceId(sourceId);
  if (!key) return false;
  return (
    cachedPrepare(
      db,
      `SELECT 1 FROM feishu_messages m JOIN feishu_bindings b ON b.bot_id = m.bot_id
       WHERE m.bot_id = ? AND m.message_id = ? AND m.status = 'submitted' AND m.engine = 'acp'
         AND b.status = 'active' AND b.epoch = m.epoch AND b.chat_id = m.chat_id LIMIT 1`,
    ).get(...key) !== undefined
  );
}

/** The bot left ACP while this message was queued there: back to intake, which submits it to the native engine. */
export function releaseFeishuSource(db: DatabaseSync, sourceId: string): void {
  const key = splitFeishuSourceId(sourceId);
  if (!key) return;
  cachedPrepare(
    db,
    "UPDATE feishu_messages SET status = 'received' WHERE bot_id = ? AND message_id = ? AND status = 'submitted' AND engine = 'acp'",
  ).run(...key);
}

/** The ACP wake was cancelled (clear queue, new topic) or could not be delivered. */
export function settleFeishuSource(db: DatabaseSync, sourceId: string, outcome: 'cancelled' | 'error', at: number): boolean {
  const key = splitFeishuSourceId(sourceId);
  if (!key) return false;
  return (
    Number(
      cachedPrepare(
        db,
        "UPDATE feishu_messages SET status = 'ready', outcome = ?, ready_at = ? WHERE bot_id = ? AND message_id = ? AND status = 'submitted' AND engine = 'acp'",
      ).run(outcome, at, ...key).changes,
    ) > 0
  );
}
