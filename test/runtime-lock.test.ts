import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  SERVICE_PID_ENV,
  acquireRuntimeLock,
  isStorageFailure,
  markSelfRestart,
  markServiceProcess,
  recentSelfRestart,
} from '../src/runtime/runtime-lock.js';

function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-lock-'));
  return path.join(dir, 'runtime.lock');
}

test('takes a free lock and releases it', async () => {
  const file = tempFile();
  const lock = await acquireRuntimeLock({ file, waitMs: 100, pollMs: 10 });
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));

  lock.release();
  assert.equal(fs.existsSync(file), false);

  // Releasing twice must stay a no-op rather than throwing on the missing file.
  lock.release();
});

test('replaces a stale file whose pid is gone', async () => {
  const file = tempFile();
  // A pid that cannot be running: kill(pid, 0) throws ESRCH, so the lock is taken without waiting.
  fs.writeFileSync(file, '999999', 'utf8');

  const sleepCalls: number[] = [];
  const lock = await acquireRuntimeLock({
    file,
    waitMs: 5_000,
    pollMs: 10,
    now: () => 1_000,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
  });
  assert.equal(sleepCalls.length, 0, 'a stale lock must not make the start wait');
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
  lock.release();
});

test('waits while the owner is alive, then takes over when the wait runs out', async () => {
  const file = tempFile();
  // This process is alive, so the lock cannot be taken: the starting process has to wait for the deadline.
  fs.writeFileSync(file, String(process.pid), 'utf8');

  let current = 1_000;
  const waits: number[] = [];
  const sleepCalls: number[] = [];
  const lock = await acquireRuntimeLock({
    file,
    waitMs: 120,
    pollMs: 20,
    now: () => current,
    sleep: async (ms) => {
      sleepCalls.push(ms);
      current += ms;
    },
    onWait: (owner, waitedMs) => {
      assert.equal(owner, process.pid);
      waits.push(waitedMs);
    },
  });

  assert.equal(current - 1_000, 120, 'the start must wait for a live owner until the deadline');
  assert.deepEqual(waits, [0, 20, 40, 60, 80, 100]);
  assert.deepEqual(sleepCalls, [20, 20, 20, 20, 20, 20]);
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
  lock.release();
});

test('release leaves a file another process owns alone', async () => {
  const file = tempFile();
  const lock = await acquireRuntimeLock({ file, waitMs: 100, pollMs: 10 });
  fs.writeFileSync(file, '999999', 'utf8');

  lock.release();
  assert.equal(fs.existsSync(file), true, 'a file that is no longer ours must survive release');
});

test('isStorageFailure recognises the pi-durable session failure', () => {
  const named = Object.assign(new Error('Session failed after a storage error; close and reopen it'), {
    name: 'SessionFailed',
  });
  assert.equal(isStorageFailure(named), true);
  assert.equal(isStorageFailure(new Error('ID 42271 already belongs to entry')), false);
  assert.equal(isStorageFailure(undefined), false);
  assert.equal(isStorageFailure('storage error'), true);
});

test('the self-restart guard only reports restarts inside its window', () => {
  const file = tempFile();
  let t = 10_000;
  const now = () => t;
  assert.equal(recentSelfRestart(file, 5_000, now), false);

  markSelfRestart(file, now);
  assert.equal(recentSelfRestart(file, 5_000, now), true);

  t = 11_000;
  assert.equal(recentSelfRestart(file, 5_000, now), true);

  t = 15_000;
  assert.equal(recentSelfRestart(file, 5_000, now), false, 'exact window boundary must be expired');
  assert.equal(recentSelfRestart(file, 0, () => 10_000), false, 'a zero window never counts as recent');
});

test('the service stamps its own pid on Windows only (review §2-8)', () => {
  // Windows 上：升级 runner 继承的是「旧服务」的 pid，它拉起的新服务又从它这里继承 —— 这个值必须覆盖，否则子孙会
  // 把一个已经不在的 pid 当成祖先（`stopDaemon` 靠它决定要不要 `taskkill /T`）。
  const win32: NodeJS.ProcessEnv = { [SERVICE_PID_ENV]: '1234' };
  assert.equal(markServiceProcess(4321, win32, 'win32'), '4321');
  assert.equal(win32.PI_BOT_SERVICE_PID, '4321');

  // POSIX 上没有任何读者：写进去只会污染每个 bash 子进程的环境变量。
  for (const platform of ['linux', 'darwin'] as const) {
    const posix: NodeJS.ProcessEnv = {};
    assert.equal(markServiceProcess(4321, posix, platform), '4321');
    assert.equal(posix[SERVICE_PID_ENV], undefined, `${platform} 不该写 ${SERVICE_PID_ENV}`);
  }
  assert.equal(SERVICE_PID_ENV, 'PI_BOT_SERVICE_PID');
});
