import type { JsonValue } from '@earendil-works/chord/json';
import { formatPromptClock } from '../domain/cron.js';
import { resolveInstanceTimezone } from '../domain/settings.js';
import { neutralizeProtocolTags, neutralizeSkillTags } from '../security/external-content.js';
import { renderPrompt } from '../prompts/render.js';

export interface BuildUserModelTextOptions {
  /**
   * 仅当调用方已通过 `expandSkillCommandWithMeta` 命中合法 `/skill:<name>`（正文与参数已单独中和）时置 `true`，
   * 保留外层 `<skill name="…">…</skill>` 展开块；其余普通用户输入、插话等一律中和 `<skill>` 标签。
   */
  preserveSkillTags?: boolean;
}

/**
 * 构造用户消息的模型侧文本：外层包裹 XML 事件信封与时间戳前缀；
 * 正文中的协议标签一律中和，`<skill>` 标签仅在显式技能展开路径保留。
 */
export function buildUserModelText(
  text: string,
  clock = formatPromptClock(Date.now(), resolveInstanceTimezone()),
  options?: BuildUserModelTextOptions,
): string {
  const safeText = options?.preserveSkillTags
    ? neutralizeProtocolTags(text)
    : neutralizeSkillTags(neutralizeProtocolTags(text));
  return `${renderPrompt('events/user-prefix', { message: clock })}\n${safeText}\n</event>`;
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
