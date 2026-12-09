/**
 * Regression tests for #784 and #782.
 *
 * Everything here is simulated: a fake clock drives the grace timer, and a fake process group records the
 * signals instead of touching a real host process. No test in this file sends a signal to a real PID.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { BotDb } from '../src/db.js';
import {
  executeLocalBackgroundCommand,
  killOrphanProcessTree,
  type LocalProcessHooks,
  type LocalTimerHandle,
} from '../src/runtime/background-jobs/local-exec.js';
import { reconcileStaleBackgroundJobs } from '../src/runtime/background-jobs/reconcile.js';
import { createEmptyLedger } from './helpers/workitems-ledger.js';

const ABORT_GRACE_MS = 2000;
const KILL_POLL_MS = 25;

/** Virtual clock: only fires timers when the test advances it. */
class FakeClock {
  now = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  setTimeout = (fn: () => void, ms: number): LocalTimerHandle => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + Math.max(0, ms), fn });
    return { id, unref: () => {} } as LocalTimerHandle & { id: number };
  };

  clearTimeout = (handle: LocalTimerHandle): void => {
    const id = (handle as LocalTimerHandle & { id?: number }).id;
    if (typeof id === 'number') this.timers.delete(id);
  };

  tick(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | undefined;
      let nextAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < nextAt) {
          nextAt = timer.at;
          nextId = id;
        }
      }
      if (nextId === undefined) break;
      const timer = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.now = timer.at;
      timer.fn();
    }
    this.now = target;
  }
}

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: (signal?: NodeJS.Signals) => boolean;
}

function fakeChild(pid: number): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}

/** Simulated process group: alive until the test says otherwise; records every signal. */
function fakeGroup() {
  const state = { alive: true };
  const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  return {
    state,
    signals,
    hooks: {
      platform: 'linux' as const,
      isAlive: () => state.alive,
      signalTree: (pid: number, signal: NodeJS.Signals) => {
        signals.push({ pid, signal });
        if (signal === 'SIGKILL') state.alive = false;
      },
    },
  };
}

test('#784 取消：根进程 close 不撤销进程组清理，宽限后仍向组发 SIGKILL', async () => {
  const clock = new FakeClock();
  const group = fakeGroup();
  const child = fakeChild(4242);
  const abort = new AbortController();
  const hooks: LocalProcessHooks = {
    ...group.hooks,
    spawnProcess: (() => child) as unknown as NonNullable<LocalProcessHooks['spawnProcess']>,
    readIdentity: () => 'identity-1',
    now: () => clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  };

  const result = executeLocalBackgroundCommand(
    { command: 'sleep 10', cwd: '/tmp', timeoutMs: 60_000, signal: abort.signal },
    hooks,
  );

  abort.abort();
  assert.deepEqual(group.signals.map((entry) => entry.signal), ['SIGTERM']);

  // The root shell exits on SIGTERM while its group (simulated) is still alive.
  child.emit('close', 143, 'SIGTERM');
  let settled = false;
  void result.then(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, 'root close must not finish the promise before the group is gone');

  clock.tick(ABORT_GRACE_MS);
  assert.deepEqual(
    group.signals.map((entry) => entry.signal),
    ['SIGTERM', 'SIGKILL'],
    'SIGKILL must still be sent after the grace window even though the root already closed',
  );

  clock.tick(KILL_POLL_MS);
  const settledResult = await result;
  assert.equal(settledResult.ok, false);
  if (!settledResult.ok) assert.equal(settledResult.error.code, 'aborted');
});

