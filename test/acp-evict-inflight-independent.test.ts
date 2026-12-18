/**
 * #896 独立验收测试：ACP 淘汰在途可见与复用关闭。
 *
 * 现场：`WarmSessionPool.evictWarmSession` 先把条目从 `sessions` 摘掉再 graceful + terminate；#896 修复要求
 * 整个关闭窗口内条目仍在 `sessionsUnderDir()` 里（否则删除 Bot 的 409 占用列表看不到还锁着目录的进程），
 * `closeSessionsUnderDir()` 计入它并等待**同一份**在途关闭（不重复 `session/close`、不并发重复 terminate），
 * 只有未确认退出才转入 pending；批量关闭（`closeAll` / `closeSessionsForAgent`）与既有语义不回归。
 *
 * 这份用例独立于 `test/win-delete-acp-close.test.ts`：自己的假 child、假 entry、可暂停 terminate 与取样器，
 * 不 spawn 真进程、不发真信号（不碰 `process.kill`）。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

const { WarmSessionPool } = await import('../src/runtime/acp/process-pool.js');

interface FakeProc extends EventEmitter {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdin: { end: () => void };
  kill: (signal?: NodeJS.Signals | number) => boolean;
  exitNow: (code?: number | null, signal?: NodeJS.Signals | null) => void;
}

function fakeProc(pid: number | undefined): FakeProc {
  const proc = new EventEmitter() as FakeProc;
  proc.pid = pid;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stdin = { end: () => undefined };
  proc.kill = () => true;
  proc.exitNow = (code = 0, signal = null) => {
    proc.exitCode = code;
    proc.signalCode = signal;
    proc.emit('exit', code, signal);
  };
  return proc;
}

interface Gate<T> {
  promise: Promise<T>;
  open: (value: T) => void;
}

function gate<T>(): Gate<T> {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** 让出若干轮 microtask，把挂起的 await 链推到底。 */
async function flush(turns = 32): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

/** 按 setImmediate 推进事件循环直到条件成立；超时抛错，避免挂死被误当通过。 */
async function until(condition: () => boolean, what: string, maxTurns = 200): Promise<void> {
  for (let i = 0; i < maxTurns; i += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`等待超时：${what}`);
}

interface EntryOptions {
  key: string;
  pid: number | undefined;
  cwd: string;
  agentId?: string;
  sessionId?: string;
  supportsCloseSession?: boolean;
  /** 替换 `session/close` 的响应（用来卡住或拒绝 graceful）。 */
  onSessionClose?: (params: unknown) => Promise<unknown>;
  closeThrows?: boolean;
}

interface EntryFixture {
  entry: any;
  /** graceful 动作日志（按调用顺序）：`req:session/close` / `conn.close`。 */
  graceful: string[];
}

function makeEntry(options: EntryOptions): EntryFixture {
  const graceful: string[] = [];
  const agentId = options.agentId ?? options.key.split('::')[0] ?? 'agent';
  const sessionId = options.sessionId ?? `session-${options.key}`;
  const entry = {
    key: options.key,
    agentId,
    sessionId,
    cwd: options.cwd,
    child: fakeProc(options.pid),
    supportsCloseSession: options.supportsCloseSession ?? false,
    lastUsedAt: 0,
    tail: Promise.resolve(),
    permissionMode: 'follow_policy',
    connection: {
      close: () => {
        graceful.push('conn.close');
        if (options.closeThrows) throw new Error('connection 已断开');
      },
      signal: new AbortController().signal,
      agent: {
        request: (method: string, params: unknown) => {
          graceful.push(`req:${method}`);
          if (options.onSessionClose) return options.onSessionClose(params);
          return Promise.resolve({});
        },
      },
    },
  };
  return { entry, graceful };
}

/** 只读内部映射：仅用于「在途表不永久泄漏」这类没有外部可观测面的断言（已显式标注）。 */
function internals(pool: object): {
  inFlight: Map<unknown, unknown>;
  pending: Map<string, Map<number, unknown>>;
} {
  const raw = pool as {
    inFlightCloses: Map<unknown, unknown>;
    pendingExits: Map<string, Map<number, unknown>>;
  };
  return { inFlight: raw.inFlightCloses, pending: raw.pendingExits };
}

