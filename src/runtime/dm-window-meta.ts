/**
 * DM 主窗首屏与 SSE snapshot 共用的游标 / 话题标识（D264）。
 * 两条路径必须同形：客户端才能在 snapshot 回退时按话题边界裁剪，而不是只并集。
 */
import type { Cursor } from '@earendil-works/pi-durable';
import { entryMinSeq } from '../contracts/thread.js';
import type { Platform, ThreadEntry } from './platform.js';
import { TRANSCRIPT_WINDOW_DEFAULT } from './thread-query.js';

export function encodeHistoryCursor(cursor: Cursor | null): string | null {
  return cursor ? Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url') : null;
}

export async function resolveDmWindowMeta(
  platform: Pick<Platform, 'cursorBefore' | 'topicStartSeq'>,
  conversationId: string,
  transcript: { entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null; cut?: boolean },
): Promise<{ entriesCursor: string | null; topicSeq: number | null }> {
  const topicSeq = await platform.topicStartSeq(conversationId);
  const oldest = transcript.entries.reduce<ThreadEntry | null>(
    (min, entry) => (min === null || entryMinSeq(entry) < entryMinSeq(min) ? entry : min),
    null,
  );
  const oldestSeq = oldest ? entryMinSeq(oldest) : null;
  const crossedReset = topicSeq !== null && topicSeq > 0 && oldestSeq !== null && oldestSeq < topicSeq;
  const atTopicStart = oldest?.kind === 'pi.reset';
  let older: Cursor | null;
  if (crossedReset || atTopicStart || !transcript.truncated) {
    older = null;
  } else if (oldestSeq === null) {
    older = transcript.resumeCursor ?? null;
  } else if (transcript.cut === false && transcript.resumeCursor) {
    older = transcript.resumeCursor;
  } else if (transcript.cut === undefined && transcript.entries.length < TRANSCRIPT_WINDOW_DEFAULT) {
    older = transcript.resumeCursor ?? null;
  } else {
    older = await platform.cursorBefore(conversationId, String(oldestSeq));
  }
  return { entriesCursor: encodeHistoryCursor(older), topicSeq };
}
