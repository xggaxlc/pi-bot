import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import {
  LEGACY_COPY_PREFIX,
  RECEIPT_GIVE_UP_MS,
  T0,
  bindCurrentSequence,
  checkInvariants,
  db,
  dieSubmission,
  getReceipt,
  landEntry,
  runAction,
  setup,
  type Action,
} from './helpers/receipt-state-exhaustive-harness.js';

let currentSequence: readonly Action[] = [];
bindCurrentSequence({ get: () => currentSequence, set: (s) => { currentSequence = s } });

after(() => {
  db.close();
});

test('2. 定点路径（#499 现场）：判死 → 窗口内 entry 落地 → 下一拍回滚 delivered、不写 note；窗口过期则收窗写 note 并退出扫描', async () => {
  currentSequence = [];
  // 2a 窗口内落地 → 回滚
  const heal = setup(false);
  await runAction(heal, 'initial');
  await runAction(heal, 'die_active');
  await runAction(heal, 'advance_16m');
  await runAction(heal, 'sweep');
  let row = checkInvariants(heal);
  assert.equal(row.status, 'exhausted', '15 分钟 + 死记录 → 判死');
  assert.ok((row.nextCheckAt ?? 0) > heal.sim.now, '判死即进观察窗口');
  assert.deepEqual(heal.sim.notes, [], '判死那一拍不写 note');

  await runAction(heal, 'land_after_exhaust');
  row = checkInvariants(heal);
  assert.equal(row.status, 'exhausted', '落地之后、巡检之前还允许停在 exhausted（合法窗口）');
  await runAction(heal, 'sweep');
  row = checkInvariants(heal);
  assert.equal(row.status, 'delivered', '窗口内落地 → 回滚成 delivered');
  assert.equal(row.nextCheckAt, null, '回滚后不再留在扫描里');
  assert.deepEqual(heal.sim.notes, [], '回滚后一个字都不许写「没能送到」');

  // 2b 窗口过期 → 收窗写 note，之后彻底退出扫描（有界）
  currentSequence = [];
  const expire = setup(false);
  await runAction(expire, 'initial');
  await runAction(expire, 'die_active');
  await runAction(expire, 'advance_16m');
  await runAction(expire, 'sweep');
  assert.equal(expire.sim.notes.length, 0);
  await runAction(expire, 'advance_20m');
  await runAction(expire, 'sweep');
  row = checkInvariants(expire);
  assert.equal(row.status, 'exhausted');
  assert.equal(row.nextCheckAt, null, '收窗后 next_check_at 必须清掉');
  assert.equal(expire.sim.notes.length, 1, '收窗时才写唯一一条「没能送到」');

  // 窗口之外才落地：账本不再看第二眼（有界扫描的取舍），状态与 note 都不动
  const expiredRow = checkInvariants(expire);
  landEntry(expire, expiredRow.activeRequestId, expire.sim.nextSubId++);
  await runAction(expire, 'sweep');
  assert.equal(checkInvariants(expire).status, 'exhausted', '窗口外不再复查（扫描有界）');
  assert.equal(expire.sim.notes.length, 1);
});

test('3. 连续 12 次 Stop 撤回恢复 + 超过 15 分钟后的 Stop 恢复（不耗故障配额，全员原子落地）', async () => {
  currentSequence = [];
  const ctx = setup(true);
  await runAction(ctx, 'initial');

  for (let round = 1; round <= 12; round += 1) {
    if (round === 10) ctx.sim.now = T0 + RECEIPT_GIVE_UP_MS + 120_000;
    await runAction(ctx, 'stop_withdraw_active');
    const row = checkInvariants(ctx);
    assert.equal(row.attemptSeq, round);
    assert.equal(row.failureRetries, 0, 'Stop 撤回恢复绝不消耗 failure_retries');
    assert.equal(row.status, 'pending');
    assert.equal(row.withdrawnAt, null, '恢复跑完就该清掉撤回意图');
  }

  await runAction(ctx, 'land_active');
  await runAction(ctx, 'sweep');
  const finalRow = checkInvariants(ctx);
  assert.equal(finalRow.status, 'delivered');
  assert.equal(finalRow.activeRequestId, `${ctx.receiptId}:a12`);
});

test('4. 并发交错 initial + sweep + flush + stop_recovery 通过单写者互斥全序化', async () => {
  currentSequence = [];
  const ctx = setup(true);
  await Promise.all([
    ctx.outbox.reconcile(ctx.receiptId, 'initial'),
    ctx.outbox.sweepDueOnce(),
    ctx.outbox.flushPendingOnce(),
  ]);
  assert.equal(ctx.sim.submissions.size, 1, '并发三重调用只能产生 1 次提交');
  const firstId = getReceipt(db, ctx.receiptId)!.activeRequestId;

  // 把第一交置为被 Stop 撤回，同时触发 recoverWithdrawn 与 sweepDueOnce
  const first = ctx.sim.submissions.get(firstId)!;
  dieSubmission(ctx, firstId, first);
  await Promise.all([ctx.outbox.recoverWithdrawn(firstId), ctx.outbox.sweepDueOnce()]);

  assert.equal(ctx.sim.submissions.size, 2, '只应前进到唯一一次新提交 (:re)');
  checkInvariants(ctx);
});

