import type { DatabaseSync } from 'node:sqlite';
import { getFeishuBinding } from '../db/feishu.js';

export const FEISHU_SEND_TOOL = 'feishu_send';
/** Not in `PLUGIN_META`: nothing to switch on or off per bot, it follows the binding. */
export const FEISHU_SEND_EXTENSION = 'feishu-send';

/** Closed until sending is implemented; no model sees the tool before. An object, so that tests can open it. */
export const feishuSendRelease = { open: false };

/** A bot without an active group binding never sees the tool. */
export function feishuSendVisible(db: DatabaseSync, botId: string): boolean {
  return feishuSendRelease.open && getFeishuBinding(db, botId)?.status === 'active';
}
