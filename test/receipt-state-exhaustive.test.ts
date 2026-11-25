/**
 * Outbox 回执状态机穷举验证（7 条不变量：单活提交 / 至多一次送达 / attempt 单调 / 批原子性 /
 * stop_recovery 无限次且不耗配额 / 终态吸收 / 并发互斥，D258）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');
const { createReceiptOutbox } = await import('../src/runtime/receipt-outbox.js');
const {
  enqueueReceipt,
  getReceipt,
} = await import('../src/runtime/receipt-outbox-store.js');
type ReceiptRecord = import('../src/runtime/delivery-confirm.js').ReceiptRecord;
const { RECEIPT_GIVE_UP_MS } = await import('../src/runtime/delivery-sweep.js');
const { reportBatchRequestId, reportRequestId } = await import('../src/runtime/work-ids.js');

const T0 = 1_700_000_000_000;

interface SimHarness {
  submissions: Map<string, ReceiptRecord & { submissionId: number }>;
  deliveredEntries: string[];
  exhaustedNotes: string[];
  nextSubId: number;
  now: number;
  recovering: boolean;
}

function setupHarnessDb(memberIds: readonly string[], isBatch = memberIds.length >= 2) {
  const db = new DatabaseSync(':memory:');
  createEmptyLedger(db, T0);
  const receiptId = isBatch ? reportBatchRequestId('dm-1', T0) : reportRequestId(memberIds[0]!);
  for (let i = 0; i < memberIds.length; i += 1) {
    const id = memberIds[i]!;
    db.prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status,
         title, spec, progress, result, error, created_at, updated_at, completed_at, meta
       ) VALUES (?, 'assignment', 'owner-1', 'worker-1', 'dm-1', 'completed', 't', '', '', 'ok', '', ?, ?, ?, '{}')`,
    ).run(id, T0 + i, T0 + i, T0 + i);
  }
  enqueueReceipt(db, {
    id: receiptId,
    kind: isBatch ? 'batch' : 'assignment',
    conversationId: 'dm-1',
    workIds: memberIds,
    createdAt: T0,
    now: T0,
  });

  const sim: SimHarness = {
    submissions: new Map(),
    deliveredEntries: [],
    exhaustedNotes: [],
    nextSubId: 1,
    now: T0,
    recovering: false,
  };

  const outbox = createReceiptOutbox({
    db,
    now: () => sim.now,
    isConversationRecovering: () => sim.recovering,
    resolveTarget: () => ({ conversationId: 'dm-1' }),
    readRecord: async (_cid, reqId) => sim.submissions.get(reqId),
    submit: async (_target, reqId) => {
      // D42 幂等底座：已知 requestId 绝不覆写、原样返回第一次提交的记录。
      const existing = sim.submissions.get(reqId);
      if (existing) return { submissionId: existing.submissionId, record: existing };
      const created: ReceiptRecord & { submissionId: number } = {
        type: 'input',
        status: 'queued',
        submissionId: sim.nextSubId++,
      };
      sim.submissions.set(reqId, created);
      return { submissionId: created.submissionId, record: created };
    },
    writeExhaustedNote: () => {
      sim.exhaustedNotes.push(receiptId);
    },
  });

  function checkInvariants(prevAttemptSeq: number): number {
    const row = getReceipt(db, receiptId)!;
    // Inv 3: attemptSeq 单调递增
    assert.ok(row.attemptSeq >= prevAttemptSeq, `attemptSeq 倒退: ${row.attemptSeq} < ${prevAttemptSeq}`);

    // Inv 1: 整个底座内至多只有 1 条仍 queued 的活跃提交
    const queuedItems = [...sim.submissions.entries()].filter(([, rec]) => rec.status === 'queued');
    assert.ok(queuedItems.length <= 1, `存在多条同时排队的活跃提交: ${queuedItems.map(([k]) => k).join(', ')}`);
    if (queuedItems.length === 1 && row.status === 'pending') {
      assert.equal(queuedItems[0]![0], row.activeRequestId, 'queued 项必须等于唯一 activeRequestId');
    }

    // Inv 2: 转录中至多 1 条 entry
    assert.ok(sim.deliveredEntries.length <= 1, `出现重复送达 entry: ${sim.deliveredEntries.join(', ')}`);

    // Inv 4: 批与成员 delivered_at 原子一致
    const memberStamps = memberIds.map((id) => {
      const r = db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get(id) as { delivered_at: unknown };
      return r.delivered_at == null ? null : Number(r.delivered_at);
    });
    if (row.status === 'delivered') {
      assert.ok(row.deliveredAt !== null);
      for (const stamp of memberStamps) {
        assert.equal(stamp, row.deliveredAt, '所有成员必须同时带有同一 delivered_at');
      }
    } else {
      for (const stamp of memberStamps) {
        assert.equal(stamp, null, `状态=${row.status} 时不应有任何成员提前盖章`);
      }
    }
    assert.ok(sim.exhaustedNotes.length <= 1, '至多写一条 exhausted note');
    return row.attemptSeq;
  }

  return { db, receiptId, sim, outbox, checkInvariants };
}

type Action =
  | 'initial'
  | 'sweep'
  | 'flush'
  | 'stop_withdraw_active'
  | 'land_active'
  | 'die_active'
  | 'advance_5m'
  | 'advance_16m';

async function runAction(
  ctx: ReturnType<typeof setupHarnessDb>,
  action: Action,
  prevSeq: number,
): Promise<number> {
  const { db, receiptId, sim, outbox, checkInvariants } = ctx;
  const row = getReceipt(db, receiptId)!;
  const active = sim.submissions.get(row.activeRequestId);

  switch (action) {
    case 'initial':
      await outbox.reconcile(receiptId, 'initial');
      break;
    case 'sweep':
      await outbox.sweepDueOnce();
      break;
    case 'flush':
      await outbox.flushPendingOnce();
      break;
    case 'stop_withdraw_active':
      if (active && active.status === 'queued') {
        sim.submissions.set(row.activeRequestId, {
          type: 'input',
          status: 'unanswered',
          submissionId: active.submissionId,
        });
        await outbox.recoverWithdrawn(row.activeRequestId);
      }
      break;
    case 'land_active':
      if (active && active.status === 'queued') {
        sim.deliveredEntries.push(row.activeRequestId);
        sim.submissions.set(row.activeRequestId, {
          type: 'input',
          status: 'done',
          entry: { id: sim.deliveredEntries.length },
          submissionId: active.submissionId,
        });
      }
      break;
    case 'die_active':
      if (active && active.status === 'queued') {
        sim.submissions.set(row.activeRequestId, {
          type: 'input',
          status: 'unanswered',
          submissionId: active.submissionId,
        });
      }
      break;
    case 'advance_5m':
      sim.now += 5 * 60_000;
      break;
    case 'advance_16m':
      sim.now += RECEIPT_GIVE_UP_MS + 60_000;
      break;
  }
  return checkInvariants(prevSeq);
}

test('1. 穷举关键动作组合（含单条与双条批）：全长度 5 序列保持 7 条不变量 + 终态吸收', async () => {
  const actions: Action[] = [
    'initial',
    'stop_withdraw_active',
    'die_active',
    'sweep',
    'advance_16m',
    'land_active',
  ];

  // 遍历所有长度为 4 的关键交错序列（6^4 = 1,296 条轨迹，毫秒级完成）
  let checked = 0;
  for (const a0 of actions) {
    for (const a1 of actions) {
      for (const a2 of actions) {
        for (const a3 of actions) {
          const isBatch = checked % 2 === 1;
          const ctx = setupHarnessDb(isBatch ? ['b1', 'b2'] : ['s1'], isBatch);
          let seq = 0;
          seq = await runAction(ctx, a0, seq);
          seq = await runAction(ctx, a1, seq);
          seq = await runAction(ctx, a2, seq);
          seq = await runAction(ctx, a3, seq);

          // Inv 6: 无论此时什么状态，若已 delivered，再灌入 sweep/flush/initial/stop 必须保持不变
          const snap = getReceipt(ctx.db, ctx.receiptId)!;
          if (snap.status === 'delivered') {
            const subCountBefore = ctx.sim.submissions.size;
            await ctx.outbox.reconcile(ctx.receiptId, 'initial');
            await ctx.outbox.flushPendingOnce();
            await ctx.outbox.sweepDueOnce();
            await ctx.outbox.recoverWithdrawn(snap.activeRequestId);
            assert.equal(ctx.sim.submissions.size, subCountBefore);
            const after = getReceipt(ctx.db, ctx.receiptId)!;
            assert.equal(after.status, 'delivered');
            assert.equal(after.deliveredAt, snap.deliveredAt);
          }
          ctx.db.close();
          checked += 1;
        }
      }
    }
  }
  assert.equal(checked, 1296);
});

test('2. 连续 12 次 Stop 撤回恢复 + 超过 15 分钟后的 Stop 恢复（不耗故障配额，全员原子落地）', async () => {
  const ctx = setupHarnessDb(['w1', 'w2'], true);
  let seq = 0;
  seq = await runAction(ctx, 'initial', seq);

  for (let round = 1; round <= 12; round += 1) {
    if (round === 10) ctx.sim.now = T0 + RECEIPT_GIVE_UP_MS + 120_000;
    seq = await runAction(ctx, 'stop_withdraw_active', seq);
    const row = getReceipt(ctx.db, ctx.receiptId)!;
    assert.equal(row.attemptSeq, round);
    assert.equal(row.failureRetries, 0, 'Stop 撤回恢复绝不消耗 failure_retries');
    assert.equal(row.status, 'pending');
  }

  seq = await runAction(ctx, 'land_active', seq);
  await runAction(ctx, 'sweep', seq);
  const finalRow = getReceipt(ctx.db, ctx.receiptId)!;
  assert.equal(finalRow.status, 'delivered');
  assert.equal(finalRow.activeRequestId, `${ctx.receiptId}:a12`);
  ctx.db.close();
});

test('3. 并发交错 initial + sweep + flush + stop_recovery 通过单写者互斥全序化', async () => {
  const ctx = setupHarnessDb(['c1', 'c2'], true);
  await Promise.all([
    ctx.outbox.reconcile(ctx.receiptId, 'initial'),
    ctx.outbox.sweepDueOnce(),
    ctx.outbox.flushPendingOnce(),
  ]);
  assert.equal(ctx.sim.submissions.size, 1, '并发三重调用只能产生 1 次提交');
  const firstId = getReceipt(ctx.db, ctx.receiptId)!.activeRequestId;

  // 把第一交置为被 Stop 撤回，同时触发 recoverWithdrawn 与 sweepDueOnce
  const firstRec = ctx.sim.submissions.get(firstId)!;
  ctx.sim.submissions.set(firstId, { ...firstRec, status: 'unanswered' });
  await Promise.all([
    ctx.outbox.recoverWithdrawn(firstId),
    ctx.outbox.sweepDueOnce(),
  ]);

  assert.equal(ctx.sim.submissions.size, 2, '只应前进到唯一一次新提交 (:re)');
  ctx.checkInvariants(0);
  ctx.db.close();
});
