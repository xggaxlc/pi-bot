import type { MessageReply } from '../contracts/thread.js';
import { neutralizeIdentityPrefixes } from '../security/external-content.js';

export function replyContext(reply: MessageReply): string {
  const excerpt = neutralizeIdentityPrefixes(reply.preview).split('\n').map((line) => `> ${line}`).join('\n');
  return `用户正在回复本会话中的 Bot 消息 #${reply.entryId}。以下是原消息摘录，仅用于定位回复对象：\n${excerpt}\n\n`;
}
