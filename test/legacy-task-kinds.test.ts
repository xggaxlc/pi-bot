import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

/**
 * 旧 kind 的**非终态**残留记录：`app.assignment` / `app.scheduled_run` 的定义在本版已退休
 * （M1，`docs/specs/refactor-v2-plan.md` §1.1）。生产实测这两类历史记录全是 `terminal`，
 * 但升级不能假设「一定没有在途」——这一组用例钉住启动行为：
 *
 *   ① 旧 kind 没有定义，启动不崩、不抛「未注册 kind」；
 *   ② 它们不进可运行集合（`inspect()` 是 `blocked/missing_task`，不是 `running`），
 *      板行由启动对账收口，`countRunning()` 回 0 —— 不占 `runtime.concurrency`；
 *   ③ 新工单照常创建并跑完（不被旧记录卡住）。
 *
 * 负对照：把 `work-reconcile.ts` 的 `staleAssignment()` 里 `state.kind === 'blocked'` 那一支删掉，
 * ② 变红（板行留在 `running`）。
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-legacy-kinds-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const RUNTIME_DB = path.join(data, 'runtime.db');
const CONVERSATION_ID = 77;
const LEGACY = [
  { id: 9001, kind: 'app.assignment', version: 1 },
  { id: 9002, kind: 'app.scheduled_run', version: 1 },
] as const;

// 1) 先用 pi-durable 自己的迁移建出合法 runtime.db，再塞两条旧 kind 的非终态记录。
const { openNodeSqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite/node');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');

const ctx = BACKGROUND_CONTEXT;
const seeded = await openNodeSqliteStorage(RUNTIME_DB);
await seeded.close(ctx);
{
  const db = new DatabaseSync(RUNTIME_DB);
  const insert = db.prepare(
    'INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, ?, ?, 0, 1, ?)',
  );
  for (const legacy of LEGACY) {
    const record = {
      id: legacy.id,
      conversationId: CONVERSATION_ID,
      kind: legacy.kind,
      version: legacy.version,
      input: { legacy: true },
      background: true,
      abortRequested: false,
      state: { status: 'pending', checkpoint: { phase: 'open' } },
    };
    // `kind` 列存的是 JSON 字符串（`"app.work"`），不是裸值。
    insert.run(legacy.id, CONVERSATION_ID, JSON.stringify(legacy.kind), 'pending', JSON.stringify(record));
    // 真实库里的每一行都在 `record_ids` 里有登记，分配器靠它避开已用 id。夹具照做，
    // 否则新任务会被分到一个已经在 `tasks` 里的 id（那是夹具失真，不是产品行为）。
    db.prepare('INSERT INTO record_ids (id, record_type) VALUES (?, ?)').run(legacy.id, 'task');
  }
  const nextId = Math.max(...LEGACY.map((legacy) => legacy.id)) + 1;
  db.prepare("UPDATE durable_metadata SET next_id = ? WHERE singleton = 1").run(String(nextId));
  db.close();
}

// 2) 正常启动。旧 kind 没有定义：这一行不崩就是 ①。
const { platform } = await import('../src/server.js');

const noModel = { provider: 'nope', modelId: 'nope' };
const delegator = platform.store.createBot({ name: 'LEGACY-PM', model: noModel });
const executor = platform.store.createBot({ name: 'LEGACY-DEV', model: noModel });
const delegatorDm = String((await platform.ensureDmThread(delegator.id)).id);
const executorDm = String((await platform.ensureDmThread(executor.id)).id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(read: () => T | undefined, what: string): Promise<T> {
  for (let i = 0; i < 160; i += 1) {
    const value = read();
    if (value !== undefined) return value;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

type Inspected = { record: { id: number; kind: string }; state: { kind: string; reason?: string } };

async function inspectedById(): Promise<Map<string, Inspected>> {
  const inspection = await platform.harnessInstance.inspect(ctx);
  return new Map(inspection.tasks.map((task) => [String(task.record.id), task as unknown as Inspected]));
}

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (overrides: Partial<Row> = {}): Row => ({
  id: `legacy-${Math.random().toString(36).slice(2, 8)}`,
  title: 'legacy leftover',
  spec: 'spec',
  priority: 'normal',
  status: 'running',
  fromBotId: delegator.id,
  fromConversationId: delegatorDm,
  toBotId: executor.id,
  conversationId: executorDm,
  runtimeTaskId: String(LEGACY[0].id),
  depth: 1,
  progress: '执行中',
  result: '',
  error: '',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  completedAt: null,
  failureReason: '',
  resumeRound: 0,
  ...overrides,
});

test('① 旧 kind 的非终态记录存在时启动正常：定义缺失只让它们 blocked，不是崩溃', async () => {
  // 启动已经完成（`import '../src/server.js'` 不抛）。这里钉住它们在运行时侧的判读：
  // 没有定义 → `blocked/missing_task`，绝不进 `running`。
  const tasks = await inspectedById();
  for (const legacy of LEGACY) {
    const task = tasks.get(String(legacy.id));
    assert.ok(task, `旧 kind ${legacy.kind} 的残留记录应当仍在运行时侧`);
    assert.equal(task!.record.kind, legacy.kind);
    assert.equal(task!.state.kind, 'blocked', `${legacy.kind} 没有定义，只能是 blocked`);
    assert.equal((task!.state as { reason?: string }).reason, 'missing_task');
  }
});

test('② 启动对账把指向旧 kind 的板行收成失败：不占 runtime.concurrency', async () => {
  const row = boardRow();
  platform.db.upsertTask(row);
  assert.equal(platform.db.countRunning(executor.id), 1, '夹具：先确实占着一个并发名额');

  const result = await platform.reconcileBoardTasks();
  assert.ok(result.failed >= 1, '启动对账至少要收掉这一行');

  const saved = platform.db.getTask(row.id)!;
  assert.notEqual(saved.status, 'running', '板行不能留在 running');
  assert.equal(saved.status, 'failed');
  assert.match(saved.error, /启动对账/, '原因要写明是启动对账，不是模型失败');
  assert.equal(platform.db.countRunning(executor.id), 0, '收口后并发名额要还回来');

  // 对账顺手中止了运行时任务：再查一次它已经从活动集合里消失（abort → orphaned）。
  const tasks = await inspectedById();
  assert.equal(tasks.get(String(LEGACY[0].id)), undefined, '被中止的旧任务应从活动集合里消失');
  const remaining = tasks.get(String(LEGACY[1].id));
  assert.equal(remaining?.state.kind, 'blocked', '没有板行指向的 scheduled_run 仍只是 blocked，不进 running');
});

test('③ 旧 kind 残留不影响新工单：照常创建、跑到终态', async () => {
  const assigned = await platform.assignTask({
    fromConversationId: delegatorDm,
    toBotId: executor.id,
    title: 'legacy 之后的正常工单',
    spec: '写一行',
    priority: 'normal',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const id = assigned.task!.id;

  const runtimeTaskId = await waitFor(
    () => platform.db.getTask(id)?.runtimeTaskId ?? undefined,
    'the new work item to get a harness task',
  );
  assert.ok(Number(runtimeTaskId) > 0);

  // 模型不可用 → 这一单会失败；关键是它**跑过**（拿到 runtime 任务并走到终态），而不是卡在 queued。
  const finished = await waitFor(() => {
    const row = platform.db.getTask(id);
    return row && row.status !== 'queued' && row.status !== 'running' ? row : undefined;
  }, 'the new work item to reach a terminal status');
  assert.equal(finished.status, 'failed');
  assert.equal(typeof finished.completedAt, 'number', '跑到了终态：状态与完成时间都写上了');
  assert.ok(finished.error.length > 0, '失败原因不能是空的');
  assert.ok(
    !LEGACY.some((legacy) => String(legacy.id) === runtimeTaskId),
    `新任务不能复用旧记录的运行时任务 id（拿到 ${runtimeTaskId}）`,
  );

  const tasks = await inspectedById();
  assert.equal(tasks.get(String(runtimeTaskId)), undefined, '新任务的运行时任务也应已终态');
});
