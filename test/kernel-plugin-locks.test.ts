import { it, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pendingPluginLockCount, withPluginLock } from '../src/kernel/host/plugin-locks.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function sleepTicks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe('shared per-plugin locks (plugin-locks.ts)', () => {
  it('runs 20 same-id tasks strictly one at a time in FIFO submission order', async () => {
    const order: number[] = [];
    let active = 0;
    let maxActive = 0;
    const firstEntered = deferred<void>();
    const firstHold = deferred<void>();

    const tasks: Array<Promise<number>> = [];
    for (let i = 0; i < 20; i += 1) {
      tasks.push(
        withPluginLock('fifo-plugin', async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          order.push(i);
          try {
            if (i === 0) {
              firstEntered.resolve();
              await firstHold.promise;
            } else {
              // Yield to the event loop so a broken (non-serialising) lock would interleave.
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          } finally {
            active -= 1;
          }
          return i;
        }),
      );
    }

    await withTimeout(firstEntered.promise, 2000, 'first task entered');
    await sleepTicks();
    assert.deepEqual(order, [0], 'no queued task may start while the head task is still running');
    assert.equal(active, 1);

    firstHold.resolve();
    const results = await withTimeout(Promise.all(tasks), 10_000, '20 queued same-id tasks');
    assert.deepEqual(results, Array.from({ length: 20 }, (_, i) => i));
    assert.deepEqual(order, Array.from({ length: 20 }, (_, i) => i), 'strict FIFO order');
    assert.equal(maxActive, 1, 'never more than one same-id task active at once');
    assert.equal(pendingPluginLockCount(), 0);
  });

  it('lets different ids proceed independently while one id is blocked', async () => {
    const enteredA = deferred<void>();
    const gateA = deferred<void>();

    const taskA = withPluginLock('id-a', async () => {
      enteredA.resolve();
      await gateA.promise;
      return 'a';
    });
    await withTimeout(enteredA.promise, 2000, 'id-a task entered');

    // While id-a is blocked, id-b must complete quickly (no global lock).
    const b = await withTimeout(
      withPluginLock('id-b', async () => 'b'),
      2000,
      'id-b task while id-a is blocked',
    );
    assert.equal(b, 'b');

    // A second id-a task must still be queued behind the blocked first one.
    let secondDone = false;
    const taskA2 = withPluginLock('id-a', async () => {
      secondDone = true;
      return 'a2';
    });
    await sleepTicks();
    assert.equal(secondDone, false, 'same-id successor waits for the blocked head task');

    gateA.resolve();
    assert.deepEqual(await withTimeout(Promise.all([taskA, taskA2]), 5000, 'queued id-a tasks'), ['a', 'a2']);
    assert.equal(pendingPluginLockCount(), 0);
  });

  it('isolates rejections: failed task rejects its own promise, successors still run, no unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const events: string[] = [];
      const p1 = withPluginLock('reject-id', async () => {
        events.push('t1-start');
        await sleepTicks(1);
        throw new Error('boom-1');
      });
      const p2 = withPluginLock('reject-id', async () => {
        events.push('t2');
        return 2;
      });
      const p3 = withPluginLock('reject-id', async () => {
        events.push('t3-start');
        await sleepTicks(1);
        // Non-Error rejection value must not poison the queue either.
        throw 'plain-string-rejection';
      });
      const p4 = withPluginLock('reject-id', async () => {
        events.push('t4');
        return 4;
      });
      const p5 = withPluginLock('reject-id', () => {
        events.push('t5-sync-throw');
        throw new Error('sync-boom');
      });
      const p6 = withPluginLock('reject-id', async () => {
        events.push('t6');
        return 6;
      });

      const settled = await withTimeout(
        Promise.allSettled([p1, p2, p3, p4, p5, p6]),
        5000,
        'mixed settle queue',
      );
      assert.deepEqual(
        settled.map((s) => s.status),
        ['rejected', 'fulfilled', 'rejected', 'fulfilled', 'rejected', 'fulfilled'],
      );
      const r1 = settled[0] as PromiseRejectedResult;
      assert.equal((r1.reason as Error).message, 'boom-1', 'original rejection reason preserved');
      assert.equal((settled[2] as PromiseRejectedResult).reason, 'plain-string-rejection');
      assert.equal(((settled[4] as PromiseRejectedResult).reason as Error).message, 'sync-boom');
      assert.deepEqual(settled[1].status === 'fulfilled' ? settled[1].value : -1, 2);
      assert.deepEqual(settled[3].status === 'fulfilled' ? settled[3].value : -1, 4);
      assert.deepEqual(settled[5].status === 'fulfilled' ? settled[5].value : -1, 6);
      assert.deepEqual(events, ['t1-start', 't2', 't3-start', 't4', 't5-sync-throw', 't6']);

      // Give Node a macrotask to surface any unhandled rejection from the lock tail.
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      await sleepTicks();
      assert.deepEqual(unhandled, [], 'lock bookkeeping must not emit unhandledRejection');
      assert.equal(pendingPluginLockCount(), 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('cleans up idle Map entries and never leaks across churn', async () => {
    assert.equal(pendingPluginLockCount(), 0);

    const gate = deferred<void>();
    const held = withPluginLock('cleanup-id', async () => {
      await gate.promise;
      return 'done';
    });
    assert.equal(pendingPluginLockCount(), 1, 'active id must be tracked while running');
    gate.resolve();
    assert.equal(await withTimeout(held, 2000, 'held task'), 'done');
    assert.equal(pendingPluginLockCount(), 0, 'entry removed as soon as the tail settles');

    // Successor keeps the entry alive until the successor itself finishes.
    const gate1 = deferred<void>();
    const gate2 = deferred<void>();
    const first = withPluginLock('chain-id', async () => {
      await gate1.promise;
      return 1;
    });
    const second = withPluginLock('chain-id', async () => {
      await gate2.promise;
      return 2;
    });
    assert.equal(pendingPluginLockCount(), 1);
    gate1.resolve();
    assert.equal(await withTimeout(first, 2000, 'first chain task'), 1);
    assert.equal(pendingPluginLockCount(), 1, 'successor still pending keeps the id tracked');
    gate2.resolve();
    assert.equal(await withTimeout(second, 2000, 'second chain task'), 2);
    assert.equal(pendingPluginLockCount(), 0);

    // Long churn over many ids must end with an empty bookkeeping map.
    for (let i = 0; i < 300; i += 1) {
      const id = `churn-id-${i % 9}`;
      const value = await withPluginLock(id, async () => i);
      assert.equal(value, i);
    }
    assert.equal(pendingPluginLockCount(), 0, 'no Map entries remain after churn');
  });

  it('allows nested acquisition of a DIFFERENT id (only same-id re-entry is forbidden)', async () => {
    const result = await withTimeout(
      withPluginLock('outer-id', async () =>
        withPluginLock('inner-id', async () => 'nested-other-id-ok'),
      ),
      3000,
      'nested different-id lock',
    );
    assert.equal(result, 'nested-other-id-ok');
    assert.equal(pendingPluginLockCount(), 0);
  });
});
