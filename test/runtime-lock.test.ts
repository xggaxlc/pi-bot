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

  const started = Date.now();
  const lock = await acquireRuntimeLock({ file, waitMs: 5_000, pollMs: 10 });
  assert.ok(Date.now() - started < 1_000, 'a stale lock must not make the start wait');
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
  lock.release();
});

test('waits while the owner is alive, then takes over when the wait runs out', async () => {
  const file = tempFile();
  // This process is alive, so the lock cannot be taken: the starting process has to wait for the deadline.
  fs.writeFileSync(file, String(process.pid), 'utf8');

  const waits: number[] = [];
  const started = Date.now();
  const lock = await acquireRuntimeLock({
    file,
    waitMs: 120,
    pollMs: 20,
    onWait: (owner, waitedMs) => {
      assert.equal(owner, process.pid);
      waits.push(waitedMs);
    },
  });

  assert.ok(Date.now() - started >= 100, 'the start must wait for a live owner');
  assert.ok(waits.length >= 2, `expected repeated wait callbacks, got ${waits.length}`);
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
  assert.equal(recentSelfRestart(file), false);

  markSelfRestart(file);
  assert.equal(recentSelfRestart(file), true);
  assert.equal(recentSelfRestart(file, 0), false, 'a zero window never counts as recent');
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
