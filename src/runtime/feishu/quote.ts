import type { FeishuBindingRecord, FeishuMessageRecord } from '../../db/feishu.js';
import { feishuSentText, rememberFeishuSent } from '../../db/feishu-sent.js';
import type { FeishuQuote } from '../../domain/feishu-prompt.js';
import { createLogger } from '../../log.js';
import { errorMessage } from '../errors.js';
import type { FeishuHookContext } from './hooks.js';

const log = createLogger('feishu');

/** A quoted segment can never be longer than this many characters. */
export const QUOTE_MAX_CHARS = 1000;

/** What the message quotes, from the platform's own records only. `undefined`: it quotes nothing. */
export function quoteOf(ctx: FeishuHookContext, row: FeishuMessageRecord): FeishuQuote | undefined {
  if (!row.parentId) return undefined;
  const binding = ctx.bindingFor(row);
  if (!binding) return { found: false };
  const text = feishuSentText(
    ctx.db,
    { botId: row.botId, chatId: row.chatId, epoch: row.epoch, messageId: row.parentId },
    ctx.now() - ctx.limits.retentionMs,
  );
  if (text === undefined) return { found: false };
  const chars = Array.from(text);
  if (chars.length <= QUOTE_MAX_CHARS) return { found: true, text, truncated: false };
  return { found: true, text: chars.slice(0, QUOTE_MAX_CHARS).join(''), truncated: true };
}

/**
 * Called after Feishu accepted a message of the bot (one part of a reply, a notice, a message of its own), while the
 * binding it was sent under is still the current one. `binding.epoch` tells later what an earlier owner may have seen.
 */
export function rememberSent(
  ctx: Pick<FeishuHookContext, 'db' | 'now'>,
  binding: FeishuBindingRecord,
  sent: { messageId: string; text: string },
): void {
  if (!sent.messageId) return;
  try {
    rememberFeishuSent(ctx.db, {
      botId: binding.botId,
      messageId: sent.messageId,
      chatId: binding.chatId,
      epoch: binding.epoch,
      text: sent.text,
      createdAt: ctx.now(),
    });
  } catch (error) {
    // Remembering a quote is best-effort: a failure here must never make a send look failed and get repeated.
    log.warn('feishu sent message could not be remembered for quotes', errorMessage(error));
  }
}
