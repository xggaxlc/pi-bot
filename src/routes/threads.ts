// 线程与消息域路由（D129 Step 1）：原 src/server.ts 的 `// ---- threads` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import fs from 'node:fs';
import { Readable } from 'node:stream';
import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { arr, bool, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import type { Cursor } from '@earendil-works/pi-durable';
import {
  AttachmentError,
  AttachmentQuotaError,
  buildUploadContentDisposition,
  deleteStagedUpload,
  isValidStageId,
  parseByteRange,
  resolveUpload,
  stageUploadStream,
  uploadContentType,
} from '../media/inbound-attachments.js';
import { publishReadWatermark } from '../runtime/activity-feed.js';
import { HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX, TOPIC_LIST_MAX, TRANSCRIPT_PAGE_MAX, TRANSCRIPT_WINDOW_DEFAULT } from '../runtime/platform.js';
import type { Platform, ThreadEntry } from '../runtime/platform.js';
import { TRANSCRIPT_PAGE } from '../runtime/thread-query.js';
import { projectClientThreadEntries } from '../runtime/client-entry.js';
import { encodeHistoryCursor, resolveDmWindowMeta } from '../runtime/dm-window-meta.js';
import { readSafeSinceSeqDelta, SINCE_SEQ_DELTA_MAX_PAGES } from '../runtime/since-seq-safety.js';
import { NoModelConfiguredError, SubscriptionUnavailableError } from '../runtime/models.js';
import type { FollowUpStatus } from '../contracts/followup.js';
import { toFollowUpView } from '../runtime/followups.js';
import { InvalidMessageReplyError, ThreadBotMismatchError } from '../runtime/conversation-service.js';
import { parseJsonBody } from './http.js';

/** `?paged=` / `?crossBot=` style flags: absent is false, anything but an explicit false is true. */
function parseBooleanFlag(raw: string | undefined): boolean {
  if (raw === undefined || raw === '') return false;
  const value = raw.toLowerCase();
  return value !== '0' && value !== 'false' && value !== 'no';
}

const editQueueItemSchema = obj({
  text: opt(str()),
  removeImageNames: opt(arr(str())),
  removeImageUrls: opt(arr(str())),
  keepImageUrls: opt(arr(str())),
});

const archiveThreadSchema = obj({
  archived: opt(bool()),
});

const resetThreadSchema = obj({
  handoff: opt(str()),
});

const existingAttachmentSchema = obj({
  name: str(),
  kind: oneOf(['image', 'video', 'text', 'file'] as const),
  url: str(),
});

const queueEditAnchorSchema = obj({
  leadingIds: arr(str()),
  trailingIds: arr(str()),
});

const reinsertQueueItemSchema = obj({
  text: opt(str()),
  mode: opt(oneOf(['steer', 'followUp'] as const)),
  existingAttachments: opt(arr(existingAttachmentSchema)),
  stagedUploads: opt(arr(str())),
  replyToEntryId: opt(str()),
  anchor: opt(queueEditAnchorSchema),
  onlyIfBusy: opt(bool()),
});

const sendMessageSchema = obj({
  text: opt(str()),
  mode: opt(oneOf(['steer', 'followUp', 'interrupt'] as const)),
  threadId: opt(str()),
  replyToEntryId: opt(str()),
  stagedUploads: opt(arr(str())),
  existingAttachments: opt(arr(existingAttachmentSchema)),
});

const markReadSchema = obj({
  seq: int({ minimum: 0 }),
});

const updateTodosSchema = obj({
  action: oneOf(['toggle', 'start', 'complete', 'pending', 'remove', 'clear_completed', 'clear'] as const),
  id: opt(str()),
});

const threadAgentSchema = obj(
  {
    model: opt(obj({ provider: str(), modelId: str() }, { open: true })),
    thinkingLevel: opt(oneOf(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const)),
  },
  { open: true },
);

export function registerThreads(app: Hono, platform: Platform): void {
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
          entries: projectClientThreadEntries(deltaResult.entries),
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
        : platform.transcriptWindow(conversationId, TRANSCRIPT_WINDOW_DEFAULT, { sliceBySeq: true }),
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
      entries: projectClientThreadEntries(transcript.entries),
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
    const parsedLimit = rawLimit === undefined ? HISTORY_PAGE_DEFAULT : Number.parseInt(rawLimit, 10);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
      return c.json({ error: `limit 必须是正整数（上限 ${HISTORY_PAGE_MAX}）`, code: 'invalid_limit' }, 400);
    }
    const rawCursor = c.req.query('cursor');
    const around = c.req.query('around');
    const taskId = c.req.query('taskId');
    // 主聊天窗「往上加载更早」（D264）：停在当前话题的 `pi.reset`，不走会跨话题的 raw-history 分页。
    const withinTopic = c.req.query('withinTopic') === '1' || c.req.query('withinTopic') === 'true';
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
      });
      if (paged.ok === false) {
        return c.json({ error: `会话不存在: ${target}`, code: 'conversation_not_found' }, 404);
      }
      // 话题标识在这一页**之后**读，理由同首屏路由：它只可能比这一页新，客户端拿到不一致的标识只会丢掉这一
      // 页（并等下一次轮询把新话题带回来），不会把别的执行拼进当前轨迹（#485）。
      const topicSeq = await platform.topicStartSeq(target);
      return c.json({
        entries: projectClientThreadEntries(paged.page.entries),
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

  app.post('/api/threads/:conversationId/abort', async (c) => {
    await platform.abortThread(c.req.param('conversationId'));
    return c.json({ ok: true });
  });

  app.post('/api/threads/:conversationId/queue/:submissionId/steer', async (c) => {
    const conversationId = c.req.param('conversationId');
    const submissionId = c.req.param('submissionId');
    const success = await platform.steerQueueItem(conversationId, submissionId);
    return c.json({ ok: success });
  });

  app.post('/api/threads/:conversationId/queue/:submissionId/interrupt', async (c) => {
    const conversationId = c.req.param('conversationId');
    const submissionId = c.req.param('submissionId');
    const success = await platform.interruptQueueItem(conversationId, submissionId);
    return c.json({ ok: success });
  });

  app.post('/api/threads/:conversationId/queue/:submissionId/begin-edit', async (c) => {
    const conversationId = c.req.param('conversationId');
    const submissionId = c.req.param('submissionId');
    const result = await platform.beginEditQueueItem(conversationId, submissionId);
    return c.json(result);
  });

  app.post('/api/threads/:conversationId/queue/reinsert', async (c) => {
    const conversationId = c.req.param('conversationId');
    try {
      const body = await parseJsonBody(c, reinsertQueueItemSchema);
      const text = body.text ?? '';
      const existingAttachments = body.existingAttachments ?? [];
      const stagedUploads = body.stagedUploads ?? [];
      if (!text.trim() && existingAttachments.length === 0 && stagedUploads.length === 0) {
        return c.json({ error: '请输入文字或添加文件' }, 400);
      }
      const result = await platform.reinsertQueueItem({
        conversationId,
        text,
        mode: body.mode,
        existingAttachments,
        stagedUploads,
        replyToEntryId: body.replyToEntryId,
        anchor: body.anchor,
        onlyIfBusy: body.onlyIfBusy,
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof InvalidMessageReplyError) return c.json({ error: message, code: 'invalid_reply' }, 400);
      if (error instanceof NoModelConfiguredError) return c.json({ error: message, code: error.code }, 400);
      if (error instanceof SubscriptionUnavailableError) return c.json({ error: message, code: error.code }, 409);
      return c.json({ error: message }, error instanceof AttachmentError ? 400 : 500);
    }
  });

  app.patch('/api/threads/:conversationId/queue/:submissionId', async (c) => {
    const body = await parseJsonBody(c, editQueueItemSchema);
    if (!body.text?.trim()) return c.json({ error: 'text 不能为空' }, 400);
    const success = await platform.editQueueItem(
      c.req.param('conversationId'),
      c.req.param('submissionId'),
      body.text,
      {
        removeImageNames: body.removeImageNames,
        removeImageUrls: body.removeImageUrls,
        keepImageUrls: body.keepImageUrls,
      },
    );
    return c.json({ ok: success });
  });

  /**
   * 清掉「编辑中的排队消息」服务端留底（N1）：用户选了「保留在输入框」或「放弃」之后，这条消息不再属于
   * 队列，下一次打开会话不该再被恢复一次。放在 `:submissionId` 之前：`edit-draft` 是固定路径段。
   */
  app.delete('/api/threads/:conversationId/queue/edit-draft', async (c) => {
    const cleared = await platform.clearQueueEditDraft(c.req.param('conversationId'));
    return c.json({ ok: true, cleared });
  });

  app.delete('/api/threads/:conversationId/queue/:submissionId', async (c) => {
    const conversationId = c.req.param('conversationId');
    const submissionId = c.req.param('submissionId');
    const success = await platform.cancelQueueItem(conversationId, submissionId);
    return c.json({ ok: success });
  });

  /**
   * Delete one attachment of one `send_file` delivery (D115).
   *
   * A sub-resource of an entry rather than a field on the message endpoint: the thing being named is exactly one
   * attachment of one immutable entry, and `DELETE` on that path says so without a body. The index is the position
   * in the entry's **own** `data.attachments` (stable — entries never renumber), so a client never has to send the
   * stored name, and a stale index can only ever be refused (400), never hit a different file.
   */
  app.delete('/api/threads/:conversationId/entries/:entryId/attachments/:index', async (c) => {
    const conversationId = c.req.param('conversationId');
    const entryId = c.req.param('entryId');
    const rawIndex = c.req.param('index');
    const index = Number(rawIndex);
    if (!Number.isSafeInteger(Number(conversationId)) || Number(conversationId) <= 0) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    if (!Number.isSafeInteger(Number(entryId)) || Number(entryId) <= 0) {
      return c.json({ error: `条目 id 必须是正整数：${entryId}`, code: 'invalid_entry' }, 400);
    }
    if (!Number.isSafeInteger(index) || index < 0) {
      return c.json({ error: `附件序号必须是非负整数：${rawIndex}`, code: 'invalid_index' }, 400);
    }
    const result = await platform.deleteAttachment({ conversationId, entryId, index });
    if (result.ok) return c.json(result);
    // 4xx for anything the caller can fix, 5xx only when the transcript write itself failed.
    const status =
      result.code === 'conversation_not_found' || result.code === 'entry_not_found'
        ? 404
        : result.code === 'foreign_attachment'
          ? 403
          : result.code === 'write_failed'
            ? 500
            : 400;
    return c.json({ error: result.message, code: result.code }, status);
  });

  app.post('/api/threads/:conversationId/archive', async (c) => {
    const body = await parseJsonBody(c, archiveThreadSchema, { fallback: {} });
    await platform.archiveThread(c.req.param('conversationId'), body.archived !== false);
    return c.json({ ok: true });
  });

  /** Start a new context; the memory snapshot is refreshed in the same step (design §4.1). */
  app.post('/api/threads/:conversationId/reset', async (c) => {
    const body = await parseJsonBody(c, resetThreadSchema, { fallback: {} });
    try {
      await platform.resetThread(c.req.param('conversationId'), body.handoff);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post('/api/threads/:conversationId/refresh-memory', async (c) => {
    await platform.refreshMemory(c.req.param('conversationId'));
    return c.json({ ok: true });
  });

  /**
   * 聊天窗口底部切换模型 / 思考深度：只改**这一个会话**实际跑的那份 `pi.agent`（和决定它的 `app.thread`）。
   *
   * 为什么需要单独一条：`PATCH /api/bots/:id` 改的是 Bot 默认，一个会话已经生在旧模型上时，那一轮用的仍是
   * `pi.agent.model` —— 于是菜单写着新模型、真正跑的是旧的。写 `app.thread.model` 是关键：`refreshMemory()` 以
   * 它为准，否则 Bot 保存后的一次冻结又会把会话改回 Bot 默认（会话级切换必须黏住）。
   *
   * 只接受 `kind === 'dm'`：任务 / 分身会话的模型是工单身份的一部分，不能从这里改。
   * 模型必须在目录里解析得到：写一个目录里不存在的模型，之后每一轮都报错，比不切更糟。
   * Bot 配置不在这里改 —— 调用方（聊天窗口）同时 `PATCH /api/bots/:id` 维持现有习惯。
   */
  app.patch('/api/threads/:conversationId/agent', async (c) => {
    const conversationId = c.req.param('conversationId');
    if (!/^[1-9]\d*$/.test(conversationId) || !Number.isSafeInteger(Number(conversationId))) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const body = await parseJsonBody(c, threadAgentSchema);
    if (!body.model && body.thinkingLevel === undefined) {
      return c.json({ error: '至少提供 model 或 thinkingLevel', code: 'empty_agent_patch' }, 400);
    }
    const thread = await platform.threadService.thread(conversationId);
    if (!thread) return c.json({ error: '会话不存在', code: 'thread_not_found' }, 404);
    if (thread.kind !== 'dm') {
      return c.json({ error: '只有聊天会话（dm）能切换模型', code: 'not_dm_thread' }, 400);
    }
    const model = body.model ? platform.models.resolve(body.model) : undefined;
    if (body.model && !model) {
      return c.json(
        { error: `模型不在目录里：${body.model.provider}/${body.model.modelId}`, code: 'invalid_model' },
        400,
      );
    }
    const applied = await platform.threadService.setThreadAgentOverrides(conversationId, {
      ...(model ? { model } : {}),
      ...(body.thinkingLevel !== undefined ? { thinkingLevel: body.thinkingLevel } : {}),
    });
    return c.json({ ok: true, conversationId, ...applied });
  });

  app.patch('/api/threads/:conversationId/todos', async (c) => {
    const conversationId = c.req.param('conversationId');
    if (!/^[1-9]\d*$/.test(conversationId) || !Number.isSafeInteger(Number(conversationId))) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const body = await parseJsonBody(c, updateTodosSchema);
    const needsId = body.action !== 'clear' && body.action !== 'clear_completed';
    if (needsId && (!body.id || !body.id.trim())) {
      return c.json({ error: '操作待办条目必须提供 id', code: 'missing_todo_id' }, 400);
    }
    const result = await platform.updateTodos(conversationId, { action: body.action, id: body.id });
    if (result.ok === false) {
      return c.json({ error: result.message, code: result.code }, result.status);
    }
    return c.json({ ok: true, todos: result.todos });
  });

  app.get('/api/threads/:conversationId/followups', (c) => {
    const conversationId = c.req.param('conversationId');
    if (!/^[1-9]\d*$/.test(conversationId) || !Number.isSafeInteger(Number(conversationId))) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const rawStatus = c.req.query('status');
    let status: FollowUpStatus | undefined;
    if (rawStatus !== undefined && rawStatus !== '') {
      if (rawStatus === 'pending' || rawStatus === 'fired' || rawStatus === 'cancelled' || rawStatus === 'failed') {
        status = rawStatus;
      } else {
        return c.json({ error: `无效的跟进状态：${rawStatus}`, code: 'invalid_status' }, 400);
      }
    }
    const followUps = platform.followUps.listFollowUps({ conversationId, status }).map(toFollowUpView);
    return c.json({ followUps });
  });

  app.delete('/api/threads/:conversationId/followups/:followUpId', async (c) => {
    const conversationId = c.req.param('conversationId');
    if (!/^[1-9]\d*$/.test(conversationId) || !Number.isSafeInteger(Number(conversationId))) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const followUpId = c.req.param('followUpId');
    const result = await platform.followUps.cancelFollowUp({ id: followUpId, conversationId });
    if (result.ok === false) {
      const status = result.code === 'not_found' ? 404 : result.code === 'not_pending' ? 409 : 400;
      return c.json({ error: result.message, code: result.code ?? 'cancel_failed' }, status);
    }
    const followUps = platform.followUps.listFollowUps({ conversationId, status: 'pending' }).map(toFollowUpView);
    return c.json({ ok: true, followUp: toFollowUpView(result.followUp), followUps });
  });

  /** A saved paste or attachment. Names are basenames; the directory is the bot's uploads folder. */
  app.get('/api/bots/:id/uploads/:name', async (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    const name = c.req.param('name');
    const requestedFilename = c.req.query('filename');
    const file = resolveUpload(botId, name);
    if (!file) return c.json({ error: '文件不存在' }, 404);
    try {
      const stat = await fs.promises.stat(file);
      if (!stat.isFile()) return c.json({ error: '文件不存在' }, 404);
      const totalSize = stat.size;
      const contentType = uploadContentType(name);
      // Images stay `inline` — an <img> pointing here must render. Videos stay `inline` when played
      // directly in <video> (no `?filename=` download query), and switch to `attachment` when downloaded
      // with `?filename=`. Everything else is served as an attachment with `nosniff` and
      // `Content-Security-Policy: sandbox` as defense-in-depth so a browser can never execute scripts
      // (such as `.html` or `.svg` served as `text/plain; charset=utf-8`) in the app's own origin.
      const isImage = contentType.startsWith('image/');
      const isVideo = contentType.startsWith('video/');
      const inline = isImage || (isVideo && !requestedFilename);
      const etag = `W/"${totalSize}-${Math.trunc(stat.mtimeMs)}"`;
      const cacheControl = 'private, max-age=3600';
      const headers: Record<string, string> = {
        'Content-Type': contentType,
        'Content-Disposition': buildUploadContentDisposition(name, { inline, requestedFilename }),
        'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
        ETag: etag,
      };
      if (!isImage && !isVideo) {
        headers['Content-Security-Policy'] = 'sandbox';
      }

      const rangeHeader = c.req.header('range');
      const ifNoneMatch = c.req.header('if-none-match');
      if (
        !rangeHeader &&
        ifNoneMatch &&
        ifNoneMatch
          .split(',')
          .some((tag) => {
            const trimmed = tag.trim();
            return trimmed === '*' || trimmed === etag || (etag.startsWith('W/') && trimmed === etag.slice(2));
          })
      ) {
        return new Response(null, {
          status: 304,
          headers: {
            'Cache-Control': cacheControl,
            ETag: etag,
          },
        });
      }

      const isHead = c.req.method === 'HEAD';
      const range = parseByteRange(rangeHeader, totalSize);
      if (range.kind === 'unsatisfiable') {
        headers['Content-Range'] = `bytes */${totalSize}`;
        return new Response(null, { status: 416, headers });
      }
      if (range.kind === 'partial') {
        const length = range.end - range.start + 1;
        headers['Content-Range'] = `bytes ${range.start}-${range.end}/${totalSize}`;
        headers['Content-Length'] = String(length);
        if (isHead) return new Response(null, { status: 206, headers });
        const stream = fs.createReadStream(file, { start: range.start, end: range.end });
        return new Response(Readable.toWeb(stream) as ReadableStream, { status: 206, headers });
      }

      headers['Content-Length'] = String(totalSize);
      if (isHead || totalSize === 0) {
        return new Response(isHead ? null : new Uint8Array(0), { status: 200, headers });
      }
      const stream = fs.createReadStream(file);
      return new Response(Readable.toWeb(stream) as ReadableStream, { status: 200, headers });
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        return c.json({ error: '文件不存在' }, 404);
      }
      throw err;
    }
  });

  /** Stream one inbound attachment into `.staging/` without buffering large payloads in RAM. */
  app.post('/api/bots/:id/uploads/stage', async (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    const rawHeaderName = c.req.header('x-upload-filename');
    let name = c.req.query('filename') ?? 'file';
    if (rawHeaderName !== undefined) {
      try {
        name = decodeURIComponent(rawHeaderName);
      } catch {
        return c.json({ error: '文件名编码无效', code: 'invalid_filename' }, 400);
      }
    }
    const mime = c.req.header('x-upload-mime') ?? '';
    const rawLength = c.req.header('content-length');
    const parsedLength = rawLength !== undefined && rawLength.trim() !== '' ? Number(rawLength) : undefined;
    const contentLength = parsedLength !== undefined && Number.isFinite(parsedLength) ? parsedLength : undefined;

    try {
      const staged = await stageUploadStream({
        botId,
        name: name || 'file',
        mime,
        contentLength,
        stream: c.req.raw.body,
        botIds: () => platform.store.listBots().map((b) => b.id),
      });
      return c.json({
        stageId: staged.stageId,
        name: staged.name,
        kind: staged.kind,
        mime: staged.mime,
        bytes: staged.bytes,
      });
    } catch (error) {
      if (error instanceof AttachmentQuotaError) {
        return c.json({ error: error.message, code: error.code }, 507);
      }
      if (error instanceof AttachmentError) {
        return c.json({ error: error.message, code: 'attachment_error' }, 400);
      }
      throw error;
    }
  });

  app.delete('/api/bots/:id/uploads/stage/:stageId', async (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    const stageId = c.req.param('stageId');
    if (!isValidStageId(stageId)) {
      return c.json({ error: '无效的暂存标识', code: 'invalid_stage_id' }, 400);
    }
    if (!deleteStagedUpload(botId, stageId)) {
      return c.json({ error: '暂存文件不存在或不属于当前 Bot', code: 'staged_not_found' }, 404);
    }
    return c.json({ ok: true });
  });

  /** Submit user input. Returns immediately: the answer arrives through `/api/events`. */
  app.post('/api/bots/:id/messages', async (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    try {
      const body = await parseJsonBody(c, sendMessageSchema);
      const text = body.text ?? '';
      const stagedUploads = body.stagedUploads ?? [];
      const existingAttachments = body.existingAttachments ?? [];
      if (!text.trim() && stagedUploads.length === 0 && existingAttachments.length === 0) {
        return c.json({ error: '请输入文字或添加文件' }, 400);
      }
      const result = await platform.sendUserMessage({
        botId,
        text,
        mode: body.mode,
        threadId: body.threadId,
        stagedUploads,
        existingAttachments,
        replyToEntryId: body.replyToEntryId,
      });
      // D239：用户自己发了消息时关决定卡；D259：若正在等待答复，则优先处理这句新消息。
      // 系统注入 / 审批恢复 / 定时任务的输入不走这条路由，所以不会误关。失败已在里面只记 warn，不影响发送结果。
      await platform.finalizeUserMessageCards(result.conversationId, result.submissionId);
      return c.json(result);
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      const message = error instanceof Error ? error.message : String(error);
      // G-14（D152）：没配模型是一个能照做的状态，不是内部错误——400 + 错误码，前端按码引导去设置。
      if (error instanceof InvalidMessageReplyError) return c.json({ error: message, code: 'invalid_reply' }, 400);
      if (error instanceof ThreadBotMismatchError) return c.json({ error: message, code: 'thread_bot_mismatch' }, 400);
      if (error instanceof NoModelConfiguredError) return c.json({ error: message, code: error.code }, 400);
      if (error instanceof SubscriptionUnavailableError) return c.json({ error: message, code: error.code }, 409);
      return c.json({ error: message }, error instanceof AttachmentError ? 400 : 500);
    }
  });
}
