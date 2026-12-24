import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';

/** One segment the bot sent to the bound group, kept for 30 days so a quote of it can be recognised. */
export interface FeishuSentInput {
  botId: string;
  messageId: string;
  chatId: string;
  epoch: number;
  text: string;
  createdAt: number;
}

/** Idempotent: Feishu's message id is the key, so a repeated send record never creates a second row. */
export function rememberFeishuSent(db: DatabaseSync, sent: FeishuSentInput): void {
  cachedPrepare(
    db,
    'INSERT OR IGNORE INTO feishu_sent (bot_id, message_id, chat_id, epoch, text, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(sent.botId, sent.messageId, sent.chatId, sent.epoch, sent.text, sent.createdAt);
}

/** Only text sent under this exact binding (bot, group, epoch) and still within the retention window. */
export function feishuSentText(
  db: DatabaseSync,
  key: { botId: string; chatId: string; epoch: number; messageId: string },
  oldest: number,
): string | undefined {
  const row = cachedPrepare(
    db,
    'SELECT text FROM feishu_sent WHERE bot_id = ? AND chat_id = ? AND epoch = ? AND message_id = ? AND created_at >= ?',
  ).get(key.botId, key.chatId, key.epoch, key.messageId, oldest);
  return row ? String(row.text) : undefined;
}
