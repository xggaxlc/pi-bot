/**
 * R-12：单条停止（07-web-ux §3.4 的第二档停止 —— 「只停这一项」）。
 *
 * 走的是**已经有**的那条路，本单没有新造状态机：`POST /api/tasks/:id/cancel` → `Platform.cancelTask` →
 * `WorkService.cancelTask`（落终态走 `applyWorkStatus` 的 `queued→cancelled` / `running→cancelled`，然后
 * `cancelOwnedWork` 沿**目标行自己的工单会话**扫它派出去的下游）。要补的是**入口**（工作卡上的那颗按钮，
 * 判定在 `web/src/lib/workStop.ts`）。本文件钉四件事：
 *
 * 1. **只停目标行**：同一个会话里三条 `running`，停中间那条 —— 目标落终态，另外两条仍是 `running`，
 *    而且只有目标行那只运行时任务被 abort（正控，见下方突变对照）；
 * 2. 它**自己**的下游照停（D131 的 parent 级联），inbound 行停完之后 `stoppableCount` 归零；
 * 3. 前端闸：同一下点两次只打一次请求（`lib/workStop` 的 `runWorkStop`，与 `workGesture` 同一个闸工厂）；
 * 4. 入口只在该出现的卡上出现（`renderUi` 真渲染）。
 *
 * 「全部停止」的用例**一条都没有改**，仍在 `test/stop-all*.test.ts` / `test/stoppable-count.test.ts`；
 * 本文件不碰 `stopAllWork` 的语义（也不导入它）。
 *
 * 突变对照（实测记录见 PR）：
 * - 把 `src/routes/tasks.ts` 的取消改成「顺手把同会话其它 running 也停掉」→ 用例 1 红；
 * - 去掉 `runWorkStop` 里的重入闸 → 用例 3 红。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

// In-process server + throwaway data dir: no listener, no model call, no real runtime task.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stop-single-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

/** 按钮上的数字与「会停什么」是同一套口径（G-24）：这里直接用真行跑那个前端纯函数。 */
const { stoppableTaskCount, stoppableCount } = await importWeb<{
  stoppableTaskCount: (input: {
    botId: string;
    conversationId: string;
    tasks: readonly StoppableTaskSource[];
  }) => number;
  stoppableCount: (input: {
    botId: string;
    conversationId: string;
    tasks: readonly StoppableTaskSource[];
    turn: boolean;
  }) => number;
}>('lib/stoppableCount');

const { cardStopAffordance, runWorkStop, stopPath } = await importWeb<{
  cardStopAffordance: (card: { direction: string; status?: string }, task?: unknown) => { label: string } | null;
  runWorkStop: (input: {
    taskId: string;
    gate?: { has(key: string): boolean; begin(key: string): boolean; end(key: string): void };
    onStart?: () => void;
  }) => Promise<{ ok: boolean; sent: boolean; skipped?: boolean; message?: string }>;
  stopPath: (taskId: string) => string;
}>('lib/workStop');

/** 与 `runWorkStop` 用的是同一个闸工厂（R-12 要求「跟 workGesture 的重入闸同一模式」）。 */
const { createWorkGestureGate } = await importWeb<{
  createWorkGestureGate: () => { has(key: string): boolean; begin(key: string): boolean; end(key: string): void };
}>('lib/workGesture');

const { WorkCard } = await importWeb<{ WorkCard: any }>('features/board/WorkCard');

interface StoppableTaskSource {
  id: string;
  status: string;
  toBotId: string;
  fromConversationId: string;
  conversationId: string | null;
  taskConversationId?: string | null;
}

const noModel = { provider: 'nope', modelId: 'nope' };

/** 每个用例一对独立的 Bot：`stoppableCount` 按 `botId` + 会话过滤，别的用例的行漏不进来。 */
interface Pair {
  me: { id: string };
  peer: { id: string };
  meDm: string;
  peerDm: string;
}

const newPair = async (slug: string): Promise<Pair> => {
  const me = platform.store.createBot({ name: `ME-${slug}`, model: noModel });
  const peer = platform.store.createBot({ name: `PEER-${slug}`, model: noModel });
  const meDm = String((await platform.ensureDmThread(me.id)).id);
  const peerDm = String((await platform.ensureDmThread(peer.id)).id);
  return { me, peer, meDm, peerDm };
};

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

// ---------------------------------------------------------------- fixtures
type RowOverrides = Partial<Parameters<typeof platform.db.upsertTask>[0]>;

