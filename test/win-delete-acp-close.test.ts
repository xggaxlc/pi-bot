/**
 * #878：ACP 关闭流程必须在**进程真的退出之后**才算结束。
 *
 * 现场有两个洞：
 *
 * 1. `terminateProcess` 在 `exit` 之外还有个 1 秒计时器，到点发 SIGKILL 就 resolve，`taskkill` 更是
 *    fire-and-forget —— 「终止请求发出去了」被当成「进程已经没了」，删除流程继续往下走，`rename` 照样 EPERM。
 * 2. `evictWarmSession` 在终止**之前**把条目从 `sessions` 删掉，没确认退出的进程从 `sessionsUnderDir()`
 *    里消失，删除流程 409 那一步列不出这个占用者。
 *
 * 钉住的判据：`true` 只代表「看到过 exit」，`false` 是「请求发了但没确认」；没确认的条目必须留在池子里
 * （能被 `sessionsUnderDir` 列出来、能被 `closeSessionsUnderDir` 再试一次），进程真退出后自己摘掉。
 *
 * 这里全部用假 child（EventEmitter + `pid` / `exitCode` / `signalCode` / `stdin.end` / `kill`），不 spawn
 * 真进程、不发真信号：平台、`killTree`、`killGroup`、时限、`terminate` 全部注入。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

const { terminateProcess, WarmSessionPool } = await import('../src/runtime/acp/process-pool.js');

interface FakeChild extends EventEmitter {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdin: { end: () => void };
  kill: (signal?: NodeJS.Signals | number) => boolean;
  /** 假进程「真的退出」：先写退出码，再 emit `exit`（和真 ChildProcess 的顺序一致）。 */
  exit: (code?: number | null, signal?: NodeJS.Signals | null) => void;
}

function fakeChild(pid: number | undefined = 4242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = { end: () => undefined };
  child.kill = () => true;
  child.exit = (code = 0, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
  };
  return child;
}

/** 没有 pid 的假 child（spawn 失败那条路径）。`delete` 而不是传 `undefined`：形参默认值会把 undefined 换成 4242。 */
function fakeChildWithoutPid(): FakeChild {
  const child = fakeChild();
  delete child.pid;
  return child;
}

