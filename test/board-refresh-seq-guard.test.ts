/**
 * #649 的第二半：「看板刷新只认最新一发」的序号守卫。
 *
 * 病根：#649 的修法让首连**必然双发**看板 —— `useAppBootstrap` 的挂载 effect 一发、`useAppEvents` 的
 * `connected` 一发。而 `writeTasks` / `writeApprovals`（`appStore.ts`）是**无条件整表替换**：谁后到谁赢。
 * HTTP/1.1 下两发走不同连接、完成顺序不保证，慢的那发后到就会把「已经含新审批的列表」盖回「窗口期之前
 * 的旧列表」—— #649 的症状原样复发，而且看起来像没修好。`action === 'sync'`（切回标签页）与 `connected`
 * 并发早就有同样的可能，只是首连现在必然双发，概率高了。
 *
 * 修法：`refreshTasksAndApprovals()` 里的**模块级**序号（`boardRefreshSeq`），照
 * `features/chat/area/useLoadEarlierMessages.ts` 的 `requestSeqRef` 模式。模块级是必须的 —— 调用方横跨
 * 好几个互不相干的 hook 实例（bootstrap 挂载 effect / SSE connected / visibility sync），组件级 ref 管不住。
 *
 * 这里**不打桩真服务**：被测函数只依赖 `fetch` 与 store，用一个「每次请求都先挂起、由测试决定谁先 resolve」
 * 的闸门桩把竞态做成确定性的，不靠「跑两次看结果」这种不确定写法。
 *
 * 负对照（已手工跑过 mutation）：把 `refreshTasksAndApprovals` 里的 `if (seq !== boardRefreshSeq) return;`
 * 删掉 → 「后到的旧响应不许覆盖」与「过期那发的失败不许覆盖成功状态」两条都红（贴在 PR 说明里）。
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

// ------------------------------------------------------------------ 闸门桩

interface Pending {
  url: string;
  /** 成功返回这份 body。 */
  ok: (body: unknown) => void;
  /** 网络层失败（`api()` 会 throw）。 */
  fail: (message: string) => void;
  /** HTTP 失败（`api()` 读 body 里的 error 再 throw）。 */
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
  const ofRound = pending.filter((item) => item.url === url);
  const found = ofRound[round];
  assert.ok(found, `第 ${round + 1} 发 ${url} 不存在（当前挂着 ${pending.length} 条请求）`);
  return found;
}

const freshStore = (botId = 'bot-guard'): void => {
  resetStore({
    ...INITIAL_STATE,
    session: { ...INITIAL_STATE.session, bots: [{ id: botId, name: 'GUARD' } as any] },
  });
};

const approval = (id: string) => ({
  id,
  botId: 'bot-guard',
  conversationId: 'c',
  taskId: null,
  callId: null,
  tool: 'bash',
  capability: 'shell',
  args: {},
  reason: 'r',
  status: 'pending' as const,
  createdAt: 1,
});

const boardRow = (id: string, updatedAt: number) => ({
  id,
  title: id,
  spec: '',
  priority: 'normal' as const,
  status: 'queued' as const,
  fromBotId: 'a',
  fromConversationId: 'c',
  toBotId: 'b',
  conversationId: 'c',
  runtimeTaskId: null,
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: updatedAt,
  updatedAt,
  completedAt: null,
});

// ------------------------------------------------------------------ 正控