test('5. 定点路径（#518-1 现场，6 步）：意图已落库、abort 还没跑到时巡检先读到 queued → 跨重启证据绝不许被擦掉', async () => {
  currentSequence = [];
  const ctx = setup(false);
  await runAction(ctx, 'initial');
  // Stop 落了意图，进程还没走到 abort；巡检这一拍读到 `queued`（#518-1 的窗口）。
  await runAction(ctx, 'stop_mark_withdrawn');
  let row = checkInvariants(ctx);
  assert.notEqual(row.withdrawnAt, null, '前提：意图已落库');
  await runAction(ctx, 'sweep');
  row = checkInvariants(ctx);
  assert.notEqual(row.withdrawnAt, null, '巡检读到 queued 绝不许清掉跨重启撤回证据');
  assert.equal(row.nextCheckAt, null, '带意图等待时不许被退避推走（否则重启后的巡检还要多等一拍）');

  // 随后 abort 真的打死了那条提交，且进程在恢复之前退出；过 15 分钟之后重启巡检必须按 stop_recovery 补齐。
  await runAction(ctx, 'stop_abort');
  await runAction(ctx, 'advance_16m');
  await runAction(ctx, 'sweep');
  row = checkInvariants(ctx);
  assert.equal(row.status, 'pending', '撤回不是故障：绝不许超时判死');
  assert.equal(row.attemptSeq, 1, '无损推进到 :re');
  assert.equal(row.failureRetries, 0, '不消耗故障配额');
  assert.equal(row.withdrawnAt, null, '推进后才清意图');
  assert.deepEqual(ctx.sim.notes, [], '一个字都不许写「没能送到」');
  assert.equal(ctx.sim.submissions.get(`${ctx.receiptId}:re`)?.status, 'queued');
});

test('6. 定点路径（#518-2 / #518-3）：升级遗留副本 —— 已落地就撤掉多余在途、撤回失败就留着 ID 下次启动重试', async () => {
  currentSequence = [];
  // 6a) 原件已进转录 + 旧副本还在排队 → 启动对账盖章送达，并把那条副本撤掉。
  const landed = setup(false);
  await runAction(landed, 'initial');
  await runAction(landed, 'land_active');
  await runAction(landed, 'legacy_copy');
  await runAction(landed, 'reconcile_legacy');
  let row = checkInvariants(landed);
  assert.equal(row.status, 'delivered', '原件已进转录 → 盖章送达');
  assert.equal(row.legacyCopies, null, '副本撤掉之后不许再留标记');
  const copyId = `${LEGACY_COPY_PREFIX}${landed.receiptId}:1`;
  assert.notEqual(landed.sim.submissions.get(copyId)?.status, 'queued', '多余的在途副本必须被真撤回');

  // 6b) 撤回端口抛错 → 副本 ID 必须留着，下次启动再撤（#518-3）。
  const failing = setup(false);
  await runAction(failing, 'initial');
  await runAction(failing, 'land_active');
  await runAction(failing, 'legacy_copy');
  await runAction(failing, 'toggle_withdraw_failure');
  await runAction(failing, 'reconcile_legacy');
  row = checkInvariants(failing);
  const failingCopyId = `${LEGACY_COPY_PREFIX}${failing.receiptId}:1`;
  assert.equal(row.status, 'delivered');
  assert.deepEqual(row.legacyCopies?.copies, [failingCopyId], '撤回失败绝不许把待清理的副本 ID 丢掉');
  assert.equal(failing.sim.submissions.get(failingCopyId)?.status, 'queued');

  // 下一次启动重试成功 → 副本撤掉、标记清空。
  await runAction(failing, 'toggle_withdraw_failure');
  await runAction(failing, 'reconcile_legacy');
  row = checkInvariants(failing);
  assert.equal(row.legacyCopies, null, '重试成功后清标记');
  assert.notEqual(failing.sim.submissions.get(failingCopyId)?.status, 'queued');

  // 6c) pending + 双在途（原件与副本都还排队）→ 只留最早那条收编成唯一 active，另一条撤掉。
  const adopt = setup(false);
  await runAction(adopt, 'initial');
  await runAction(adopt, 'legacy_copy');
  await runAction(adopt, 'reconcile_legacy');
  row = checkInvariants(adopt);
  assert.equal(row.status, 'pending');
  assert.equal(row.activeRequestId, adopt.receiptId, '只留最早那条（首交）在途');
  assert.equal(row.legacyCopies, null, '副本撤掉之后清标记');
  assert.equal(
    [...adopt.sim.submissions.values()].filter((record) => record.status === 'queued').length,
    1,
    '账本只允许一条在途提交',
  );
});

test('7. 定点路径（#518-4 现场）：窗口内最后一次巡检之后、截止之前落地 → 收窗前锁内终检治愈，绝不写 note', async () => {
  currentSequence = [];
  const ctx = setup(false);
  await runAction(ctx, 'initial');
  await runAction(ctx, 'die_active');
  await runAction(ctx, 'advance_16m');
  await runAction(ctx, 'sweep'); // 判死 + 开观察窗口
  let row = checkInvariants(ctx);
  assert.equal(row.status, 'exhausted');
  assert.ok((row.nextCheckAt ?? 0) > ctx.sim.now, '判死即进观察窗口');

  // 窗口内落地，但后续没有任何一拍扫到它；下一拍到来时已经过了截止时刻（#518-4 的现场）。
  await runAction(ctx, 'land_after_exhaust');
  await runAction(ctx, 'advance_20m');
  await runAction(ctx, 'sweep');
  row = checkInvariants(ctx);
  assert.equal(row.status, 'delivered', '收窗写「没能送到」之前必须先在锁内复核底座');
  assert.equal(row.nextCheckAt, null);
  assert.deepEqual(ctx.sim.notes, [], '真实回执已进转录，一个字都不许写「没能送到」');
});