test('ind-1 在途可见：session/close 挂起时仍列出 pid（只一次、字段齐全），确认退出后消失', async () => {
  const dir = '/w/bots/ind-01-graceful';
  const closeGate = gate<unknown>();
  const closeStarted = gate<void>();
  let terminateCalls = 0;
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async (child: any) => {
      terminateCalls += 1;
      child.exitNow(0);
      return true;
    },
  });
  const fixture = makeEntry({
    key: 'agent-g::sess-1',
    pid: 7001,
    cwd: `${dir}/home`,
    agentId: 'agent-g',
    sessionId: 'sess-1',
    supportsCloseSession: true,
    onSessionClose: () => {
      closeStarted.open(undefined);
      return closeGate.promise;
    },
  });
  await pool.register('agent-g::sess-1', fixture.entry as never);

  const evicting = pool.evictWarmSession('agent-g::sess-1');
  await closeStarted.promise;
  await flush();

  assert.equal(pool.get('agent-g::sess-1'), undefined, '淘汰开始后 sessions 不再持有该 key');
  assert.deepEqual(
    pool.sessionsUnderDir(dir),
    [{ pid: 7001, cwd: `${dir}/home`, agentId: 'agent-g', sessionId: 'sess-1' }],
    'graceful 在途期间仍按 pid 列出，且只一条',
  );
  assert.deepEqual(pool.sessionsUnderDir('/w/bots/ind-00-other'), [], '别的目录不列出');
  assert.equal(terminateCalls, 0, 'graceful 未结束不得提前 terminate');

  closeGate.open({});
  await evicting;

  assert.deepEqual(pool.sessionsUnderDir(dir), [], '确认退出后不再列出');
  assert.equal(terminateCalls, 1);
  assert.deepEqual(fixture.graceful, ['req:session/close', 'conn.close'], 'graceful 恰好一次');
  assert.equal(internals(pool).inFlight.size, 0, '在途表摘干净');
  assert.equal(await pool.closeSessionsUnderDir(dir), 0, '收尾后目录关闭无事可做');
});

test('ind-2 在途等待：terminate 挂起时两次 closeSessionsUnderDir 计入 1、等同一关闭，不重复 graceful/terminate', async () => {
  const dir = '/w/bots/ind-02-terminate';
  const termGate = gate<boolean>();
  const termStarted = gate<void>();
  const terminatePids: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: (child: any) => {
      terminatePids.push(child.pid);
      termStarted.open(undefined);
      return termGate.promise;
    },
  });
  const fixture = makeEntry({
    key: 'agent-t::sess-2',
    pid: 7002,
    cwd: `${dir}/home`,
    agentId: 'agent-t',
    sessionId: 'sess-2',
    supportsCloseSession: true,
  });
  await pool.register('agent-t::sess-2', fixture.entry as never);

  const evicting = pool.evictWarmSession('agent-t::sess-2');
  await termStarted.promise;
  assert.deepEqual(pool.sessionsUnderDir(dir).map((s) => s.pid), [7002], 'terminate 挂起期间仍列出');
  assert.deepEqual(fixture.graceful, ['req:session/close', 'conn.close']);

  let dirSettled = 0;
  const closeA = pool.closeSessionsUnderDir(dir).then((count) => {
    dirSettled += 1;
    return count;
  });
  const closeB = pool.closeSessionsUnderDir(dir).then((count) => {
    dirSettled += 1;
    return count;
  });
  await flush(40);

  assert.equal(dirSettled, 0, '目录关闭必须等在途 terminate，不得提前返回 0');
  assert.deepEqual(terminatePids, [7002], '在途期间不得并发第二次 terminate');
  assert.deepEqual(fixture.graceful, ['req:session/close', 'conn.close'], '在途期间不得重复 graceful');

  fixture.entry.child.exitNow(0);
  assert.deepEqual(pool.sessionsUnderDir(dir), [], 'exit 事件一到立刻不再列出（terminate 尚未返回也一样）');

  termGate.open(true);
  await evicting;
  assert.deepEqual(await Promise.all([closeA, closeB]), [1, 1], '两次目录关闭都计入 1 个进程，不是 0');
  assert.deepEqual(terminatePids, [7002], '复用在途关闭，没有第二次 terminate');
  assert.equal(internals(pool).inFlight.size, 0);
  assert.equal(await pool.closeSessionsUnderDir(dir), 0);
});

