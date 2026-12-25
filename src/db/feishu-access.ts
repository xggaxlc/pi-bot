import type { DatabaseSync } from 'node:sqlite';
import type { FeishuAccessMode } from '../contracts/feishu.js';
import type { FeishuBindingRecord } from './feishu.js';
import { cachedPrepare } from '../util/db.js';

/**
 * Updates `access_mode` only while the binding is still the one the caller checked (same app, same epoch, and already
 * bound to a group). Returns `false` if the bot was unbound, rebound, or switched to another owner meanwhile.
 */
export function setFeishuAccessMode(
  db: DatabaseSync,
  binding: Pick<FeishuBindingRecord, 'botId' | 'appId' | 'epoch'>,
  mode: FeishuAccessMode,
  now: number,
): boolean {
  const { changes } = cachedPrepare(
    db,
    `UPDATE feishu_bindings SET access_mode = ?, updated_at = ?
     WHERE bot_id = ? AND app_id = ? AND epoch = ? AND status IN ('active', 'suspended')`,
  ).run(mode, now, binding.botId, binding.appId, binding.epoch);
  return Number(changes) === 1;
}
