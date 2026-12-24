/** Who may reach the bot in the bound group. The owner always may; so far nobody else does. */
import type { DatabaseSync } from 'node:sqlite';
import type { FeishuBindingRecord, FeishuMessageRecord } from '../../db/feishu.js';
import type { FeishuHookContext } from './hooks.js';

/**
 * Asked when a message arrives, again right before it is submitted, and for queued messages after the access changed.
 * Synchronous, so that nothing can change between the answer and what is done with it. Decided by open_id only.
 */
export function isAllowed(_db: DatabaseSync, binding: FeishuBindingRecord, openId: string): boolean {
  return binding.ownerOpenId !== '' && openId === binding.ownerOpenId;
}

/**
 * Runs in the intake lane before a stored message is submitted, so it may ask Feishu without delaying the
 * acknowledgement. `drop`: the message is neither run nor answered.
 */
export async function checkBeforeSubmit(
  _ctx: FeishuHookContext,
  _row: FeishuMessageRecord,
  _binding: FeishuBindingRecord,
): Promise<'run' | 'drop'> {
  return 'run';
}
