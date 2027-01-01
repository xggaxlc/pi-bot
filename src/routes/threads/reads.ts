import type { Hono } from 'hono';
import type { Cursor, Harness } from '@earendil-works/pi-durable';
import { publishReadWatermark } from '../../runtime/activity-feed.js';
import type { BotDb } from '../../db.js';
import type { DomainStore } from '../../domain/store.js';
import type { ConversationService } from '../../runtime/conversation-service.js';
import type { DmActivity, EventBus } from '../../runtime/events.js';
import type { LiveStateView, PromptPreviewView, ThreadEntry } from '../../runtime/live-view.js';
import {
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  PROCESS_RANGE_DEFAULT,
  PROCESS_RANGE_MAX,
  TOPIC_LIST_MAX,
  TRANSCRIPT_PAGE,
  TRANSCRIPT_PAGE_MAX,
  TRANSCRIPT_WINDOW_DEFAULT,
  type TopicsPageResult,
  type TopicsResult,
} from '../../runtime/thread-query.js';
import { projectClientThreadEntries } from '../../runtime/client-entry.js';
import { encodeHistoryCursor, resolveDmWindowMeta } from '../../runtime/dm-window-meta.js';
import { readSafeSinceSeqDelta, SINCE_SEQ_DELTA_MAX_PAGES } from '../../runtime/since-seq-safety.js';
import { parseJsonBody } from '../http.js';
import { markReadSchema } from './schemas.js';

export interface ThreadReadsRouteDeps {
  readonly db: Pick<BotDb, 'advanceReadWatermark'>;
  readonly store: Pick<DomainStore, 'getBot'>;
  readonly events: EventBus;
  readonly harnessInstance: Harness;
  cursorBefore(conversationId: string, entryId: string): Promise<Cursor | null>;
  dmActivities(limit?: number): Promise<DmActivity[]>;
  historyPage: ConversationService['historyPage'];
  listThreads: ConversationService['listThreads'];
  liveState(conversationId: string): Promise<LiveStateView>;
  promptPreview(conversationId: string): Promise<PromptPreviewView>;
  specEntry(conversationId: string, boardTaskId?: string, requestedConversationId?: string): Promise<ThreadEntry | null>;
  taskConversationId(conversationId: string, boardTaskId: string): string;
  thread: ConversationService['thread'];
  topicStartSeq(conversationId: string): Promise<number | null>;
  topics(conversationId: string, maxRecords?: number): Promise<TopicsResult>;
  topicsPage(
    conversationId: string,
    options?: { limit?: number; cursor?: string; maxRecords?: number; q?: string },
  ): Promise<TopicsPageResult>;
  transcriptPage: ConversationService['transcriptPage'];
  transcriptWindow: ConversationService['transcriptWindow'];
}

/** `?paged=` / `?crossBot=` style flags: absent is false, anything but an explicit false is true. */
function parseBooleanFlag(raw: string | undefined): boolean {
  if (raw === undefined || raw === '') return false;
  const value = raw.toLowerCase();
  return value !== '0' && value !== 'false' && value !== 'no';
}

