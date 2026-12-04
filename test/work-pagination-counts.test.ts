import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-paging-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { subagentCountsSql, taskCountsSql } = await import('../src/db.js');
const { assignmentPagedListSql, subagentPagedListSql } = await import('../src/runtime/work-items-read.js');
const { WORK_HISTORY_PAGE_SIZE } = await import('../src/contracts/work.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

function seedSubagent(
  id: string,
  botId: string,
  status: 'queued' | 'running' | 'completed' | 'failed',
  createdAt: number,
  extra: { spec?: string; result?: string } = {},
) {
  platform.db.upsertSubagent({
    id,
    botId,
    parentConversationId: `dm-${botId}`,
    subagentConversationId: `conv-${id}`,
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: `分身 ${id}`,
    spec: extra.spec ?? 'spec',
    status,
    progress: status === 'running' ? '检索中' : '',
    result: extra.result ?? '',
    error: '',
    createdAt,
    updatedAt: createdAt + 1,
    completedAt: status === 'running' || status === 'queued' ? null : createdAt + 2,
  });
}

function seedTask(
  id: string,
  fromBotId: string,
  toBotId: string,
  status: 'queued' | 'running' | 'completed' | 'failed',
  createdAt: number,
  parentTaskId?: string,
) {
  platform.db.upsertTask({
    id,
    title: `任务 ${id}`,
    spec: '协作任务正文',
    priority: 'normal',
    status,
    fromBotId,
    fromConversationId: `dm-${fromBotId}`,
    toBotId,
    conversationId: `dm-${toBotId}`,
    taskConversationId: `wo-${id}`,
    runtimeTaskId: null,
    depth: 1,
    progress: status === 'running' ? '处理中' : '',
    result: status === 'completed' ? '已完成结论' : '',
    error: '',
    createdAt,
    updatedAt: createdAt + 1,
    completedAt: status === 'running' || status === 'queued' ? null : createdAt + 2,
  });
  if (parentTaskId) {
    platform.db.db.prepare('UPDATE work_items SET parent_work_id = ? WHERE id = ?').run(parentTaskId, id);
  }
}

test('WORK_HISTORY_PAGE_SIZE 默认一页 50 条', () => {
  assert.equal(WORK_HISTORY_PAGE_SIZE, 50);
});

test('GET /api/subagents?paged=1 支持突破 200 上限按 50 条分页并返回真实统计（含同毫秒稳定游标）', async () => {
  const baseTs = 1_760_000_000_000;
  // 1 条创建极早但仍在运行中的分身（绝不能被 235 条归档挤出首页 active）
  seedSubagent('sa_active_early', 'bot-sa-1', 'running', baseTs - 10_000);
  // 2 条最新在跑 / 排队的分身
  seedSubagent('sa_active_new1', 'bot-sa-1', 'running', baseTs + 50_000);
  seedSubagent('sa_active_new2', 'bot-sa-1', 'queued', baseTs + 50_001);

  // 235 条已归档（其中 5 条刻意同毫秒 createdAt，测试游标不会重或漏）
  const expectedIds: string[] = [];
  for (let i = 0; i < 235; i += 1) {
    const id = `sa_done_${String(i).padStart(3, '0')}`;
    const ts = i >= 48 && i <= 52 ? baseTs + 50 : baseTs + i;
    seedSubagent(id, 'bot-sa-1', i % 7 === 0 ? 'failed' : 'completed', ts, {
      spec: i === 234 ? '超长指令 '.repeat(50) : 'spec',
      result: i === 234 ? '超长结果 '.repeat(50) : 'result',
    });
    expectedIds.push(id);
  }
  // 隔离干扰：另一只 Bot 的分身
  for (let i = 0; i < 10; i += 1) {
    seedSubagent(`sa_other_${i}`, 'bot-sa-other', 'completed', baseTs + 60_000 + i);
  }

  // 第 1 页：不传 limit 默认 50 条，返回全部 3 条 active + 前 50 条归档 + 真实计数 (total=238, active=3, archived=235)
  const p1Res = await app.request('http://localhost/api/subagents?botId=bot-sa-1&paged=1');
  assert.equal(p1Res.status, 200);
  const p1 = (await p1Res.json()) as {
    active: any[];
    items: any[];
    nextCursor: string | null;
    counts: { total: number; active: number; archived: number };
  };
  assert.deepEqual(p1.counts, { total: 238, active: 3, archived: 235 });
  assert.deepEqual(
    p1.active.map((r) => r.id),
    ['sa_active_new2', 'sa_active_new1', 'sa_active_early'],
    '老的 running 分身仍保留在首页 active 里',
  );
  assert.equal(p1.items.length, 50);
  assert.ok(p1.nextCursor, '超过 50 条必须下发下一页游标');
  // 精简投影仍生效
  assert.equal(p1.items[0].spec, '');
  assert.ok(p1.items[0].specChars > 0);
  assert.equal(p1.items[0].result, '');
  assert.ok(p1.items[0].resultChars > 0);

  // 逐页翻到结尾：50 + 50 + 50 + 50 + 35 = 235
  const collected: string[] = p1.items.map((r) => r.id);
  let cursor = p1.nextCursor;
  const pageSizes = [p1.items.length];
  while (cursor) {
    const nextRes = await app.request(
      `http://localhost/api/subagents?botId=bot-sa-1&paged=1&limit=50&cursor=${encodeURIComponent(cursor)}`,
    );
    assert.equal(nextRes.status, 200);
    const nextPage = (await nextRes.json()) as typeof p1;
    assert.deepEqual(nextPage.active, [], '第 2+ 页不重复返回 active');
    assert.deepEqual(nextPage.counts, { total: 238, active: 3, archived: 235 });
    pageSizes.push(nextPage.items.length);
    for (const row of nextPage.items) collected.push(row.id);
    cursor = nextPage.nextCursor;
  }

  assert.deepEqual(pageSizes, [50, 50, 50, 50, 35]);
  assert.equal(collected.length, 235, '全部 235 条归档翻完且无漏行');
  assert.equal(new Set(collected).size, 235, '跨页无任何重复行（含同毫秒边界）');
  assert.deepEqual(new Set(collected), new Set(expectedIds));

  // 恰好 50 条边界：不发多余 nextCursor
  for (let i = 0; i < 50; i += 1) {
    seedSubagent(`sa_exact_${i}`, 'bot-sa-exact50', 'completed', baseTs + i);
  }
  const exactRes = await app.request('http://localhost/api/subagents?botId=bot-sa-exact50&paged=1');
  assert.equal(exactRes.status, 200);
  const exactPage = (await exactRes.json()) as typeof p1;
  assert.equal(exactPage.items.length, 50);
  assert.equal(exactPage.nextCursor, null, '刚好 50 条时 nextCursor 必须为 null');
  assert.deepEqual(exactPage.counts, { total: 50, active: 0, archived: 50 });
});

test('GET /api/tasks?crossBot=1&paged=1 过滤自派任务、不被全平台 500 条挤掉并支持 50 条分页与真实统计', async () => {
  const baseTs = 1_761_000_000_000;
  // 为 bot-co-a 造 125 条跨 Bot 归档任务（一半做发起方，一半做执行方）+ 2 条进行中
  seedTask('task_co_active_1', 'bot-co-a', 'bot-co-b', 'running', baseTs - 5_000);
  seedTask('task_co_active_2', 'bot-co-c', 'bot-co-a', 'queued', baseTs + 90_000);

  const expectedCollabIds: string[] = [];
  for (let i = 0; i < 125; i += 1) {
    const id = `task_co_done_${String(i).padStart(3, '0')}`;
    const from = i % 2 === 0 ? 'bot-co-a' : 'bot-co-b';
    const to = i % 2 === 0 ? 'bot-co-b' : 'bot-co-a';
    seedTask(id, from, to, 'completed', baseTs + i);
    expectedCollabIds.push(id);
  }
  // 干扰 1：自派任务（fromBotId === toBotId），跨 Bot 协作不应计入
  for (let i = 0; i < 10; i += 1) {
    seedTask(`task_self_${i}`, 'bot-co-a', 'bot-co-a', 'completed', baseTs + 1_000 + i);
  }
  // 干扰 2：其他 Bot 的 550 条更新任务，在旧版全平台 500 上限下会把上面的任务全挤没
  for (let i = 0; i < 550; i += 1) {
    seedTask(`task_noise_${i}`, 'bot-noise-1', 'bot-noise-2', 'completed', baseTs + 100_000 + i);
  }

  // 第 1 页
  const p1Res = await app.request('http://localhost/api/tasks?botId=bot-co-a&crossBot=1&paged=1');
  assert.equal(p1Res.status, 200);
  const p1 = (await p1Res.json()) as {
    active: any[];
    items: any[];
    nextCursor: string | null;
    counts: { total: number; active: number; archived: number };
  };
  assert.deepEqual(p1.counts, { total: 127, active: 2, archived: 125 });
  assert.deepEqual(
    p1.active.map((t) => t.id),
    ['task_co_active_2', 'task_co_active_1'],
  );
  assert.equal(p1.items.length, 50);
  assert.ok(p1.nextCursor);

  const collected = p1.items.map((t) => t.id);
  let cursor = p1.nextCursor;
  const pageSizes = [p1.items.length];
  while (cursor) {
    const nextRes = await app.request(
      `http://localhost/api/tasks?botId=bot-co-a&crossBot=1&paged=1&cursor=${encodeURIComponent(cursor)}`,
    );
    assert.equal(nextRes.status, 200);
    const nextPage = (await nextRes.json()) as typeof p1;
    assert.deepEqual(nextPage.active, []);
    pageSizes.push(nextPage.items.length);
    for (const t of nextPage.items) collected.push(t.id);
    cursor = nextPage.nextCursor;
  }

  assert.deepEqual(pageSizes, [50, 50, 25]);
  assert.equal(collected.length, 125);
  assert.equal(new Set(collected).size, 125);
  assert.deepEqual(new Set(collected), new Set(expectedCollabIds));
});

test('分页接口参数校验与查询计划均走索引', async () => {
  const badTaskCursor = await app.request('http://localhost/api/tasks?paged=1&cursor=not-valid-base64');
  assert.equal(badTaskCursor.status, 400);
  assert.equal(((await badTaskCursor.json()) as { code: string }).code, 'invalid_cursor');

  const badSaCursor = await app.request('http://localhost/api/subagents?paged=1&cursor=!!');
  assert.equal(badSaCursor.status, 400);
  assert.equal(((await badSaCursor.json()) as { code: string }).code, 'invalid_cursor');

  const plans = [
    taskCountsSql({ botId: 'bot-co-a', crossBot: true }),
    assignmentPagedListSql({
      botId: 'bot-co-a',
      crossBot: true,
      status: ['completed', 'failed', 'cancelled', 'timeout'],
      cursor: { createdAt: 1000, id: 't1' },
      limit: 51,
    }),
    subagentCountsSql({ botId: 'bot-sa-1' }),
    subagentPagedListSql({
      botId: 'bot-sa-1',
      status: ['completed', 'failed', 'cancelled', 'timeout'],
      cursor: { createdAt: 1000, id: 'sa1' },
      limit: 51,
    }),
  ];
  for (const q of plans) {
    const details = (platform.db.db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params) as { detail: string }[]).map(
      (r) => r.detail,
    );
    assert.ok(
      details.some((d) => d.includes('USING INDEX')),
      `期望命中索引，实际计划：\n${details.join('\n')}`,
    );
    assert.ok(
      !details.some((d) => /^SCAN work_items$/.test(d)),
      `不允许全表 SCAN work_items：\n${details.join('\n')}`,
    );
  }
});