/** 收集 `killGroup` 收到的信号，顺便确认没有用真信号（测试里绝不碰 `process.kill`）。 */
function signalSpy(): { signals: NodeJS.Signals[]; killGroup: (_child: unknown, signal: NodeJS.Signals) => void } {
  const signals: NodeJS.Signals[] = [];
  return {
    signals,
    killGroup: (_child: unknown, signal: NodeJS.Signals) => {
      signals.push(signal);
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 顶住事件循环。
 *
 * `waitForExit` 的计时器是 `unref()` 的（服务里不该因为等一个进程退出而拖着进程不关），纯计时器的
 * 用例在测试进程里会被判定为「事件循环空了但 promise 还挂着」，反而等不到结果。
 */
function keepAlive(ms: number): () => void {
  const timer = setTimeout(() => undefined, ms);
  return () => clearTimeout(timer);
}

test('terminateProcess：已经退出 → true，且一个信号都不发', async () => {
  const child = fakeChild(4101);
  child.exitCode = 0;
  let treeCalls = 0;
  const { signals, killGroup } = signalSpy();

  const ok = await terminateProcess(child as never, {
    platform: 'win32',
    killTree: async () => {
      treeCalls += 1;
      return true;
    },
    killGroup,
  });

  assert.equal(ok, true);
  assert.equal(treeCalls, 0, '已经退出的进程不该再 taskkill');
  assert.deepEqual(signals, [], '已经退出的进程不该再发信号');
});

test('terminateProcess（win32）：等 taskkill 跑完才返回，不提前 resolve', async () => {
  const child = fakeChild(4102);
  let treeCalls = 0;
  let treeResolvedAt = 0;
  let settledAt = 0;
  const { signals, killGroup } = signalSpy();

  const promise = terminateProcess(child as never, {
    platform: 'win32',
    killTree: async () => {
      treeCalls += 1;
      await sleep(30);
      treeResolvedAt = Date.now();
      return true;
    },
    killGroup,
    termWaitMs: 500,
    killWaitMs: 500,
  });
  // 进程在 taskkill 还在跑的时候就退出了：结果必须是 true，但不能在 taskkill 返回之前就 resolve。
  setTimeout(() => child.exit(0), 10);

  const ok = await promise.then((value) => {
    settledAt = Date.now();
    return value;
  });

  assert.equal(ok, true);
  assert.equal(treeCalls, 1);
  assert.ok(treeResolvedAt > 0, 'killTree 必须真的被调用');
  assert.ok(
    settledAt >= treeResolvedAt,
    `terminateProcess 在 taskkill 之前就返回了（settled=${settledAt}, taskkill=${treeResolvedAt}）`,
  );
  assert.deepEqual(signals, [], 'taskkill 成功时不该再补 SIGTERM');
});

test('terminateProcess：进程永不退出 → 期限内返回 false，SIGKILL 只补一次', async () => {
  const child = fakeChild(4103);
  const { signals, killGroup } = signalSpy();
  const release = keepAlive(2000);
  const startedAt = Date.now();

  const ok = await terminateProcess(child as never, {
    platform: 'win32',
    killTree: async () => true,
    killGroup,
    termWaitMs: 20,
    killWaitMs: 20,
  });
  const elapsed = Date.now() - startedAt;
  release();

  assert.equal(ok, false, '没看到 exit 就不能说结束成功');
  assert.deepEqual(signals, ['SIGKILL'], 'graceful 成功时只补一次 SIGKILL');
  assert.ok(elapsed >= 35, `总预算约 20+20ms，实际 ${elapsed}ms`);
  assert.ok(elapsed < 1000, `期限到了就该返回，实际 ${elapsed}ms`);
});

test('terminateProcess（非 win32）：先 SIGTERM，进程一退出就立刻返回 true', async () => {
  const child = fakeChild(4104);
  const { signals, killGroup } = signalSpy();
  let treeCalls = 0;
  const startedAt = Date.now();

  const promise = terminateProcess(child as never, {
    platform: 'linux',
    killTree: async () => {
      treeCalls += 1;
      return true;
    },
    killGroup,
    termWaitMs: 5000,
    killWaitMs: 5000,
  });
  setTimeout(() => child.exit(null, 'SIGTERM'), 5);
  const ok = await promise;
  const elapsed = Date.now() - startedAt;

  assert.equal(ok, true);
  assert.deepEqual(signals, ['SIGTERM'], '等到 exit 之后不该再补 SIGKILL');
  assert.equal(treeCalls, 0, '非 win32 不走 taskkill');
  assert.ok(elapsed < 1000, `退出事件到了就该返回，实际 ${elapsed}ms`);
});

test('terminateProcess（win32）：taskkill 返回 false 或抛错 → 回落 SIGTERM', async () => {
  for (const mode of ['false', 'throw'] as const) {
    const child = fakeChild(4105);
    const { signals, killGroup } = signalSpy();
    const promise = terminateProcess(child as never, {
      platform: 'win32',
      killTree: async () => {
        if (mode === 'throw') throw new Error('taskkill 不可用');
        return false;
      },
      killGroup,
      termWaitMs: 200,
      killWaitMs: 200,
    });
    setTimeout(() => child.exit(0), 10);
    const ok = await promise;
    assert.equal(ok, true, mode);
    assert.deepEqual(signals, ['SIGTERM'], `${mode}: taskkill 没成必须用 SIGTERM 兜底`);
  }
});

interface FakeEntry {
  key: string;
  agentId: string;
  sessionId: string;
  cwd: string;
  child: FakeChild;
  connection: {
    close: () => void;
    signal: AbortSignal;
    agent: { request: (method: string, params: unknown) => Promise<unknown> };
  };
  supportsCloseSession: boolean;
  lastUsedAt: number;
  tail: Promise<void>;
  permissionMode: 'follow_policy';
}

/** 一个 entry 收到的 graceful 动作，按发生顺序记：`session/close` 的入参，或 `connection.close()`。 */
type GracefulCalls = { closes: ({ method: string; params: unknown } | 'connection')[] };

function fakeEntry(
  key: string,
  pid: number | undefined,
  cwd: string,
  options: { supportsCloseSession?: boolean } = {},
): FakeEntry & GracefulCalls {
  const closes: ({ method: string; params: unknown } | 'connection')[] = [];
  return {
    key,
    agentId: 'mcode',
    sessionId: `session-${key}`,
    cwd,
    child: pid === undefined ? fakeChildWithoutPid() : fakeChild(pid),
    connection: {
      close: () => {
        closes.push('connection');
      },
      signal: new AbortController().signal,
      agent: {
        request: async (method: string, params: unknown) => {
          closes.push({ method, params });
          return {};
        },
      },
    },
    supportsCloseSession: options.supportsCloseSession ?? false,
    lastUsedAt: 0,
    tail: Promise.resolve(),
    permissionMode: 'follow_policy',
    closes,
  };
}

test('pending 保留：终止没确认退出的会话仍然出现在 sessionsUnderDir 里（否则 409 列不出它）', async () => {
  const dir = '/w/bots/pending';
  const pool = new WarmSessionPool(60_000, 8, () => 0, { terminate: async () => false });
  const entry = fakeEntry('k1', 4201, `${dir}/home`);
  await pool.register('k1', entry as never);

  await pool.evictWarmSession('k1');

  assert.equal(pool.get('k1'), undefined, '淘汰后不能再被新 turn 复用');
  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((session) => session.pid),
    [4201],
    '没确认退出的进程必须还能被列出来，否则删除流程会报一个「没有占用者」的 EPERM',
  );

  entry.child.exit(0);

  assert.deepEqual(pool.sessionsUnderDir(dir), [], 'exit 一到就自己摘掉');
});

test('pending 重试：closeSessionsUnderDir 会再调一次 terminate，确认退出后不再列入', async () => {
  const dir = '/w/bots/retry';
  let calls = 0;
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async () => {
      calls += 1;
      return calls > 1;
    },
  });
  const entry = fakeEntry('k2', 4202, `${dir}/home`);
  await pool.register('k2', entry as never);
  await pool.evictWarmSession('k2');
  assert.equal(calls, 1);
  assert.equal(pool.sessionsUnderDir(dir).length, 1);

  const closed = await pool.closeSessionsUnderDir(dir);

  assert.equal(closed, 1, '返回值仍然是处理的会话数');
  assert.equal(calls, 2, 'pending 的会话必须再试一次 terminate');
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '确认退出后不再列入');
  // 已经从 pending 摘掉：再点一次不会再 terminate。
  assert.equal(await pool.closeSessionsUnderDir(dir), 0);
  assert.equal(calls, 2);
});

