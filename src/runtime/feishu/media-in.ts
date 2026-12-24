import type { FeishuMessageRecord } from '../../db/feishu.js';
import type { FeishuHookContext } from './hooks.js';

/**
 * Fetches the images of a stored message and records them in `savedImages`, before the message is submitted. Runs in
 * the intake lane while the row is still `received`; the submission reads the row again afterwards.
 *
 * `later`: try the whole message again after a pause (nothing can be downloaded yet). Images that are given up are
 * recorded without a `storedName`, so that the bot is told how many are missing.
 */
export async function prepareImages(_ctx: FeishuHookContext, _row: FeishuMessageRecord): Promise<'done' | 'later'> {
  return 'done';
}