test('ind-3 未确认退出转 pending：交接无可见空窗，下一次目录关闭重试 terminate 且不重复 graceful', async () => {
  const dir = '/w/bots/ind-03-pending';
  const termGate = gate<boolean>();
  const termStarted = gate<void>();
  const terminatePids: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: (child: any) => {
      terminatePids.push(child.pid);
      if (terminatePids.length === 1) {
        termStarted.open(undefined);
        return termGate.promise;
      }
      child.exitNow(0);
      return Promise.resolve(true);
    },
  });
  const fixture = makeEntry({
    key: 'agent-p::sess-3',
    pid: 7003,
    cwd: `${dir}/home`,
    agentId: 'agent-p',
    sessionId: 'sess-3',
    supportsCloseSession: true,
  });
  await pool.register('agent-p::sess-3', fixture.entry as never);

  // 从淘汰开始前按事件循环轮次持续采样：整个在途 → pending 交接期间不允许出现一次空列表。
  const snapshots: number[][] = [];
  let sampling = true;
  const sampler = (async () => {
    // 有界：断言提前失败时最多再跑 500 个 setImmediate 就自己停，不会把事件循环挂死。
    for (let i = 0; i < 500 && sampling; i += 1) {
      snapshots.push(pool.sessionsUnderDir(dir).map((s) => s.pid));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  })();
  const nextTurn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

  await nextTurn(); // sessions 阶段
  const evicting = pool.evictWarmSession('agent-p::sess-3');
  await termStarted.promise;
  await nextTurn(); // 在途阶段
  assert.deepEqual(pool.sessionsUnderDir(dir).map((s) => s.pid), [7003], 'terminate 在途仍列出');

  termGate.open(false);
  await nextTurn(); // terminate 返回 false 之后、await evicting 之前
  assert.deepEqual(pool.sessionsUnderDir(dir).map((s) => s.pid), [7003], '未确认退出转入 pending 仍列出');
  await evicting;
  await nextTurn();
  sampling = false;
  await sampler;

  assert.ok(snapshots.length >= 4, `采样次数太少：${snapshots.length}`);
  assert.ok(
    snapshots.every((snap) => snap.length === 1 && snap[0] === 7003),
    `在途 → pending 交接期间出现空档/重复：${JSON.stringify(snapshots)}`,
  );
  assert.equal(internals(pool).inFlight.size, 0, '在途表摘干净（防泄漏）');

  assert.equal(await pool.closeSessionsUnderDir(dir), 1, 'pending 计入 1 个进程');
  assert.deepEqual(terminatePids, [7003, 7003], 'pending 重试一次 terminate');
  assert.deepEqual(fixture.graceful, ['req:session/close', 'conn.close'], '重试只重试终止，不重复 graceful');
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '确认退出后移除');
  assert.equal(await pool.closeSessionsUnderDir(dir), 0, '确认退出后不再计入');
});

test('ind-4 并发 evictWarmSession / 目录关闭：复用在途 Promise，不重复 graceful/terminate，pending 只列一条', async () => {
  const dir = '/w/bots/ind-04-concurrent';
  const termGate = gate<boolean>();
  const termStarted = gate<void>();
  const terminatePids: number[] = [];
  let terminateCalls = 0;
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: (child: any) => {
      terminateCalls += 1;
      terminatePids.push(child.pid);
      if (terminateCalls === 1) {
        termStarted.open(undefined);
        return termGate.promise;
      }
      child.exitNow(0);
      return Promise.resolve(true);
    },
  });
  const fixture = makeEntry({
    key: 'agent-c::sess-4',
    pid: 7004,
    cwd: `${dir}/home`,
    agentId: 'agent-c',
    sessionId: 'sess-4',
    supportsCloseSession: true,
  });
  await pool.register('agent-c::sess-4', fixture.entry as never);

  const first = pool.evictWarmSession('agent-c::sess-4');
  await termStarted.promise;
  const second = pool.evictWarmSession('agent-c::sess-4');
  let dirSettled = false;
  const dirClose = pool.closeSessionsUnderDir(dir).then((count) => {
    dirSettled = true;
    return count;
  });
  await flush(40);

  assert.equal(dirSettled, false, '并发目录关闭仍在等在途关闭');
  assert.deepEqual(terminatePids, [7004], '并发 evict / 目录关闭不得重复 terminate');
  assert.deepEqual(fixture.graceful, ['req:session/close', 'conn.close'], 'graceful 只做一次');
  assert.deepEqual(pool.sessionsUnderDir(dir).map((s) => s.pid), [7004], '并发期间仍只列一条（按 pid 去重）');

  termGate.open(false);
  await Promise.all([first, second]);
  assert.equal(await dirClose, 1, '目录关闭计入 1');
  assert.equal(terminatePids.length, 1, '三次调用共用同一在途关闭，没有第二次 terminate');
  assert.deepEqual(pool.sessionsUnderDir(dir).map((s) => s.pid), [7004], '未确认退出 → pending 里只列一条');

  // pending 只入册一次的行为证据：下一次目录关闭恰好再试一次 terminate，然后确认退出。
  assert.equal(await pool.closeSessionsUnderDir(dir), 1);
  assert.deepEqual(terminatePids, [7004, 7004], 'pending 重试只调一次 terminate');
  assert.equal(terminateCalls, 2);
  assert.deepEqual(fixture.graceful, ['req:session/close', 'conn.close'], '重试不重复 graceful');
  assert.deepEqual(pool.sessionsUnderDir(dir), []);
});