/** 一行看板工单。默认形状：我（`me`）派给 `peer`，从我的 DM 出发 —— 与 `assign_task` 落下的那行一致。 */
const boardRow = (pair: Pair, id: string, overrides: RowOverrides = {}) => ({
  id,
  title: `工单 ${id}`,
  spec: 'fixture',
  priority: 'normal' as const,
  status: 'running' as const,
  fromBotId: pair.me.id,
  fromConversationId: pair.meDm,
  toBotId: pair.peer.id,
  conversationId: pair.peerDm,
  runtimeTaskId: null as string | null,
  depth: 1,
  progress: '执行中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

/** 真行 → 前端那个纯函数要的形状（字段名与看板行一致）。 */
const stoppableRows = (): StoppableTaskSource[] =>
  platform.db.listTasks({ limit: 1000 }).map((task) => ({
    id: task.id,
    status: task.status,
    toBotId: task.toBotId,
    fromConversationId: task.fromConversationId,
    conversationId: task.conversationId ?? null,
    taskConversationId: task.taskConversationId ?? null,
  }));

/** 走真路由（前端点的就是这一条）。 */
const cancel = async (taskId: string) => {
  const res = await app.request(`/api/tasks/${taskId}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: '用户停止' }),
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; message: string } };
};

/** Record every harness abort, and restore it afterwards（`test/stop-all.test.ts` 的同一套桩）。 */
async function withAbortTask<T>(handler: (id: string) => void | Promise<void>, body: () => Promise<T>): Promise<T> {
  const harness = platform.harnessInstance;
  const original = harness.abortTask.bind(harness);
  (harness as unknown as { abortTask: unknown }).abortTask = async (id: number) => {
    await handler(String(id));
  };
  try {
    return await body();
  } finally {
    (harness as unknown as { abortTask: unknown }).abortTask = original;
  }
}

const abortIds = async <T>(body: () => Promise<T>): Promise<{ aborted: string[]; result: T }> => {
  const aborted: string[] = [];
  const result = await withAbortTask((id) => void aborted.push(id), body);
  return { aborted, result };
};

// ------------------------------------------------------- 1. 正控：只停目标行
test('三条 running 同会话：停中间那条，目标落终态、另外两条仍是 running', async () => {
  const pair = await newPair('three');
  platform.db.upsertTask(boardRow(pair, 't-three-a', { runtimeTaskId: '7001' }));
  platform.db.upsertTask(boardRow(pair, 't-three-b', { runtimeTaskId: '7002', progress: '正在写第 3 节' }));
  platform.db.upsertTask(boardRow(pair, 't-three-c', { runtimeTaskId: '7003' }));

  const { aborted, result } = await abortIds(() => cancel('t-three-b'));

  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true, `停好了：${result.body.message}`);
  assert.deepEqual(aborted, ['7002'], '只有目标行那只运行时任务被 abort，兄弟行一次都没碰');

  const middle = platform.db.getTask('t-three-b')!;
  assert.equal(middle.status, 'cancelled', '目标行落终态');
  assert.equal(middle.progress, '已取消：用户停止', '原因写进看板行（不是空文案）');
  assert.notEqual(middle.completedAt, null);

  assert.equal(platform.db.getTask('t-three-a')!.status, 'running', '上面那条仍是 running');
  assert.equal(platform.db.getTask('t-three-c')!.status, 'running', '下面那条仍是 running');
  assert.equal(platform.db.getTask('t-three-a')!.progress, '执行中', '别的行的 progress 一个字都没动');

  // 「全部停止」那个数字跟着掉一格（同一批真行喂前端纯函数）。
  assert.equal(stoppableTaskCount({ botId: pair.me.id, conversationId: pair.meDm, tasks: stoppableRows() }), 2);
});

// ------------------------------------------- 2. inbound 行：自己的下游照停，数字归零
test('inbound 行单条停止：它派出去的下游照停，停完 stoppableCount 归零', async () => {
  const pair = await newPair('inbound');
  const SESSION = '8101';
  // 别人派给我的一行：toBotId 是我，从对方的 DM 出发 —— 「全部停止」不数它（G-24）。
  platform.db.upsertTask(
    boardRow(pair, 't-inbound', {
      fromBotId: pair.peer.id,
      fromConversationId: pair.peerDm,
      toBotId: pair.me.id,
      conversationId: pair.meDm,
      taskConversationId: SESSION,
      runtimeTaskId: '7101',
    }),
  );
  // 这一行在自己的工单会话里又派出去一条下游：它在「全部停止」的射程里（沿 taskConversationId 往下走）。
  platform.db.upsertTask(
    boardRow(pair, 't-downstream', {
      fromConversationId: SESSION,
      runtimeTaskId: '7102',
    }),
  );

  const before = stoppableCount({ botId: pair.me.id, conversationId: pair.meDm, tasks: stoppableRows(), turn: false });
  assert.equal(before, 1, 'inbound 自己不计入，它派出去的下游计入');

  const { aborted, result } = await abortIds(() => cancel('t-inbound'));
  assert.equal(result.body.ok, true, `停好了：${result.body.message}`);
  assert.deepEqual(aborted.sort(), ['7101', '7102'], '目标 + 它自己的下游，两只运行时任务都收到 abort');
  assert.equal(platform.db.getTask('t-inbound')!.status, 'cancelled');
  assert.equal(platform.db.getTask('t-downstream')!.status, 'cancelled', 'parent 级联照旧（D131）');

  assert.equal(
    stoppableCount({ botId: pair.me.id, conversationId: pair.meDm, tasks: stoppableRows(), turn: false }),
    0,
    '停完归零：没有残留的「还会停」',
  );

  // 再点一次：后端说「已结束」，而且不写第二遍（前端不能把 200 当成功，见 `runWorkStop`）。
  const again = await cancel('t-inbound');
  assert.equal(again.body.ok, false);
  assert.match(again.body.message, /已结束/);
  assert.equal(platform.db.getTask('t-inbound')!.status, 'cancelled');
});

// ---------------------------------------------------- 3. 前端闸：连点只发一次
test('连点两次只打一次请求；第一次落地后闸放开，第三个点击照常发', async () => {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ ok: true, message: '任务已取消。' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const gate = createWorkGestureGate();
    let started = 0;
    const onStart = () => void (started += 1);
    // 同一个 tick 里点两下：闸在第一个 `await` 之前就判定完，所以「几次请求」可以同步断言 ——
    // 闸被拿掉时这里是 2，用例当场红（而不是等超时）。
    const first = runWorkStop({ taskId: 't-dbl', gate, onStart });
    const second = runWorkStop({ taskId: 't-dbl', gate, onStart });
    assert.equal(calls.length, 1, '两次点击只打一次请求');
    assert.equal(calls[0], stopPath('t-dbl'), '打的是单条停止那条路由');
    assert.equal(started, 1, '只有一次真的发出（按钮只置灰一次）');

    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.ok, true);
    assert.equal(firstResult.sent, true);
    assert.equal(secondResult.sent, false, '第二次点击没有发请求');
    assert.equal(secondResult.skipped, true);

    // 闸真的放开了（不是永久锁死）：同一行再点一次照常发。
    const third = await runWorkStop({ taskId: 't-dbl', gate });
    assert.equal(third.sent, true);
    assert.equal(calls.length, 2, '上一次落地之后，再点就再发');
  } finally {
    globalThis.fetch = original;
  }
});

test('服务端回 200 + ok:false 时不算成功，原话带出来', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: false, message: '任务 #t-done 已结束（completed），不能再取消。' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  try {
    const result = await runWorkStop({ taskId: 't-done' });
    assert.equal(result.sent, true);
    assert.equal(result.ok, false, '200 + ok:false = 没停下来');
    assert.match(result.message ?? '', /已结束/);
  } finally {
    globalThis.fetch = original;
  }
});

// ------------------------------------------------------- 4. 入口只在该在的卡上
test('工作卡上的「停止」：queued / running 有，终态、分身卡、没有看板行都没有', async () => {
  const cardOf = (status: string | undefined, direction = 'outbound') => ({
    taskId: 't1',
    title: '写周报',
    direction,
    status,
    latest: '',
    stages: [],
    decisions: [],
  });
  const taskRow = { id: 't1', status: 'running', toBotId: 'bot-b', fromBotId: 'bot-a' };
  const html = (over: Record<string, unknown>) =>
    renderUi(h(WorkCard, { card: cardOf('running'), task: taskRow, onStop: () => {}, ...over }));

  const running = await html({});
  assert.equal((running.match(/data-work-stop=/g) ?? []).length, 1, 'running 有一张停止入口');
  assert.match(running, />停止</);
  assert.equal(running.includes('停止这一条'), false);

  const queued = await html({ card: cardOf('queued'), task: { ...taskRow, status: 'queued' } });
  assert.equal((queued.match(/data-work-stop=/g) ?? []).length, 1, 'queued 也能停');

  for (const status of ['completed', 'failed', 'cancelled', 'timeout']) {
    const out = await html({ card: cardOf(status), task: { ...taskRow, status } });
    assert.equal((out.match(/data-work-stop=/g) ?? []).length, 0, `${status} 不该有停止入口`);
  }
  assert.equal(
    ((await html({ card: cardOf('running', 'subagent') })).match(/data-work-stop=/g) ?? []).length,
    0,
    '分身卡没有（停分身是另一条路由，本单不做）',
  );
  assert.equal(
    ((await html({ card: cardOf(undefined) })).match(/data-work-stop=/g) ?? []).length,
    0,
    '状态未知（D189）不摆一个猜出来的按钮',
  );
  assert.equal(
    ((await html({ task: undefined })).match(/data-work-stop=/g) ?? []).length,
    0,
    '没有看板行就没有调用目标',
  );
  assert.equal(
    ((await html({ onStop: undefined })).match(/data-work-stop=/g) ?? []).length,
    0,
    '父组件没接这个动作就不画按钮',
  );

  const pending = await html({ stopPending: true, stopError: '没停下来' });
  assert.match(pending, /停止中…/, '在飞时按钮写「停止中…」并且不再点得动');
  assert.match(pending, /没停下来/, '失败原因画在卡上，不吞');

  // 判定本身：终态一律 null，`queued` / `running` 才是入口（唯一判据在 `lib/workStop`）。
  assert.equal(cardStopAffordance(cardOf('running') as never, taskRow as never)?.label, '停止');
  assert.equal(cardStopAffordance(cardOf('completed') as never, taskRow as never), null);
});
