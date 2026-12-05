/**
 * #657：看板快照（`/api/tasks` + `/api/approvals`）不许盖掉「请求在途期间 SSE 已经写进 store 的增量」。
 *
 * 时序（每一条用例都把它做成确定性的，不靠 sleep 赌）：
 *
 * 1. `refreshTasksAndApprovals()` 发出 → `fetch` 被闸门挂住（快照的内容 = 窗口期之前那一刻的库）；
 * 2. 窗口期里走**真的 SSE 写入路径**（`writeTaskIncrement` + `upsertTask`，与 `useAppEvents` 里 `task` 帧
 *    完全同一组函数）把工单写进 store；
 * 3. 放行快照 → 断言 store 里既有窗口期的新行／新状态（#657 的核心断言），**也有**快照里的其它行（证明不是
 *    靠「发现有增量就丢快照」蒙过去的 —— 首屏 store 是空的，丢快照会让列表只剩 SSE 那一条）。
 *
 * 负对照（已手工跑过 mutation，红的是哪条见 PR 说明）：把 `refreshTasksAndApprovals()` 里的
 * `writeTasks(mergeTaskSnapshot(...))` / `writeApprovals(mergeApprovalSnapshot(...))` 退回成裸写快照
 * （等价于摘掉「重放」这一步），下面每条用例的「窗口期增量还在」断言全红。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';

const { INITIAL_STATE, resetStore, store } = await importWeb<typeof import('../web/src/store/state.js')>(
  'store/state',
);
const { refreshTasksAndApprovals } = await importWeb<{ refreshTasksAndApprovals: () => Promise<void> }>(
  'app/useAppBootstrap',
);
const { resetBoardSnapshotIncrements, writeApprovalIncrement, writeTaskIncrement } = await importWeb<{
  resetBoardSnapshotIncrements: () => void;
  writeApprovalIncrement: (id: string, apply: (rows: any[]) => any[]) => void;
  writeTaskIncrement: (id: string, apply: (rows: any[]) => any[]) => void;
}>('app/boardSnapshot');
const { patchApprovalStatus, upsertApproval, upsertTask } = await importWeb<{
  patchApprovalStatus: (rows: any[], patch: { id: string; status: string }) => any[];
  upsertApproval: (rows: any[], next: any) => any[];
  upsertTask: (rows: any[], next: any) => any[];
}>('lib/boardUpsert');

// ------------------------------------------------------------------ 闸门桩

interface Pending {
  url: string;
  ok: (body: unknown) => void;
  fail: (message: string) => void;
  httpError: (status: number, body: unknown) => void;
}

const realFetch = globalThis.fetch;
let pending: Pending[] = [];

function installGate(): () => void {
  pending = [];
  (globalThis as unknown as Record<string, unknown>).fetch = (input: unknown) => {
    const url = String(input);
    if (url !== '/api/tasks' && url !== '/api/approvals') return realFetch(new URL(url, 'http://x').toString());
    return new Promise((resolve, reject) => {
      pending.push({
        url,
        ok: (body) =>
          resolve({
            ok: true,
            status: 200,
            json: async () => body,
            text: async () => JSON.stringify(body),
          } as any),
        fail: (message) => reject(new Error(message)),
        httpError: (status, body) =>
          resolve({
            ok: false,
            status,
            json: async () => body,
            text: async () => JSON.stringify(body),
          } as any),
      });
    });
  };
  return () => {
    (globalThis as unknown as Record<string, unknown>).fetch = realFetch;
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(5);
  }
  assert.fail(`${label}：${timeoutMs}ms 内没有等到`);
}

/** 一发刷新会产生两条请求（tasks + approvals）。按 URL 取出第 n 发的那一条。 */
function take(round: number, url: '/api/tasks' | '/api/approvals'): Pending {
  const found = pending.filter((item) => item.url === url)[round];
  assert.ok(found, `第 ${round + 1} 发 ${url} 不存在（当前挂着 ${pending.length} 条请求）`);
  return found;
}

// ------------------------------------------------------------------ 夹具

const freshStore = (botId = 'bot-657'): void => {
  resetBoardSnapshotIncrements();
  resetStore({
    ...INITIAL_STATE,
    session: { ...INITIAL_STATE.session, bots: [{ id: botId, name: 'SNAP' } as any] },
  });
};