test('ind-5 closeAll：覆盖在途 + pending + sessions 全部条目并等在途同一 Promise', async () => {
  const dir = '/w/bots/ind-05-closeall';
  const stuckGate = gate<boolean>();
  const stuckStarted = gate<void>();
  const terminatePids: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: (child: any) => {
      const pid: number = child.pid;
      terminatePids.push(pid);
      if (pid === 7101) {
        stuckStarted.open(undefined);
        return stuckGate.promise;
      }
      if (pid === 7103 && terminatePids.filter((p) => p === 7103).length === 1) {
        return Promise.resolve(false);
      }
      child.exitNow(0);
      return Promise.resolve(true);
    },
  });

  const pendingFixture = makeEntry({
    key: 'agent-pending::s1',
    pid: 7103,
    cwd: `${dir}/pending`,
    agentId: 'agent-pending',
    sessionId: 's1',
  });
  await pool.register('agent-pending::s1', pendingFixture.entry as never);
  await pool.evictWarmSession('agent-pending::s1');
  assert.deepEqual(terminatePids, [7103], '先制造一条 pending（未确认退出）');

  const liveFixture = makeEntry({
    key: 'agent-live::s2',
    pid: 7102,
    cwd: `${dir}/live`,
    agentId: 'agent-live',
    sessionId: 's2',
  });
  await pool.register('agent-live::s2', liveFixture.entry as never);

  const inflightFixture = makeEntry({
    key: 'agent-inflight::s3',
    pid: 7101,
    cwd: `${dir}/inflight`,
    agentId: 'agent-inflight',
    sessionId: 's3',
    supportsCloseSession: true,
  });
  await pool.register('agent-inflight::s3', inflightFixture.entry as never);
  const inflightEvict = pool.evictWarmSession('agent-inflight::s3');
  await stuckStarted.promise;

  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((s) => s.pid).sort((a, b) => a - b),
    [7101, 7102, 7103],
    'closeAll 之前：在途、live、pending 三个进程都在列',
  );

  let allSettled = false;
  const closingAll = pool.closeAll().then(() => {
    allSettled = true;
  });
  await until(
    () => terminatePids.includes(7102) && terminatePids.filter((p) => p === 7103).length === 2,
    'closeAll 处理 live 与 pending',
  );
  await flush();

  assert.equal(allSettled, false, 'closeAll 必须等在途关闭结束');
  assert.equal(terminatePids.filter((p) => p === 7101).length, 1, '在途条目不重复 terminate');
  assert.deepEqual(inflightFixture.graceful, ['req:session/close', 'conn.close'], '在途 graceful 不重复');

  stuckGate.open(false);
  await Promise.all([closingAll, inflightEvict]);

  assert.equal(allSettled, true);
  assert.equal(terminatePids.filter((p) => p === 7101).length, 1, 'closeAll 复用在途关闭');
  assert.equal(pool.get('agent-live::s2'), undefined);
  assert.equal(pool.get('agent-pending::s1'), undefined);
  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((s) => s.pid),
    [7101],
    '只剩未确认退出的 7101 仍在列（7102/7103 已确认退出）',
  );
  assert.equal(internals(pool).inFlight.size, 0);
});

test('ind-6 closeSessionsForAgent：覆盖本 agent 在途条目并等待，不碰别的 agent', async () => {
  const dir = '/w/bots/ind-06-agent';
  const stuckGate = gate<boolean>();
  const stuckStarted = gate<void>();
  const terminatePids: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: (child: any) => {
      const pid: number = child.pid;
      terminatePids.push(pid);
      if (pid === 7201) {
        stuckStarted.open(undefined);
        return stuckGate.promise;
      }
      child.exitNow(0);
      return Promise.resolve(true);
    },
  });
  const mine = makeEntry({
    key: 'agent-a::s1',
    pid: 7201,
    cwd: `${dir}/a`,
    agentId: 'agent-a',
    sessionId: 's1',
    supportsCloseSession: true,
  });
  const other = makeEntry({
    key: 'agent-b::s1',
    pid: 7202,
    cwd: `${dir}/b`,
    agentId: 'agent-b',
    sessionId: 's1',
  });
  await pool.register('agent-a::s1', mine.entry as never);
  await pool.register('agent-b::s1', other.entry as never);
  const evicting = pool.evictWarmSession('agent-a::s1');
  await stuckStarted.promise;

  let agentDone = false;
  const closingAgent = pool.closeSessionsForAgent('agent-a').then(() => {
    agentDone = true;
  });
  await flush(40);

  assert.equal(agentDone, false, 'closeSessionsForAgent 要等本 agent 的在途关闭');
  assert.deepEqual(terminatePids, [7201], '在途不重复 terminate，也不碰别的 agent');
  assert.deepEqual(mine.graceful, ['req:session/close', 'conn.close']);

  stuckGate.open(false);
  await Promise.all([closingAgent, evicting]);

  assert.equal(agentDone, true);
  assert.deepEqual(terminatePids, [7201], '整个流程只 terminate 一次');
  assert.equal(pool.get('agent-b::s1'), other.entry, '别的 agent 的会话不受影响');
  assert.deepEqual(pool.sessionsUnderDir(`${dir}/b`).map((s) => s.pid), [7202], '别的 agent 进程仍在列');
  assert.deepEqual(
    pool.sessionsUnderDir(`${dir}/a`).map((s) => s.pid),
    [7201],
    '本 agent 未确认退出的在途条目进 pending 仍列出',
  );
});

