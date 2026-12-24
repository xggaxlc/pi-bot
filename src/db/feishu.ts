import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';

/**
 * Feishu group access, step 1.
 * - `feishu_bindings`: one app per bot. `epoch` grows on every (re)binding, so work accepted under an old owner or
 *   group is recognisable and never sent there.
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

export type FeishuActivateResult = { kind: 'bound'; epoch: number; previousOwner: string } | { kind: 'lost' };

/**
 * The single UPDATE that makes a binding active. `WHERE status = 'waiting_group' AND epoch = ?` makes the first
 * qualifying group win when the owner mentions the bot in several groups at once.
 */
export function activateFeishuBinding(
  db: DatabaseSync,
  botId: string,
  owner: { openId: string; name: string },
  chat: { id: string; name: string },
  now: number,
): FeishuActivateResult {
  const before = cachedPrepare(
    db,
    "SELECT owner_open_id, epoch FROM feishu_bindings WHERE bot_id = ? AND status = 'waiting_group'",
  ).get(botId);
  if (!before) return { kind: 'lost' };
  const epoch = Number(before.epoch);
  const res = cachedPrepare(
    db,
    `UPDATE feishu_bindings SET status = 'active', epoch = epoch + 1, owner_open_id = ?, owner_name = ?,
       expected_owner_open_id = ?, chat_id = ?, chat_name = ?, last_error = '', updated_at = ?
     WHERE bot_id = ? AND status = 'waiting_group' AND epoch = ?`,
  ).run(owner.openId, owner.name, owner.openId, chat.id, chat.name, now, botId, epoch);
  if (Number(res.changes) !== 1) return { kind: 'lost' };
  cachedPrepare(db, 'DELETE FROM feishu_bind_candidates WHERE bot_id = ?').run(botId);
  return { kind: 'bound', epoch: epoch + 1, previousOwner: String(before.owner_open_id) };
}

/** Why the expected owner's @ did not bind (shown on the web); the binding keeps waiting. */
export function setFeishuWaitingError(db: DatabaseSync, botId: string, error: string, now: number): void {
  cachedPrepare(
    db,
    "UPDATE feishu_bindings SET last_error = ?, updated_at = ? WHERE bot_id = ? AND status = 'waiting_group'",
  ).run(error.slice(0, 300), now, botId);
}

/** Back to waiting. The current owner stays the expected one unless the owner is being changed. */
export function startFeishuRebind(db: DatabaseSync, botId: string, changeOwner: boolean, now: number): boolean {
  return (
    Number(
      cachedPrepare(
        db,
        `UPDATE feishu_bindings SET status = 'waiting_group',
           expected_owner_open_id = CASE WHEN ? THEN '' ELSE owner_open_id END, last_error = '', updated_at = ?
         WHERE bot_id = ?`,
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
export function resumeFeishuBinding(db: DatabaseSync, botId: string, now: number): boolean {
  return (
    Number(
      cachedPrepare(
        db,
        "UPDATE feishu_bindings SET status = 'active', last_error = '', updated_at = ? WHERE bot_id = ? AND status = 'suspended'",
      ).run(now, botId).changes,
    ) === 1
  );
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

/** Expired candidates go first, so the cap counts live ones only. Returns how many remain. */
export function pruneFeishuCandidates(db: DatabaseSync, botId: string, createdAfter: number): number {
  cachedPrepare(db, 'DELETE FROM feishu_bind_candidates WHERE bot_id = ? AND created_at <= ?').run(botId, createdAfter);
  return Number(cachedPrepare(db, 'SELECT count(*) AS n FROM feishu_bind_candidates WHERE bot_id = ?').get(botId)?.n ?? 0);
}

export function insertFeishuCandidate(db: DatabaseSync, c: FeishuCandidateRecord): boolean {
  const res = cachedPrepare(
    db,
    `INSERT OR IGNORE INTO feishu_bind_candidates
       (bot_id, message_id, chat_id, chat_name, refusal, sender_open_id, sender_name, preview, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(c.botId, c.messageId, c.chatId, c.chatName, c.refusal, c.senderOpenId, c.senderName, c.preview, c.createdAt);
  return Number(res.changes) === 1;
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
  };
}

/**
 * Durable before Feishu is acknowledged. `preset` rows (bare @, image only, binding confirmation) never reach the
 * bot: they are `ready` with a fixed outcome right away. `false` = Feishu delivered this message before.
 */
export function insertFeishuMessage(
  db: DatabaseSync,
  input: { botId: string; messageId: string; chatId: string; epoch: number; senderOpenId: string; body: string; preset?: string; now: number },
): boolean {
  const res = input.preset
    ? cachedPrepare(
      db,
      `INSERT OR IGNORE INTO feishu_messages (bot_id, message_id, chat_id, epoch, sender_open_id, body, status, outcome, ready_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
    ).run(input.botId, input.messageId, input.chatId, input.epoch, input.senderOpenId, input.body, input.preset, input.now)
    : cachedPrepare(
      db,
      'INSERT OR IGNORE INTO feishu_messages (bot_id, message_id, chat_id, epoch, sender_open_id, body) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(input.botId, input.messageId, input.chatId, input.epoch, input.senderOpenId, input.body);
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

/** Bots that still have something to submit, settle or send. */
export function listFeishuBotsWithOpenMessages(db: DatabaseSync): string[] {
  return cachedPrepare(
    db,
    "SELECT DISTINCT bot_id FROM feishu_messages WHERE status IN ('received', 'submitted', 'ready', 'sending')",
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

// ------------------------------------------------------------------ ACP wake source

/** `acp_pending_wakes.source_id` of a Feishu message: the bot is part of the key. */
export function feishuSourceId(botId: string, messageId: string): string {
  return `${botId}:${messageId}`;
}

function splitSourceId(sourceId: string): [string, string] | undefined {
  const at = sourceId.indexOf(':');
  return at > 0 ? [sourceId.slice(0, at), sourceId.slice(at + 1)] : undefined;
}

/** A persisted ACP wake stays actionable only while its message is still `submitted`; dropped or expired ones are not run. */
export function isFeishuSourceSubmitted(db: DatabaseSync, sourceId: string): boolean {
  const key = splitSourceId(sourceId);
  if (!key) return false;
  return (
    cachedPrepare(db, "SELECT 1 FROM feishu_messages WHERE bot_id = ? AND message_id = ? AND status = 'submitted' LIMIT 1")
      .get(...key) !== undefined
  );
}

/** The ACP wake was cancelled (clear queue, new topic) or could not be delivered. */
export function settleFeishuSource(db: DatabaseSync, sourceId: string, outcome: 'cancelled' | 'error', at: number): boolean {
  const key = splitSourceId(sourceId);
  if (!key) return false;
  return (
    Number(
      cachedPrepare(
        db,
        "UPDATE feishu_messages SET status = 'ready', outcome = ?, ready_at = ? WHERE bot_id = ? AND message_id = ? AND status = 'submitted'",
      ).run(outcome, at, ...key).changes,
    ) > 0
  );
}
