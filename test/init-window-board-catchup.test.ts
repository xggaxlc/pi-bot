/**
 * issue #649：**首次连接**的初始化窗口里新建的审批 / 任务，在这条连接上永久收不到。
 *
 * 病根是两段拼起来才漏：
 * 1. 服务端（`src/server.ts` 的 `/api/events`）：先订阅 EventBus、再异步读快照。`initializing === true` 这段
 *    窗口里只有 `ext_card` / `ext_state` / `followup` / `memory` 进缓冲，其余事件直接丢弃 —— 窗口里
 *    `publish` 的 `approval` / `task` 帧压根不上这条连接。
 * 2. 前端（`web/src/app/useAppEvents.ts` 的 `connected` 处理）：`if (first && isReconnect) { … }` 之后紧跟
 *    `if (first) return;` —— **首次连接且非重连**时直接返回，不补拉看板。它依赖的是挂载期
 *    `useAppBootstrap` 那一发 `/api/tasks` + `/api/approvals`；那一发若早于审批落库（它必然早于初始化窗口
 *    结束），两边就都没兜住，审批卡与工单卡一直到用户手动刷新才出现。
 *
 * 这条用例是**端到端**的，不是两半各自打桩：
 * - 真的起一个监听端口的服务，真的走 `serve({ fetch: app.fetch })`；
 * - 把 `platform.transcriptWindow` 卡在一个手动放行的 Promise 上 —— 这是真实的 `initializing` 窗口，
 *   不是模拟出来的布尔量（照 `test/memory-sse-init-window.test.ts` 的做法）；
 * - 窗口里**真的**落一条审批（`platform.approvals.deferApproval`，生产里 `security.ts` 的 beforeTool
 *   走的就是这个方法）与一条看板任务（`upsertTask` + `events.publish`，与 `work.ts` 的
 *   `publishTaskUpdate` 是同两步）；
 * - 前端挂的是**真的** `useAppEvents`，`fetch` 被代理到这台真服务，`EventSource` 是一个跑在 `http.get`
 *   上的 SSE 垫片 —— 也就是说前端读的是这条连接真实吐出来的字节流。
 *
 * 判定落在 store（用户最终看到的东西）：`approvals.rows` 里有那条审批、`board.tasks` 里有那条任务。
 *
 * 负对照（已手工跑过 mutation）：把 `useAppEvents` 的 `connected` 处理器还原成
 * `if (first && isReconnect) {…} if (first) return;` —— 第一条用例红在「审批没有出现在前端 store 里」，
 * 因为服务端在窗口里丢帧、前端首次连接又不补拉，两条路同时断。
 */
import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { serve } from '@hono/node-server';

