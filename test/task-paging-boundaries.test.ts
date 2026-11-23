import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * 执行控制台分页的**边界**（PR #469 事后审出的一批缺陷）。
 *
 * 四个边界，各自对应一条修法：
 *
 * 1. 窗口最老一条**就是 topic 起点**（`pi.reset` 分隔线）时，`entriesCursor` 必须是 `null`：再往前翻只会
 *    翻进上一个话题（D25）。回退到执行方 dm 的路径才会有这个形状；
 * 2. 长话题照常翻页，且翻到底不会漏到上一个话题去；
 * 3. 分页计数是**增量**的：稀疏记录下最多扫 50 页，每轮重扫已累计数组是平方级（每请求几十万次
 *    `toThreadEntry`）；
 * 4. `nextCursor` 取本页 `min(seq)`，不是 `entries[0].seq`：显示序把压缩分隔线按 `anchorSeq` 前移，页首可能
 *    是 seq 更大的分隔线，按它的 seq 发游标会让下一页重叠一页。
 *
 * 外加 Spec 卡的借用判据：`own` 缺失时不再拿别的任务的指令顶上。
 */

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-task-paging-boundaries-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

const boss = platform.store.createBot({ name: 'Boss', model: { provider: 'nope', modelId: 'nope' } });
const executor = platform.store.createBot({ name: 'Executor', model: { provider: 'nope', modelId: 'nope' } });

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/**
 * 一条专用 DM（每条用例一个新会话，互不串味）。
 *
 * 返回**数字** id：`tx.appendEntry` 收字符串 id 会走进 SDK 一条坏路径（`Unknown named parameter 'kind'`，
 * 直接把 harness 会话打死），HTTP 路由那边再 `String()`。
 */
async function newDm(name: string): Promise<number> {
  const bot = platform.store.createBot({ name, model: { provider: 'nope', modelId: 'nope' } });
  return (await platform.ensureDmThread(bot.id)).id as number;
}

/** 一条普通消息（用户说的话）。 */
async function addChat(conversationId: number, text: string, role: 'user' | 'assistant' = 'user'): Promise<string> {
  const record = await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(conversationId, {
        kind: 'app.chat',
        model: [{ role, content: [{ type: 'text', text }] }],
        data: { text, author: role, at: Date.now() },
      } as never),
    BACKGROUND_CONTEXT,
  );
  return String(record.id);
}

/** 一条派活指令（`direction: 'request'`）。`taskId` 缺省时就是「没标记归属」的老记录。 */
async function addRequest(
  conversationId: number,
  options: { text: string; taskId?: string },
): Promise<string> {
  const record = await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(conversationId, {
        kind: 'app.bot-message',
        model: [{ role: 'user', content: [{ type: 'text', text: options.text }] }],
        data: {
          from: boss.id,
          to: executor.id,
          text: options.text,
          direction: 'request',
          ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
          at: Date.now(),
        },
      } as never),
    BACKGROUND_CONTEXT,
  );
  return String(record.id);
}

/** 压缩摘要：`head` = 第一个被保留的记录。它不是 topic 边界，但显示序会把它前移到 `head` 前面（D39）。 */
async function addCompaction(conversationId: number, headId: string): Promise<string> {
  const record = await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(conversationId, {
        kind: 'pi.compaction',
        head: Number(headId),
        model: [{ role: 'user', content: [{ type: 'text', text: '早期对话的摘要' }] }],
        data: { reason: 'manual' },
      } as never),
    BACKGROUND_CONTEXT,
  );
  return String(record.id);
}

