import type { DatabaseSync } from 'node:sqlite';

/**
 * Feishu group access schema inside `feishu.db` (isolated plugin storage).
 * - `feishu_bindings`: one app per bot. `epoch` grows on every (re)binding, so work accepted under an old owner or
 *   group is recognisable and never sent there. `topic_pending` is set together with a new owner and cleared once
 *   the main conversation has its new topic; until then nothing of the new owner runs.
 * - `feishu_bind_candidates`: @-mentions seen while waiting for a group from somebody who is not the expected
 *   owner. They never reach the bot; the logged-in web user may pick one ("this is me" / "make owner").
 * - `feishu_messages`: one row per accepted message, keyed by (bot, message) because one message can mention two
 *   bots of the same group. The reply is tracked on the same row.
 * - `feishu_outbox`: messages the bot sent on its own, one row per tool call, written before sending.
 * - `feishu_sent`: what the bot said in the group, to recognise a quote of it.
 * - `feishu_app_credentials`: non-secret app metadata (`app_id`, `owner_open_id`, `enabled_*`). Raw `appSecret`
 *   lives exclusively in `ctx.secrets.scoped('feishu')`.
 * - `feishu_meta`: key-value markers (e.g. `migrated_v1 = '1'`).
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
      access_mode            TEXT NOT NULL DEFAULT 'owner' CHECK (access_mode IN ('owner','everyone')),
      warnings               TEXT NOT NULL DEFAULT '{}',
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
      image_keys      TEXT NOT NULL DEFAULT '[]',
      saved_images    TEXT NOT NULL DEFAULT '[]',
      parent_id       TEXT NOT NULL DEFAULT '',
      created_at      INTEGER NOT NULL,
      UNIQUE (bot_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_feishu_messages_open ON feishu_messages(bot_id, status, seq);
    CREATE TABLE IF NOT EXISTS feishu_outbox (
      bot_id     TEXT NOT NULL,
      request_id TEXT NOT NULL,
      chat_id    TEXT NOT NULL,
      epoch      INTEGER NOT NULL,
      status     TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending','sent','failed','unknown')),
      text       TEXT NOT NULL DEFAULT '',
      image_name TEXT NOT NULL DEFAULT '',
      parts_sent INTEGER NOT NULL DEFAULT 0,
      error      TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (bot_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_feishu_outbox_recent ON feishu_outbox(bot_id, created_at);
    CREATE TABLE IF NOT EXISTS feishu_sent (
      bot_id     TEXT NOT NULL,
      message_id TEXT NOT NULL,
      chat_id    TEXT NOT NULL,
      epoch      INTEGER NOT NULL,
      text       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (bot_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS feishu_app_credentials (
      bot_id           TEXT PRIMARY KEY,
      app_id           TEXT NOT NULL,
      owner_open_id    TEXT NOT NULL DEFAULT '',
      enabled_hostname TEXT NOT NULL DEFAULT '',
      enabled_data_dir TEXT NOT NULL DEFAULT '',
      updated_at       INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS feishu_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}