import { h, importWeb, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// 数据目录必须在 `src/config.ts` 第一次被 import 前就位。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-init-window-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-init-window-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
// 本文件自己起监听（`serve({ port: 0 })`），平台不能再绑 3210。
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

const listener = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
await new Promise<void>((resolve, reject) => {
  listener.once('listening', () => resolve());
  listener.once('error', reject);
});
const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
const realFetch = globalThis.fetch;

after(async () => {
  listener.closeAllConnections?.();
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 前端模块

const { INITIAL_STATE, resetStore, store } = await importWeb<typeof import('../web/src/store/state.js')>(
  'store/state',
);
const { refreshTasksAndApprovals } = await importWeb<{
  refreshTasksAndApprovals: () => Promise<void>;
}>('app/useAppBootstrap');
const { fetchSubagentsPage } = await importWeb<{
  fetchSubagentsPage: (botId: string, options?: any) => Promise<any>;
}>('lib/subagentsFetch');
const { useAppEvents } = await importWeb<{
  useAppEvents: (options: {
    conversationId: string | null;
    authRequired?: boolean;
    sseLiveRef: { current: string | null };
    transcriptSeqRef: { current: number };
    loadConversation: (botId: string) => Promise<void>;
    loadBootstrapRef: { current: () => Promise<void> };
    loadTasksAndApprovals: () => Promise<void>;
    refreshUnread: () => Promise<void>;
  }) => void;
}>('app/useAppEvents');

// ------------------------------------------------------------------ 桩：fetch

/**
 * `api()` 打的是相对路径（`/api/tasks`）—— 代理到上面那台真服务，这样前端读的是真路由、真数据，
 * 顺便把「首屏那一次」与「connected 之后那几次」看板请求分别数清楚。
 */
const requests: string[] = [];
(globalThis as unknown as Record<string, unknown>).fetch = async (input: unknown, init?: any) => {
  const url = String(input);
  requests.push(url);
  return realFetch(new URL(url, base).toString(), init);
};

/** 只有 `refreshTasksAndApprovals` 打的是不带 query 的 `/api/tasks`（分页接口都带 `?`）。 */
const bareBoardPulls = () => requests.filter((url) => url === '/api/tasks').length;

// ------------------------------------------------------------------ 桩：EventSource

/**
 * 真跑在 `http.get` 上的 `EventSource` 垫片：只实现接线用到的那一小片（`addEventListener` / `close` /
 * `readyState`），事件体是这条连接**真实吐出来的字节流**按 SSE 帧切出来的。
 *
 * 不用 undici 的 EventSource：要能拿到「这一条连接」、能数清建了几条、能手动补发一帧。
 */
class SseEventSource {
  static all: SseEventSource[] = [];
  readyState = 0;
  readonly url: string;
  private readonly handlers = new Map<string, Array<(event: { data?: unknown }) => void>>();
  private req: http.ClientRequest | undefined;
  private res: http.IncomingMessage | undefined;

  constructor(url: string) {
    this.url = url;
    SseEventSource.all.push(this);
    this.open();
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(listener);
    this.handlers.set(type, list);
  }

  close(): void {
    this.readyState = 2;
    this.req?.destroy();
    this.res?.destroy();
    this.req = undefined;
    this.res = undefined;
  }

  emit(type: string, data?: unknown): void {
    for (const listener of this.handlers.get(type) ?? []) listener({ data });
  }

  private open(): void {
    const req = http.get(new URL(this.url, base), (res) => {
      this.res = res;
      this.readyState = 1;
      this.emit('open');
      res.setEncoding('utf8');
      let buffer = '';
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          this.dispatch(frame);
          boundary = buffer.indexOf('\n\n');
        }
      });
      res.on('end', () => {
        this.readyState = 2;
      });
    });
    req.on('error', () => {
      this.readyState = 2;
    });
    this.req = req;
  }

  /** 把一帧 SSE 原文切成 `event:` / `data:`（多行 `data:` 按规范用 `\n` 连起来）。 */
  private dispatch(frame: string): void {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    this.emit(event, dataLines.join('\n'));
  }
}

(globalThis as unknown as Record<string, unknown>).EventSource = SseEventSource;

const currentSource = (): SseEventSource => {
  const source = SseEventSource.all[SseEventSource.all.length - 1];
  assert.ok(source, '前端必须建起一条 EventSource');
  return source;
};

// ------------------------------------------------------------------ 工具

const noop = async () => {};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询到条件成立或超时（`connected` 处理器里只有 `void …`，补拉是异步的，不能立刻断言）。 */
async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(20);
  }
  assert.fail(`${label}：${timeoutMs}ms 内没有等到`);
}

interface Fixture {
  botId: string;
  bot: any;
  cid: string;
}