test('正常路径：进程立刻退出 → 确认成功，不进 pending', async () => {
  const dir = '/w/bots/normal';
  let calls = 0;
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async (child) => {
      calls += 1;
      (child as unknown as FakeChild).exit(0);
      return true;
    },
  });
  const entry = fakeEntry('k3', 4203, `${dir}/home`);
  await pool.register('k3', entry as never);

  await pool.evictWarmSession('k3');

  assert.deepEqual(pool.sessionsUnderDir(dir), []);
  assert.equal(await pool.closeSessionsUnderDir(dir), 0, '已确认退出的会话不该留在 pending 里');
  assert.equal(calls, 1);
});

test('pending 不计入热会话上限：限流与 closeAll 都不会卡住', async () => {
  const dir = '/w/bots/limit';
  const pool = new WarmSessionPool(60_000, 1, () => 0, { terminate: async () => false });
  const stuck = fakeEntry('stuck', 4301, `${dir}/home`);
  await pool.register('stuck', stuck as never);
  await pool.evictWarmSession('stuck'); // → pending，sessions 空

  await pool.register('keep', fakeEntry('keep', 4302, `${dir}/keep`) as never);
  await pool.register('other', fakeEntry('other', 4303, `${dir}/other`) as never);

  await pool.enforceWarmSessionLimit('keep');

  assert.equal(pool.get('keep')?.key, 'keep', 'keepKey 不该被挤掉');
  assert.equal(pool.get('other'), undefined, '上限 1 时要挤掉最久未用的那一路');
  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((session) => session.pid).sort((a, b) => a - b),
    [4301, 4302, 4303],
    'pending 的进程依旧可列（4301 是 pending，4303 是被挤掉但没确认退出的那个），活着的 keep 也在',
  );

  const startedAt = Date.now();
  await pool.closeAll();
  assert.ok(Date.now() - startedAt < 2000, 'closeAll 不能因为 pending 卡死');
  assert.equal(pool.get('keep'), undefined, 'closeAll 之后不再有可复用的热会话');
  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((session) => session.pid).sort((a, b) => a - b),
    [4301, 4302, 4303],
    '一条也没确认退出：三个进程都要留在列表里，否则删除流程看不见它们',
  );
});

