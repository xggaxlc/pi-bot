/**
 * 跨进程 / 多进程（第 3 批）。
 *
 * Three things here genuinely need more than one OS process, and each is driven by
 * `test/fixtures/dialog-restart-child.mts`:
 *
 *   1. `claimWorkerRound` — the round-number claim is a single `UPDATE … RETURNING` (src/db.ts) whose whole point is
 *      that *concurrent* callers never get the same number. In one process the statement is trivially serialized, so
 *      only separate processes with separate SQLite handles say anything about it.
 *   2. the runtime lock — the product forbids two live servers on one data directory (pi-durable reads
 *      `durable_metadata.next_id` once at open, so a second committer poisons the ID space). That guard is
 *      `src/runtime/runtime-lock.ts`, and it has to be shown to work across pids, not in one process.
 *   3. `SIGKILL` mid-run — a killed service leaves exactly what a killed service leaves: no cleanup, no final
 *      checkpoint. What a second process on the same data directory then does with the board row is the question,
 *      and the answer measured here is that the restarted harness **resumes** `app.assignment` from its stored
 *      checkpoint: reconciliation leaves the row alone (`failed: 0`), the replayed round settles it to `completed`,
 *      and `report:<taskId>` keeps the delegator from being woken twice.
 *
 * What is deliberately **not** here: "two processes writing the same runtime.db and deduplicating on a receipt
 * request id". That configuration is refused by (2) by design — pi-durable has one exclusive owner per storage — so a
 * test of it would be a test of a state the product exists to prevent. Receipt idempotency inside the supported
 * (single-process) world is already pinned by the batch-2 and worker suites.
 */
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

// The parent orchestrates processes only; keep it isolated like every other test file.
const parentData = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-b3xp-parent-'));
process.env.PI_BOT_DATA = parentData;

after(() => {
  fs.rmSync(parentData, { recursive: true, force: true });
});

const repoRoot = path.resolve(import.meta.dirname, '..');
const childPath = path.join(repoRoot, 'test', 'fixtures', 'dialog-restart-child.mts');

interface Spawned {
  child: ChildProcessWithoutNullStreams;
  stdout: () => string;
  stderr: () => string;
  /** Resolve once a stdout line starts with one of `prefixes` (the child's milestone protocol). */
  line: (prefixes: string | string[], timeoutMs?: number) => Promise<string>;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnChild(role: string, args: string[], sharedData: string): Spawned {
  const child = child_process.spawn(process.execPath, ['--import', 'tsx', childPath, role, ...args], {
    cwd: repoRoot,
    env: { ...process.env, PI_BOT_TEST: '1', PI_BOT_CHILD_DATA: sharedData },
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams;
  let out = '';
  let err = '';
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  interface Waiter {
    prefixes: string[];
    resolve: (line: string) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
  const waiters: Waiter[] = [];
  const match = (prefixes: string[]) => out.split('\n').find((entry) => prefixes.some((p) => entry.startsWith(p)));
  const settle = () => {
    for (const waiter of [...waiters]) {
      const line = match(waiter.prefixes);
      if (line === undefined) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.resolve(line);
    }
  };
  child.stdout.on('data', (part) => {
    out += part;
    settle();
  });
  child.stderr.on('data', (part) => (err += part));
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on('close', (code, signal) => {
      exit = { code, signal };
      // A milestone that never came is a failure, not a reason to wait for the timeout: the process is gone.
      for (const waiter of [...waiters]) {
        waiters.splice(waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(
            `child ${role} exited (${code ?? signal}) without printing ${waiter.prefixes.join(' | ')}\n` +
              `--- stdout ---\n${out.slice(-2000)}\n--- stderr ---\n${err.slice(-4000)}`,
          ),
        );
      }
      resolve(exit);
    }),
  );
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    closed,
    line: (prefixes, timeoutMs = 120_000) => {
      const wanted = Array.isArray(prefixes) ? prefixes : [prefixes];
      const existing = match(wanted);
      if (existing !== undefined) return Promise.resolve(existing);
      if (exit) return Promise.reject(new Error(`child ${role} already exited (${exit.code ?? exit.signal})`));
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((waiter) => waiter.reject === reject);
          if (index >= 0) waiters.splice(index, 1);
          reject(
            new Error(
              `child ${role} never printed "${wanted.join(' | ')}" within ${timeoutMs}ms\n--- stdout ---\n` +
                `${out.slice(-2000)}\n--- stderr ---\n${err.slice(-4000)}`,
            ),
          );
        }, timeoutMs);
        timer.unref?.();
        waiters.push({ prefixes: wanted, resolve, reject, timer });
      });
    },
  };
}

const jsonAfter = (line: string, prefix: string) => JSON.parse(line.slice(prefix.length)) as any;