test('ind-7 同 key 旧在途 + 新 sessions：两个 pid 都列出，目录关闭按 pid 计 2、旧进程不重复 terminate', async () => {
  const dir = '/w/bots/ind-07-samekey';
  const oldGate = gate<boolean>();
  const oldStarted = gate<void>();
  const terminatePids: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: (child: any) => {
      const pid: number = child.pid;
      terminatePids.push(pid);
      if (pid === 7301) {
        oldStarted.open(undefined);
        return oldGate.promise;
      }
      child.exitNow(0);
      return Promise.resolve(true);
    },
  });
  const key = 'agent-k::same';
  const oldFixture = makeEntry({
    key,
    pid: 7301,
    cwd: `${dir}/home`,
    agentId: 'agent-k',
    sessionId: 'old',
    supportsCloseSession: true,
  });
  await pool.register(key, oldFixture.entry as never);
  const oldEvict = pool.evictWarmSession(key);
  await oldStarted.promise;

  // 旧进程在途（不在 sessions）：同 key 新进程直接入册。
  const freshFixture = makeEntry({
    key,
    pid: 7302,
    cwd: `${dir}/home`,
    agentId: 'agent-k',
    sessionId: 'fresh',
    supportsCloseSession: true,
  });
  await pool.register(key, freshFixture.entry as never);
  assert.equal(pool.get(key), freshFixture.entry, '新进程已可复用');

  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((s) => s.pid).sort((a, b) => a - b),
    [7301, 7302],
    '新旧两个进程都列出，不互相遮蔽',
  );

  let dirClosed: number | undefined;
  const closingDir = pool.closeSessionsUnderDir(dir).then((count) => {
    dirClosed = count;
    return count;
  });
  await until(() => terminatePids.includes(7302), '新进程被关闭');
  await flush(40);

  assert.equal(dirClosed, undefined, '还要等旧进程的在途关闭');
  assert.deepEqual(terminatePids, [7301, 7302], '旧在途不重复 terminate，新进程只关一次');
  assert.deepEqual(freshFixture.graceful, ['req:session/close', 'conn.close']);

  oldGate.open(false);
  assert.equal(await closingDir, 2, '同 key 两个存活进程按 pid 计 2');
  await oldEvict;
  assert.deepEqual(pool.sessionsUnderDir(dir).map((s) => s.pid), [7301], '旧进程未确认退出仍在 pending，新进程已确认退出');
  assert.equal(terminatePids.filter((p) => p === 7301).length, 1, '旧进程全程只 terminate 一次');
});

test('ind-8 同 key 旧 pending + 新 sessions：两个 pid 都列出，目录关闭按 pid 各计一次', async () => {
  const dir = '/w/bots/ind-08-oldpending';
  let terminateCalls = 0;
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: (child: any) => {
      terminateCalls += 1;
      if (child.pid === 7301 && terminateCalls === 1) return Promise.resolve(false);
      child.exitNow(0);
      return Promise.resolve(true);
    },
  });
  const key = 'agent-o::same';
  const oldFixture = makeEntry({ key, pid: 7301, cwd: `${dir}/home`, agentId: 'agent-o', sessionId: 'old' });
  await pool.register(key, oldFixture.entry as never);
  await pool.evictWarmSession(key);
  assert.deepEqual(pool.sessionsUnderDir(dir).map((s) => s.pid), [7301], '旧进程未确认退出 → pending 列出');

  const freshFixture = makeEntry({ key, pid: 7302, cwd: `${dir}/home`, agentId: 'agent-o', sessionId: 'fresh' });
  await pool.register(key, freshFixture.entry as never);

  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((s) => s.pid).sort((a, b) => a - b),
    [7301, 7302],
    '旧 pending 与新进程都列出，按 pid 各一条',
  );
  assert.equal(pool.get(key), freshFixture.entry);

  assert.equal(await pool.closeSessionsUnderDir(dir), 2, '两个进程都计入');
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '两个都确认退出后不再列出');
  assert.equal(terminateCalls, 3, '旧 pending 重试一次 + 新进程关闭一次');
});

