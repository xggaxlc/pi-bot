import type { FeishuBindingRecord, FeishuMessageRecord } from '../../db/feishu.js';
import type { FeishuQuote } from '../../domain/feishu-prompt.js';
import type { FeishuHookContext } from './hooks.js';

/** What the message quotes, from the platform's own records only. `undefined`: it quotes nothing. */
export function quoteOf(_ctx: FeishuHookContext, _row: FeishuMessageRecord): FeishuQuote | undefined {
  return undefined;
}

/**
 * Called after Feishu accepted a message of the bot (one part of a reply, a notice, a message of its own), while the
 * binding it was sent under is still the current one. `binding.epoch` tells later what an earlier owner may have seen.
 */
export function rememberSent(
  _ctx: Pick<FeishuHookContext, 'db' | 'now'>,
  _binding: FeishuBindingRecord,
  _sent: { messageId: string; text: string },
): void {}
