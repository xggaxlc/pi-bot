import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';

/** Members the owner let in, besides themselves. Emptied with every new binding (`feishu.ts`). */
export function listFeishuAllowedMembers(db: DatabaseSync, botId: string): Array<{ openId: string; name: string }> {
  return cachedPrepare(db, 'SELECT open_id, name FROM feishu_members WHERE bot_id = ? ORDER BY created_at, open_id')
    .all(botId)
    .map((row) => ({ openId: String(row.open_id), name: String(row.name) }));
}