export function registerThreadReads(app: Hono, platform: ThreadReadsRouteDeps): void {
  app.get('/api/threads', async (c) => {
    const botId = c.req.query('botId');
    const threads = await platform.listThreads(botId);
    return c.json(threads);
  });

  /**
   * Sidebar unread badges: the newest entry seq of every bot's DM plus any server-persisted read watermark (`readSeq`).
   */
  app.get('/api/unread', async (c) => c.json({ bots: await platform.dmActivities() }));

  /**
   * Advance a bot's server-side read watermark monotonically (`MAX(existing, seq)`) and broadcast SSE `read`
   * so other open tabs/devices clear their badges in real time.
   */
  app.post('/api/bots/:id/read', async (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    const body = await parseJsonBody(c, markReadSchema);
    if (!Number.isSafeInteger(body.seq) || body.seq < 0) {
      return c.json({ error: 'seq 必须是非负整数', code: 'invalid_seq' }, 400);
    }
    const result = platform.db.advanceReadWatermark(botId, body.seq);
    if (result.changed) {
      publishReadWatermark(platform.events, {
        botId,
        readSeq: result.readSeq,
        updatedAt: result.updatedAt,
      });
    }
    return c.json({ ok: true, botId, readSeq: result.readSeq, updatedAt: result.updatedAt });
  });

  app.get('/api/threads/:conversationId', async (c) => {
    const conversationId = c.req.param('conversationId');
    // `?taskId=` reads the work-order session (or a private subagent session) instead of the dm the card lives in.
    const taskId = c.req.query('taskId');
    const rawSinceSeq = c.req.query('sinceSeq');
    const parsedSinceSeq = rawSinceSeq !== undefined ? Number(rawSinceSeq) : NaN;
    const sinceSeq = !taskId && Number.isSafeInteger(parsedSinceSeq) && parsedSinceSeq > 0 ? parsedSinceSeq : 0;

    // 带有效水位 `sinceSeq` 的 DM 请求先尝试走增量 delta：有本地缓存时只返回新增条目，无新消息仅 ~200B；
    // 水位过期 / 跨 reset / 有删除墓碑 / 超上限页数（5 页 × 200 条）则透明回退到完整的 100 条首屏窗口。
    if (!taskId && sinceSeq > 0) {
      const [deltaResult, live, thread, topicSeq] = await Promise.all([
        readSafeSinceSeqDelta(platform, conversationId, sinceSeq, { maxPages: SINCE_SEQ_DELTA_MAX_PAGES }),
        platform.liveState(conversationId),
        platform.thread(conversationId),
        platform.topicStartSeq(conversationId),
      ]);
      if (deltaResult.safe && (topicSeq === null || topicSeq <= sinceSeq)) {
        return c.json({
          thread,
          entries: projectClientThreadEntries(deltaResult.entries, { foldProcess: true }),
          delta: true,
          live,
          topicSeq,
        });
      }
    }

    // 三个视图（首屏窗口 / 更早分页 / Spec）必须看同一条会话，否则 Spec 与轨迹会各自漂移（D131）。
    const target = taskId ? platform.taskConversationId(conversationId, taskId) : conversationId;
    const [transcript, live, thread] = await Promise.all([
      // A task's interval is already bounded by the task itself, so it is never truncated; the chat window is.
      taskId
        ? platform.transcriptWindow(target, TRANSCRIPT_PAGE, { sliceBySeq: true }).then((win) => ({ ...win, truncated: false }))
        : platform.transcriptWindow(conversationId, TRANSCRIPT_WINDOW_DEFAULT, { sliceBySeq: true, unit: 'visible' }),
      platform.liveState(conversationId),
      // P-b（D178）：按主键点查这一条，不再为了找一行把整份索引列出来。形状不变：仍是 dm 的那一条，task 会话
      // 依旧是 `undefined`（`kind === 'dm'` 的过滤在 `Platform.thread` 里，与旧的 `listThreads()` 同口径，D53）。
      platform.thread(conversationId),
    ]);
    // 执行控制台（`?taskId=`）除了窗口，还要三样跟窗口大小无关的东西：这条执行收到的首条指令（Spec 卡）、
    // 「比窗口最老一条更早」的游标（`entriesCursor`，`null` = 窗口已经到这条执行的第一条记录），以及当前
    // 话题的稳定标识（`topicSeq`）。长执行里首条指令必然被挤出窗口，Spec 卡不能靠 `entries` 里找；话题超过
    // 一屏之后 `pi.reset` 分隔线同样会滑出窗口，客户端也不能靠「窗口里有没有分隔线」判断换没换话题（#485）。
    let execution: { specEntry?: ThreadEntry | null; entriesCursor?: string | null; topicSeq?: number | null } = {};
    if (taskId) {
      // 窗口最老的那一条：按 `seq` 取，不取数组首项 —— 显示序（`orderEntries`）会把压缩分隔线按 `anchorSeq`
      // 前移，让页首出现 seq 更大的记录。
      const oldest = transcript.entries.reduce<ThreadEntry | null>(
        (min, entry) => (min === null || entry.seq < min.seq ? entry : min),
        null,
      );
      // 窗口最老一条**就是 topic 起点**（`pi.reset` 分隔线）时，「加载更早」已经到头了：再往前一页只会翻进
      // 上一个话题（D25）。这种形状出现在回退到执行方 dm 的路径上（会话有重置、当前话题又短于窗口时，窗口
      // 首条恰是那条分隔线），实现在 `transcriptPage` 里停 reset 是停不住的 —— 游标是这一层发的。
      // 若首屏扫描撞了 50 页原始记录上限仍未凑满一页（含 0 条可见记录的空首屏，#473），本批扫描并未裁掉任何
      // 可见条目，直接沿用扫描停下的原始记录边界游标（`resumeCursor`）往更早继续翻页。
      const atTopicStart = oldest?.kind === 'pi.reset';
      const [specEntry, older] = await Promise.all([
        platform.specEntry(target, taskId, conversationId),
        atTopicStart
          ? Promise.resolve(null)
          : oldest === null || transcript.entries.length < TRANSCRIPT_PAGE
            ? Promise.resolve(transcript.resumeCursor ?? null)
            : platform.cursorBefore(target, String(oldest.seq)),
      ]);
      // 话题标识在窗口**之后**读（窗口在上面的 `Promise.all` 里已经取完）：这样它只可能比窗口新，绝不会让
      // 一条旧话题的窗口顶着新话题的标识下发，客户端据此只会**丢页**、不会混话题（#485）。
      const topicSeq = await platform.topicStartSeq(target);
      execution = {
        specEntry: specEntry ? projectClientThreadEntries([specEntry])[0] : specEntry,
        entriesCursor: encodeHistoryCursor(older),
        topicSeq,
      };
    }
    // DM 主窗与任务控制台同一份游标口径（D264）：窗口最老一条之前还有当前话题的记录时才发
    // `entriesCursor`，遇到 `pi.reset` 或已到话题头则为 `null`。同时发 `topicSeq`，供客户端
    // 在 SSE snapshot / 首屏刷新并集时按话题边界裁剪，不得把上一话题留在新窗口。
    if (!taskId) {
      const meta = await resolveDmWindowMeta(platform, conversationId, transcript);
      execution = { ...execution, ...meta };
    }
    return c.json({
      thread,
      entries: taskId
        ? projectClientThreadEntries(transcript.entries)
        : projectClientThreadEntries(transcript.entries, { foldProcess: true }),
      truncated: transcript.truncated,
      ...(sinceSeq > 0 ? { delta: false } : {}),
      live,
      ...execution,
    });
  });

  /**
   * 开发者视图的「本轮提示词」（T-i / R-18）：最近一轮实际发给模型的正文，只读。
   *
   * 为什么单独一条路由、而不是塞进 `/api/threads/:conversationId`：这段正文可以很大，而普通聊天页一个字节都
   * 不需要它 —— 单独一条，才有「开发者视图关着 = 0 字节」这条判据。空态（还没有任何一轮 / 会话不可读）也是 200。
   */
  app.get('/api/threads/:conversationId/prompt-preview', async (c) =>
    c.json(await platform.promptPreview(c.req.param('conversationId'))),
  );

  /**
   * Decode a cursor this endpoint handed out. It is user input on the way back, so anything that is not a
   * JSON object with a numeric `after` (and a known `order`) is rejected here rather than thrown by storage.
   */
  const decodeHistoryCursor = (raw: string): Cursor | undefined => {
    try {
      const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { after?: unknown; order?: unknown };
      if (typeof value?.after !== 'number' || !Number.isSafeInteger(value.after)) return undefined;
      if (value.order !== undefined && value.order !== 'ascending' && value.order !== 'descending') return undefined;
      return value.order === undefined
        ? { after: value.after }
        : { after: value.after, order: value.order as 'ascending' | 'descending' };
    } catch {
      return undefined;
    }
  };

  /**
   * Raw history paging (PRD §14.6 M5). `GET /api/threads/:cid` stays the *current* topic (it reads
   * `context()`, so a reset ends it); this endpoint reads the raw history, so the topics a reset hid are
   * still readable. Read-back only: what this returns never changes what the model sees.
   *
   * `limit` defaults to `HISTORY_PAGE_DEFAULT`, capped at `HISTORY_PAGE_MAX`. `cursor` pages in the
   * direction it was issued for. `around=<entryId>` returns the page that *starts* at that entry, for
   * "jump to the beginning of this topic"; an id that is not an entry of this conversation is a 400, never
   * an empty page.
   *
   * `?taskId=` reads **one execution's trace** instead of the raw history of `:conversationId`: same
   * conversation resolution as `GET /api/threads/:cid?taskId=` (work session → subagent session → executor
   * dm, D131), and pages toward **older** steps only until the first record of that execution. This is what
   * lets the console show a trace with no size limit: the first page is the newest one, and `nextCursor`
   * walks back to the very beginning (`null` = this page holds the first entry). `prevCursor` is always
   * `null` here — the newest page is re-read from `GET /api/threads/:cid?taskId=`, never paged forward.
   *
   * `topicSeq` is the topic identity this page belongs to (same contract as the console's first screen): a
   * page carrying a `topicSeq` the client no longer recognises is a late page from another topic and must be
   * dropped instead of merged (#485).
   */
  app.get('/api/threads/:conversationId/entries', async (c) => {
    const conversationId = c.req.param('conversationId');
    const rawLimit = c.req.query('limit');
    const rawCursor = c.req.query('cursor');
    const around = c.req.query('around');
    const taskId = c.req.query('taskId');
    // 主聊天窗「往上加载更早」（D264 / D281）：停在当前话题的 `pi.reset`，按可见消息计页。
    const withinTopic = c.req.query('withinTopic') === '1' || c.req.query('withinTopic') === 'true';
    const rawFromSeq = c.req.query('fromSeq');
    const rawToSeq = c.req.query('toSeq');

    if (rawFromSeq !== undefined || rawToSeq !== undefined) {
      if (rawFromSeq === undefined || rawToSeq === undefined) {
        return c.json({ error: 'fromSeq 与 toSeq 必须同时提供', code: 'invalid_query' }, 400);
      }
      if (rawCursor || around || taskId || withinTopic) {
        return c.json(
          { error: 'fromSeq/toSeq 不能与 cursor/around/taskId/withinTopic 同时使用', code: 'invalid_query' },
          400,
        );
      }
      const fromSeq = Number.parseInt(rawFromSeq, 10);
      const toSeq = Number.parseInt(rawToSeq, 10);
      if (
        !Number.isSafeInteger(fromSeq) ||
        !Number.isSafeInteger(toSeq) ||
        fromSeq < 1 ||
        toSeq < fromSeq ||
        String(fromSeq) !== rawFromSeq ||
        String(toSeq) !== rawToSeq
      ) {
        return c.json({ error: 'fromSeq/toSeq 必须是合法正整数且 fromSeq <= toSeq', code: 'invalid_query' }, 400);
      }
      const rangeLimit = rawLimit === undefined ? PROCESS_RANGE_DEFAULT : Number(rawLimit);
      if (
        !Number.isSafeInteger(rangeLimit) ||
        rangeLimit < 1 ||
        (rawLimit !== undefined && String(rangeLimit) !== rawLimit)
      ) {
        return c.json({ error: `limit 必须是正整数（上限 ${PROCESS_RANGE_MAX}）`, code: 'invalid_limit' }, 400);
      }
      const result = await platform.historyPage(conversationId, {
        limit: Math.min(rangeLimit, PROCESS_RANGE_MAX),
        range: { fromSeq, toSeq },
      });
      if (result.ok === false) {
        return c.json({ error: `会话不存在: ${conversationId}`, code: 'conversation_not_found' }, 404);
      }
      const hasMore = result.page.prevCursor !== null;
      const lastReturned = result.page.entries[result.page.entries.length - 1];
      const fallbackAfter = result.page.prevCursor ? Number(result.page.prevCursor.after) : NaN;
      return c.json({
        entries: projectClientThreadEntries(result.page.entries),
        hasMore,
        nextFromSeq: hasMore
          ? lastReturned
            ? lastReturned.seq + 1
            : Number.isSafeInteger(fallbackAfter)
              ? fallbackAfter + 1
              : null
          : null,
      });
    }

    const parsedLimit = rawLimit === undefined ? HISTORY_PAGE_DEFAULT : Number.parseInt(rawLimit, 10);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
      return c.json({ error: `limit 必须是正整数（上限 ${HISTORY_PAGE_MAX}）`, code: 'invalid_limit' }, 400);
    }
    if (rawCursor && around) {
      return c.json({ error: 'cursor 与 around 不能同时使用', code: 'invalid_query' }, 400);
    }
    if (taskId && around) {
      return c.json({ error: 'taskId 与 around 不能同时使用', code: 'invalid_query' }, 400);
    }
    if (withinTopic && around) {
      return c.json({ error: 'withinTopic 与 around 不能同时使用', code: 'invalid_query' }, 400);
    }
    if (withinTopic && taskId) {
      return c.json({ error: 'withinTopic 与 taskId 不能同时使用', code: 'invalid_query' }, 400);
    }
    let cursor: Cursor | undefined;
    if (rawCursor) {
      cursor = decodeHistoryCursor(rawCursor);
      if (!cursor) return c.json({ error: 'cursor 无法解析', code: 'invalid_cursor' }, 400);
    }

    if (taskId || withinTopic) {
      // Execution pages and the DM window's "load earlier" only walk toward older steps;
      // an ascending cursor belongs to the raw-history path.
      if (cursor?.order === 'ascending') {
        return c.json(
          { error: taskId ? 'taskId 分页只支持往更早翻' : 'withinTopic 分页只支持往更早翻', code: 'invalid_cursor' },
          400,
        );
      }
      const target = taskId ? platform.taskConversationId(conversationId, taskId) : conversationId;
      const paged = await platform.transcriptPage(target, {
        limit: Math.min(parsedLimit, TRANSCRIPT_PAGE_MAX),
        cursor,
        ...(withinTopic ? { unit: 'visible' as const } : {}),
      });
      if (paged.ok === false) {
        return c.json({ error: `会话不存在: ${target}`, code: 'conversation_not_found' }, 404);
      }
      // 话题标识在这一页**之后**读，理由同首屏路由：它只可能比这一页新，客户端拿到不一致的标识只会丢掉这一
      // 页（并等下一次轮询把新话题带回来），不会把别的执行拼进当前轨迹（#485）。
      const topicSeq = await platform.topicStartSeq(target);
      return c.json({
        entries: withinTopic
          ? projectClientThreadEntries(paged.page.entries, { foldProcess: true })
          : projectClientThreadEntries(paged.page.entries),
        nextCursor: encodeHistoryCursor(paged.page.nextCursor),
        prevCursor: null,
        topicSeq,
      });
    }

    const result = await platform.historyPage(conversationId, {
      limit: Math.min(parsedLimit, HISTORY_PAGE_MAX),
      cursor,
      around,
    });
    // `ok === false` rather than `!result.ok`: this project compiles with `strict: false`, where the
    // negated form does not narrow the union (verified with tsc).
    if (result.ok === false) {
      return result.reason === 'conversation'
        ? c.json({ error: `会话不存在: ${conversationId}`, code: 'conversation_not_found' }, 404)
        : c.json({ error: `条目不存在: ${around}`, code: 'entry_not_found' }, 400);
    }
    // `entries` is chronological (oldest first); `nextCursor` walks toward older, `prevCursor` toward newer.
    return c.json({
      entries: projectClientThreadEntries(result.page.entries),
      nextCursor: encodeHistoryCursor(result.page.nextCursor),
      prevCursor: encodeHistoryCursor(result.page.prevCursor),
    });
  });

  /**
   * 思考正文按需读取（D264）：列表 / 窗口 / SSE 只带 `thinkingChars`，展开卡片时再拉全文。
   * 空思考也是 200（`thinking: ''`），与「条目不存在」的 404 分开。
   */
  app.get('/api/threads/:conversationId/entries/:entryId/thinking', async (c) => {
    const conversationId = c.req.param('conversationId');
    const entryId = c.req.param('entryId');
    const result = await platform.historyPage(conversationId, { limit: 1, around: entryId });
    if (result.ok === false) {
      return result.reason === 'conversation'
        ? c.json({ error: `会话不存在: ${conversationId}`, code: 'conversation_not_found' }, 404)
        : c.json({ error: `条目不存在: ${entryId}`, code: 'entry_not_found' }, 404);
    }
    const entry = result.page.entries.find((item) => item.id === entryId);
    if (!entry) {
      return c.json({ error: `条目不存在: ${entryId}`, code: 'entry_not_found' }, 404);
    }
    return c.json({ thinking: (entry.thinking ?? '').trim() });
  });

  /**
   * 通用正文按需读取（D264 扩展）：`tool`（非 dispatch）输出与 `app.compaction` 摘要在列表/窗口/SSE
   * 中同样只带 `textChars`，展开或打开弹窗时按需拉全文。
   */
  app.get('/api/threads/:conversationId/entries/:entryId/content', async (c) => {
    const conversationId = c.req.param('conversationId');
    const entryId = c.req.param('entryId');
    const result = await platform.historyPage(conversationId, { limit: 1, around: entryId });
    if (result.ok === false) {
      return result.reason === 'conversation'
        ? c.json({ error: `会话不存在: ${conversationId}`, code: 'conversation_not_found' }, 404)
        : c.json({ error: `条目不存在: ${entryId}`, code: 'entry_not_found' }, 404);
    }
    const entry = result.page.entries.find((item) => item.id === entryId);
    if (!entry) {
      return c.json({ error: `条目不存在: ${entryId}`, code: 'entry_not_found' }, 404);
    }
    return c.json({
      text: entry.text ?? '',
      thinking: (entry.thinking ?? '').trim(),
      ...(entry.toolArgs ? { toolArgs: entry.toolArgs } : {}),
    });
  });

  /**
   * Topic list for the sidebar (PRD §14.6, D25/D27): the raw history split at `pi.reset` boundaries, same
   * read-back surface as `/entries`, so the topics a reset hid stay listable. Read-back only — what it
   * returns never changes what the model sees.
   *
   * Two shapes, one route, chosen by `paged` (same flag the board lists use):
   *
   * - **legacy** (no `paged`): the whole list, oldest first, `index` 1..N, `isCurrent` last. Every existing
   *   caller and test pins this, so it does not change.
   * - **`paged=1&limit=&cursor=`**: a window of at most `limit` topics ordered **newest first**, plus
   *   `nextCursor` / `total` / `truncated`.
   *
   * The order has to be decided here and not in the browser: sorting one page client-side cannot fix a
   * paging whose pages were cut from an ascending sequence (page 2 would hold topics older than everything on
   * page 1), and the cursor is only meaningful against the same order it was taken from.
   */
  app.get('/api/threads/:conversationId/topics', async (c) => {
    const conversationId = c.req.param('conversationId');
    const maxParam = c.req.query('maxRecords');
    const maxRecords = maxParam ? Number(maxParam) : undefined;
    const maxRecordsValue =
      maxRecords !== undefined && Number.isFinite(maxRecords) && maxRecords > 0 ? maxRecords : undefined;
    const paged = parseBooleanFlag(c.req.query('paged'));
    if (paged) {
      const limitParam = c.req.query('limit');
      const limit = limitParam === undefined || limitParam === '' ? undefined : Number(limitParam);
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
        return c.json({ error: `limit 必须是正整数（上限 ${TOPIC_LIST_MAX}）`, code: 'invalid_limit' }, 400);
      }
      const q = c.req.query('q')?.trim() || undefined;
      const result = await platform.topicsPage(conversationId, {
        limit,
        cursor: c.req.query('cursor') || undefined,
        maxRecords: maxRecordsValue,
        q,
      });
      // `ok === false` rather than `!result.ok`: `strict: false` does not narrow the negated form.
      if (result.ok === false) {
        return c.json({ error: `会话不存在: ${conversationId}`, code: 'conversation_not_found' }, 404);
      }
      return c.json(result.page);
    }
    const result = await platform.topics(conversationId, maxRecordsValue);
    if (result.ok === false) {
      return c.json({ error: `会话不存在: ${conversationId}`, code: 'conversation_not_found' }, 404);
    }
    return c.json({ topics: result.topics, truncated: result.truncated });
  });

}