async function makeFixture(name: string): Promise<Fixture> {
  const bot = platform.store.createBot({ name, model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  return { botId: bot.id, bot, cid: String(dm.id) };
}

/**
 * 把 `/api/events` 的初始化窗口**真的撑开**：`transcriptWindow` 卡在这道闸门上。
 *
 * `entered` = 这条连接已经订阅过 EventBus、并且卡在读快照那一步（真实 `initializing === true`）；
 * `release()` 放行。调用方必须在 `finally` 里 `restore()`，否则后面某条连接会永远吊着。
 */
function gateInitWindow(): { entered: Promise<void>; release: () => void; restore: () => void } {
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const original = platform.transcriptWindow.bind(platform);
  (platform as unknown as { transcriptWindow: typeof platform.transcriptWindow }).transcriptWindow = (async (
    ...args: Parameters<typeof platform.transcriptWindow>
  ) => {
    markEntered();
    await gate;
    return original(...args);
  }) as typeof platform.transcriptWindow;
  return {
    entered,
    release: () => releaseGate(),
    restore: () => {
      (platform as unknown as { transcriptWindow: typeof platform.transcriptWindow }).transcriptWindow = original;
    },
  };
}

const BOARD_ROW = (fixture: Fixture, id: string) => ({
  id,
  title: `窗口里派出的任务 ${id}`,
  spec: 'fixture',
  priority: 'normal' as const,
  status: 'queued' as const,
  fromBotId: fixture.botId,
  fromConversationId: fixture.cid,
  toBotId: fixture.botId,
  conversationId: fixture.cid,
  runtimeTaskId: null as string | null,
  depth: 1,
  progress: '排队中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
});

/** 真挂 `useAppEvents`：只关心它接的那条连接与它写进 store 的东西，不引 App / 首屏。 */
function mountEvents(
  fixture: Fixture,
  loadTasksAndApprovals: () => Promise<void>,
): { unmount: () => void } {
  resetStore({
    ...INITIAL_STATE,
    session: { ...INITIAL_STATE.session, activeBotId: fixture.botId, bots: [fixture.bot] },
    threads: { ...INITIAL_STATE.threads, conversationId: fixture.cid },
  });
  SseEventSource.all.length = 0;
  const props = {
    conversationId: fixture.cid as string | null,
    authRequired: false,
    sseLiveRef: { current: null as string | null },
    transcriptSeqRef: { current: 0 },
    loadConversation: noop,
    loadBootstrapRef: { current: noop },
    loadTasksAndApprovals,
    refreshUnread: noop,
  };
  const HarnessView = () => {
    useAppEvents(props);
    return null;
  };
  let renderer: any;
  act(() => {
    renderer = create(h(HarnessView));
  });
  return {
    unmount: () => {
      act(() => renderer.unmount());
    },
  };
}

// ------------------------------------------------------------------ 用例 1：复现

test('#649：初始化窗口里建出的审批与任务，首次连接（非重连）也能拿到', async () => {
  const fixture = await makeFixture('InitWindowBoardBot');
  const gate = gateInitWindow();
  const requirement = (id: string) => `store.approvals 里必须有 ${id}`;
  let harness: { unmount: () => void } | undefined;
  try {
    harness = mountEvents(fixture, refreshTasksAndApprovals);

    // 走到这里 = 这条 SSE 已经订阅过 EventBus、并且卡在读快照那一步：真实 `initializing === true` 的窗口。
    await gate.entered;

    // 首屏那一发（`useAppBootstrap` 的 effect）：此刻审批还没落库，所以它拿回来的是空列表 ——
    // 这正是 #649 里「挂载期那一枪早于审批落库」的真实情形。
    await refreshTasksAndApprovals();
    assert.equal(store.get().approvals.rows.length, 0, '前置条件：首屏那一发早于审批落库，拿到空列表');

    // 窗口里**真的**落一条审批：生产里 `security.ts` 的 beforeTool 走的就是这个方法。
    const deferred = await platform.approvals.deferApproval({
      conversationId: fixture.cid,
      taskId: '',
      tool: 'bash',
      capability: 'shell.dangerous',
      args: { command: 'rm -rf /tmp/x' },
      reason: '执行危险命令',
    });
    assert.equal(deferred.status, 'deferred', '审批必须真的落库（否则窗口里没有可漏的东西）');
    const approvalId = deferred.status === 'deferred' ? deferred.approval.id : '';

    // 窗口里**真的**落一条看板任务：`upsertTask` + `publish` = `work.ts` 的 `publishTaskUpdate` 那两步。
    const taskId = `t-init-${Date.now()}`;
    const written = platform.db.upsertTask(BOARD_ROW(fixture, taskId));
    platform.events.publish({ type: 'task', data: written });

    assert.equal(
      store.get().approvals.rows.some((row: any) => row.id === approvalId),
      false,
      '前置条件：窗口期间前端不可能有这条审批',
    );

    gate.release();
    await waitFor(() => currentSource().readyState === 1, 6000, 'SSE 建连');

    // `connected` 是服务端初始化的最后一步（快照 + 缓冲重放都在它前面），到这里窗口已经关掉了。
    await waitFor(
      () => store.get().approvals.rows.some((row: any) => row.id === approvalId),
      6000,
      requirement(approvalId),
    );
    assert.ok(
      store.get().board.tasks.some((row: any) => row.id === taskId),
      `窗口里派出的任务必须出现在看板上（实际 ${store.get().board.tasks.length} 行）`,
    );
  } finally {
    gate.release();
    gate.restore();
    harness?.unmount();
  }
});

// ------------------------------------------------------------------ 用例 2：不回归 / 不多刷

test('#649：每条 connected 恰好补拉一次看板（首连不漏，后续也不叠加）', async () => {
  const fixture = await makeFixture('InitWindowCadenceBot');
  const pulls: number[] = [];
  const harness = mountEvents(fixture, async () => {
    pulls.push(Date.now());
  });
  try {
    await waitFor(() => SseEventSource.all.length > 0, 6000, '前端建连');
    await waitFor(() => currentSource().readyState === 1, 6000, 'SSE 真正打开');
    const source = currentSource();

    // 首连：服务端自己发的那一条 `connected` 已经由字节流送进来了，这里先把它等齐（它一定补拉一次）。
    await waitFor(() => pulls.length === 1, 6000, '首连那一次补拉');

    // 再补两条：浏览器自动重连 / 应用侧重建后服务端都会再发一条 `connected`，每条各补一次。
    act(() => source.emit('connected', { data: JSON.stringify({ at: Date.now(), conversationId: fixture.cid }) }));
    await waitFor(() => pulls.length === 2, 6000, '第二条 connected 的补拉');
    act(() => source.emit('connected', { data: JSON.stringify({ at: Date.now(), conversationId: fixture.cid }) }));
    await waitFor(() => pulls.length === 3, 6000, '第三条 connected 的补拉');

    // 不多刷：一条帧只摊一次请求（写成「重连分支 + 后面那段」两份调用就会变成 5+）。
    await wait(150);
    assert.equal(pulls.length, 3, `三条 connected = 三次补拉，实际 ${pulls.length} 次`);
  } finally {
    harness.unmount();
  }
});

test('#649：首连那一次补拉之后，空闲期一次都不再打（不是改成轮询）', async () => {
  const fixture = await makeFixture('InitWindowIdleBot');
  const pulls: number[] = [];
  const harness = mountEvents(fixture, async () => {
    pulls.push(Date.now());
  });
  try {
    await waitFor(() => currentSource().readyState === 1, 6000, 'SSE 真正打开');
    await waitFor(() => pulls.length === 1, 6000, '首连那一次补拉');

    // 计数从「首连已经补过」的那一刻起算：前面用例也打过 `/api/tasks`，全局计数器不能直接当基线。
    const baseline = bareBoardPulls();
    await wait(500);
    assert.equal(pulls.length, 1, `空闲 500ms 内不得再有补拉，实际 ${pulls.length} 次`);
    assert.equal(bareBoardPulls(), baseline, '空闲期不得再出现裸 /api/tasks 请求（说明没挂轮询）');
  } finally {
    harness.unmount();
  }
});

// ------------------------------------------------------------------ 用例 4：换会话也是「首连」

/**
 * **比 issue 描述更严重的一点**（这条用例是它的证据）：
 *
 * `sawConnected` 是在 SSE 那个 `useEffect` **里面**声明的（`const first = !sawConnected` 的 `sawConnected`），
 * 而 effect 的依赖里有 `conversationId`。所以**每换一次会话 / 切一次 Bot** 都会重跑 effect、重开一条
 * EventSource，那条新连接的第一帧 `connected` 又变成 `first === true`、`isReconnect === false` ——
 * 修之前它同样走 `if (first) return;` 早退，同样不补拉看板。
 *
 * 也就是说 #649 的现场不只是「首次打开页面」：**切换会话后打开的第一屏**，只要那次初始化窗口里落了审批 /
 * 工单，一样收不到。（这也解释了为什么有些人以为是「偶发」——它取决于切会话的时间点。）
 */
test('#649（扩大面）：换会话后那条「首连」也必须补拉看板', async () => {
  const first = await makeFixture('InitWindowSwitchA');
  const second = await makeFixture('InitWindowSwitchB');
  const pulls: string[] = [];

  resetStore({
    ...INITIAL_STATE,
    session: { ...INITIAL_STATE.session, activeBotId: first.botId, bots: [first.bot, second.bot] },
    threads: { ...INITIAL_STATE.threads, conversationId: first.cid },
  });
  SseEventSource.all.length = 0;

  const seen: Array<string | null> = [];
  const props = (cid: string) => ({
    conversationId: cid as string | null,
    authRequired: false,
    sseLiveRef: { current: null as string | null },
    transcriptSeqRef: { current: 0 },
    loadConversation: noop,
    loadBootstrapRef: { current: noop },
    loadTasksAndApprovals: async () => {
      // 记下补拉发生在哪一条会话上（`store.threads.conversationId` 由下面的 effect 同步）。
      pulls.push(cid);
      seen.push(cid);
    },
    refreshUnread: noop,
  });

  const View = (input: { cid: string }) => {
    useAppEvents(props(input.cid));
    return null;
  };

  let renderer: any;
  try {
    act(() => {
      renderer = create(h(View, { cid: first.cid }));
    });
    await waitFor(() => currentSource().readyState === 1, 6000, '第一条连接打开');
    await waitFor(() => pulls.length === 1, 6000, '首屏那次补拉');

    // 切到另一个会话：effect 重跑 → 关旧连接、开新连接、`first` 又变回 true。
    act(() => {
      renderer.update(h(View, { cid: second.cid }));
    });
    await waitFor(() => SseEventSource.all.length === 2, 6000, '切会话后重建了一条 EventSource');
    await waitFor(() => pulls.length === 2, 6000, '切会话后那条首连也要补拉一次');

    assert.deepEqual(pulls, [first.cid, second.cid], `两次补拉分别对应两条会话，实际 ${pulls.join(',')}`);
  } finally {
    act(() => renderer?.unmount());
  }
});

// ------------------------------------------------------------------ 用例 5：分身列表在途去重 × 初始化窗口（#649 重开）

const SUBAGENT_ROW = (fixture: Fixture, id: string) => ({
  id,
  botId: fixture.botId,
  parentConversationId: fixture.cid,
  subagentConversationId: null,
  runtimeTaskId: null,
  continueOf: null,
  round: 1,
  title: `窗口里新建的分身 ${id}`,
  spec: 'fixture',
  status: 'running' as const,
  progress: '执行中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
});

/**
 * #649（重开）：初始化窗口内已经飞出去的分身列表请求 A，不能被 `connected` 之后的补拉 B 复用。
 *
 * 到达顺序就是 issue 里那条：
 * 1. `initializing === true` 时组件发出 A，服务端读到的快照是空的 —— 响应扣在 HTTP 层不放行；
 * 2. 窗口里真落一条分身，`subagent` 帧被服务端丢弃；
 * 3. 初始化结束，`connected` 触发补拉 B；
 * 4. 放行 A 的旧响应；
 * 5. store 里必须有那条新分身，而且 A 迟到也不能把它擦掉。
 *
 * 修之前 B 命中 A 的在途记录（HTTP 只打一次），A 的旧快照直接写进 store，新分身永远不出现。
 */
test('#649：初始化窗口内在途的分身列表请求，不得被 connected 后的补拉复用', async () => {
  const fixture = await makeFixture('InitWindowSubagentBot');
  const gate = gateInitWindow();
  const proxyFetch = globalThis.fetch;
  let releaseOldResponse!: () => void;
  const oldResponseGate = new Promise<void>((resolve) => {
    releaseOldResponse = resolve;
  });
  let markOldResponseReady!: () => void;
  const oldResponseReady = new Promise<void>((resolve) => {
    markOldResponseReady = resolve;
  });
  let subagentRequests = 0;
  let harness: { unmount: () => void } | undefined;

  (globalThis as unknown as Record<string, unknown>).fetch = async (input: unknown, init?: any) => {
    const url = String(input);
    if (!url.startsWith('/api/subagents?')) return proxyFetch(input as any, init);
    subagentRequests += 1;
    const request = subagentRequests;
    const response = await proxyFetch(input as any, init);
    if (request === 1) {
      // 窗口内那一发：服务端快照已经读完，但响应先扣在手里，模拟慢请求。
      markOldResponseReady();
      await oldResponseGate;
    }
    return response;
  };

  try {
    harness = mountEvents(fixture, noop);
    await gate.entered;

    // 1. 初始化窗口内，组件发起分身列表请求 A（服务端快照此刻还是空的）。
    const requestA = fetchSubagentsPage(fixture.botId, { shouldSkipSync: () => false });
    await oldResponseReady;
    assert.equal(subagentRequests, 1, '前置条件：窗口内只有 A 这一发分身请求');

    // 2. 窗口内新建分身；这帧 `subagent` 被服务端初始化窗口丢弃（真实行为，不是模拟的布尔量）。
    const runId = `sa-init-${Date.now()}`;
    const row = SUBAGENT_ROW(fixture, runId);
    platform.db.upsertSubagent(row);
    platform.events.publish({ type: 'subagent', data: row });
    assert.equal(
      store.get().subagents.runsByBotId[fixture.botId],
      undefined,
      '前置条件：窗口内的 subagent 帧到不了前端 store',
    );

    // 3. 窗口关闭 → 服务端发 `connected` → 前端补拉 B。
    gate.release();

    // 4. 验收核心：B 必须读到窗口内新建的分身。把 store 断言放在请求计数之前 ——
    //    撤掉修复时这条先红，红在「新分身没出现」，而不是红的只是「没发第二发」。
    await waitFor(
      () => (store.get().subagents.runsByBotId[fixture.botId] ?? []).some((run: any) => run.id === runId),
      6000,
      `store 里必须有窗口内新建的分身 ${runId}`,
    );
    assert.equal(subagentRequests, 2, 'A + B 各一次：补拉不能只复用窗口内的 A');

    // 5. 放行旧响应 A：它带来的是窗口结束前的快照，但不许把 B 的新数据擦掉。
    releaseOldResponse();
    const oldPage = await requestA;
    assert.ok(
      !(oldPage?.active ?? []).some((run: any) => run.id === runId),
      '前置条件：A 的快照里没有这个分身（否则这条用例没测到过期数据）',
    );
    assert.ok(
      (store.get().subagents.runsByBotId[fixture.botId] ?? []).some((run: any) => run.id === runId),
      '迟到的 A 不许把 B 读到的分身从 store 里擦掉',
    );
    assert.equal(subagentRequests, 2, 'A + B 各一次；补拉不能只复用旧请求');
  } finally {
    releaseOldResponse();
    gate.release();
    gate.restore();
    (globalThis as unknown as Record<string, unknown>).fetch = proxyFetch;
    harness?.unmount();
  }
});
