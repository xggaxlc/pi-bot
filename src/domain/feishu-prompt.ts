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

/** One inbound message. The role comes from the open_id only; names and body can never produce it. */
export function renderFeishuMessage(input: { senderOpenId: string; ownerOpenId: string; ownerName: string; name: string; text: string }): {
  role: '主人' | '成员'; sender: string; content: string;
} {
  const role = input.ownerOpenId !== '' && input.senderOpenId === input.ownerOpenId ? '主人' : '成员';
  const sender = feishuDisplayName(input.name, role);
  const owner = feishuDisplayName(input.ownerName, '主人');
  return { role, sender, content: renderPrompt('events/feishu-message', { message: { sender, role, owner, text: neutralizeFeishuBody(input.text) } }) };
}