test('#784 超时：同一套进程组清理在根进程先关闭时仍然完成', async () => {
  const clock = new FakeClock();
  const group = fakeGroup();
  const child = fakeChild(4343);
  const hooks: LocalProcessHooks = {
    ...group.hooks,
    spawnProcess: (() => child) as unknown as NonNullable<LocalProcessHooks['spawnProcess']>,
    readIdentity: () => 'identity-2',
    now: () => clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  };

  const result = executeLocalBackgroundCommand(
    { command: 'sleep 10', cwd: '/tmp', timeoutMs: 1000, signal: new AbortController().signal },
    hooks,
  );

  clock.tick(1000);
  assert.deepEqual(group.signals.map((entry) => entry.signal), ['SIGTERM']);

  child.emit('close', 143, 'SIGTERM');
  let settled = false;
  void result.then(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);

  clock.tick(ABORT_GRACE_MS);
  assert.deepEqual(group.signals.map((entry) => entry.signal), ['SIGTERM', 'SIGKILL']);

  clock.tick(KILL_POLL_MS);
  const settledResult = await result;
  assert.equal(settledResult.ok, false);
  if (!settledResult.ok) assert.equal(settledResult.error.code, 'timeout');
});

test('#782 孤儿清理：身份不匹配或无法确认时不发任何信号', async () => {
  const group = fakeGroup();
  const hooks: LocalProcessHooks = {
    ...group.hooks,
    readIdentity: () => 'reused-pid-identity',
    now: () => 0,
    sleep: async () => {},
  };

  assert.equal(await killOrphanProcessTree(4242, 'original-identity', hooks), false);
  assert.equal(await killOrphanProcessTree(4242, null, hooks), false);
  assert.deepEqual(group.signals, []);
});

test('#782 孤儿清理：身份匹配时 SIGTERM 不退再 SIGKILL', async () => {
  let now = 0;
  const state = { alive: true };
  const signals: string[] = [];
  const hooks: LocalProcessHooks = {
    platform: 'linux',
    isAlive: () => state.alive,
    signalTree: (_pid, signal) => {
      signals.push(signal);
      if (signal === 'SIGKILL') state.alive = false;
    },
    readIdentity: () => 'original-identity',
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };

  assert.equal(await killOrphanProcessTree(4242, 'original-identity', hooks), true);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(state.alive, false);
});

test('#782 启动对账：PID 复用或身份未知时只标 interrupted，不调用清理', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bg-identity-'));
  const db = new BotDb(path.join(dir, 'bot.db'));
  createEmptyLedger(db.db);
  try {
    const now = Date.now();
    const insert = (id: string, pid: number, pidIdentity: string | null) =>
      db.insertBackgroundJob({
        id,
        botId: 'bot-identity',
        conversationId: '800001',
        label: id,
        command: 'sleep 60',
        envId: 'local',
        cwd: dir,
        daemon: true,
        notifyOnExit: false,
        timeoutSec: 3600,
        pid,
        pidIdentity,
        logPath: path.join(dir, `${id}.log`),
        createdAt: now,
        startedAt: now,
      });

    insert('bg_reused_pid', 4101, 'old-identity');
    insert('bg_same_pid', 4102, 'same-identity');
    insert('bg_unknown_identity', 4103, null);

    const killed: Array<[number, string | null]> = [];
    const identities = new Map<number, string | null>([
      [4101, 'reused-pid-identity'],
      [4102, 'same-identity'],
      [4103, 'whatever'],
    ]);

    const interrupted = await reconcileStaleBackgroundJobs({
      db,
      activeIds: new Set(),
      now,
      isProcessAlive: () => true,
      readProcessIdentity: (pid) => identities.get(pid) ?? null,
      killOrphanProcessTree: async (pid, identity) => {
        killed.push([pid, identity]);
      },
    });

    assert.deepEqual(killed, [[4102, 'same-identity']]);
    assert.deepEqual(
      interrupted.map((job) => job.id).sort(),
      ['bg_reused_pid', 'bg_same_pid', 'bg_unknown_identity'],
    );
    for (const id of ['bg_reused_pid', 'bg_same_pid', 'bg_unknown_identity']) {
      assert.equal(db.getBackgroundJob(id)?.status, 'interrupted');
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
