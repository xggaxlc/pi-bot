import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * 执行控制台的**分页**读取（长执行不再被「最新 200 条」截断）。
 *
 * 现场：一个真实分身的会话有 265 条记录（`#samwroicxzoqhp`），弹窗只读最新 200 条，于是它收到的首条指令被
 * 挤出窗口，Spec 卡中途变空，前面的执行步骤也再看不到。这里用构造的 651 条执行钉住三件事：
 *
 * 1. `GET /api/threads/:cid?taskId=` 的 `specEntry` 与窗口无关，永远是这条执行收到的首条指令；
 * 2. `GET /api/threads/:cid/entries?taskId=` 能从窗口最老一条一直翻到第一条记录，末页 `nextCursor` 为 null；
 * 3. 两条路径（工单会话 / 私有分身会话）都按同一条 `executionConversationId` 解析。
 */

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-worker-trace-pages-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

const boss = platform.store.createBot({ name: 'Boss', model: { provider: 'nope', modelId: 'nope' } });
const executor = platform.store.createBot({ name: 'Executor', model: { provider: 'nope', modelId: 'nope' } });
const bossDm = await platform.ensureDmThread(boss.id);
const workerDm = await platform.ensureDmThread(executor.id);
/** 专用执行会话（工单会话 / 分身会话都是这个形状：没有 reset，整个会话就是一条执行）。 */
const sessionBot = platform.store.createBot({ name: 'Session', model: { provider: 'nope', modelId: 'nope' } });
const session = await platform.ensureDmThread(sessionBot.id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** 651 条：一条指令 + 650 步执行，远超旧的 200 条窗口。 */
const STEPS = 650;
const SPEC_TEXT = '【指令】把封面开关修好';

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (overrides: Partial<Row>): Row => ({
  id: `trace-${Math.random().toString(36).slice(2, 8)}`,
  title: 'trace',
  spec: '上游工单（弹窗不该显示它）',
  priority: 'normal',
  status: 'running',
  fromBotId: boss.id,
  fromConversationId: String(bossDm.id),
  toBotId: executor.id,
  conversationId: String(workerDm.id),
  runtimeTaskId: '424242',
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

/** 一条执行：首条是派活指令（`direction: 'request'`），其后是 STEPS 步助手输出。 */
async function seedExecution(conversationId: typeof session.id, taskId: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversationId, {
      kind: 'app.bot-message',
      model: [{ role: 'user', content: [{ type: 'text', text: SPEC_TEXT }] }],
      data: { from: boss.id, to: executor.id, text: SPEC_TEXT, direction: 'request', taskId, at: Date.now() },
    } as never);
    for (let step = 0; step < STEPS; step += 1) {
      const text = `步骤 ${step}`;
      await tx.appendEntry(conversationId, {
        kind: 'app.chat',
        model: [{ role: 'assistant', content: [{ type: 'text', text }] }],
        data: { text, author: 'bot', at: Date.now() },
      } as never);
    }
  }, BACKGROUND_CONTEXT);
}

interface EntryDto {
  id: string;
  role: string;
  text: string;
  direction?: string;
}

interface DetailDto {
  entries: EntryDto[];
  specEntry?: EntryDto | null;
  entriesCursor?: string | null;
}

interface PageDto {
  entries: EntryDto[];
  nextCursor: string | null;
  prevCursor: string | null;
}

const detail = async (conversationId: string, taskId: string): Promise<DetailDto> => {
  const response = await app.request(`/api/threads/${conversationId}?taskId=${taskId}`);
  assert.equal(response.status, 200);
  return (await response.json()) as DetailDto;
};

const page = async (conversationId: string, taskId: string, cursor: string | null, limit = 200): Promise<PageDto> => {
  const query = [`taskId=${encodeURIComponent(taskId)}`, `limit=${limit}`];
  if (cursor) query.push(`cursor=${encodeURIComponent(cursor)}`);
  const response = await app.request(`/api/threads/${conversationId}/entries?${query.join('&')}`);
  if (response.status !== 200) assert.equal(response.status, 200, await response.text());
  return (await response.json()) as PageDto;
};

const task = boardRow({ taskConversationId: String(session.id) });
platform.db.upsertTask(task);
await seedExecution(session.id, task.id);

test('specEntry is the first instruction, even though the window no longer holds it', async () => {
  const body = await detail(String(workerDm.id), task.id);

  assert.equal(body.specEntry?.text, SPEC_TEXT, 'Spec 卡的内容来自后端单独的扫描，不来自窗口');
  assert.equal(body.specEntry?.direction, 'request');
  assert.equal(body.entries.length, 200, '窗口语义不变：仍然是最新 200 条');
  assert.equal(
    body.entries.some((entry) => entry.id === body.specEntry?.id),
    false,
    '窗口里已经没有首条指令了（这正是原来 Spec 变空的原因）',
  );
  assert.equal(typeof body.entriesCursor, 'string', '窗口最老一条之前还有更早的步骤');
  // 窗口仍按旧语义读取，other callers 不受影响。
  assert.equal(body.entries[body.entries.length - 1]?.text, `步骤 ${STEPS - 1}`);
});

