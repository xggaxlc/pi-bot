/**
 * G-59：「排队阶段取消」也走唯一终态写口（D170）。
 *
 * 判据（这个文件存在的理由，一条比一条窄）：
 *
 * | # | 断言 | 守的是什么 |
 * |---|---|---|
 * | 1 | `queued` 行取消后 `work_item_events` 恰一条 `cancel`（`queued->cancelled`） | 取消在账本里有审计，不是只改一行列 |
 * | 2 | 同一条工单再取消一次：回答「已结束」，事件仍是一条 | 终态闸 / CAS 挡住第二次写，不会补出第二条 `cancel` |
 * | 3 | 没有 `runtime_task_id` 但已经是 `running` 的行也落终态 + 一条事件 | 「继续」轮的空档（`failed→running` 清过 id，`markStarted` 还没补）不是 `queued`，但同样没有 harness 任务可 abort |
 *
 * 事件与状态必须是**同一次写**的产物：`applyWorkStatus` 把 CAS 与 `INSERT INTO work_item_events` 放在同一个
 * SAVEPOINT 里，所以这一行的 `completed_at` 必须等于事件行的 `at`（同一个注入时钟）。
 *
 * 非排队阶段（有 `runtime_task_id`）的取消不在这里：那是 `test/cancel-queued.test.ts` 的地盘，行为不动。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-cancel-queued-phase-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

const boss = platform.store.createBot({ name: 'Boss' });
const worker = platform.store.createBot({ name: 'Worker' });

/**
 * A board row as `assignTask` leaves it **before** dispatch: `queued`, no harness task, no work-order session.
 * Written straight through the store because producing the real state needs a dm that never drains.
 */
const queuedRow = (taskId: string, overrides: { status?: 'queued' | 'running'; progress?: string } = {}) => ({
  id: taskId,
  title: '排队阶段取消 fixture',
  spec: '这条件不会真的执行。',
  priority: 'normal' as const,
  status: overrides.status ?? ('queued' as const),
  fromBotId: boss.id,
  fromConversationId: '1',
  toBotId: worker.id,
  conversationId: null,
  runtimeTaskId: null,
  depth: 1,
  progress: overrides.progress ?? '排队中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
});

/** `work_item_events` 里这一行的全部事件（按 id）。 */
const eventsOf = (workId: string) =>
  platform.db.db
    .prepare('SELECT event_key, from_status, to_status, at FROM work_item_events WHERE work_id = ? ORDER BY id')
    .all(workId) as { event_key: string; from_status: string; to_status: string; at: number }[];

const cancel = async (taskId: string) => {
  const res = await app.request(`/api/tasks/${taskId}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: '测试取消' }),
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; message: string } };
};

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('G-59 排队阶段取消：终态 cancelled，work_item_events 里恰一条 cancel（queued->cancelled）', async () => {
  platform.db.upsertTask(queuedRow('tcancel-phase-queued'));
  assert.deepEqual(eventsOf('tcancel-phase-queued'), [], '起跑前账本里没有这条工单的事件');

  const result = await cancel('tcancel-phase-queued');
  assert.equal(result.status, 200);
  assert.equal(result.body.message, '任务 #tcancel-phase-queued 已在排队阶段取消。', '排队阶段的文案不变');

  const board = platform.db.getTask('tcancel-phase-queued')!;
  assert.equal(board.status, 'cancelled');
  assert.equal(board.progress, '已取消（未启动）');

  const events = eventsOf('tcancel-phase-queued');
  assert.equal(events.length, 1, `取消必须落一条审计事件，实际 ${JSON.stringify(events)}`);
  assert.equal(events[0]!.event_key, 'cancel');
  assert.equal(events[0]!.from_status, 'queued');
  assert.equal(events[0]!.to_status, 'cancelled');
  // 同一个 `now`：状态与事件出自同一次 `applyWorkStatus`（CAS + INSERT 一个 SAVEPOINT）。
  assert.equal(events[0]!.at, board.completedAt, 'completed_at 与事件 at 是同一个时钟');
});

test('G-59 再取消一次：回答「已结束」，事件不会变成两条', async () => {
  platform.db.upsertTask(queuedRow('tcancel-phase-twice'));
  const first = await cancel('tcancel-phase-twice');
  assert.equal(first.body.ok, true);
  assert.equal(eventsOf('tcancel-phase-twice').length, 1);

  const second = await cancel('tcancel-phase-twice');
  assert.equal(second.status, 200);
  assert.equal(second.body.ok, false);
  assert.match(second.body.message, /已结束（cancelled）/, '第二次是「已经终态」，不是又取消了一遍');

  assert.equal(eventsOf('tcancel-phase-twice').length, 1, '幂等：第二次不补事件');
  assert.equal(platform.db.getTask('tcancel-phase-twice')!.status, 'cancelled');
});

test('G-59 没有 runtime_task_id 但已在 running 的行（继续轮空档）也落终态 + 一条 cancel', async () => {
  // 「继续」那一轮：`apply(failed→running)` 清掉 `runtime_task_id`，`markStarted` 要等 `createTask` 回来才补。
  // 这一小段里行是 `running` 而没有 harness 任务 id，取消同样不该只改列。
  platform.db.upsertTask(queuedRow('tcancel-phase-running', { status: 'running', progress: '继续中（第 2 轮）' }));

  const result = await cancel('tcancel-phase-running');
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true, result.body.message);

  const board = platform.db.getTask('tcancel-phase-running')!;
  assert.equal(board.status, 'cancelled');
  assert.equal(board.completedAt, eventsOf('tcancel-phase-running')[0]?.at ?? -1, '状态与事件同一个时钟');

  const events = eventsOf('tcancel-phase-running');
  assert.equal(events.length, 1, JSON.stringify(events));
  assert.equal(events[0]!.event_key, 'cancel');
  assert.equal(events[0]!.from_status, 'running', 'CAS 的 from 跟着行的实际状态走');
  assert.equal(events[0]!.to_status, 'cancelled');
});