test(
  '#649：双发时后到的旧响应不许覆盖新结果（tasks 与 approvals 一起丢）',
  { timeout: 20_000 },
  async () => {
    const restore = installGate();
    freshStore();
    try {
      // 第一发（窗口期**之前**的旧快照）
      const older = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 2, '第一发的两条请求已发出');

      // 第二发（后发，带着窗口期里新建的审批）
      const newer = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 4, '第二发的两条请求已发出');

      // 第二发先落地
      take(1, '/api/tasks').ok([boardRow('task-new', 2)]);
      take(1, '/api/approvals').ok([approval('ap-new')]);
      await newer;
      assert.deepEqual(
        store.get().approvals.rows.map((row: any) => row.id),
        ['ap-new'],
        '第二发（新）先到，先写进去',
      );

      // 第一发（旧）现在才回来：必须整发丢弃
      take(0, '/api/tasks').ok([boardRow('task-old', 1)]);
      take(0, '/api/approvals').ok([]);
      await older;

      assert.deepEqual(
        store.get().approvals.rows.map((row: any) => row.id),
        ['ap-new'],
        '后到的旧响应不许把审批盖掉（删掉序号守卫这里会退化成空数组 —— #649 复发）',
      );
      assert.deepEqual(
        store.get().board.tasks.map((row: any) => row.id),
        ['task-new'],
        'tasks 与 approvals 一起丢：不许一个写一个不写',
      );
    } finally {
      restore();
    }
  },
);

// ------------------------------------------------------------------ 错误路径

test(
  '#649：过期那发的失败不许覆盖新结果的成功状态（tasksError 不被写回）',
  { timeout: 20_000 },
  async () => {
    const restore = installGate();
    freshStore();
    try {
      const older = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 2, '第一发已发出');
      const newer = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 4, '第二发已发出');

      // 第二发成功
      take(1, '/api/tasks').ok([boardRow('task-fresh', 3)]);
      take(1, '/api/approvals').ok([approval('ap-fresh')]);
      await newer;
      assert.equal(store.get().board.tasksError, null, '新那发成功 → tasksError 为 null');

      // 过期那发 HTTP 失败回来
      take(0, '/api/tasks').httpError(500, { error: '看板暂时不可用', code: 'board_unavailable' });
      take(0, '/api/approvals').ok([]);
      await older;

      assert.equal(
        store.get().board.tasksError,
        null,
        '过期那发的失败不许把 tasksError 写上去覆盖成功的状态',
      );
      assert.deepEqual(
        store.get().board.tasks.map((row: any) => row.id),
        ['task-fresh'],
        '成功那发的数据必须留着',
      );
      assert.deepEqual(
        store.get().approvals.rows.map((row: any) => row.id),
        ['ap-fresh'],
        '过期那发带来的空审批列表不许把它清掉',
      );
    } finally {
      restore();
    }
  },
);

// ------------------------------------------------------------------ 不回归

test(
  '#649：单发（无并发）时行为完全不变，成功与失败都照旧写入',
  { timeout: 20_000 },
  async () => {
    const restore = installGate();
    freshStore();
    try {
      const solo = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 2, '单发的两条请求已发出');
      take(0, '/api/tasks').ok([boardRow('solo-task', 5)]);
      take(0, '/api/approvals').ok([approval('solo-ap')]);
      await solo;
      assert.deepEqual(store.get().board.tasks.map((row: any) => row.id), ['solo-task'], '单发照常写 tasks');
      assert.deepEqual(store.get().approvals.rows.map((row: any) => row.id), ['solo-ap'], '单发照常写 approvals');
      assert.equal(store.get().board.tasksError, null);
    } finally {
      restore();
    }
  },
);

test(
  '#649：单发失败时照旧记录 tasksError（守卫不能把正常错误也吞了）',
  { timeout: 20_000 },
  async () => {
    const restore = installGate();
    freshStore();
    try {
      const solo = refreshTasksAndApprovals();
      await waitFor(() => pending.length === 2, '单发的两条请求已发出');
      take(0, '/api/tasks').httpError(500, { error: '看板暂时不可用', code: 'board_unavailable' });
      take(0, '/api/approvals').ok([approval('ap-keep')]);
      await solo;
      assert.equal(store.get().board.tasksError, '看板暂时不可用', '单发的失败必须照旧写进 tasksError');
      assert.deepEqual(
        store.get().approvals.rows.map((row: any) => row.id),
        ['ap-keep'],
        '一路失败不影响另一路（allSettled 语义不变）',
      );
    } finally {
      restore();
    }
  },
);