/** A task row for the claim tests, in a data directory several processes share. */
async function seedClaimRow(shared: string, taskId: string): Promise<{ workerRounds: (id: string) => number; close: () => void }> {
  const { BotDb } = await import('../src/db.js');
  const db = new BotDb(path.join(shared, 'bot.db'));
  db.upsertTask({
    id: taskId,
    title: '跨进程抢轮次',
    spec: 'spec',
    priority: 'normal',
    status: 'running',
    fromBotId: 'a',
    fromConversationId: '1',
    toBotId: 'b',
    conversationId: '2',
    runtimeTaskId: null,
    depth: 1,
    progress: '',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  });
  return { workerRounds: (id) => db.workerRounds(id), close: () => db.close() };
}

interface ClaimResult {
  pid: number;
  claimed: number[];
  refused: number;
  busy: number;
}

/** Run one claim child to completion; a `CLAIM_ERROR` milestone becomes a rejected promise with the verbatim text. */
async function claimOnce(spawned: Spawned): Promise<{ result?: ClaimResult; error?: string }> {
  const line = await spawned.line(['CLAIMED ', 'CLAIM_ERROR '], 60_000);
  await spawned.closed;
  if (line.startsWith('CLAIMED ')) return { result: jsonAfter(line, 'CLAIMED ') as ClaimResult };
  return { error: String(jsonAfter(line, 'CLAIM_ERROR ')) };
}

// KNOWN BEHAVIOUR (reported, not fixed): `BotDb` opens SQLite with `journal_mode = WAL` and no `busy_timeout`
// (src/db.ts, constructor), so a second **process** writing `bot.db` at the same moment does not wait — the claim
// throws `database is locked`. Today that is outside the supported layout (src/runtime/runtime-lock.ts gives
// `runtime.db` a single owner, and no supported second writer of `bot.db` exists), which is why this is pinned as
// behaviour rather than asserted as a bug. If a busy timeout is ever added, this test is the one to flip: it should
// then assert the same "no duplicate, no gap" properties as the retrying test below.
test('跨进程并发写 bot.db：没有忙等重试，claimWorkerRound 直接抛 database is locked', async () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-b3xp-busy-'));
  const taskId = 'txp-busy-1';
  const seed = await seedClaimRow(shared, taskId);

  // Deterministic contention: this connection holds the write lock for the whole test, so every other process is a
  // *concurrent writer* by construction — no hoping that three fast processes happen to overlap.
  const { BotDb } = await import('../src/db.js');
  const holder = new BotDb(path.join(shared, 'bot.db'));
  holder.db.exec('BEGIN IMMEDIATE');
  let outcomes: { result?: ClaimResult; error?: string }[];
  try {
    const children = [0, 1, 2].map(() => spawnChild('claim', [taskId, '10', '2'], shared));
    outcomes = await Promise.all(children.map(claimOnce));
  } finally {
    holder.db.exec('ROLLBACK');
    holder.close();
  }

  const errors = outcomes.filter((outcome) => outcome.error !== undefined);
  const claimed = outcomes.flatMap((outcome) => outcome.result?.claimed ?? []);
  assert.equal(errors.length, 3, `every concurrent writer must report the failure: ${JSON.stringify(outcomes)}`);
  assert.ok(
    errors.every((outcome) => outcome.error!.includes('database is locked')),
    `the failure is SQLite's missing busy timeout, not something else: ${JSON.stringify(errors.map((e) => e.error))}`,
  );
  assert.equal(claimed.length, 0, 'no child was handed a round while the writer held the lock');
  assert.equal(seed.workerRounds(taskId), 0, 'a refused claim leaves no partial counter behind');
  seed.close();

  fs.rmSync(shared, { recursive: true, force: true });
});

test('跨进程 claimWorkerRound（带忙等重试）：轮次号不重复、不漏号、不越上限', async () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-b3xp-claim-'));
  const taskId = 'txp-claim-1';
  const seeded = await seedClaimRow(shared, taskId);

  const CAP = 20;
  const PER_CHILD = 8;
  // All four processes start claiming at the same instant: real contention, not spawn-order luck.
  const startAt = Date.now() + 4_000;
  const children = [0, 1, 2, 3].map(() =>
    spawnChild('claim', [taskId, String(CAP), String(PER_CHILD), '40', String(startAt)], shared),
  );
  const results = await Promise.all(
    children.map(async (spawned) => {
      const outcome = await claimOnce(spawned);
      assert.equal(outcome.error, undefined, `a retrying child must get through: ${outcome.error}`);
      return outcome.result!;
    }),
  );
  const finalRounds = seeded.workerRounds(taskId);
  seeded.close();

  const claimed = results.flatMap((entry) => entry.claimed);
  const refused = results.reduce((sum, entry) => sum + entry.refused, 0);
  assert.equal(new Set(results.map((entry) => entry.pid)).size, 4, 'four distinct pids really took part');
  assert.equal(claimed.length, CAP, `exactly the cap is handed out, got ${JSON.stringify(claimed)}`);
  assert.equal(
    new Set(claimed).size,
    claimed.length,
    `no round number may be handed out twice across processes: ${JSON.stringify(results)}`,
  );
  assert.deepEqual(
    [...claimed].sort((a, b) => a - b),
    Array.from({ length: CAP }, (_, index) => index + 1),
    'the numbers are 1..cap with no gaps',
  );
  assert.equal(refused, 4 * PER_CHILD - CAP, 'every attempt past the cap is refused, never handed a number');
  assert.equal(finalRounds, CAP, 'the counter means "rounds this task really started"');

  fs.rmSync(shared, { recursive: true, force: true });
});