/**
 * P1：同一 warmKey 下「旧 pending + 新进程」互相遮蔽。
 *
 * 一条会话再发一条消息，新进程会落到同一个 key。按 key 记一份 pending 时：新进程 evict 会被旧 pending 的
 * `has(key)` 挡掉 graceful、终止没确认时又因为「这个 key 已经有待退出进程」被直接丢掉 —— 新进程从两张表里
 * 同时消失，删除流程又回到「列不出占用者」。判据：两张表都按**进程身份**（pid）记账，一个都不能丢。
 */
test('同一 key 新旧共存：两个 pid 都列出、新的 graceful 不受旧的 pending 影响、cap 各占一格', async () => {
  const dir = '/w/bots/samekey';
  const terminates: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async (child) => {
      terminates.push((child as unknown as FakeChild).pid ?? -1);
      return false; // 谁也不确认退出，两个都得留在 pending 里
    },
  });

  const stale = fakeEntry('k', 4501, `${dir}/home`);
  await pool.register('k', stale as never);
  await pool.evictWarmSession('k'); // 旧进程 → pending
  assert.deepEqual(terminates, [4501]);

  const fresh = fakeEntry('k', 4502, `${dir}/home`, { supportsCloseSession: true });
  await pool.register('k', fresh as never); // 新进程落到同一个 key

  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((session) => session.pid).sort((a, b) => a - b),
    [4501, 4502],
    '旧 pending 还活着，新进程也在：两个都要列出来，按 pid 去重而不是按 key',
  );

  // 返回值按 **pid** 计数：同一 key 下的新旧两个活进程是两个占用者，按 key 数只会报 1。
  assert.equal(await pool.closeSessionsUnderDir(dir), 2, '两个活进程都要算，不能按 key 去重');

  assert.deepEqual(
    fresh.closes,
    [{ method: 'session/close', params: { sessionId: 'session-k' } }, 'connection'],
    '新进程的 graceful 必须真的发生（旧 pending 不该把 `session/close` 挡掉）',
  );
  // entry 自己那一段与该 key 的其它 pending 现在是并行跑的：只钉次数，不钉先后。
  assert.equal(terminates.filter((pid) => pid === 4502).length, 1, '新进程终止一次');
  assert.equal(terminates.filter((pid) => pid === 4501).length, 2, '旧 pending：淘汰时一次 + 这一轮重试一次');
  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((session) => session.pid).sort((a, b) => a - b),
    [4501, 4502],
    '两个都没确认退出：一个都不能从列表里消失',
  );
  assert.equal(((pool as any).pendingExits as Map<string, Map<number, unknown>>).get('k')?.size, 2, '同 key 两个槽位');

  stale.child.exit(0);
  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((session) => session.pid),
    [4502],
    '旧进程退出只能摘掉自己（按身份摘），新进程还在 pending 里',
  );
  fresh.child.exit(0);
  assert.deepEqual(pool.sessionsUnderDir(dir), [], 'exit 一到就各自摘掉');
  assert.equal(((pool as any).pendingExits as Map<string, unknown>).size, 0, '摘干净后 pending 归零');
});

test('register 同一 key：整轮淘汰旧的再登记，两个活进程都不会丢', async () => {
  const dir = '/w/bots/register-guard';
  const terminates: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async (child) => {
      terminates.push((child as unknown as FakeChild).pid ?? -1);
      return false; // 旧进程没确认退出 → 留在 pending
    },
  });

  await pool.register('r', fakeEntry('r', 5001, `${dir}/home`) as never);
  const fresh = fakeEntry('r', 5002, `${dir}/home`);
  await pool.register('r', fresh as never); // 同一 key 再登记一条活的

  assert.deepEqual(terminates, [5001], '登记前必须先把旧的整轮淘汰完（含终止），再 sessions.set');
  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((session) => session.pid).sort((a, b) => a - b),
    [5001, 5002],
    '旧的进 pending、新的进 sessions：两个都要列得出来（直接覆盖会丢掉旧的）',
  );
  assert.equal((pool.get('r') as unknown as FakeEntry).child.pid, 5002, '可复用的必须是新登记的这条');
});

