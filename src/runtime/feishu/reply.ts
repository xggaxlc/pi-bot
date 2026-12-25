import { createHash } from 'node:crypto';

/** How a message ended, and so what the group is told. `answer` carries the bot's text; the rest are fixed words. */
export type FeishuOutcome =
  | 'answer'
  | 'error'
  | 'aborted'
  | 'cancelled'
  | 'interrupted'
  | 'expired'
  | 'unreadable'
  | 'bound'
  | 'empty'
  | 'unsupported';

export const FEISHU_WORDS: Record<Exclude<FeishuOutcome, 'answer'>, string> = {
  error: '处理失败，详情请看网页。',
  aborted: '已停止。',
  cancelled: '已取消，没有执行。',
  interrupted: '处理被中断，可能已完成一部分，请确认后重新发送。',
  expired: '等待太久，没有执行，请重新发送。',
  unreadable: '暂时确认不了群信息，这条没有执行，请稍后再发。',
  bound: '已绑定这个群。之后在群里 @ 我就行。',
  empty: '我在。请在 @ 我的同一条消息里写上要做的事。',
  unsupported: '暂时只能看文字和图片，文件和音视频还不支持。',
};

export const FEISHU_QUEUED_NOTICE = '前面还有任务没结束（可能在等主人审批），这条在排队。';
export const FEISHU_APPROVAL_NOTICE = '这条要等主人在网页上审批后才能继续。';
const MORE_ON_WEB = '\n\n（后面还有内容，请到网页查看）';

/** Feishu de-duplicates on this for an hour (max 50 chars). Same message and part = same key, across restarts. */
export function feishuUuid(botId: string, messageId: string, part: string): string {
  return createHash('sha256').update(`${botId}:${messageId}:${part}`).digest('hex').slice(0, 40);
}

/** An open code fence: how it closes, and the line that reopens it. */
interface Fence {
  marker: string;
  reopen: string;
}

/**
 * The fence state after `line`. A fence opens with three or more backticks or tildes and any info string (which has
 * no backtick after a backtick fence); it closes only with a bare run of the same character, at least as long.
 */
function fenceAfter(line: string, open: Fence | undefined): Fence | undefined {
  const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return open;
  const marker = m[1]!;
  const info = m[2]!.trim();
  if (open) return info === '' && marker.startsWith(open.marker) ? undefined : open;
  if (marker.startsWith('`') && info.includes('`')) return undefined;
  return { marker, reopen: `${marker}${(info.split(/\s/)[0] ?? '').slice(0, 20)}` };
}

export interface FeishuSplitResult {
  parts: string[];
  truncated: boolean;
}

/**
 * Split markdown into at most `maxParts` parts of at most `partChars` characters, preferring line breaks. A cut
 * inside a code fence closes the fence and reopens it in the next part, so every part renders on its own. Reports
 * whether later content was dropped with the web-overflow notice.
 */
export function splitFeishuMarkdownWithStatus(text: string, partChars: number, maxParts: number): FeishuSplitResult {
  const parts: string[] = [];
  let buf: string[] = [];
  let len = 0;
  let fence: Fence | undefined;
  /** The part holds nothing but a reopened fence: flushing again would never make progress. */
  let onlyReopen = false;
  const append = (chars: readonly string[]) => {
    if (buf.length > 0) len += 1;
    buf.push(chars.join(''));
    len += chars.length;
  };
  const flush = () => {
    if (buf.join('').trim()) parts.push(fence ? `${buf.join('\n')}\n${fence.marker}` : buf.join('\n'));
    buf = [];
    len = 0;
    if (fence) append(Array.from(fence.reopen));
    onlyReopen = fence !== undefined;
  };
  for (const line of text.split('\n')) {
    if (parts.length > maxParts) break;
    // Room for a fence closed at the cut.
    const room = Math.max(1, partChars - 1 - (fence?.marker.length ?? 3));
    let rest = Array.from(line);
    for (;;) {
      const sep = buf.length > 0 ? 1 : 0;
      if (len + sep + rest.length <= room) {
        append(rest);
        onlyReopen = false;
        break;
      }
      const fresh = fence ? fence.reopen.length + 1 : 0;
      if (buf.length > 0 && !onlyReopen && (rest.length <= room - fresh || len + sep >= room)) {
        flush();
        continue;
      }
      // One line longer than a part: hard cut.
      const take = Math.max(1, room - len - sep);
      append(rest.slice(0, take));
      rest = rest.slice(take);
      flush();
      if (rest.length === 0 || parts.length > maxParts) break;
    }
    fence = fenceAfter(line, fence);
  }
  if (buf.join('').trim()) parts.push(buf.join('\n'));
  const trimmed = parts.map((part) => part.trim()).filter(Boolean);
  if (trimmed.length <= maxParts) return { parts: trimmed, truncated: false };
  const kept = trimmed.slice(0, maxParts);
  kept[maxParts - 1] += MORE_ON_WEB;
  return { parts: kept, truncated: true };
}

/** Split markdown into at most `maxParts` parts, adding the web-overflow notice if content is truncated. */
export function splitFeishuMarkdown(text: string, partChars: number, maxParts: number): string[] {
  return splitFeishuMarkdownWithStatus(text, partChars, maxParts).parts;
}

/** Replaces the first `@主人` that is not inside a code fence or an inline code span. */
function mentionOwner(part: string, mention: string): string {
  let fence: Fence | undefined;
  let done = false;
  return part.split('\n').map((line) => {
    const inside = fence !== undefined;
    fence = fenceAfter(line, fence);
    if (done || inside || fence) return line;
    return line.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|@主人/g, (match) => {
      if (done || match !== '@主人') return match;
      done = true;
      return mention;
    });
  }).join('\n');
}

/**
 * The parts of one reply. Model text may not mention anybody (`<at` is broken up, so `user_id="all"` cannot be
 * forged); the one exception is the first `@主人` outside code, which the platform turns into a real mention.
 */
/** Neutralizes `<at` tags so model text cannot forge mentions, then splits for Feishu delivery. */
export function renderFeishuMarkdown(
  text: string,
  limits: { partChars: number; maxParts: number },
): FeishuSplitResult {
  const safe = text.replace(/<(\/?)\s*at\b/gi, '＜$1at');
  return splitFeishuMarkdownWithStatus(safe, limits.partChars, limits.maxParts);
}

export function renderFeishuReply(
  input: { outcome: string; replyText: string },
  owner: { openId: string; name: string },
  limits: { partChars: number; maxParts: number },
): string[] {
  if (input.outcome !== 'answer') {
    return [FEISHU_WORDS[input.outcome as Exclude<FeishuOutcome, 'answer'>] ?? FEISHU_WORDS.error];
  }
  const { parts } = renderFeishuMarkdown(input.replyText, limits);
  if (parts.length === 0) return [FEISHU_WORDS.error];
  if (!owner.openId) return parts;
  const mention = `<at user_id="${owner.openId}">${owner.name.replace(/[<>&"]/g, '') || '主人'}</at>`;
  let mentioned = false;
  return parts.map((part) => {
    if (mentioned) return part;
    const out = mentionOwner(part, mention);
    mentioned = out !== part;
    return out;
  });
}
