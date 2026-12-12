import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// sw/task.js 的 handleCommand 是命令入口：这里用 vm 跑真身（state.js + task.js），fake 掉命令实现，
// 验证「同一时刻只有一条命令在执行」——并发的两条命令不排队时，currentTask 会被后一条覆盖，
// 调试通道（同一 owner）还会被先结束的那条提前 detach，另一条仍在用的会话被拆掉。
// 排队期间被急停 / 断连的命令必须直接返回 cancelled，不许再动页面。
const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');
const stateSource = fs.readFileSync(path.join(extDir, 'sw/state.js'), 'utf8');
const taskSource = fs.readFileSync(path.join(extDir, 'sw/task.js'), 'utf8');

type Gate = { wait: () => Promise<void>; open: () => void; close: () => void };

type TaskModule = {
  handleCommand: (cmd: { tool: string; params?: Record<string, unknown> }) => Promise<unknown>;
  stopCurrentBrowserTask: () => Promise<{ stopped: boolean; tool?: string }>;
  cancelQueuedCommands: (reason?: string) => number;
  current: () => { tool?: string } | null;
};

// 可反复开关的闸门：命令实现 await 它，测试用它决定「什么时候放行」。
function makeGate(): Gate {
  let open = false;
  let waiters: Array<() => void> = [];
  return {
    wait: () => (open ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve))),
    open: () => {
      open = true;
      for (const resolve of waiters.splice(0)) resolve();
    },
    close: () => {
      open = false;
      waiters = [];
    },
  };
}

function loadTask(recorder: string[], gate: Gate): TaskModule {
  const sandbox: Record<string, unknown> = {
    console,
    // state.js 顶层 `const L = globalThis.BrowserExtLogic`，本测试不碰纯逻辑，给个空对象。
    BrowserExtLogic: {},
    chrome: { storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } } },
    // 命令实现的替身：只测调度，不测命令本身。'wait' 会卡在闸门上，用来观察「谁在跑、谁在等」。
    cmdWait: async (params: Record<string, unknown>) => {
      recorder.push(`start:${String(params.name)}`);
      await gate.wait();
      recorder.push(`end:${String(params.name)}`);
      return { ok: true, name: params.name };
    },
    cdpForceDetach: async () => {},
    runInPage: async () => undefined,
    pibextCursorCleanupPage: () => null,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const source = `${stateSource}\n${taskSource}
;globalThis.__task = {
  handleCommand, stopCurrentBrowserTask, cancelQueuedCommands, current: () => currentTask,
};`;
  vm.runInContext(source, sandbox, { filename: 'browser-extension/sw/task.js' });
  return sandbox.__task as TaskModule;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test('task queue r19a: 两条命令串行执行，第二条等第一条跑完才开始', async () => {
  const recorder: string[] = [];
  const gate = makeGate();
  const task = loadTask(recorder, gate);

  const first = task.handleCommand({ tool: 'wait', params: { name: 'a' } });
  await tick();
  assert.deepEqual(recorder, ['start:a'], '第一条已经开始');

  const second = task.handleCommand({ tool: 'wait', params: { name: 'b' } });
  await tick();
  assert.deepEqual(recorder, ['start:a'], '第二条必须排队，不能与第一条重叠执行');
  assert.equal(task.current()?.tool, 'wait', '排队期间 currentTask 仍是正在跑的那条');

  gate.open();
  assert.deepEqual(await first, { ok: true, name: 'a' });
  assert.deepEqual(await second, { ok: true, name: 'b' });
  assert.deepEqual(recorder, ['start:a', 'end:a', 'start:b', 'end:b']);
  assert.equal(task.current(), null, '全部跑完 currentTask 必须清空');
});

test('task queue r19a: 排队的命令被急停作废 → 出队时直接 cancelled，一行命令都没执行', async () => {
  const recorder: string[] = [];
  const gate = makeGate();
  const task = loadTask(recorder, gate);

  const first = task.handleCommand({ tool: 'wait', params: { name: 'a' } });
  await tick();
  const second = task.handleCommand({ tool: 'wait', params: { name: 'b' } });
  await tick();

  const stopped = await task.stopCurrentBrowserTask();
  assert.equal(stopped.stopped, true, '急停要报「停到了东西」');

  gate.open();
  assert.deepEqual(await first, { ok: true, name: 'a' }, '已经在跑的那条按原样结束');
  await assert.rejects(
    () => second,
    (error: Error & { extCode?: string }) => {
      assert.equal(error.extCode, 'cancelled');
      assert.match(error.message, /操作已停止/);
      return true;
    },
  );
  assert.deepEqual(recorder, ['start:a', 'end:a'], '排队的那条从来没开始过');
});

test('task queue r19a: 连接断掉 → 排队命令作废（cancelled，文案说明连接已断）', async () => {
  const recorder: string[] = [];
  const gate = makeGate();
  const task = loadTask(recorder, gate);

  const first = task.handleCommand({ tool: 'wait', params: { name: 'a' } });
  await tick();
  const second = task.handleCommand({ tool: 'wait', params: { name: 'b' } });
  await tick();

  assert.equal(task.cancelQueuedCommands('disconnected'), 1, '只作废排队中的那一条');

  gate.open();
  assert.deepEqual(await first, { ok: true, name: 'a' });
  await assert.rejects(
    () => second,
    (error: Error & { extCode?: string }) => {
      assert.equal(error.extCode, 'cancelled');
      assert.match(error.message, /连接已断开/);
      return true;
    },
  );
  assert.deepEqual(recorder, ['start:a', 'end:a']);
});

test('task queue r19a: 一条命令报错不会把后面的命令永久卡住', async () => {
  const recorder: string[] = [];
  const gate = makeGate();
  gate.open();
  const task = loadTask(recorder, gate);

  await assert.rejects(
    () => task.handleCommand({ tool: 'nope' }),
    (error: Error & { extCode?: string }) => {
      assert.equal(error.extCode, 'unknown_tool');
      return true;
    },
  );
  assert.equal(task.current(), null, '报错后 currentTask 也要清空');
  assert.deepEqual(await task.handleCommand({ tool: 'wait', params: { name: 'after' } }), { ok: true, name: 'after' });
  assert.deepEqual(recorder, ['start:after', 'end:after']);
});
