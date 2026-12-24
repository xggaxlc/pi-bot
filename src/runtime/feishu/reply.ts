import { createHash } from 'node:crypto';

/** How a message ended, and so what the group is told. `answer` carries the bot's text; the rest are fixed words. */
export type FeishuOutcome =
  | 'answer'
  | 'error'
  | 'aborted'
  | 'cancelled'
  | 'interrupted'
  | 'expired'
  | 'bound'
  | 'empty'
  | 'unsupported';

export const FEISHU_WORDS: Record<Exclude<FeishuOutcome, 'answer'>, string> = {
  error: '处理失败，详情请看网页。',
  aborted: '已停止。',
  cancelled: '已取消，没有执行。',
  interrupted: '处理被中断，可能已完成一部分，请确认后重新发送。',
  expired: '等待太久，没有执行，请重新发送。',
  bound: '已绑定这个群。之后在群里 @ 我就行。',
  empty: '我在。请在 @ 我的同一条消息里写上要做的事。',
  unsupported: '暂时只能看文字，图片和文件还不支持。',
};

export const FEISHU_QUEUED_NOTICE = '前面还有任务没结束（可能在等主人审批），这条在排队。';
export const FEISHU_APPROVAL_NOTICE = '这条要等主人在网页上审批后才能继续。';
const MORE_ON_WEB = '\n\n（后面还有内容，请到网页查看）';

/** Feishu de-duplicates on this for an hour (max 50 chars). Same message and part = same key, across restarts. */
export function feishuUuid(botId: string, messageId: string, part: string): string {
  return createHash('sha256').update(`${botId}:${messageId}:${part}`).digest('hex').slice(0, 40);
}

/**
 * Split markdown into at most `maxParts` parts of at most `partChars` characters, preferring line breaks. A cut
 * inside a code fence closes the fence and reopens it in the next part, so every part renders on its own.
 */
export function splitFeishuMarkdown(text: string, partChars: number, maxParts: number): string[] {
  const parts: string[] = [];
  let buf: string[] = [];
  let len = 0;
  let fence: string | undefined;
  /** The part holds nothing but a reopened fence: flushing again would never make progress. */
  let onlyReopen = false;
  // Room for a fence closed at the cut.
  const room = Math.max(1, partChars - 4);
  const append = (chars: readonly string[]) => {
    if (buf.length > 0) len += 1;
    buf.push(chars.join(''));
    len += chars.length;
  };
  const flush = () => {
    if (buf.join('').trim()) parts.push(fence !== undefined ? `${buf.join('\n')}\n\`\`\`` : buf.join('\n'));
    buf = [];
    len = 0;
    if (fence !== undefined) append(Array.from(`\`\`\`${fence}`));
    onlyReopen = fence !== undefined;
  };
  for (const line of text.split('\n')) {
    if (parts.length > maxParts) break;
    let rest = Array.from(line);
    for (;;) {
      const sep = buf.length > 0 ? 1 : 0;
      if (len + sep + rest.length <= room) {
        append(rest);
        onlyReopen = false;
        break;
      }
      const fresh = fence !== undefined ? fence.length + 4 : 0;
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
    const marker = /^\s*```(\S*)\s*$/.exec(line);
    if (marker) fence = fence === undefined ? marker[1] ?? '' : undefined;
  }
  if (buf.join('').trim()) parts.push(buf.join('\n'));
  const trimmed = parts.map((part) => part.trim()).filter(Boolean);
  if (trimmed.length <= maxParts) return trimmed;
  const kept = trimmed.slice(0, maxParts);
  kept[maxParts - 1] += MORE_ON_WEB;
  return kept;
}

/**
 * The parts of one reply. Model text may not mention anybody (`<at` is broken up, so `user_id="all"` cannot be
 * forged); the one exception is the first `@主人`, which the platform turns into a real mention of the owner.
 */
export function renderFeishuReply(
  input: { outcome: string; replyText: string },
  owner: { openId: string; name: string },
  limits: { partChars: number; maxParts: number },
): string[] {
  if (input.outcome !== 'answer') {
    return [FEISHU_WORDS[input.outcome as Exclude<FeishuOutcome, 'answer'>] ?? FEISHU_WORDS.error];
  }
  const safe = input.replyText.replace(/<(\/?)\s*at\b/gi, '＜$1at');
  const parts = splitFeishuMarkdown(safe, limits.partChars, limits.maxParts);
  if (parts.length === 0) return [FEISHU_WORDS.error];
  let mentioned = false;
  return parts.map((part) => {
    if (mentioned || !owner.openId || !part.includes('@主人')) return part;
    mentioned = true;
    const name = owner.name.replace(/[<>&"]/g, '') || '主人';
    return part.replace('@主人', () => `<at user_id="${owner.openId}">${name}</at>`);
  });
}
