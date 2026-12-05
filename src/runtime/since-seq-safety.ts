import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Cursor } from '@earendil-works/pi-durable';
import { conversationIdOf } from '../domain/conversation-id.js';
import { HISTORY_PAGE_MAX } from './thread-query.js';
import type { Platform, ThreadEntry } from './platform.js';

/** 增量 `sinceSeq` 最多允许顺着读多少页原始记录（5 × 200 = 1,000 条，与前端 catch-up 上限对齐）。 */
export const SINCE_SEQ_DELTA_MAX_PAGES = 5;

export type SafeSinceSeqDeltaResult =
  | { safe: false }
  | { safe: true; entries: ThreadEntry[]; maxScannedSeq: number };

type RawScanResult =
  | { safe: false }
  | { safe: true; pagesRead: number; maxScannedSeq: number };

async function scanSinceSeqWindow(
  platform: Pick<Platform, 'harnessInstance'>,
  conversationId: string,
  sinceSeq: number,
  maxPages: number,
): Promise<RawScanResult> {
  try {
    const pageLimit = Math.max(1, Math.trunc(maxPages));
    const conv = await platform.harnessInstance.conversation(
      conversationIdOf(conversationId),
      BACKGROUND_CONTEXT,
    );
    if (!conv) return { safe: false };

    const [rawTail, firstPage] = await Promise.all([
      conv.entries({ order: 'descending' }, 1, undefined, BACKGROUND_CONTEXT),
      conv.entries(
        { order: 'ascending' },
        HISTORY_PAGE_MAX,
        { after: sinceSeq, order: 'ascending' },
        BACKGROUND_CONTEXT,
      ),
    ]);
    const latestId = rawTail.items[0] ? Number(rawTail.items[0].id) : 0;
    if (!Number.isSafeInteger(latestId) || latestId < sinceSeq) return { safe: false };
    if (firstPage.items.length === 0) {
      return { safe: true, pagesRead: 0, maxScannedSeq: sinceSeq };
    }

    let pagesRead = 0;
    let maxScannedSeq = sinceSeq;
    let page = firstPage;
    for (let pageIndex = 0; pageIndex < pageLimit; pageIndex += 1) {
      if (pageIndex > 0) {
        if (!page.next) break;
        page = await conv.entries(
          { order: 'ascending' },
          HISTORY_PAGE_MAX,
          page.next,
          BACKGROUND_CONTEXT,
        );
      }
      if (page.items.length === 0) break;
      pagesRead += 1;
      if (page.items.some((r) => r.kind === 'pi.reset' || r.kind === 'app.bot-file-removed')) {
        return { safe: false };
      }
      const lastItem = page.items[page.items.length - 1];
      const lastSeq = lastItem ? Number(lastItem.id) : NaN;
      if (!Number.isSafeInteger(lastSeq)) return { safe: false };
      if (lastSeq > maxScannedSeq) maxScannedSeq = lastSeq;
      if (!page.next) break;
      if (pageIndex === pageLimit - 1) return { safe: false };
    }
    return { safe: true, pagesRead, maxScannedSeq };
  } catch {
    return { safe: false };
  }
}

/**
 * 校验客户端带上的增量水位 `sinceSeq` 是否可以走安全 delta 路径（否则回退完整窗口）。
 *
 * 供 SSE `/api/events?sinceSeq=` 与 HTTP `GET /api/threads/:cid?sinceSeq=` 共享同一口径：
 * - 会话不存在、水位超过数据库最新 id（如重建/回滚/空会话）→ 回退；
 * - 增量超过 `maxPages` 页原始记录（每页 `HISTORY_PAGE_MAX`）→ 回退；
 * - 增量区间内出现 `pi.reset`（跨话题）或 `app.bot-file-removed`（可能删掉旧条目附件）→ 回退。
 */
export async function inspectSinceSeqSafety(
  platform: Pick<Platform, 'harnessInstance'>,
  conversationId: string,
  sinceSeq: number,
  maxPages = 1,
): Promise<boolean> {
  const scan = await scanSinceSeqWindow(platform, conversationId, sinceSeq, maxPages);
  return scan.safe;
}

/**
 * 在增量边界内读取自 `sinceSeq` 之后、上限为 `maxPages` 页原始记录的安全 delta 条目。
 * 返回的 `maxScannedSeq` 包含已扫描但被隐藏的内部记录水位，供 SSE 推进 `maxSentSeq`。
 */
export async function readSafeSinceSeqDelta(
  platform: Pick<Platform, 'harnessInstance' | 'historyPage'>,
  conversationId: string,
  sinceSeq: number,
  options?: { maxPages?: number },
): Promise<SafeSinceSeqDeltaResult> {
  const maxPages = options?.maxPages ?? SINCE_SEQ_DELTA_MAX_PAGES;
  try {
    const scan = await scanSinceSeqWindow(platform, conversationId, sinceSeq, maxPages);
    if (!scan.safe) return { safe: false };
    if (scan.pagesRead === 0) {
      return { safe: true, entries: [], maxScannedSeq: scan.maxScannedSeq };
    }

    const collected: ThreadEntry[] = [];
    let cursor: Cursor | undefined = { after: sinceSeq, order: 'ascending' };
    for (let pageIndex = 0; pageIndex < scan.pagesRead && cursor; pageIndex += 1) {
      const delta = await platform.historyPage(conversationId, {
        limit: HISTORY_PAGE_MAX,
        cursor,
      });
      if (!delta.ok) return { safe: false };
      if (delta.page.entries.some((entry) => entry.kind === 'pi.reset' && entry.seq <= scan.maxScannedSeq)) {
        return { safe: false };
      }
      for (const entry of delta.page.entries) {
        if (entry.seq > sinceSeq && entry.seq <= scan.maxScannedSeq) {
          collected.push(entry);
        }
      }
      cursor = delta.page.prevCursor ?? undefined;
    }
    return { safe: true, entries: collected, maxScannedSeq: scan.maxScannedSeq };
  } catch {
    return { safe: false };
  }
}