const approval = (id: string, status: 'pending' | 'denied' = 'pending') => ({
  id,
  botId: 'bot-657',
  conversationId: 'c',
  taskId: null,
  callId: null,
  tool: 'bash',
  capability: 'shell',
  args: {},
  reason: 'r',
  status,
  createdAt: 1,
});

const boardRow = (id: string, updatedAt: number, status = 'queued', progress = '') => ({
  id,
  title: id,
  spec: '',
  priority: 'normal' as const,
  status,
  fromBotId: 'a',
  fromConversationId: 'c',
  toBotId: 'b',
  conversationId: 'c',
  runtimeTaskId: null,
  depth: 1,
  progress,
  result: '',
  error: '',
  createdAt: updatedAt,
  updatedAt,
  completedAt: null,
});

const taskIds = (): string[] => store.get().board.tasks.map((row: any) => row.id);
const approvalIds = (): string[] => store.get().approvals.rows.map((row: any) => row.id);
const approvalById = (id: string): any => store.get().approvals.rows.find((row: any) => row.id === id);

/** SSE `task` 帧的写入路径（与 `useAppEvents` 里那段逐字同构）。 */
const sseTask = (row: any): void => writeTaskIncrement(row.id, (prev) => upsertTask(prev, row));
/** SSE `approval` 帧。 */
const sseApproval = (row: any): void => writeApprovalIncrement(row.id, (prev) => upsertApproval(prev, row));
/** SSE `approval_resolved` 帧（只带 id + status）。 */
const sseApprovalResolved = (id: string, status: 'denied'): void =>
  writeApprovalIncrement(id, (prev) => patchApprovalStatus(prev, { id, status }));

// ------------------------------------------------------------------ 场景一：首屏首载

test(
  '#657：首屏在途期间 SSE 送来的新工单落地后仍在，快照里的其它工单也在（快照当基底，不许整份丢）',
  { timeout: 20_000 },
  async () => {
    const restore = installGate();
    freshStore();
    try {
      // store 还空着的时候发出首屏那一发，闸门挂住它。
      const boot = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 2, '首屏 refresh 的两条请求已发出');

      // 窗口期：SSE 送来一条新工单。
      sseTask(boardRow('task-sse', 2));
      assert.deepEqual(taskIds(), ['task-sse'], '窗口期 SSE 先写进 store');

      // 现在才放行首屏快照（内容 = 请求发出那一刻的库，没有 task-sse）。
      take(0, '/api/tasks').ok([boardRow('task-snap', 1)]);
      take(0, '/api/approvals').ok([]);
      await boot;

      assert.ok(
        taskIds().includes('task-sse'),
        `窗口期 SSE 写进来的新工单不许被快照盖掉（#657 核心断言，实际 ${JSON.stringify(taskIds())}）`,
      );
      assert.ok(
        taskIds().includes('task-snap'),
        `快照里的其它工单必须一起显示 —— 证明不是靠「有增量就丢快照」过的（实际 ${JSON.stringify(taskIds())}）`,
      );
      assert.deepEqual(taskIds(), ['task-sse', 'task-snap'], '窗口期新行在最前，快照其余行保持原顺序');
    } finally {
      restore();
    }
  },
);

// ------------------------------------------------------------------ 场景二：已有数据后刷新

test(
  '#657：切标签页 sync 触发的刷新，窗口期的「新行」与「更新」都不回退到旧快照',
  { timeout: 20_000 },
  async () => {
    const restore = installGate();
    freshStore();
    try {
      // 一发正常刷新把 store 铺成「已有数据」。
      const first = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 2, '第一发的两条请求已发出');
      take(0, '/api/tasks').ok([boardRow('task-old', 1)]);
      take(0, '/api/approvals').ok([]);
      await first;
      assert.deepEqual(taskIds(), ['task-old'], '前置：store 里有一条旧工单');

      // 第二发（`action === 'sync'` 走的是同一个 `refreshTasksAndApprovals`），闸门挂住。
      const sync = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 4, '第二发的两条请求已发出');

      // 窗口期：SSE 新建一条 + 把旧那条推进到 running。
      sseTask(boardRow('task-sync', 5));
      sseTask(boardRow('task-old', 6, 'running', '50%'));
      assert.deepEqual(taskIds(), ['task-sync', 'task-old'], '窗口期两行都在 store 里');

      // 旧快照（task-old 还停在 updatedAt=1 / queued）现在到达。
      take(1, '/api/tasks').ok([boardRow('task-old', 1)]);
      take(1, '/api/approvals').ok([]);
      await sync;

      assert.deepEqual(taskIds(), ['task-sync', 'task-old'], '窗口期新建的工单还在，顺序不乱');
      const old = store.get().board.tasks.find((row: any) => row.id === 'task-old')!;
      assert.equal(old.updatedAt, 6, '窗口期的更新不被旧快照回退（updatedAt 退回 1 = 界面状态倒退）');
      assert.equal((old as any).status, 'running', '状态与进度也留在窗口期的版本');
      assert.equal((old as any).progress, '50%');
    } finally {
      restore();
    }
  },
);

