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

type CommandInput = {
  tool: string;
  params?: Record<string, unknown>;
  /** #844：平台下发的回执期限（平台时钟毫秒）。 */
  sentAt?: number;
  deadlineAt?: number;
};

type TaskModule = {
  handleCommand: (cmd: CommandInput) => Promise<unknown>;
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

function loadTask(recorder: string[], gate: Gate, options: { now?: () => number } = {}): TaskModule {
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
  // 假时钟：只接管 Date.now，排队作废/期限换算都读它。
  const clock = options.now ? 'Date.now = () => __now();' : '';
  if (options.now) sandbox.__now = options.now;
  vm.createContext(sandbox);
  const source = `${stateSource}\n${taskSource}\n${clock}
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

// ---------------------------------------------------------------- #844：排队等过回执期限的命令作废

// 平台随命令下发 sentAt/deadlineAt（平台时钟）：扩展收到时按两者的差换成本地期限。
// 前一条命令占住队列、后一条在排队期间就超过了平台给的回执期限——平台已经按 timeout 回执，
// 这时再执行后一条只会白改页面（而且结果也送不回去），必须出队即作废、一行都不执行。
test('task queue r20: 排队等过回执期限的命令不执行，返回排队超时（与「已经开始但没等到结果」区分）', async () => {
  let now = 1_000_000;
  const recorder: string[] = [];
  const gate = makeGate();
  const task = loadTask(recorder, gate, { now: () => now });

  // 第一条：平台给 60 秒预算，正常占住队列。
  const first = task.handleCommand({ tool: 'wait', params: { name: 'a' }, sentAt: now, deadlineAt: now + 60_000 });
  await tick();
  // 第二条：平台只给 5 秒预算，在排队期间就会被耗光。
  const second = task.handleCommand({ tool: 'wait', params: { name: 'b' }, sentAt: now, deadlineAt: now + 5_000 });
  await tick();
  assert.deepEqual(recorder, ['start:a'], '第二条必须还在排队');

  now += 6_000; // 前一条还没跑完，第二条的期限已经过了
  gate.open();
  assert.deepEqual(await first, { ok: true, name: 'a' }, '第一条按原样跑完');
  await assert.rejects(
    () => second,
    (error: Error & { extCode?: string }) => {
      assert.equal(error.extCode, 'queued_timeout', '排队过期要有独立错误码');
      assert.match(error.message, /排队超时/);
      assert.match(error.message, /不会执行/);
      assert.doesNotMatch(error.message, /没有返回/, '不要和「已开始但没等到结果」的中继超时混为一谈');
      return true;
    },
  );
  assert.deepEqual(recorder, ['start:a', 'end:a'], '过期命令从来没有开始执行');
  assert.equal(task.current(), null);
});

test('task queue r20: 期限没到就轮到的命令照常执行（不是一律拒绝）', async () => {
  let now = 2_000_000;
  const recorder: string[] = [];
  const gate = makeGate();
  gate.open();
  const task = loadTask(recorder, gate, { now: () => now });

  const cmd = { tool: 'wait', params: { name: 'c' }, sentAt: now, deadlineAt: now + 30_000 };
  assert.deepEqual(await task.handleCommand(cmd), { ok: true, name: 'c' });
  assert.deepEqual(recorder, ['start:c', 'end:c']);

  // 老平台不带 sentAt/deadlineAt：保持原有行为（不做排队作废）。
  now += 10_000;
  assert.deepEqual(await task.handleCommand({ tool: 'wait', params: { name: 'legacy' } }), {
    ok: true,
    name: 'legacy',
  });
  assert.deepEqual(recorder, ['start:c', 'end:c', 'start:legacy', 'end:legacy']);
});

test('task queue r20: 只有 deadlineAt 没有 sentAt 时不当绝对时间用（平台时钟偏差不许误杀排队命令）', async () => {
  // 归因（P2）：缺 sentAt 时旧实现直接返回 `cmd.deadlineAt`——那是**平台**的绝对时间戳，
  // 拿去和本地 `Date.now()` 比就等于要求两端时钟同步，偏差一大（这里是平台慢 1 小时）就把排着队的命令误杀。
  let now = 3_000_000;
  const recorder: string[] = [];
  const gate = makeGate();
  gate.open();
  const task = loadTask(recorder, gate, { now: () => now });

  // 平台时钟比本地慢 1 小时：deadlineAt 在本地看来早就过期了。
  const behind = await task.handleCommand({ tool: 'wait', params: { name: 'behind' }, deadlineAt: now - 3_600_000 });
  assert.deepEqual(behind, { ok: true, name: 'behind' }, '缺 sentAt 时换算不出预算时长：不作废，照常执行');

  // 平台时钟比本地快 1 小时：本来也不会被误杀，这里盯住「修复没顺手把这条也改坏」。
  const ahead = await task.handleCommand({ tool: 'wait', params: { name: 'ahead' }, deadlineAt: now + 3_600_000 });
  assert.deepEqual(ahead, { ok: true, name: 'ahead' });

  // 两个字段都在时才换算成预算：sentAt/deadlineAt 明显对不上的（deadlineAt <= sentAt）也不作废。
  const broken = await task.handleCommand({
    tool: 'wait',
    params: { name: 'broken' },
    sentAt: now,
    deadlineAt: now,
  });
  assert.deepEqual(broken, { ok: true, name: 'broken' });
  assert.deepEqual(recorder, ['start:behind', 'end:behind', 'start:ahead', 'end:ahead', 'start:broken', 'end:broken']);
});
