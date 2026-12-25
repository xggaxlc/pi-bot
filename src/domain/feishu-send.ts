import type { DatabaseSync } from 'node:sqlite';
import { getFeishuBinding } from '../db/feishu.js';

export const FEISHU_SEND_TOOL = 'feishu_send';
/** Not in `PLUGIN_META`: nothing to switch on or off per bot, it follows the binding. */
export const FEISHU_SEND_EXTENSION = 'feishu-send';

/** Opened once proactive group sending is implemented. Kept as an object so tests can toggle it. */
export const feishuSendRelease = { open: true };

/** A bot without an active group binding never sees the tool. */
export function feishuSendVisible(db: DatabaseSync, botId: string): boolean {
  return feishuSendRelease.open && getFeishuBinding(db, botId)?.status === 'active';
}
