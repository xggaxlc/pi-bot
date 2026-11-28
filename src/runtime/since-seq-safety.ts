import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { conversationIdOf } from './ids.js';
import { HISTORY_PAGE_MAX } from './thread-query.js';
import type { Platform } from './platform.js';

/**
 * 校验客户端带上的增量水位 `sinceSeq` 是否可以走安全 delta 路径（否则回退完整窗口）。
 *
 * 供 SSE `/api/events?sinceSeq=` 与 HTTP `GET /api/threads/:cid?sinceSeq=` 共享同一口径：
 * - 会话不存在、水位超过数据库最新 id（如重建/回滚/空会话）→ 回退；
 * - 增量超过一页（`HISTORY_PAGE_MAX`）→ 回退；
 * - 增量区间内出现 `pi.reset`（跨话题）或 `app.bot-file-removed`（可能删掉旧条目附件）→ 回退。
 */
export async function inspectSinceSeqSafety(
  platform: Pick<Platform, 'harnessInstance'>,
  conversationId: string,
  sinceSeq: number,
): Promise<boolean> {
  try {
    const conv = await platform.harnessInstance.conversation(
      conversationIdOf(conversationId),
      BACKGROUND_CONTEXT,
    );
    if (!conv) return false;
    const [rawTail, rawDelta] = await Promise.all([
      conv.entries({ order: 'descending' }, 1, undefined, BACKGROUND_CONTEXT),
      conv.entries(
        { order: 'ascending' },
        HISTORY_PAGE_MAX,
        { after: sinceSeq, order: 'ascending' },
        BACKGROUND_CONTEXT,
      ),
    ]);
    const latestId = rawTail.items[0] ? Number(rawTail.items[0].id) : 0;
    if (!Number.isSafeInteger(latestId) || latestId < sinceSeq) return false;
    if (rawDelta.next) return false;
    if (rawDelta.items.some((r) => r.kind === 'pi.reset' || r.kind === 'app.bot-file-removed')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
