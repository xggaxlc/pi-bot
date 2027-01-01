/**
 * W-d · 轮询收敛与事件合并的纯函数单测（07-web Phase 0 / 07-web-perf P6、F8）。
 *
 * 这里只测**规则**，不测 React：`lib/pollSchedule.ts` 决定“这一轮要不要拉、隔多久拉”，
 * `lib/boardUpsert.ts` 决定“一条 `task` / `approval` 事件怎么并进本地状态”。
 * 组件（`SubagentsSection` / `App`）只负责接定时器和 SSE，不含判断分支 —— 所以不需要 jsdom 也能守住这两条规则。
 *
 * 请求数本身（空闲 60 秒 ≤ 2 次、后台 0 次）是浏览器侧的事，证据在 PR 里贴的是真机计数，不在这里假装。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

const { BUSY_POLL_MS, IDLE_POLL_MS, pageVisible, pollIntervalMs } = await importWeb<{
  BUSY_POLL_MS: number;
  IDLE_POLL_MS: number;
  pageVisible: (state: string | undefined) => boolean;
  pollIntervalMs: (gate: { visible: boolean; open: boolean; active: boolean }) => number;
}>('features/inspector/lib/pollSchedule');

const {
  mergeSubagentRuns,
  patchApprovalStatus,
  upsertApproval,
  upsertSubagentRun,
  upsertTask,
} = await importWeb<{
  mergeSubagentRuns: (existing: any[] | undefined, fetched: any[], requestStartedAt?: number) => any[];
  patchApprovalStatus: (rows: any[], patch: { id: string; status: string }) => any[];
  upsertApproval: (rows: any[], next: any) => any[];
  upsertSubagentRun: (rows: any[], next: any) => any[];
  upsertTask: (rows: any[], next: any) => any[];
}>('lib/boardUpsert');

// W-f PR2：定时任务行的合并也搬进了 `store/reducers.ts`（与 task / approval 同一套规则）。
const { reduceScheduleEvent } = await importWeb<{
  reduceScheduleEvent: (rows: any[], event: { schedule?: any; deletedId?: string | null }) => any[];
}>('store/reducers');

// ------------------------------------------------------------------ 轮询门

test('pollIntervalMs: 页面在后台就不排期（0 = 不轮询，不是“立刻跑一次”）', () => {
  assert.equal(pollIntervalMs({ visible: false, open: true, active: true }), 0);
  assert.equal(pollIntervalMs({ visible: false, open: true, active: false }), 0);
  assert.equal(pollIntervalMs({ visible: false, open: false, active: false }), 0);
});

test('pollIntervalMs: 分区收起也不排期，即使页面可见且有东西在动', () => {
  assert.equal(pollIntervalMs({ visible: true, open: false, active: true }), 0);
  assert.equal(pollIntervalMs({ visible: true, open: false, active: false }), 0);
});

test('pollIntervalMs: 展开且可见 —— 有东西在动用快档，全空闲用兜底档', () => {
  assert.equal(pollIntervalMs({ visible: true, open: true, active: true }), BUSY_POLL_MS);
  assert.equal(pollIntervalMs({ visible: true, open: true, active: false }), IDLE_POLL_MS);
  // 快档必须比兜底档勤，否则“有东西在动”这个判断等于没写。
  assert.ok(BUSY_POLL_MS < IDLE_POLL_MS, `BUSY(${BUSY_POLL_MS}) 应小于 IDLE(${IDLE_POLL_MS})`);
});

test('轮询档位守得住验收数字：空闲 60 秒 ≤ 1 次排期，忙时也不回到 4 秒', () => {
  // 验收 a：分区展开 + 可见、空闲 60 秒，`/api/subagents` ≤ 2 次（含展开时那一次立即拉取）。
  assert.ok(Math.floor(60_000 / IDLE_POLL_MS) <= 1, `空闲 60 秒排期 ${60_000 / IDLE_POLL_MS} 次，超出预算`);
  // 不为了让数字好看把间隔拉到没有意义：忙时仍是秒级，一支烟的功夫不会漏掉状态变化。
  assert.ok(BUSY_POLL_MS <= 15_000, `快档 ${BUSY_POLL_MS}ms 太慢，运行中的分身会明显滞后`);
});

test('pageVisible: 只认字面量 visible', () => {
  assert.equal(pageVisible('visible'), true);
  assert.equal(pageVisible('hidden'), false);
  // 预渲染 / 将来新增的状态一律按“不在前台”处理（保守方向：宁可晚一点，也不要在看不见的页面上打接口）。
  assert.equal(pageVisible('prerender'), false);
  assert.equal(pageVisible(''), false);
  // 没有 document 的环境（SSR / 单测）按前台算。
  assert.equal(pageVisible(undefined), true);
});

// ------------------------------------------------------------------ 看板行合并

const boardTask = (over: Record<string, unknown> = {}): any => ({
  id: 't1',
  title: '搬 3 个接口',
  spec: '…',
  priority: 'normal',
  status: 'queued',
  fromBotId: 'bot-a',
  fromConversationId: 'conv-a',
  toBotId: 'bot-b',
  conversationId: null,
  runtimeTaskId: null,
  depth: 1,
  progress: '排队中',
  result: '',
  error: '',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  completedAt: null,
  ...over,
});

test('upsertTask: 没见过的新行插到最前面（服务端是 created_at DESC），但不改入参', () => {
  const rows = [boardTask({ id: 't1', createdAt: 2, updatedAt: 2 })];
  const next = boardTask({ id: 't2', createdAt: 3, updatedAt: 3 });
  const merged = upsertTask(rows, next);
  assert.deepEqual(
    merged.map((row) => row.id),
    ['t2', 't1'],
  );
  assert.equal(rows.length, 1, '入参不能被动过');
  assert.equal(rows[0].id, 't1');
});

test('upsertTask: 已有的行原地替换，位置不动（一条进度事件不该让看板重排）', () => {
  const rows = [
    boardTask({ id: 't1', createdAt: 3, updatedAt: 3 }),
    boardTask({ id: 't2', createdAt: 2, updatedAt: 2 }),
    boardTask({ id: 't3', createdAt: 1, updatedAt: 1 }),
  ];
  const merged = upsertTask(rows, boardTask({ id: 't2', createdAt: 2, updatedAt: 9, status: 'completed', progress: '已完成' }));
  assert.deepEqual(
    merged.map((row) => `${row.id}:${row.status}`),
    ['t1:queued', 't2:completed', 't3:queued'],
  );
  assert.equal(rows[1].status, 'queued', '入参不能被就地改写');
});

test('upsertTask: 更旧的 payload（请求早发晚到的全量响应）不会把新状态盖回去', () => {
  const rows = [boardTask({ id: 't1', updatedAt: 9, status: 'completed' })];
  const stale = boardTask({ id: 't1', updatedAt: 5, status: 'running' });
  const merged = upsertTask(rows, stale);
  assert.equal(merged, rows, '直接返回原数组：这次事件没有任何要改的');
  assert.equal(merged[0].status, 'completed');
});

test('upsertTask: 内容完全一样的重复事件不制造新数组（省一次整表重渲染）', () => {
  const rows = [boardTask({ id: 't1' })];
  assert.equal(upsertTask(rows, boardTask({ id: 't1' })), rows);
});

// ------------------------------------------------------------------ 审批行合并

const approval = (over: Record<string, unknown> = {}): any => ({
  id: 'ap1',
  botId: 'bot-a',
  tool: 'bash',
  args: { cmd: 'ls' },
  capability: 'shell',
  reason: '要跑命令',
  status: 'pending',
  createdAt: 1_700_000_000_000,
  ...over,
});

test('upsertApproval: 新审批插到最前，已有的按 id 原位更新', () => {
  const rows = [approval({ id: 'ap1', createdAt: 2 })];
  const added = upsertApproval(rows, approval({ id: 'ap2', createdAt: 3 }));
  assert.deepEqual(
    added.map((row) => row.id),
    ['ap2', 'ap1'],
  );
  const replaced = upsertApproval(added, approval({ id: 'ap1', createdAt: 2, reason: '改了理由' }));
  assert.equal(replaced[1].reason, '改了理由');
  assert.equal(replaced[0].id, 'ap2');
});

test('upsertApproval: 一条迟到的 pending payload 不能把已经处理完的审批复活成待审批', () => {
  const rows = [approval({ id: 'ap1', status: 'allowed' })];
  assert.equal(upsertApproval(rows, approval({ id: 'ap1', status: 'pending' })), rows);
});

test('patchApprovalStatus: 只带 id + 终态也能把已知的那行推到 allowed / denied / expired', () => {
  const rows = [approval({ id: 'ap1' }), approval({ id: 'ap2' })];
  for (const status of ['allowed', 'denied', 'expired'] as const) {
    const patched = patchApprovalStatus(rows, { id: 'ap1', status });
    assert.equal(patched[0].status, status);
    assert.equal(patched[1].status, 'pending', '别的行不受影响');
    assert.equal(rows[0].status, 'pending', '入参不能被就地改写');
  }
});

test('patchApprovalStatus: 没见过的 id / 已经是这个状态 —— 什么都不做', () => {
  const rows = [approval({ id: 'ap1' })];
  assert.equal(patchApprovalStatus(rows, { id: 'ap-ghost', status: 'denied' }), rows);
  assert.equal(patchApprovalStatus(rows, { id: 'ap1', status: 'pending' }), rows);
});

// ------------------------------------------------------------------ 定时任务行合并（W-f PR2）

const schedule = (over: Record<string, unknown> = {}): any => ({
  id: 's1',
  botId: 'bot-a',
  title: '每日体检',
  enabled: true,
  updatedAt: 1_700_000_000_000,
  ...over,
});

test('reduceScheduleEvent: 新行插到最前，已有的行原位替换（一条事件不该让列表重排）', () => {
  const rows = [schedule({ id: 's1' })];
  const added = reduceScheduleEvent(rows, { schedule: schedule({ id: 's2' }) });
  assert.deepEqual(
    added.map((row) => row.id),
    ['s2', 's1'],
  );
  const replaced = reduceScheduleEvent(added, { schedule: schedule({ id: 's1', title: '改过' }) });
  assert.equal(replaced[1].title, '改过');
  assert.equal(replaced[0].id, 's2');
  assert.equal(rows[0].title, '每日体检', '入参不能被就地改写');
});

test('reduceScheduleEvent: 更旧的 payload 丢掉（与 task 同一把尺子，这是 W-f 唯一允许的行为差异）', () => {
  const rows = [schedule({ id: 's1', updatedAt: 9, title: '新标题' })];
  const stale = schedule({ id: 's1', updatedAt: 5, title: '旧标题' });
  assert.equal(reduceScheduleEvent(rows, { schedule: stale }), rows, '直接返回原数组');
  assert.equal(rows[0].title, '新标题');
});

test('reduceScheduleEvent: 删除只摘掉那一行；没这行 / 没带 schedule 都原样返回', () => {
  const rows = [schedule({ id: 's1' }), schedule({ id: 's2' })];
  assert.deepEqual(
    reduceScheduleEvent(rows, { deletedId: 's1' }).map((row) => row.id),
    ['s2'],
  );
  assert.equal(reduceScheduleEvent(rows, { deletedId: 's-ghost' }), rows);
  assert.equal(reduceScheduleEvent(rows, {}), rows);
});

// ------------------------------------------------------------------ 分身运行合并

const subagentRow = (over: Record<string, unknown> = {}): any => ({
  id: 'sa_1',
  botId: 'bot-a',
  parentConversationId: 'conv-a',
  conversationId: 'conv-sa-1',
  title: '检查构建状态',
  spec: '检查一次构建',
  status: 'queued',
  progress: '',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  ...over,
});

test('upsertSubagentRun: 新分身插到最前，已有按 updatedAt 乱序保护并保持相同内容引用', () => {
  const rows = [subagentRow({ id: 'sa_1', updatedAt: 10, status: 'running' })];
  const added = upsertSubagentRun(rows, subagentRow({ id: 'sa_2', updatedAt: 20, status: 'queued' }));
  assert.deepEqual(
    added.map((row) => row.id),
    ['sa_2', 'sa_1'],
  );
  // 更旧的 updatedAt 不覆盖已有状态
  assert.equal(upsertSubagentRun(added, subagentRow({ id: 'sa_1', updatedAt: 5, status: 'queued' })), added);
  // 内容完全相同返回原引用
  assert.equal(upsertSubagentRun(added, subagentRow({ id: 'sa_1', updatedAt: 10, status: 'running' })), added);
  // 更高 updatedAt 原位更新
  const finished = upsertSubagentRun(added, subagentRow({ id: 'sa_1', updatedAt: 30, status: 'completed' }));
  assert.deepEqual(
    finished.map((row) => `${row.id}:${row.status}`),
    ['sa_2:queued', 'sa_1:completed'],
  );
});

test('mergeSubagentRuns: 全量拉取保留在途期间到达的更新 SSE 事件，内容不变复用原引用', () => {
  const inMemory = [
    subagentRow({ id: 'sa_new', updatedAt: 120, status: 'running' }),
    subagentRow({ id: 'sa_1', updatedAt: 110, status: 'completed', progress: '已完成' }),
  ];
  const fetchedStale = [
    subagentRow({ id: 'sa_1', updatedAt: 100, status: 'running', progress: '处理中' }),
  ];
  const merged = mergeSubagentRuns(inMemory, fetchedStale, 90);
  assert.deepEqual(
    merged.map((row) => `${row.id}:${row.status}`),
    ['sa_new:running', 'sa_1:completed'],
  );
  // 完全等价时不换数组引用
  assert.equal(mergeSubagentRuns(merged, fetchedStale, 90), merged);
});

test('pollSchedule: 文档措辞已同步为已有 subagent SSE，旧的“没有 SSE / 唯一数据来源”已消除', () => {
  const source = readWebSource('features/inspector/lib/pollSchedule.ts');
  assert.ok(!source.includes('分身状态本来就没有 SSE 事件'), '旧措辞“分身状态本来就没有 SSE 事件”不应存在');
  assert.ok(!source.includes('轮询是**唯一**的数据来源'), '旧措辞“轮询是唯一的数据来源”不应存在');
  assert.ok(
    source.includes('已有 `subagent` SSE；轮询仅作展开态兜底（15s/60s），收起态只做首次拉取与断线重连单次刷新'),
    '新措辞必须存在',
  );
});

test('upsertSubagentRun: 同 updatedAt 时优先保留终态，避免同毫秒 running 回退已完成分身', () => {
  const finished = [subagentRow({ id: 'sa_1', updatedAt: 50, status: 'completed' })];
  // 同 updatedAt 的 running 事件不覆盖 completed
  const kept = upsertSubagentRun(finished, subagentRow({ id: 'sa_1', updatedAt: 50, status: 'running' }));
  assert.equal(kept[0].status, 'completed');
  // 同 updatedAt 的 completed 允许覆盖 running
  const running = [subagentRow({ id: 'sa_1', updatedAt: 50, status: 'running' })];
  const promoted = upsertSubagentRun(running, subagentRow({ id: 'sa_1', updatedAt: 50, status: 'completed' }));
  assert.equal(promoted[0].status, 'completed');
});