// ------------------------------------------------------------------ 场景三：审批

test(
  '#657：审批同样要救 —— 窗口期新增的审批在、窗口期处理掉的审批不许被旧快照复活成 pending',
  { timeout: 20_000 },
  async () => {
    const restore = installGate();
    freshStore();
    try {
      const first = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 2, '第一发的两条请求已发出');
      take(0, '/api/tasks').ok([]);
      take(0, '/api/approvals').ok([approval('ap-keep')]);
      await first;
      assert.deepEqual(approvalIds(), ['ap-keep'], '前置：store 里有一条待审批');

      const second = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 4, '第二发的两条请求已发出');

      // 窗口期：来了一条新审批；另一条被用户在别处处理掉（`approval_resolved`）。
      sseApproval(approval('ap-sse'));
      sseApprovalResolved('ap-keep', 'denied');
      assert.equal(approvalById('ap-keep').status, 'denied', '窗口期已落终态');

      // 旧快照（ap-keep 还是 pending）到达。
      take(1, '/api/tasks').ok([]);
      take(1, '/api/approvals').ok([approval('ap-keep'), approval('ap-snap')]);
      await second;

      assert.deepEqual(approvalIds(), ['ap-sse', 'ap-keep', 'ap-snap'], '窗口期新审批在，快照里的其它审批也在');
      assert.equal(
        approvalById('ap-keep').status,
        'denied',
        '终态不许被旧快照复活成 pending（幽灵审批点下去只会 404）',
      );
    } finally {
      restore();
    }
  },
);

// ------------------------------------------------------------------ 窗口边界

test(
  '#657：窗口期被撤掉的行不会被快照复活（墓碑；今天没有这类帧，机制先钉住）',
  { timeout: 20_000 },
  async () => {
    const restore = installGate();
    freshStore();
    try {
      const boot = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 2, '首屏 refresh 已发出');

      sseApproval(approval('ap-doomed'));
      writeApprovalIncrement('ap-doomed', (prev) => prev.filter((row: any) => row.id !== 'ap-doomed'));
      assert.deepEqual(approvalIds(), [], '窗口期这一行已被撤掉');

      take(0, '/api/tasks').ok([]);
      take(0, '/api/approvals').ok([approval('ap-doomed'), approval('ap-live')]);
      await boot;

      assert.deepEqual(approvalIds(), ['ap-live'], '快照里那条已被撤掉的行不许被复活');
    } finally {
      restore();
    }
  },
);

test(
  '#657：窗口外（没有在途快照）的 SSE 照旧直写 store，单发无增量的行为完全不变',
  { timeout: 20_000 },
  async () => {
    const restore = installGate();
    freshStore();
    try {
      // 没有在途请求：SSE 立刻生效。
      sseTask(boardRow('task-quiet', 1));
      assert.deepEqual(taskIds(), ['task-quiet'], '窗口外直接写入，不经过缓冲');

      // 单发刷新、窗口期没有任何增量：快照原样落地，顺序与内容都不动。
      const solo = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 2, '单发的两条请求已发出');
      take(0, '/api/tasks').ok([boardRow('task-b', 9), boardRow('task-a', 8)]);
      take(0, '/api/approvals').ok([approval('ap-x')]);
      await solo;

      assert.deepEqual(taskIds(), ['task-b', 'task-a'], '快照顺序照旧（服务端 created_at DESC）');
      assert.deepEqual(approvalIds(), ['ap-x'], '审批照旧整表落地');
      assert.equal(store.get().board.tasksError, null);
    } finally {
      restore();
    }
  },
);