/** 真发一次 `POST /reset`：topic 起点只能这么做出来（与运行时的写法一致）。 */
async function resetThread(conversationId: number | string): Promise<void> {
  const response = await app.request(`/api/threads/${conversationId}/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(response.status, 200, 'POST /reset');
}

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (conversationId: number | string, overrides: Partial<Row>): Row => ({
  id: `page-${Math.random().toString(36).slice(2, 8)}`,
  title: 'paging',
  spec: '工单正文（弹窗不显示它）',
  priority: 'normal',
  status: 'running',
  fromBotId: boss.id,
  toBotId: executor.id,
  conversationId: String(conversationId),
  taskConversationId: null,
  runtimeTaskId: '777',
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

interface EntryDto {
  id: string;
  seq: number;
  role: string;
  kind: string;
  text: string;
  direction?: string;
  taskId?: string;
}

interface DetailDto {
  entries: EntryDto[];
  truncated: boolean;
  specEntry?: EntryDto | null;
  entriesCursor?: string | null;
}

interface PageDto {
  entries: EntryDto[];
  nextCursor: string | null;
}

const detail = async (conversationId: string, taskId: string): Promise<DetailDto> => {
  const response = await app.request(`/api/threads/${conversationId}?taskId=${taskId}`);
  assert.equal(response.status, 200);
  return (await response.json()) as DetailDto;
};

const page = async (
  conversationId: string,
  taskId: string,
  cursor: string | null,
  limit = 200,
): Promise<PageDto> => {
  const query = [`taskId=${encodeURIComponent(taskId)}`, `limit=${limit}`];
  if (cursor) query.push(`cursor=${encodeURIComponent(cursor)}`);
  const response = await app.request(`/api/threads/${conversationId}/entries?${query.join('&')}`);
  if (response.status !== 200) assert.equal(response.status, 200, await response.text());
  return (await response.json()) as PageDto;
};

test('a window that starts at the topic boundary offers no older page', async () => {
  // 回退到执行方 dm 的路径（历史行没有工单会话）：当前话题短于窗口时，窗口首条就是那条 `pi.reset`。
  const dm = await newDm('Boundary');
  await addChat(dm, '上一个话题里的话');
  await resetThread(dm);
  await addRequest(dm, { text: '【指令】新话题里的任务', taskId: 'placeholder' });
  await addChat(dm, '新话题里的第一句');
  await addChat(dm, '新话题里的第二句', 'assistant');

  const task = boardRow(dm, { taskConversationId: null });
  platform.db.upsertTask(task);

  const body = await detail(dm, task.id);
  assert.equal(body.entries[0]?.kind, 'pi.reset', '窗口从 topic 起点开始（分隔线自己也是这条话题的一条）');
  assert.equal(body.entries.length, 4);
  assert.equal(
    body.entriesCursor,
    null,
    '「加载更早」到这里就该停：再往前一页是上一个话题的记录，不属于这条执行（D25）',
  );

  // 长话题另一侧：窗口被截断时，游标必须照发，翻页也照常。
  const longDm = await newDm('BoundaryLong');
  await addChat(longDm, '上一个话题里的话');
  await resetThread(longDm);
  await addRequest(longDm, { text: '【指令】长任务', taskId: 'placeholder-long' });
  await platform.harnessInstance.commit(async (tx) => {
    for (let step = 0; step < 250; step += 1) {
      await tx.appendEntry(longDm, {
        kind: 'app.chat',
        model: [{ role: 'assistant', content: [{ type: 'text', text: `步骤 ${step}` }] }],
        data: { text: `步骤 ${step}`, author: 'bot', at: Date.now() },
      } as never);
    }
  }, BACKGROUND_CONTEXT);
  const longTask = boardRow(longDm, { taskConversationId: null });
  platform.db.upsertTask(longTask);

  const first = await detail(longDm, longTask.id);
  assert.equal(first.entries.length, 200, '窗口语义不变：最新 200 条');
  assert.equal(typeof first.entriesCursor, 'string', '话题比窗口长，就应该还能往前翻');

  const seen = new Set(first.entries.map((entry) => entry.id));
  const collected = [...first.entries];
  let cursor: string | null = first.entriesCursor ?? null;
  let pages = 1;
  while (cursor) {
    assert.ok(pages < 10, '分页没有收敛');
    const chunk: PageDto = await page(longDm, longTask.id, cursor);
    pages += 1;
    for (const entry of chunk.entries) {
      assert.equal(seen.has(entry.id), false, `同一条记录被两页都取到了：${entry.id}`);
      seen.add(entry.id);
      collected.push(entry);
    }
    cursor = chunk.nextCursor;
  }
  // reset + 指令 + 250 步 = 252 条；上一话题那一句不许漏进来。
  assert.equal(seen.size, 252, '翻到底正好是本话题的全部记录');
  assert.equal(
    collected.some((entry) => entry.text === '上一个话题里的话'),
    false,
    '上一个话题的记录一条也不许被翻出来（D25）',
  );
  const oldest = collected.reduce((min, entry) => (entry.seq < min.seq ? entry : min), collected[0]);
  assert.equal(oldest.kind, 'pi.reset', '翻到底，最老一条就是这条话题的起点');
});

test('the pager counts incrementally instead of remapping everything it has read', async () => {
  // 稀疏会话：每条都是不可显示的记录（`model` 为空 → `toThreadEntry` 返回 undefined），于是扫描跑满
  // `TRANSCRIPT_MAX_PAGES`（50 页 × 200 = 10,000 条）。每轮重扫已累计数组 = 约 25 万次 `toThreadEntry`。
  const dm = await newDm('Sparse');
  const task = boardRow(dm, { taskConversationId: null });
  platform.db.upsertTask(task);
  const records = 50 * 200 + 1;
  await platform.harnessInstance.commit(async (tx) => {
    for (let i = 0; i < records; i += 1) {
      await tx.appendEntry(dm, { kind: 'app.chat', model: [], data: { at: Date.now() } } as never);
    }
  }, BACKGROUND_CONTEXT);

  const live = (platform as unknown as { live: { toThreadEntry: (record: unknown) => unknown } }).live;
  const original = live.toThreadEntry;
  let calls = 0;
  live.toThreadEntry = function patched(record: unknown) {
    calls += 1;
    return original.call(this, record);
  };
  try {
    const chunk: PageDto = await page(dm, task.id, null);
    assert.deepEqual(chunk.entries, [], '一条可显示的都没有');
  } finally {
    live.toThreadEntry = original;
  }
  // 增量计数 = 计数 10,000 + 末尾映射 10,000 ≈ 2 万；平方级实现约 26.5 万。
  assert.ok(calls < 40_000, `toThreadEntry 被调用了 ${calls} 次，分页计数不该重扫已累计的记录`);
});

test('nextCursor follows the page min(seq), so a compaction divider at the head costs no overlap', async () => {
  const dm = await newDm('Compaction');
  // 14 条消息，压缩保留从第 6 条起：显示序是 [1..5][分隔线][6..14]，分隔线自己的 seq 是**最大**的。
  const ids: string[] = [];
  for (let i = 0; i < 14; i += 1) ids.push(await addChat(dm, `消息 ${i + 1}`, i % 2 === 0 ? 'user' : 'assistant'));
  await addCompaction(dm, ids[5]);
  const task = boardRow(dm, { taskConversationId: null });
  platform.db.upsertTask(task);

  const first: PageDto = await page(dm, task.id, null, 10);
  assert.equal(first.entries[0]?.kind, 'app.compaction', '页首是压缩分隔线（显示序前移的产物）');
  assert.equal(Number(first.entries[0].seq) > Number(first.entries[1].seq), true, '分隔线自己的 seq 比页内其他条都大');
  assert.equal(typeof first.nextCursor, 'string');

  const second: PageDto = await page(dm, task.id, first.nextCursor ?? null, 10);
  const firstIds = new Set(first.entries.map((entry) => entry.id));
  const overlap = second.entries.filter((entry) => firstIds.has(entry.id));
  assert.deepEqual(
    overlap.map((entry) => entry.text),
    [],
    '下一页从本页 min(seq) 往前走，不会与上一页重叠',
  );
  // 上一页页首是分隔线（seq 最大），页内最小的 seq 是第 6 条消息。
  assert.deepEqual(
    second.entries.map((entry) => entry.text),
    ['消息 1', '消息 2', '消息 3', '消息 4', '消息 5'],
    '第二页正好是分隔线之前的那一段',
  );
});

test('the spec card never borrows another task instruction when the read fell back', async () => {
  // (a) 读的是**另一条会话**（专用执行会话），会话里的首条指令没有 `data.taskId`：证明不了是本执行的，
  //     空卡好过借用。
  const dm = await newDm('Borrow');
  const session = await newDm('BorrowSession');
  await addRequest(session, { text: '【非本任务】别的执行收到的指令' });
  await addChat(session, '步骤 1', 'assistant');
  const dedicated = boardRow(dm, { taskConversationId: String(session) });
  platform.db.upsertTask(dedicated);

  const fell = await detail(dm, dedicated.id);
  assert.equal(fell.specEntry ?? null, null, '跨会话读到的无归属指令不能当成本执行的 Spec');

  // (b) 读的是请求指定的那条 dm（没有跨会话），但话题开头那条指令**明确属于另一个任务**：同样不能借用。
  const dmB = await newDm('BorrowDm');
  await addRequest(dmB, { text: '【别的任务】上游工单的指令', taskId: 'another-task' });
  await addChat(dmB, '别的任务的步骤', 'assistant');
  const fallback = boardRow(dmB, { taskConversationId: null });
  platform.db.upsertTask(fallback);

  const borrowed = await detail(dmB, fallback.id);
  assert.equal(borrowed.specEntry ?? null, null, '别的任务的指令不能顶上（`data.taskId` 对不上）');

  // (c) 同一形状但那条指令是**没有归属标记**的老记录：读的就是请求指定的会话，保持历史回退行为。
  const dmC = await newDm('BorrowLegacy');
  await addRequest(dmC, { text: '【老记录】没标记归属的指令' });
  await addChat(dmC, '步骤 1', 'assistant');
  const legacy = boardRow(dmC, { taskConversationId: null });
  platform.db.upsertTask(legacy);

  const kept = await detail(dmC, legacy.id);
  assert.equal(kept.specEntry?.text, '【老记录】没标记归属的指令', '没有归属标记的老记录仍是合法的兜底');

  // (d) 本执行自己的那条指令在时，永远用它（不受上面任何一条影响）。
  const dmD = await newDm('BorrowOwn');
  await addRequest(dmD, { text: '【别的任务】先来的指令', taskId: 'another-task' });
  const ownTask = boardRow(dmD, { taskConversationId: null });
  platform.db.upsertTask(ownTask);
  await addRequest(dmD, { text: '【本任务】我自己的指令', taskId: ownTask.id });
  const owned = await detail(dmD, ownTask.id);
  assert.equal(owned.specEntry?.text, '【本任务】我自己的指令');
});

test('an empty first screen after 50 pages of non-displayable records still issues entriesCursor to reach older visible steps (#473)', async () => {
  const dm = await newDm('SparseFirstScreen');
  const task = boardRow(dm, { taskConversationId: null });
  platform.db.upsertTask(task);

  // 先写本话题开头的可见指令与执行步骤，再追加 50 × 200 = 10,000 条不可显示记录把首屏扫描上限塞满。
  await addRequest(dm, { text: '【稀疏工单】开头指令', taskId: task.id });
  await addChat(dm, '早期可见步骤 1', 'assistant');
  await addChat(dm, '早期可见步骤 2', 'assistant');
  const nonDisplayableCount = 50 * 200;
  await platform.harnessInstance.commit(async (tx) => {
    for (let i = 0; i < nonDisplayableCount; i += 1) {
      await tx.appendEntry(dm, { kind: 'app.chat', model: [], data: { at: Date.now() } } as never);
    }
  }, BACKGROUND_CONTEXT);

  const first = await detail(dm, task.id);
  assert.deepEqual(first.entries, [], '最新 10,000 条原始记录均不可显示，首屏 entries 为空');
  assert.equal(
    typeof first.entriesCursor,
    'string',
    '未到话题起点且更早仍有记录时，空首屏也必须给出 entriesCursor 供继续翻页',
  );

  const next = await page(dm, task.id, first.entriesCursor ?? null);
  assert.deepEqual(
    next.entries.map((entry) => entry.text),
    ['【稀疏工单】开头指令', '早期可见步骤 1', '早期可见步骤 2'],
    '从空首屏的 entriesCursor 翻一页即可读到更早的可见步骤',
  );
  assert.equal(next.nextCursor, null, '已翻到话题开头，末页游标收口为 null');
});

test('switching a shared executor DM to a new topic invalidates cached specEntry and rejects stale older-topic cursors (#472)', async () => {
  const dm = await newDm('SharedTopicSwitch');
  const task = boardRow(dm, { taskConversationId: null });
  platform.db.upsertTask(task);

  // 旧话题：超过一页（210 条），首屏命中并缓存 `specEntry`，且发放指向旧话题更早记录的 `entriesCursor`。
  await addRequest(dm, { text: '【旧话题】本工单在旧话题里的派活指令', taskId: task.id });
  await platform.harnessInstance.commit(async (tx) => {
    for (let step = 0; step < 210; step += 1) {
      await tx.appendEntry(dm, {
        kind: 'app.chat',
        model: [{ role: 'assistant', content: [{ type: 'text', text: `旧话题步骤 ${step}` }] }],
        data: { text: `旧话题步骤 ${step}`, author: 'bot', at: Date.now() },
      } as never);
    }
  }, BACKGROUND_CONTEXT);

  const beforeReset = await detail(String(dm), task.id);
  assert.equal(beforeReset.specEntry?.text, '【旧话题】本工单在旧话题里的派活指令');
  assert.equal(typeof beforeReset.entriesCursor, 'string', '旧话题超过 200 条时存在分页游标');
  const staleCursor = beforeReset.entriesCursor ?? null;

  // 共享会话切到新话题：新话题里只有无关对话，没有本工单指令。
  await resetThread(dm);
  await addChat(dm, '新话题里的普通进展', 'assistant');

  const afterReset = await detail(String(dm), task.id);
  assert.equal(
    afterReset.specEntry ?? null,
    null,
    '会话切到新话题后，已缓存的旧话题 specEntry 必须按新话题边界失效',
  );
  assert.equal(afterReset.entries[0]?.kind, 'pi.reset', '新窗口从新话题起点 pi.reset 开始');
  assert.equal(afterReset.entriesCursor, null, '新话题起点处不再提供旧话题游标');

  // 即便客户端拿着重置前残留的旧游标请求 `/entries?taskId=`，服务端也拒绝越过新话题边界返回旧话题步骤。
  const fromStaleCursor = await page(String(dm), task.id, staleCursor);
  assert.deepEqual(fromStaleCursor.entries, [], '旧话题游标不能翻出新话题边界之前的记录');
  assert.equal(fromStaleCursor.nextCursor, null);
});

test('a legitimate cursor more than 10,000 records below the head still pages older instead of being called stale (#478)', async () => {
  const dm = await newDm('FarCursor');
  const task = boardRow(dm, { taskConversationId: null });
  platform.db.upsertTask(task);

  // 话题开头 210 条可见步骤（超过一页），后面跟 10,500 条不可显示记录：首屏扫描撞上 50 页 × 200 条的上限，
  // 游标落在最新记录之前约 10,000 条处（`resumeCursor`，#473 的形状）。
  await platform.harnessInstance.commit(async (tx) => {
    for (let step = 0; step < 210; step += 1) {
      await tx.appendEntry(dm, {
        kind: 'app.chat',
        model: [{ role: 'assistant', content: [{ type: 'text', text: `话题开头步骤 ${step}` }] }],
        data: { text: `话题开头步骤 ${step}`, author: 'bot', at: Date.now() },
      } as never);
    }
  }, BACKGROUND_CONTEXT);
  await platform.harnessInstance.commit(async (tx) => {
    for (let i = 0; i < 10_500; i += 1) {
      await tx.appendEntry(dm, { kind: 'app.chat', model: [], data: { at: Date.now() } } as never);
    }
  }, BACKGROUND_CONTEXT);

  const first = await detail(dm, task.id);
  assert.deepEqual(first.entries, [], '最新 10,000 条原始记录都不可显示，首屏为空');
  assert.equal(typeof first.entriesCursor, 'string', '空首屏仍要发放往更早的游标（#473）');
  const cursor = first.entriesCursor ?? null;

  // 执行继续写稀疏记录：这条**合法**游标离最新记录已经越过「50 页 × 200 条」的扫描上限。
  await platform.harnessInstance.commit(async (tx) => {
    for (let i = 0; i < 15; i += 1) {
      await tx.appendEntry(dm, { kind: 'app.chat', model: [], data: { at: Date.now() } } as never);
    }
  }, BACKGROUND_CONTEXT);

  const older = await page(dm, task.id, cursor);
  assert.equal(
    older.entries.length,
    200,
    '游标离最新超过 10,000 条也不能被判成过期游标：这一页必须照常翻出更早的可见步骤',
  );
  assert.equal(older.entries[0]?.text, '话题开头步骤 10', '最老一条可见步骤之后的 200 条');
  assert.equal(older.entries[older.entries.length - 1]?.text, '话题开头步骤 209');
  assert.equal(typeof older.nextCursor, 'string', '这一页被裁到 limit，必须继续给出往更早的游标');

  const oldestPage = await page(dm, task.id, older.nextCursor);
  assert.deepEqual(
    oldestPage.entries.map((entry) => entry.text),
    Array.from({ length: 10 }, (_, step) => `话题开头步骤 ${step}`),
    '一直翻下去仍能读到话题最开头的步骤（历史没有被锁死）',
  );
  assert.equal(oldestPage.nextCursor, null, '翻到话题开头，游标收口为 null');
});