test('重复淘汰只重试终止、不重复 graceful：第二次 evictWarmSession 不再发 session/close', async () => {
  const dir = '/w/bots/graceful-once';
  let terminates = 0;
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async () => {
      terminates += 1;
      return false;
    },
  });
  const entry = fakeEntry('g', 4701, `${dir}/home`, { supportsCloseSession: true });
  await pool.register('g', entry as never);

  await pool.evictWarmSession('g');
  await pool.evictWarmSession('g');

  assert.deepEqual(
    entry.closes,
    [{ method: 'session/close', params: { sessionId: 'session-g' } }, 'connection'],
    'session/close 与 connection.close() 各只做一次',
  );
  assert.equal(terminates, 2, '重复淘汰只重试终止，不重复 graceful');
});

test('pid === undefined：terminateProcess 返回 false，且绝不进 pending', async () => {
  const child = fakeChildWithoutPid();
  const ok = await terminateProcess(child as never, { platform: 'linux' });
  assert.equal(ok, false, '没有 pid 就是「没确认退出」');
  child.exit(0);
  assert.equal(child.listenerCount('exit'), 0);

  const dir = '/w/bots/nopid';
  const pool = new WarmSessionPool(60_000, 8, () => 0); // 真 terminateProcess：无 pid 的路径不碰信号
  await pool.register('nopid', fakeEntry('nopid', undefined, `${dir}/home`) as never);
  await pool.evictWarmSession('nopid');

  assert.deepEqual(pool.sessionsUnderDir(dir), [], '本来就没进程可列');
  assert.equal(((pool as any).pendingExits as Map<string, unknown>).size, 0, '没有 pid 的条目不该入册');
});

test('terminateProcess：true / false / 早退三条路径都不留 exit 监听', async () => {
  // true：termWait 之内退出
  {
    const child = fakeChild(4601);
    const { killGroup } = signalSpy();
    const promise = terminateProcess(child as never, { platform: 'linux', killGroup, termWaitMs: 500, killWaitMs: 500 });
    setTimeout(() => child.exit(null, 'SIGTERM'), 5);
    assert.equal(await promise, true);
    assert.equal(child.listenerCount('exit'), 0, '看到 exit 之后必须摘掉自己的监听');
  }
  // false：一直不退出
  {
    const child = fakeChild(4602);
    const { killGroup } = signalSpy();
    const release = keepAlive(2000);
    const ok = await terminateProcess(child as never, {
      platform: 'win32',
      killTree: async () => true,
      killGroup,
      termWaitMs: 20,
      killWaitMs: 20,
    });
    release();
    assert.equal(ok, false);
    assert.equal(child.listenerCount('exit'), 0, '超时返回也不能留下 exit 监听');
  }
  // 早退：已经退出
  {
    const child = fakeChild(4603);
    child.exitCode = 0;
    assert.equal(await terminateProcess(child as never, { platform: 'linux' }), true);
    assert.equal(child.listenerCount('exit'), 0);
  }
});

test('phase-2 才退出：termWait 超时、SIGKILL 之后 exit → true（看结果，不看耗时）', async () => {
  const child = fakeChild(4801);
  const signals: NodeJS.Signals[] = [];
  const release = keepAlive(2000);
  const ok = await terminateProcess(child as never, {
    platform: 'linux',
    killGroup: (_child, signal) => {
      signals.push(signal);
      // 第二阶段（SIGKILL）才真的走：事件在 killWait 之内到达
      if (signal === 'SIGKILL') setTimeout(() => child.exit(null, 'SIGKILL'), 10);
    },
    termWaitMs: 20,
    killWaitMs: 500,
  });
  release();
  assert.equal(ok, true, '第二阶段看到 exit 才是确认退出');
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'], 'graceful 超时后才补 SIGKILL');
});

