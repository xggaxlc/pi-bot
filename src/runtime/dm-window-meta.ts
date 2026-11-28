/**
 * DM 主窗首屏与 SSE snapshot 共用的游标 / 话题标识（D264）。
 * 两条路径必须同形：客户端才能在 snapshot 回退时按话题边界裁剪，而不是只并集。
 */
import type { Cursor } from '@earendil-works/pi-durable';
import type { Platform, ThreadEntry } from './platform.js';
import { TRANSCRIPT_WINDOW_DEFAULT } from './thread-query.js';

export function encodeHistoryCursor(cursor: Cursor | null): string | null {
  return cursor ? Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url') : null;
}

export async function resolveDmWindowMeta(
  platform: Pick<Platform, 'cursorBefore' | 'topicStartSeq'>,
  conversationId: string,
  transcript: { entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null },
): Promise<{ entriesCursor: string | null; topicSeq: number | null }> {
  const topicSeq = await platform.topicStartSeq(conversationId);
  const oldest = transcript.entries.reduce<ThreadEntry | null>(
    (min, entry) => (min === null || entry.seq < min.seq ? entry : min),
    null,
  );
  const crossedReset = topicSeq !== null && topicSeq > 0 && oldest !== null && oldest.seq < topicSeq;
  const atTopicStart = oldest?.kind === 'pi.reset';
  let older: Cursor | null;
  if (crossedReset || atTopicStart || !transcript.truncated) {
    older = null;
  } else if (oldest === null || transcript.entries.length < TRANSCRIPT_WINDOW_DEFAULT) {
    older = transcript.resumeCursor ?? null;
  } else {
    older = await platform.cursorBefore(conversationId, String(oldest.seq));
  }
  return { entriesCursor: encodeHistoryCursor(older), topicSeq };
}