test('paging walks back to the first record of the execution and stops there', async () => {
  const body = await detail(String(workerDm.id), task.id);
  const seen = new Set(body.entries.map((entry) => entry.id));
  let cursor: string | null = body.entriesCursor ?? null;
  let pages = 1;
  let reachedSpec = body.entries.some((entry) => entry.id === body.specEntry?.id);

  while (cursor) {
    assert.ok(pages < 10, '分页没有收敛');
    const chunk: PageDto = await page(String(workerDm.id), task.id, cursor);
    pages += 1;
    for (const entry of chunk.entries) {
      assert.equal(seen.has(entry.id), false, `同一条记录被两页都取到了：${entry.id}`);
      seen.add(entry.id);
    }
    if (chunk.entries.some((entry) => entry.id === body.specEntry?.id)) reachedSpec = true;
    cursor = chunk.nextCursor;
  }

  assert.equal(reachedSpec, true, '一直翻到最老一页，首条指令当然也在里面');
  assert.equal(seen.size, STEPS + 1, '一条不少、一条不重');
  assert.equal(pages, 4, '651 条 / 每页 200 → 4 页');
  // `prevCursor` 恒为 null：最新一页永远从 `GET /api/threads/:cid?taskId=` 重读，不往前翻。
  const first: PageDto = await page(String(workerDm.id), task.id, body.entriesCursor ?? null);
  assert.equal(first.prevCursor, null);
});

test('a private subagent session resolves the same way as a work-order session', async () => {
  const subagentBot = platform.store.createBot({ name: 'Subagent', model: { provider: 'nope', modelId: 'nope' } });
  const subagentSession = await platform.ensureDmThread(subagentBot.id);
  const runId = `sa-trace-${Math.random().toString(36).slice(2, 8)}`;
  await seedExecution(subagentSession.id, runId);
  platform.db.upsertSubagent({
    id: runId,
    botId: executor.id,
    parentConversationId: String(workerDm.id),
    title: '分身',
    spec: '上游',
    status: 'running',
    subagentConversationId: String(subagentSession.id),
    runtimeTaskId: null,
    progress: '',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
    turns: 0,
    cost: 0,
    continueOf: null,
    round: 1,
  } as never);

  const body = await detail(String(workerDm.id), runId);
  assert.equal(body.specEntry?.text, SPEC_TEXT);
  assert.equal(body.entries.length, 200);
  assert.equal(typeof body.entriesCursor, 'string');
  // 分页读的是分身自己的会话，不是父会话。
  const chunk: PageDto = await page(String(workerDm.id), runId, body.entriesCursor ?? null);
  assert.equal(chunk.entries.length, 200);
  assert.equal(chunk.entries[0]?.text.startsWith('步骤 '), true);
});

test('the executor-dm fallback pages the dm, and the spec scan stays inside its topic', async () => {
  // 历史行：只有 `conversationId`，没有专用会话。
  const legacy = boardRow({ taskConversationId: null });
  platform.db.upsertTask(legacy);
  // dm 的 topic 开头是一条**别的任务**的指令：Spec 必须拿本任务自己的派活指令，不能借用它。
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(workerDm.id, {
      kind: 'app.chat',
      model: [{ role: 'user', content: [{ type: 'text', text: '更早的、不相干的一条指令' }] }],
      data: { text: '更早的、不相干的一条指令', at: Date.now() },
    } as never);
  }, BACKGROUND_CONTEXT);
  await seedExecution(workerDm.id, legacy.id);

  const body = await detail(String(workerDm.id), legacy.id);
  assert.equal(
    body.specEntry?.text,
    SPEC_TEXT,
    'dm 回退路径认本任务自己的派活指令（`data.taskId`），不借用 topic 开头那条别的任务',
  );
  assert.equal(typeof body.entriesCursor, 'string');
  const chunk: PageDto = await page(String(workerDm.id), legacy.id, body.entriesCursor ?? null);
  assert.equal(chunk.entries.length, 200);
});

test('the execution pager rejects the query shapes it cannot honour', async () => {
  const both = await app.request(`/api/threads/${workerDm.id}/entries?taskId=${task.id}&around=1`);
  assert.equal(both.status, 400);
  assert.equal(((await both.json()) as { code: string }).code, 'invalid_query');

  const ascending = Buffer.from(JSON.stringify({ after: 1, order: 'ascending' }), 'utf8').toString('base64url');
  const wrongWay = await app.request(
    `/api/threads/${workerDm.id}/entries?taskId=${task.id}&cursor=${encodeURIComponent(ascending)}`,
  );
  assert.equal(wrongWay.status, 400);
  assert.equal(((await wrongWay.json()) as { code: string }).code, 'invalid_cursor');

  const unknown = await app.request(`/api/threads/${workerDm.id}/entries?taskId=no-such-task`);
  assert.equal(unknown.status, 200, '未知任务名落到会话本身（与 transcriptForTask 同口径），不当成错误');
});