test('ind-9 sessionsUnderDir 按 pid 去重：同 pid 的 pending 与在途条目只列一条，目录关闭只计 1', async () => {
  const dir = '/w/bots/ind-09-dedupe';
  const termGate = gate<boolean>();
  const termStarted = gate<void>();
  const terminatePids: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: (child: any) => {
      terminatePids.push(child.pid);
      if (terminatePids.length === 1) return Promise.resolve(false);
      if (terminatePids.length === 2) {
        termStarted.open(undefined);
        return termGate.promise;
      }
      child.exitNow(0);
      return Promise.resolve(true);
    },
  });
  const pendingFixture = makeEntry({
    key: 'agent-d::a',
    pid: 7501,
    cwd: `${dir}/home`,
    agentId: 'agent-d',
    sessionId: 'a',
  });
  await pool.register('agent-d::a', pendingFixture.entry as never);
  await pool.evictWarmSession('agent-d::a');
  assert.deepEqual(pool.sessionsUnderDir(dir).map((s) => s.pid), [7501]);

  // 同 pid 的另一条目（pid 复用的极端场景）进入在途。
  const inflightFixture = makeEntry({
    key: 'agent-d::b',
    pid: 7501,
    cwd: `${dir}/home`,
    agentId: 'agent-d',
    sessionId: 'b',
    supportsCloseSession: true,
  });
  await pool.register('agent-d::b', inflightFixture.entry as never);
  const inflightEvict = pool.evictWarmSession('agent-d::b');
  await termStarted.promise;

  const listed = pool.sessionsUnderDir(dir);
  assert.equal(listed.length, 1, '同 pid 的 pending + 在途只列一条');
  assert.equal(listed[0].pid, 7501);

  let dirClosed: number | undefined;
  const closingDir = pool.closeSessionsUnderDir(dir).then((count) => {
    dirClosed = count;
    return count;
  });
  await flush(40);
  assert.equal(dirClosed, undefined, '还在等在途关闭');
  assert.equal(terminatePids.length, 3, '只有 pending 重试了一次（在途不重复 terminate）');

  inflightFixture.entry.child.exitNow(0);
  termGate.open(false);
  await inflightEvict;
  assert.equal(await closingDir, 1, '返回处理的进程数：同一 pid 只算 1');
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '两个条目都确认退出后不再列出');
  assert.equal(terminatePids.length, 3, '在途没有第二次 terminate');
  assert.equal(internals(pool).inFlight.size, 0);
});

test('ind-10 enforceWarmSessionLimit：在途/pending 不占上限、不阻塞淘汰，只挤 sessions', async () => {
  const dir = '/w/bots/ind-10-limit';
  const stuckGate = gate<boolean>();
  const stuckStarted = gate<void>();
  const terminatePids: number[] = [];
  const pool = new WarmSessionPool(60_000, 1, () => 0, {
    terminate: (child: any) => {
      const pid: number = child.pid;
      terminatePids.push(pid);
      if (pid === 7601) {
        stuckStarted.open(undefined);
        return stuckGate.promise;
      }
      if (pid === 7603 && terminatePids.filter((p) => p === 7603).length === 1) return Promise.resolve(false);
      child.exitNow(0);
      return Promise.resolve(true);
    },
  });

  const stuck = makeEntry({ key: 'k-inflight', pid: 7601, cwd: `${dir}/a`, agentId: 'a', sessionId: 'a' });
  await pool.register('k-inflight', stuck.entry as never);
  const stuckEvict = pool.evictWarmSession('k-inflight');
  await stuckStarted.promise;

  const pending = makeEntry({ key: 'k-pending', pid: 7603, cwd: `${dir}/b`, agentId: 'b', sessionId: 'b' });
  await pool.register('k-pending', pending.entry as never);
  await pool.evictWarmSession('k-pending');

  const keep = makeEntry({ key: 'k-keep', pid: 7602, cwd: `${dir}/c`, agentId: 'c', sessionId: 'c' });
  const victim = makeEntry({ key: 'k-victim', pid: 7604, cwd: `${dir}/d`, agentId: 'd', sessionId: 'd' });
  await pool.register('k-keep', keep.entry as never);
  await pool.register('k-victim', victim.entry as never);
  await pool.enforceWarmSessionLimit('k-keep');

  assert.equal(pool.get('k-keep'), keep.entry, 'keepKey 保住');
  assert.equal(pool.get('k-victim'), undefined, '上限按 sessions 计，不被在途/pending 占位卡住');
  assert.deepEqual(terminatePids, [7601, 7603, 7604], '在途 7601 没被 enforce 重复终止；pending 7603 未被本路径重试');
  assert.deepEqual(
    pool.sessionsUnderDir(dir).map((s) => s.pid).sort((a, b) => a - b),
    [7601, 7602, 7603],
    '在途与 pending 仍列出，keep 仍在，被挤掉的已退出',
  );

  stuckGate.open(false);
  await stuckEvict;
  assert.equal(terminatePids.filter((p) => p === 7601).length, 1, '在途全程只有一次 terminate');
});

