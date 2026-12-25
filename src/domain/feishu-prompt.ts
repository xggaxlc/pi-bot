import type { DatabaseSync } from 'node:sqlite';
import { getFeishuBinding } from '../db/feishu.js';
import { renderPrompt } from '../prompts/render.js';
import { neutralizeIdentityPrefixes, sanitizeXmlAttr } from '../security/external-content.js';

/** Names are user-controlled: one line, no quotes or brackets, short. */
export function feishuDisplayName(name: string, fallback: string): string {
  return sanitizeXmlAttr(name.replace(/[\p{Cc}\p{Cf}`「」]/gu, ' ')).slice(0, 40) || fallback;
}

/** The group rules for a bot with an active binding; `''` otherwise, so nothing is injected after unbinding. */
export function feishuGroupPrompt(db: DatabaseSync, botId: string): string {
  const binding = getFeishuBinding(db, botId);
  if (binding?.status !== 'active') return '';
  return renderPrompt('thread/feishu-group', { feishu: { ownerName: feishuDisplayName(binding.ownerName, '主人') } });
}

/**
 * Body text from a group member: every tag-like `<name` / `</name` is broken up, so neither `<event>` nor
 * `<platform-update>`, `<feishu-group>` or any tag added later can be forged. Text stays readable.
 */
export function neutralizeFeishuBody(text: string): string {
  return neutralizeIdentityPrefixes(text.replace(/<(\/?)\s*([A-Za-z][\w:.-]*)/g, '< $1$2'));
}

/** The message somebody quoted, when it was one of the bot's own; otherwise the platform cannot read it. */
export type FeishuQuote = { found: true; text: string; truncated: boolean } | { found: false };

/**
 * One inbound message. The role comes from the open_id only; names, body and quote can never produce it.
 * `imagePaths` is for ACP, which gets no image content: the paths have to be in the text to survive a restart.
 */
export function renderFeishuMessage(input: {
  senderOpenId: string; ownerOpenId: string; ownerName: string; name: string; text: string;
  quote?: FeishuQuote; imagesMissing?: number; imagePaths?: readonly string[];
}): {
  role: '主人' | '成员'; sender: string; content: string;
} {
  const role = input.ownerOpenId !== '' && input.senderOpenId === input.ownerOpenId ? '主人' : '成员';
  const sender = feishuDisplayName(input.name, role);
  const owner = feishuDisplayName(input.ownerName, '主人');
  const { quote, imagesMissing = 0, imagePaths = [] } = input;
  const content = renderPrompt('events/feishu-message', {
    message: {
      sender, role, owner,
      text: neutralizeFeishuBody(input.text),
      quote: quote?.found ? neutralizeFeishuBody(quote.text) : '',
      quoteCut: quote?.found === true && quote.truncated,
      quoteMissing: quote?.found === false,
      imagesMissing: imagesMissing > 0 ? imagesMissing : '',
    },
  });
  // Same wording as images sent from the web to an ACP bot.
  const paths = imagePaths.length > 0 ? `\n\n附件本地路径：\n${imagePaths.map((p) => `- ${p}`).join('\n')}` : '';
  return { role, sender, content: `${content}${paths}` };
}
