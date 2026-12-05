import type { JsonValue } from '@earendil-works/chord/json';
import { formatPromptClock } from '../domain/cron.js';
import { resolveInstanceTimezone } from '../domain/settings.js';
import { neutralizeProtocolTags } from '../security/external-content.js';
import { renderPrompt } from '../prompts/render.js';

/**
 * 构造用户消息的模型侧文本：外层包裹 XML 事件信封与时间戳前缀，正文中的协议标签一律中和。
 */
export function buildUserModelText(
  text: string,
  clock = formatPromptClock(Date.now(), resolveInstanceTimezone()),
): string {
  return `${renderPrompt('events/user-prefix', { message: clock })}\n${neutralizeProtocolTags(text)}\n</event>`;
}

/** 构造人工插话写入会话的 `app.chat` entry，与主对话用户消息保持同一形态。 */
export function buildUserChatEntry(text: string, at = Date.now()): { kind: 'app.chat'; data: { [key: string]: JsonValue } } {
  return {
    kind: 'app.chat',
    data: {
      author: 'user',
      text,
      at,
    },
  };
}