test('ind-11 无 pid 与已退出条目：不列出，在途表/pending 不残留，关闭流程正常收尾', async () => {
  const dir = '/w/bots/ind-11-edge';
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async () => true,
  });

  const noPid = makeEntry({
    key: 'agent-e::nopid',
    pid: undefined,
    cwd: `${dir}/nopid`,
    agentId: 'agent-e',
    sessionId: 'nopid',
    supportsCloseSession: true,
  });
  await pool.register('agent-e::nopid', noPid.entry as never);
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '无 pid 条目不列出');
  await pool.evictWarmSession('agent-e::nopid');
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '无 pid 淘汰后也不列出');
  assert.deepEqual(noPid.graceful, ['req:session/close', 'conn.close'], '无 pid 仍照常走 graceful');
  assert.equal(internals(pool).inFlight.size, 0, '无 pid 在途表摘干净');
  assert.equal(internals(pool).pending.size, 0, '无 pid 不进 pending');

  const dead = makeEntry({
    key: 'agent-e::dead',
    pid: 7701,
    cwd: `${dir}/dead`,
    agentId: 'agent-e',
    sessionId: 'dead',
  });
  dead.entry.child.exitCode = 0;
  await pool.register('agent-e::dead', dead.entry as never);
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '已退出条目不列出');
  await pool.evictWarmSession('agent-e::dead');
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '淘汰已退出条目后仍不列出');
  assert.equal(internals(pool).pending.size, 0, '已退出不进 pending');
  assert.equal(internals(pool).inFlight.size, 0);
  assert.equal(await pool.closeSessionsUnderDir(dir), 0);
});

test('ind-12 graceful 失败：session/close reject 与 connection.close 抛错都被吞掉，在途仍可见并继续 terminate', async () => {
  const dir = '/w/bots/ind-12-graceful-fail';
  const closeGate = gate<void>();
  const closeStarted = gate<void>();
  let terminateCalls = 0;
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async (child: any) => {
      terminateCalls += 1;
      child.exitNow(0);
      return true;
    },
  });
  const fixture = makeEntry({
    key: 'agent-f::sess-12',
    pid: 7801,
    cwd: `${dir}/home`,
    agentId: 'agent-f',
    sessionId: 'sess-12',
    supportsCloseSession: true,
    closeThrows: true,
    onSessionClose: async () => {
      closeStarted.open(undefined);
      await closeGate.promise;
      throw new Error('session/close rejected');
    },
  });
  await pool.register('agent-f::sess-12', fixture.entry as never);
  const evicting = pool.evictWarmSession('agent-f::sess-12');
  await closeStarted.promise;
  await flush();
  assert.deepEqual(pool.sessionsUnderDir(dir).map((s) => s.pid), [7801], 'graceful 失败前在途仍列出');

  closeGate.open(undefined);
  await evicting;

  assert.equal(terminateCalls, 1, 'graceful 失败不阻断 terminate');
  assert.deepEqual(fixture.graceful, ['req:session/close', 'conn.close'], 'connection.close 抛错也走到并吞掉');
  assert.deepEqual(pool.sessionsUnderDir(dir), []);
  assert.equal(internals(pool).inFlight.size, 0);
  assert.equal(internals(pool).pending.size, 0);
});

test('ind-13 在途 exit 先到：立刻不再列出，目录关闭返回 0 不重复终止；迟到 false 不进 pending', async () => {
  const dir = '/w/bots/ind-13-exit-first';
  const termGate = gate<boolean>();
  const termStarted = gate<void>();
  const terminatePids: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: (child: any) => {
      terminatePids.push(child.pid);
      termStarted.open(undefined);
      return termGate.promise;
    },
  });
  const fixture = makeEntry({
    key: 'agent-x::sess-13',
    pid: 7901,
    cwd: `${dir}/home`,
    agentId: 'agent-x',
    sessionId: 'sess-13',
    supportsCloseSession: true,
  });
  await pool.register('agent-x::sess-13', fixture.entry as never);
  const evicting = pool.evictWarmSession('agent-x::sess-13');
  await termStarted.promise;
  assert.deepEqual(pool.sessionsUnderDir(dir).map((s) => s.pid), [7901], 'exit 之前仍列出');

  fixture.entry.child.exitNow(0);
  assert.deepEqual(pool.sessionsUnderDir(dir), [], 'exit 事件一到立刻不再列出（terminate 尚未返回也一样）');
  assert.equal(await pool.closeSessionsUnderDir(dir), 0, '已退出的在途条目不再计入，也不重复终止');
  assert.deepEqual(terminatePids, [7901], '没有第二次 terminate');

  termGate.open(false); // terminate 迟到返回 false，但进程已确认退出 → 不能进 pending
  await evicting;
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '迟到 false 也不能把已退出条目录入 pending');
  assert.equal(internals(pool).inFlight.size, 0);
  assert.equal(internals(pool).pending.size, 0);
  assert.equal(await pool.closeSessionsUnderDir(dir), 0);
});