test('pending 在 exit 之后摘干净：pendingExits 归零，之后不再重试', async () => {
  const dir = '/w/bots/pending-done';
  let terminates = 0;
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async () => {
      terminates += 1;
      return false;
    },
  });
  const entry = fakeEntry('p', 4901, `${dir}/home`);
  await pool.register('p', entry as never);
  await pool.evictWarmSession('p');
  assert.equal(((pool as any).pendingExits as Map<string, unknown>).size, 1);

  entry.child.exit(0);

  assert.equal(((pool as any).pendingExits as Map<string, unknown>).size, 0, '退出事件一到就从 bucket 里摘掉');
  assert.deepEqual(pool.sessionsUnderDir(dir), []);
  assert.equal(await pool.closeSessionsUnderDir(dir), 0, '已经不在的进程不该再算一次');
  assert.equal(terminates, 1, '摘掉之后不该再 terminate');
});

test('closeSessionsForAgent：pending 里的旧进程也要收（agent 都删了，不能只剩 sessions）', async () => {
  const dir = '/w/bots/agent-pending';
  const terminates: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async (child) => {
      terminates.push((child as unknown as FakeChild).pid ?? -1);
      return false;
    },
  });
  const stale = fakeEntry('mcode::old', 4951, `${dir}/home`);
  await pool.register('mcode::old', stale as never);
  await pool.evictWarmSession('mcode::old');
  assert.deepEqual(terminates, [4951]);

  await pool.closeSessionsForAgent('mcode');

  assert.deepEqual(terminates, [4951, 4951], 'pending 也要重试一次终止');
});

test('prunePending：exit 事件漏了也按进程状态摘掉，摘掉之后不再 terminate', async () => {
  const dir = '/w/bots/prune';
  let terminates = 0;
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async () => {
      terminates += 1;
      return false;
    },
  });
  const entry = fakeEntry('pr', 5101, `${dir}/home`);
  await pool.register('pr', entry as never);
  await pool.evictWarmSession('pr');
  assert.equal(pool.sessionsUnderDir(dir).length, 1, '没确认退出的进程还在册');

  // 模拟 exit 事件漏了：进程状态变了，但池子没收到通知。
  entry.child.exitCode = 0;

  assert.deepEqual(pool.sessionsUnderDir(dir), [], '不 live 的 pending 不该再列出来');
  assert.equal(
    ((pool as any).pendingExits as Map<string, unknown>).size,
    0,
    'prune 必须把它从 pending 里摘掉（进程已经没了，留着只会一直重试）',
  );
  assert.equal(await pool.closeSessionsUnderDir(dir), 0);
  assert.equal(terminates, 1, 'prune 之后不该再 terminate 它');
});

test('pending 积压超阈值：只 warn 一次、条目不丢；回落到 0 之后还能再提醒', async () => {
  const dir = '/w/bots/overflow';
  const warns: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    warns.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const pool = new WarmSessionPool(60_000, 8, () => 0, { terminate: async () => false });
    // 阈值是 64：每轮 65 条 fake pending（terminate 一律不确认退出）。
    const fill = async (base: number): Promise<FakeEntry[]> => {
      const added: FakeEntry[] = [];
      for (let i = 0; i < 65; i += 1) {
        const entry = fakeEntry(`o${base + i}`, base + i, `${dir}/h${base + i}`);
        added.push(entry);
        await pool.register(`o${base + i}`, entry as never);
        await pool.evictWarmSession(`o${base + i}`);
      }
      return added;
    };
    const overflowWarns = (): number => warns.filter((line) => line.includes('待确认退出的进程累计')).length;

    const first = await fill(6000);
    assert.equal(pool.sessionsUnderDir(dir).length, 65, '超过阈值也一条都不丢');
    assert.equal(overflowWarns(), 1, '积压提醒只打一次');
    pool.sessionsUnderDir(dir);
    assert.equal(overflowWarns(), 1, '持续积压不重复刷日志');

    for (const entry of first) entry.child.exit(0);
    assert.deepEqual(pool.sessionsUnderDir(dir), [], '全部退出之后 pending 归零');

    const second = await fill(7000);
    assert.equal(pool.sessionsUnderDir(dir).length, 65, '第二波同样一条不丢');
    assert.equal(overflowWarns(), 2, '归零重置之后新一波积压还能再提醒（不是永久静音）');
    for (const entry of second) entry.child.exit(0);
  } finally {
    process.stderr.write = originalWrite;
  }
});