test('跨进程 runtime 锁：第二个进程必须先等前一个退出，才能接管同一个数据目录', async () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-b3xp-lock-'));
  const holder = spawnChild('lockhold', [], shared);
  const holderLine = await holder.line('LOCK ', 60_000);
  const held = jsonAfter(holderLine, 'LOCK ') as { pid: number; content: string };
  assert.equal(held.content, String(held.pid), 'the holder writes its own pid');

  const probe = spawnChild('lockprobe', [], shared);
  const probeLine = await probe.line('LOCK ', 60_000);
  const probed = jsonAfter(probeLine, 'LOCK ') as { pid: number; content: string; waitedFor: number[]; waitedMs: number };

  await Promise.all([holder.closed, probe.closed]);

  assert.notEqual(probed.pid, held.pid);
  assert.ok(probed.waitedFor.length > 0, 'the second process has to wait while the owner is alive');
  assert.equal(probed.waitedFor[0], held.pid, 'it waits for the process that actually holds the lock');
  assert.ok(probed.waitedMs >= 400, `the wait is real, not a no-op (waited ${probed.waitedMs}ms)`);
  assert.equal(probed.content, String(probed.pid), 'after taking over, the file names the new owner');
  assert.equal(fs.existsSync(path.join(shared, '.runtime.lock')), false, 'and the last owner removes it on release');

  fs.rmSync(shared, { recursive: true, force: true });
});

test('服务在任务执行中被 SIGKILL，重启后 harness 续跑并使行与配额收敛（回执恰好一条）', async () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-b3xp-crash-'));

  const crash = spawnChild('crash', [], shared);
  const inflight = jsonAfter(await crash.line('INFLIGHT ', 180_000), 'INFLIGHT ') as {
    pid: number;
    taskId: string;
    inFlight: boolean;
    row: { status: string };
    running: number;
  };
  assert.equal(inflight.inFlight, true, `the assignment row had to reach running first: ${crash.stderr().slice(-1500)}`);
  assert.equal(inflight.row.status, 'running');
  assert.equal(inflight.running, 1, 'the in-flight task counted against the executor quota before the kill');

  // A real crash: no shutdown path, no release, no flush.
  crash.child.kill('SIGKILL');
  const crashed = await crash.closed;
  assert.equal(crashed.signal, 'SIGKILL');
  assert.equal(
    fs.existsSync(path.join(shared, '.runtime.lock')),
    true,
    'a killed process leaves its runtime lock and whatever it had written behind',
  );

  const recover = spawnChild('recover', [], shared);
  const recovered = jsonAfter(await recover.line('RECOVER ', 180_000), 'RECOVER ') as {
    reconciled: { failed: number; skipped: number };
    rowsBefore: { id: string; status: string; progress: string }[];
    rowsAfterReconcile: { id: string; status: string; progress: string }[];
    rowsLater: { id: string; status: string; progress: string; error: string; completedAt: number | null }[];
    running: number;
    receipts: string[];
  };
  await recover.closed;

  const before = recovered.rowsBefore.find((row) => row.id === inflight.taskId)!;
  assert.equal(before.status, 'running', 'the next process sees the interrupted row exactly as the kill left it');

  // The row is `running` **with a live harness task**: the restarted harness resumed `app.assignment` from its stored
  // checkpoint, so startup reconciliation must leave it alone rather than tombstone work that is going on again.
  assert.equal(
    recovered.reconciled.failed,
    0,
    `a resumed task must not be reconciled to failed: ${JSON.stringify(recovered.reconciled)}`,
  );
  assert.equal(
    recovered.reconciled.skipped,
    0,
    'the row had a runtime task id, so nothing was skipped either',
  );

  // …and the resumed round then settles on its own: the row reaches a terminal status with a real result.
  const settled = recovered.rowsLater.find((row) => row.id === inflight.taskId)!;
  assert.ok(settled, 'the row survives the restart');
  assert.equal(
    settled.status,
    'completed',
    `a task interrupted mid-round converges after the restart: ${JSON.stringify(settled)}`,
  );
  assert.equal(settled.result, '重启之后这一轮跑完了', 'the result is the replayed round\'s answer, not an empty tombstone');
  assert.ok(settled.completedAt !== null, 'a terminal row has a completion time');
  assert.equal(recovered.running, 0, 'the quota the interrupted task held is released once it ends');

  // Exactly one receipt: the replay reuses `report:<taskId>`, so a crash cannot report the same task twice.
  const receipts = recovered.receipts.filter((text) => text.includes(`#${inflight.taskId}`));
  assert.equal(receipts.length, 1, `the delegator is woken exactly once: ${JSON.stringify(recovered.receipts)}`);
  assert.match(receipts[0]!, /^\[任务 #[^\]]+ 完成\]/);
  assert.match(receipts[0]!, /重启之后这一轮跑完了/);

  fs.rmSync(shared, { recursive: true, force: true });
});
