import { ATTACHMENT_NOTE_MARK } from '../../media/inbound-attachments.js';

/**
 * The runtime wraps a compaction summary in an English sentence and `<summary>` tags. Both are noise in the UI:
 * strip them, keep the markdown body. An empty result falls back to the raw text so nothing ever renders blank.
 */
export function cleanCompactionSummary(raw: string): string {
  const cleaned = raw
    .replace(/^\s*the conversation history before this point was compacted into the following summary:?\s*/i, '')
    .replace(/<\/?summary>/gi, '')
    .trim();
  return cleaned || raw.trim();
}

/**
 * Strips internal system prompt prefixes and attachment guide text injected for the LLM
 * from user messages, so UI and indexes only see the clean text the user actually wrote.
 * If the user only sent attachments with no text, returns empty string `""`.
 *
 * **This is the only place user text is cleaned for display** (W-w)：前端不再自己剥一遍前缀 / 引导语。
 * 末尾那几行 `图片：xxx` / `文件：xxx` 是旧版本写进用户消息里的（`displayMessage` 已经不再追加），
 * 但旧记录仍在库里 —— 裁切跟着这一份走，不要挪回前端（07-spec-web-batch2 §3 第 1 条）。
 */
export function cleanUserMessageText(rawText: string): string {
  if (!rawText) return '';
  let text = rawText
    .replace(/^\[来自系统真实用户本人\](?:（[^）\n]*）)?：\s*/, '')
    .replace(/^<\s*event\b[^>]*kind="user_message"[^>]*>\r?\n?/, '');
  const markIdx = text.indexOf(ATTACHMENT_NOTE_MARK);
  if (markIdx !== -1) {
    text = text.slice(0, markIdx);
  } else {
    const rawGuideIdx = text.indexOf('这些文件已经在磁盘上。');
    if (rawGuideIdx !== -1) {
      text = text.slice(0, rawGuideIdx);
    }
  }
  text = text.replace(/\r?\n?<\s*\/\s*event>\s*$/, '');
  const lines = text.split(/\r?\n/);
  let last = lines.length - 1;
  while (last >= 0) {
    const line = lines[last].trim();
    if (line === '') {
      last -= 1;
      continue;
    }
    if (/^(?:图片|文件)：/.test(line)) {
      last -= 1;
      continue;
    }
    break;
  }
  return lines.slice(0, last + 1).join('\n').trim();
}

/**
 * The model's structured reasoning: every `type: 'thinking'` part that was not redacted, in order, joined with a
 * blank line so two blocks do not run together. Signatures are never passed on (see `ThreadEntry.thinking`).
 * `''` when there is nothing to show — the caller then omits the field instead of sending an empty one.
 */
export function extractThinking(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (part): part is { type?: unknown; thinking?: unknown; redacted?: unknown } =>
        typeof part === 'object' && part !== null,
    )
    .filter((part) => part.type === 'thinking' && part.redacted !== true && typeof part.thinking === 'string')
    .map((part) => (part.thinking as string).trim())
    .filter((text) => text.length > 0)
    .join('\n\n');
}

export function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content) return '';
  if (typeof content === 'object' && !Array.isArray(content)) {
    if ('text' in content && typeof content.text === 'string') {
      return content.text;
    }
    return '';
  }
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: string; text?: string } => typeof part === 'object' && part !== null)
    .map((part) => (part.type === 'text' ? (part.text ?? '') : part.type === 'image' ? '[image]' : ''))
    .join('');
}
