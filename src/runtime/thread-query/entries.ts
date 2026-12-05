import type { Conversation, Cursor, EntryId, EntryRecord } from '@earendil-works/pi-durable';
import { conversationIdOf, conversationKey, entryIdOf } from '../../domain/conversation-id.js';
import { isUnknownConversation } from '../delete-cascade.js';
import { ctx } from './internal.js';
import type { ThreadQueryInternal } from './internal.js';

/**
 * 读一页 entries；**会话已经不在库里**时给 `undefined`（R-17 段 2 / D204），别的错误照旧抛。
 *
 * 为什么需要它：删 Bot 时勾了「连同对话一起删」之后，行在 `runtime.db` 里已经没了，但本进程的
 * `CachedStorage` 可能还留着那条会话记录（pi-durable 没有删除 API，缓存也没有失效入口），于是
 * `conversation()` 还给得出手、读到 entries 才抛 `StorageRequestError: Unknown conversation: N`。
 * 重启之后这种会话连 `conversation()` 都拿不到，走各方法自己的早退——两条路给同一个答案：没有正文。
 * 这不是吞错：会话不存在与「没有条目」在显示层是同一件事，而**别的**错误（拿不到库、超时）继续抛。
 */
export async function entriesPage(
  this: ThreadQueryInternal,
  conversation: Conversation,
  query: Parameters<Conversation['entries']>[0],
  limit: number,
  cursor: Cursor | undefined,
): Promise<Awaited<ReturnType<Conversation['entries']>> | undefined> {
  try {
    return await conversation.entries(query, limit, cursor, ctx);
  } catch (error) {
    if (!isUnknownConversation(error)) throw error;
    return undefined;
  }
}

/** The cursor that continues **older** than `entryId`, for starting the page before a known window. */
export async function cursorBefore(this: ThreadQueryInternal, conversationId: string, entryId: string): Promise<Cursor | null> {
  const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return null;
  return await this.cursorBeyond(conversation, 'descending', entryIdOf(entryId));
}

/**
 * The cursor that continues `order` **past** `boundary`: a one-entry scan starting at it returns the
 * boundary itself plus its continuation, so callers never need to know the storage cursor's shape.
 */
export async function cursorBeyond(
  this: ThreadQueryInternal,
  conversation: Conversation,
  order: 'ascending' | 'descending',
  boundary: EntryId,
): Promise<Cursor | null> {
  const probe = await conversation.entries(
    order === 'ascending' ? { order, minEntryId: boundary } : { order, maxEntryId: boundary },
    1,
    undefined,
    ctx,
  );
  return probe.next ?? null;
}

/**
 * When a slice starts on a `pi.tool-result` whose preceding `pi.assistant` (`toolCall.arguments`) fell just
 * older than the scan boundary (or on single-entry `/content` reads), peek up to 50 older entries once so
 * `toThreadEntry` still resolves `toolArgs`.
 */
export async function warmPrecedingToolCallsIfNeeded(
  this: ThreadQueryInternal,
  conversation: Conversation,
  chronological: readonly EntryRecord[],
): Promise<void> {
  if (chronological.length === 0) return;
  const cid = conversationKey(conversation.id);
  let missing = false;
  for (const record of chronological) {
    const msg = (record as { model?: ReadonlyArray<{ role?: unknown; toolCallId?: unknown }> }).model?.[0];
    if (!msg) continue;
    if (msg.role === 'assistant') break;
    if (msg.role === 'toolResult') {
      const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : '';
      if (callId && !this.live.hasToolCall(cid, callId)) {
        missing = true;
        break;
      }
    }
  }
  if (!missing) return;
  const lookbackCursor = await this.cursorBeyond(conversation, 'descending', chronological[0].id);
  if (!lookbackCursor) return;
  const older = await this.entriesPage(conversation, { order: 'descending' }, 50, lookbackCursor);
  if (older && older.items.length > 0) {
    this.live.warmToolCalls(older.items);
  }
}