test('ind-14 terminate 抛错：在途表不永久泄漏，evict 拒绝（记录实际行为）', async () => {
  const dir = '/w/bots/ind-14-throw';
  const started = gate<void>();
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async () => {
      started.open(undefined);
      throw new Error('terminate 崩了');
    },
  });
  const fixture = makeEntry({
    key: 'agent-x::sess-14',
    pid: 8001,
    cwd: `${dir}/home`,
    agentId: 'agent-x',
    sessionId: 'sess-14',
  });
  await pool.register('agent-x::sess-14', fixture.entry as never);
  const evicting = pool.evictWarmSession('agent-x::sess-14');
  await started.promise;
  await assert.rejects(evicting, /terminate 崩了/, 'terminate 抛错会传到 evict 调用方');

  assert.equal(internals(pool).inFlight.size, 0, '在途表不永久泄漏');
  assert.equal(internals(pool).pending.size, 0, '异常路径不进 pending');
  // 现状记录（实现实际行为，不作为 #896 硬性判据）：进程仍在跑，但异常后不再从占用列表列出。
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '现状：异常后不再列出（进程还活着）');
  assert.equal(await pool.closeSessionsUnderDir(dir), 0, '现状：之后目录关闭返回 0');
});

test('ind-15 terminate 抛错时的并发等待：共享同一拒绝，在途表清理干净（记录实际行为）', async () => {
  const dir = '/w/bots/ind-15-throw-concurrent';
  const started = gate<void>();
  const failGate = gate<boolean>();
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: async () => {
      started.open(undefined);
      await failGate.promise;
      throw new Error('terminate 并发崩了');
    },
  });
  const fixture = makeEntry({
    key: 'agent-x::sess-15',
    pid: 8002,
    cwd: `${dir}/home`,
    agentId: 'agent-x',
    sessionId: 'sess-15',
    supportsCloseSession: true,
  });
  await pool.register('agent-x::sess-15', fixture.entry as never);
  const evicting = pool.evictWarmSession('agent-x::sess-15');
  await started.promise;
  const dirClose = pool.closeSessionsUnderDir(dir);
  await flush(40);

  failGate.open(true);
  await assert.rejects(evicting, /terminate 并发崩了/);
  await assert.rejects(dirClose, /terminate 并发崩了/, '现状：并发目录关闭共享同一个拒绝');
  assert.equal(internals(pool).inFlight.size, 0, '在途表不永久泄漏');
  assert.deepEqual(pool.sessionsUnderDir(dir), [], '现状：异常后不再列出');
});

test('ind-16 紧随淘汰同步调用目录关闭：同 tick 就能看到在途条目并等待', async () => {
  const dir = '/w/bots/ind-16-same-tick';
  const termGate = gate<boolean>();
  const termStarted = gate<void>();
  const terminatePids: number[] = [];
  const pool = new WarmSessionPool(60_000, 8, () => 0, {
    terminate: (child: any) => {
      terminatePids.push(child.pid);
      termStarted.open(undefined);
      return termGate.promise;
    },
  });
  const fixture = makeEntry({
    key: 'agent-s::sess-16',
    pid: 8101,
    cwd: `${dir}/home`,
    agentId: 'agent-s',
    sessionId: 'sess-16',
    supportsCloseSession: true,
  });
  await pool.register('agent-s::sess-16', fixture.entry as never);

  const evicting = pool.evictWarmSession('agent-s::sess-16');
  let dirSettled = false;
  const dirClose = pool.closeSessionsUnderDir(dir).then((count) => {
    dirSettled = true;
    return count;
  });
  await termStarted.promise;
  await flush(40);

  assert.equal(dirSettled, false, '同步紧随淘汰的目录关闭也必须在途等待');
  assert.deepEqual(terminatePids, [8101], '不重复 terminate');

  fixture.entry.child.exitNow(0);
  termGate.open(true);
  await evicting;
  assert.equal(await dirClose, 1);
  assert.deepEqual(pool.sessionsUnderDir(dir), []);
  assert.equal(internals(pool).inFlight.size, 0);
});
