import { AppThread } from '../../../domain/docs.js';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import { feishuGroupPrompt } from '../../../domain/feishu-prompt.js';
import { ctx } from './shared.js';
import type { AcpDirectChatRunnerInternal } from './internal.js';

export interface FeishuPromptSync {
  /** Current rules, `''` when the bot is not bound. New sessions carry it in the system prompt. */
  readonly text: string;
  /** Put in front of the next prompt of a session that started before the rules changed. */
  readonly prefix: string;
  delivered(): Promise<void>;
}

/**
 * ACP takes a system prompt only at session/new, so a running session is told once when the rules change.
 * `seen` is the thread's `acpFeishuPrompt`, read by the caller with the rest of the thread. Unbound and never bound
 * costs one point query and nothing else.
 */
export function feishuPromptSync(
  runner: AcpDirectChatRunnerInternal,
  conversationId: string,
  botId: string,
  seen: string,
): FeishuPromptSync {
  const db = runner.deps.services?.()?.db.db;
  const cid = conversationIdOf(conversationId);
  const text = db ? feishuGroupPrompt(db, botId) : '';
  const prefix = seen === text
    ? ''
    : `<platform-update>\n${text || '飞书群接入已解除，之前关于飞书群的说明全部作废。'}\n</platform-update>\n\n`;
  return {
    text,
    prefix,
    delivered: async () => {
      if (seen === text) return;
      await runner.deps.harness().commit(async (tx) => {
        const doc = await tx.doc(AppThread, cid);
        if (text) doc.acpFeishuPrompt = text;
        else delete doc.acpFeishuPrompt;
      }, ctx);
    },
  };
}
