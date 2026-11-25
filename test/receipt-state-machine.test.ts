/**
 * Outbox 真状态机端到端与 5 类潜伏同构 Bug 回归测试（D258，真 Platform + 真 SQLite + 真 pi-durable）。
 *
 * 覆盖：
 * - 1–7：原端到端场景全部迁到 Outbox 持久化验证（queued 不判死、exhausted 迟到落地治愈、终态不可逆、Stop 撤回恢复）
 * - 8：#510 / Sibling 1 — `work-batch` 被 Stop 撤回后整体原子恢复，不拆单
 * - 9：Sibling 2 — `deliverTerminal` 重放时队列里已有/已送达提交，绝不重复投递也绝不误杀在途项
 * - 10：Sibling 3 — 连续 10 次 Stop（超旧副本上限 8）照常恢复，`failure_retries` 始终为 0
 * - 11：Sibling 4 — 16 分钟 `abortThread` 与并发 `sweepReceiptsOnce()`（`runWithRecovery` 护栏 + `stop_recovery` 豁免 15 分钟）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-sm-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-sm-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { InboxDoc, LiveDoc } = await import('@earendil-works/pi-durable');
const { RECEIPT_GIVE_UP_MS } = await import('../src/runtime/delivery-sweep.js');
const {
  enqueueReceipt,
  getReceipt,
  migrateLegacyReceiptsToOutbox,
} = await import('../src/runtime/receipt-outbox-store.js');
const { reportBatchRequestId, subagentReportRequestId } = await import('../src/runtime/work-ids.js');

type QueuedSubmission = import('../src/contracts/thread.js').QueuedSubmission;

const ctx = BACKGROUND_CONTEXT;
const MODEL = { provider: 'pi-test', modelId: 'test-plain' };

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

interface Fixture {
  botId: string;
  dmKey: string;
  dmId: number;
}

let botSeq = 0;

async function fixture(name: string): Promise<Fixture> {
  botSeq += 1;
  const bot = platform.store.createBot({ name: `${name}-${botSeq}`, model: MODEL });
  const dm = await platform.ensureDmThread(bot.id);
  return { botId: bot.id, dmKey: String(dm.id), dmId: Number(dm.id) };
}

async function fakeRunning(dmId: number): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, dmId as never);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
  assert.equal((await platform.liveState(String(dmId))).running, true);
}

function seedCompletedSubagent(
  fx: Fixture,
  workId: string,
  completedAt: number,
  options?: { meta?: Record<string, unknown>; enqueue?: boolean },
): string {
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', ?, ?, '', 3, 0, ?, ?, ?, NULL, ?)`,
    )
    .run(
      workId,
      fx.botId,
      fx.botId,
      fx.dmKey,
      `分身 ${workId}`,
      '真实路径：分身跑完了，回执该进父会话。',
      completedAt,
      completedAt,
      completedAt,
      JSON.stringify(options?.meta ?? {}),
    );
  const receiptId = subagentReportRequestId(workId);
  if (options?.enqueue !== false) {
    enqueueReceipt(platform.db.db, {
      id: receiptId,
      kind: 'subagent',
      conversationId: fx.dmKey,
      workIds: [workId],
      createdAt: completedAt,
      now: completedAt,
    });
  }
  return receiptId;
}

function ageReceipt(receiptId: string, minutesAgo: number): void {
  const ts = Date.now() - minutesAgo * 60_000;
  platform.db.db
    .prepare('UPDATE receipts SET created_at = ?, next_check_at = ? WHERE id = ?')
    .run(ts, Date.now() - 1, receiptId);
}

/** 把 `exhausted` 行的迟到落地观察窗口推到已到点（收窗那一拍由下一次巡检做）。 */
function expireLateLandingWatch(receiptId: string): void {
  platform.db.db
    .prepare("UPDATE receipts SET next_check_at = ? WHERE id = ? AND status = 'exhausted'")
    .run(Date.now() - 1, receiptId);
}

function deliveredAtOf(workId: string): number | null {
  const row = platform.db.db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get(workId) as {
    delivered_at: unknown;
  };
  return row.delivered_at == null ? null : Number(row.delivered_at);
}

function submissionsOf(fx: Fixture): Array<{ id: number; requestId?: string; status?: string }> {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const rows = db
      .prepare(
        "SELECT id, json_extract(request_id, '$') AS requestId, status FROM submissions WHERE conversation_id = ? ORDER BY id",
      )
      .all(fx.dmId) as unknown as Array<{ id: number; requestId: string | null; status: string }>;
    return rows.map((row) => ({
      id: Number(row.id),
      ...(row.requestId === null || row.requestId === '' ? {} : { requestId: String(row.requestId) }),
      status: row.status,
    }));
  } finally {
    db.close();
  }
}

function submissionIdOf(fx: Fixture, requestId: string): number | undefined {
  return submissionsOf(fx).find((submission) => submission.requestId === requestId)?.id;
}

function submissionOf(fx: Fixture, requestId: string): { id: number; status?: string } | undefined {
  return submissionsOf(fx).find((submission) => submission.requestId === requestId);
}

function exhaustedNotes(fx: Fixture): string[] {
  return submissionsOf(fx)
    .map((submission) => submission.requestId ?? '')
    .filter((requestId) => requestId.startsWith('report-exhausted:'));
}

async function queuePlainInput(fx: Fixture, text: string, dataExtra?: Record<string, unknown>, kind = 'app.chat'): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  const submission = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text }],
      whenBusy: 'followUp',
      entry: { kind, data: { text, at: Date.now(), ...dataExtra } } as never,
    },
    ctx,
  );
  return Number(submission.id);
}

async function queueTracked(fx: Fixture, requestId: string, workId: string): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  const submission = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: `[分身 #${workId} 完成] 回执正文` }],
      whenBusy: 'followUp',
      requestId,
      entry: {
        kind: 'app.bot-message',
        data: {
          from: fx.botId,
          to: fx.botId,
          text: '回执正文',
          direction: 'reply',
          taskId: workId,
          notice: 'subagent-done',
          at: Date.now(),
        },
      } as never,
    },
    ctx,
  );
  return Number(submission.id);
}

async function landQueued(fx: Fixture, requestId: string, workId: string): Promise<void> {
  const id = submissionIdOf(fx, requestId);
  assert.ok(id !== undefined, `排队项 ${requestId} 应该在`);
  await platform.harnessInstance.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, fx.dmId as never);
    const items = inbox.items as unknown as Array<{ id: number }>;
    const index = items.findIndex((item) => String(item.id) === String(id));
    assert.ok(index >= 0, '排队项还在 inbox 里');
    const entry = await tx.appendEntry(fx.dmId as never, {
      kind: 'app.bot-message',
      data: {
        from: fx.botId,
        to: fx.botId,
        text: `[分身 #${workId} 完成] 回执正文`,
        direction: 'reply',
        taskId: workId,
        notice: 'subagent-done',
        roundStatus: 'done',
        at: Date.now(),
      },
      model: [{ role: 'user', content: [{ type: 'text', text: `[分身 #${workId} 完成] 回执正文` }] }],
    } as never);
    tx.placeSubmission(id as never, entry.id);
    items.splice(index, 1);
  }, ctx);
}

async function queue(fx: Fixture): Promise<QueuedSubmission[]> {
  return (await platform.liveState(fx.dmKey)).queue;
}

async function queueTexts(fx: Fixture): Promise<string[]> {
  return (await queue(fx)).map((item) => item.text);
}

test('1. 排队中的 `:re` 到 15 分钟不判死；落地之后才算送达，且不写「没能送到」', async () => {
  const fx = await fixture('ReceiptStateQueued');
  const workId = 'sa-state-queued';
  await fakeRunning(fx.dmId);
  const receiptId = seedCompletedSubagent(fx, workId, Date.now() - 60_000);

  await queuePlainInput(fx, '用户自己还没发出去的那句话', { author: 'user' });
  await platform.flushReceiptBatches();

  const firstId = submissionIdOf(fx, receiptId);
  assert.ok(firstId !== undefined);
  assert.equal(deliveredAtOf(workId), null);
  const queuedReceipt = (await queue(fx)).find((item) => item.text.includes('真实路径：分身跑完了'));
  assert.equal(queuedReceipt?.origin, 'bot');
  assert.equal(queuedReceipt?.notice, 'subagent-done');

  // 非 Stop 外部失败：原提交死亡，8 分钟后 sweep 按故障重交走 `:re`
  await platform.harnessInstance.abortSubmission(firstId as never, ctx, fx.dmId);
  ageReceipt(receiptId, 8);
  await platform.sweepReceiptsOnce();
  const afterRetry = getReceipt(platform.db.db, receiptId)!;
  assert.equal(afterRetry.activeRequestId, `${receiptId}:re`);
  assert.equal(afterRetry.failureRetries, 1);

  // 16 分钟：`:re` 仍在队列中 → 绝不判死，用户消息不动
  ageReceipt(receiptId, 16);
  await platform.sweepReceiptsOnce();
  assert.equal(getReceipt(platform.db.db, receiptId)?.status, 'pending');
  assert.equal(deliveredAtOf(workId), null);
  assert.deepEqual(exhaustedNotes(fx), []);
  assert.ok((await queueTexts(fx)).includes('用户自己还没发出去的那句话'));

  await landQueued(fx, `${receiptId}:re`, workId);
  ageReceipt(receiptId, 20);
  await platform.sweepReceiptsOnce();
  assert.equal(getReceipt(platform.db.db, receiptId)?.status, 'delivered');
  assert.ok((deliveredAtOf(workId) ?? 0) > 0);
  assert.deepEqual(exhaustedNotes(fx), []);
});

test('2. 迁移上来的 24h 内历史 `exhausted` 行，`:re` 后来进转录 → 启动对账一次滚回 delivered', async () => {
  const fx = await fixture('ReceiptStateRollback');
  const workId = 'sa-state-rollback';
  const requestId = `subagent-report:${workId}:re`;
  await fakeRunning(fx.dmId);
  seedCompletedSubagent(fx, workId, Date.now() - 20 * 60_000, {
    enqueue: false,
    meta: { receipt: 'exhausted', receipt_id: requestId, receipt_attempts: 1 },
  });
  await queueTracked(fx, requestId, workId);
  await landQueued(fx, requestId, workId);

  migrateLegacyReceiptsToOutbox(platform.db.db, { now: Date.now() });
  await (platform as unknown as { workRuntime: { reconcileLegacyReceipts(): Promise<unknown> } }).workRuntime.reconcileLegacyReceipts();

  assert.equal(getReceipt(platform.db.db, subagentReportRequestId(workId))?.status, 'delivered');
  assert.ok((deliveredAtOf(workId) ?? 0) > 0);
  assert.deepEqual(exhaustedNotes(fx), []);

  const stampedAt = deliveredAtOf(workId);
  await platform.sweepReceiptsOnce();
  assert.equal(deliveredAtOf(workId), stampedAt);
});

test('3. `exhausted` 一旦落定就不再重交也不多写 note', async () => {
  const fx = await fixture('ReceiptStateTerminal');
  const workId = 'sa-state-terminal';
  const receiptId = seedCompletedSubagent(fx, workId, Date.now() - 30 * 60_000);
  platform.db.db.prepare("UPDATE receipts SET status = 'exhausted' WHERE id = ?").run(receiptId);
  const before = submissionsOf(fx).length;

  await platform.sweepReceiptsOnce();
  await platform.sweepReceiptsOnce();

  assert.equal(submissionsOf(fx).length, before);
  assert.deepEqual(exhaustedNotes(fx), []);
  assert.equal(getReceipt(platform.db.db, receiptId)?.status, 'exhausted');
});

test('4. 非恢复死于 `:re`（failure_retries=1）：满 15 分钟判 exhausted，收窗时才写唯一一条 note，别人消息不动', async () => {
  const fx = await fixture('ReceiptStateExhausted');
  const workId = 'sa-state-ex';
  await fakeRunning(fx.dmId);
  const receiptId = seedCompletedSubagent(fx, workId, Date.now() - 20 * 60_000);
  await queuePlainInput(fx, '用户自己还没发出去的那句话', { author: 'user' });

  const retryId = `${receiptId}:re`;
  platform.db.db
    .prepare(
      'UPDATE receipts SET attempt_seq = 1, active_request_id = ?, failure_retries = 1, next_check_at = ? WHERE id = ?',
    )
    .run(retryId, Date.now() - 1, receiptId);
  const retrySubId = await queueTracked(fx, retryId, workId);
  await platform.harnessInstance.abortSubmission(retrySubId as never, ctx, fx.dmId);

  await platform.sweepReceiptsOnce();
  const judged = getReceipt(platform.db.db, receiptId)!;
  assert.equal(judged.status, 'exhausted');
  // 判死那一拍**不写** note：先进迟到落地观察窗口。那几拍里那条记录真进了转录，这一判就是错的，
  // 写了就变成 #499（提示与真实送达的回执同时在时间线里）且撤不回来。
  assert.deepEqual(exhaustedNotes(fx), []);
  assert.ok((judged.nextCheckAt ?? 0) > Date.now(), '判死即进迟到落地观察窗口');
  assert.ok((await queueTexts(fx)).includes('用户自己还没发出去的那句话'));

  const after = submissionsOf(fx).length;
  await platform.sweepReceiptsOnce();
  assert.equal(submissionsOf(fx).length, after, '窗口内只读底座、不重交');
  assert.deepEqual(exhaustedNotes(fx), []);

  // 收窗：窗口到点且确实没落地 → 写唯一一条「没能送到」，并彻底退出扫描。
  expireLateLandingWatch(receiptId);
  await platform.sweepReceiptsOnce();
  assert.equal(exhaustedNotes(fx).length, 1);
  assert.equal(getReceipt(platform.db.db, receiptId)?.status, 'exhausted');
  assert.equal(getReceipt(platform.db.db, receiptId)?.nextCheckAt, null, '收窗后彻底退出扫描');

  // 再扫几拍：不重交、不再写第二条（扫描有界，收过窗的行不会再被读一次底座）。
  const settled = submissionsOf(fx).length;
  await platform.sweepReceiptsOnce();
  await platform.sweepReceiptsOnce();
  assert.equal(submissionsOf(fx).length, settled);
  assert.equal(exhaustedNotes(fx).length, 1);
});

test('5. 停止 → Stop 恢复 → 后续送达：推进到 :re、failure_retries=0、过 16 分钟排队不判死、最终原子盖章', async () => {
  const fx = await fixture('ReceiptRequeueDelivered');
  const workId = 'sa-requeue-delivered';
  await fakeRunning(fx.dmId);
  const receiptId = seedCompletedSubagent(fx, workId, Date.now() - 60_000);

  await platform.flushReceiptBatches();
  assert.ok(submissionIdOf(fx, receiptId) !== undefined);

  await platform.abortThread(fx.dmKey);
  const mid = getReceipt(platform.db.db, receiptId)!;
  assert.equal(submissionOf(fx, receiptId)?.status, 'unanswered');
  assert.equal(mid.attemptSeq, 1);
  assert.equal(mid.failureRetries, 0);
  assert.equal(mid.activeRequestId, `${receiptId}:re`);

  ageReceipt(receiptId, 16);
  await platform.sweepReceiptsOnce();
  assert.equal(getReceipt(platform.db.db, receiptId)?.status, 'pending');
  assert.equal(deliveredAtOf(workId), null);
  assert.deepEqual(exhaustedNotes(fx), []);

  await landQueued(fx, `${receiptId}:re`, workId);
  await platform.sweepReceiptsOnce();
  assert.equal(getReceipt(platform.db.db, receiptId)?.status, 'delivered');
  assert.ok((deliveredAtOf(workId) ?? 0) > 0);
  assert.deepEqual(await queueTexts(fx), []);
});

test('6. Stop 恢复出来的新提交也遭无恢复死亡且重交也死 → 满 15 分钟正常判 exhausted', async () => {
  const fx = await fixture('ReceiptRequeueExhausted');
  const workId = 'sa-requeue-exhausted';
  await fakeRunning(fx.dmId);
  const receiptId = seedCompletedSubagent(fx, workId, Date.now() - 60_000);
  await platform.flushReceiptBatches();
  await platform.abortThread(fx.dmKey);

  const subRe = submissionIdOf(fx, `${receiptId}:re`);
  assert.ok(subRe !== undefined);
  await platform.harnessInstance.abortSubmission(subRe as never, ctx, fx.dmId);

  // Stop 没消耗故障配额：8 分钟（< 15m）内死掉后巡检还会用 `:a2` 做唯一一次故障抢救
  ageReceipt(receiptId, 8);
  await platform.sweepReceiptsOnce();
  assert.equal(getReceipt(platform.db.db, receiptId)?.activeRequestId, `${receiptId}:a2`);
  assert.equal(getReceipt(platform.db.db, receiptId)?.failureRetries, 1);

  // 这一次故障重交 `:a2` 也死了，再满 15 分钟 → 才正式 exhausted
  const subA2 = submissionIdOf(fx, `${receiptId}:a2`);
  assert.ok(subA2 !== undefined);
  await platform.harnessInstance.abortSubmission(subA2 as never, ctx, fx.dmId);
  ageReceipt(receiptId, 17);
  await platform.sweepReceiptsOnce();

  assert.equal(getReceipt(platform.db.db, receiptId)?.status, 'exhausted');
  assert.equal(deliveredAtOf(workId), null);
  assert.deepEqual(exhaustedNotes(fx), [], '判死那一拍不写 note（先进迟到落地观察窗口）');
  expireLateLandingWatch(receiptId);
  await platform.sweepReceiptsOnce();
  assert.equal(exhaustedNotes(fx).length, 1, '收窗时才写唯一一条「没能送到」');
});

test('7. 已经 delivered 的回执不受后续用户 Stop 或队列消息干扰', async () => {
  const fx = await fixture('ReceiptRequeueAfterDelivery');
  const workId = 'sa-requeue-after-delivery';
  await fakeRunning(fx.dmId);
  const receiptId = seedCompletedSubagent(fx, workId, Date.now() - 60_000);
  await platform.flushReceiptBatches();
  await landQueued(fx, receiptId, workId);
  ageReceipt(receiptId, 1);
  await platform.sweepReceiptsOnce();
  const stampedAt = deliveredAtOf(workId);
  assert.ok(stampedAt !== null);

  await fakeRunning(fx.dmId);
  await queuePlainInput(fx, '用户自己还没发出去的那句话', { author: 'user' });
  await platform.abortThread(fx.dmKey);

  assert.equal(getReceipt(platform.db.db, receiptId)?.attemptSeq, 0);
  assert.equal(deliveredAtOf(workId), stampedAt);
  assert.ok((await queueTexts(fx)).includes('用户自己还没发出去的那句话'));
});

// ------------------------------------------------------------------ 5 类潜伏同构 Bug 回归

test('8. Sibling 1：`work-batch` 批量回执被 Stop 撤回时按整批以 `:re` 恢复，绝不拆回单条', async () => {
  const fx = await fixture('SiblingBatchStop');
  const t0 = Date.now() - 60_000;
  seedCompletedSubagent(fx, 'batch-s1', t0, { enqueue: false });
  seedCompletedSubagent(fx, 'batch-s2', t0 + 1_000, { enqueue: false });
  const batchId = reportBatchRequestId(fx.dmKey, t0);
  enqueueReceipt(platform.db.db, {
    id: batchId,
    kind: 'batch',
    conversationId: fx.dmKey,
    workIds: ['batch-s1', 'batch-s2'],
    createdAt: t0,
    now: t0,
  });

  await fakeRunning(fx.dmId);
  await platform.flushReceiptBatches();
  await platform.abortThread(fx.dmKey);

  const r = getReceipt(platform.db.db, batchId)!;
  assert.equal(r.attemptSeq, 1);
  assert.equal(r.activeRequestId, `${batchId}:re`);
  assert.equal(r.failureRetries, 0);
  const q = await queue(fx);
  assert.equal(q.length, 1);
  assert.equal(q[0]!.notice, 'work-batch');
});

test('9. Sibling 2：`initial` / `deliverTerminal` 重放时队列已存在或已送达提交，绝不误杀在途项也不发第二条', async () => {
  const fx = await fixture('SiblingReplay');
  const workId = 'sa-replay-1';
  const receiptId = seedCompletedSubagent(fx, workId, Date.now() - 30_000);
  await fakeRunning(fx.dmId);

  const outbox = (platform as unknown as {
    workRuntime: { outbox: { reconcile(id: string, trigger: string): Promise<string> } };
  }).workRuntime.outbox;

  const firstOutcome = await outbox.reconcile(receiptId, 'initial');
  assert.equal(firstOutcome, 'waited');
  const subCount = submissionsOf(fx).filter((s) => s.requestId?.startsWith(receiptId)).length;
  assert.equal(subCount, 1);

  const secondOutcome = await outbox.reconcile(receiptId, 'initial');
  assert.equal(secondOutcome, 'waited');
  assert.equal(submissionsOf(fx).filter((s) => s.requestId?.startsWith(receiptId)).length, 1, '绝不重复提交');
  assert.equal(submissionsOf(fx).find((s) => s.requestId === receiptId)?.status, 'queued', '在途排队项不被误杀');
});

test('10. Sibling 3：连续 10 次 abortThread 突破原副本上限 8 → attemptSeq=10 (:a10)，failureRetries 仍为 0', async () => {
  const fx = await fixture('Sibling10Stops');
  const workId = 'sa-10stops';
  const receiptId = seedCompletedSubagent(fx, workId, Date.now() - 60_000);
  await fakeRunning(fx.dmId);
  await platform.flushReceiptBatches();

  for (let i = 1; i <= 10; i += 1) {
    await platform.abortThread(fx.dmKey);
    const r = getReceipt(platform.db.db, receiptId)!;
    assert.equal(r.attemptSeq, i);
    assert.equal(r.failureRetries, 0);
    assert.equal(r.status, 'pending');
  }
  assert.equal(getReceipt(platform.db.db, receiptId)?.activeRequestId, `${receiptId}:a10`);
  assert.equal((await queueTexts(fx)).length, 1);
});

test('11. Sibling 4：16 分钟 stop_recovery（即使 createdAt 超 15m）也无损推进恢复而不判 timeout/exhausted', async () => {
  const fx = await fixture('Sibling16mStop');
  const workId = 'sa-16m-stop';
  const receiptId = seedCompletedSubagent(fx, workId, Date.now() - 60_000);
  await fakeRunning(fx.dmId);
  await platform.flushReceiptBatches();

  // 把 created_at 拨回 16 分钟前，再执行用户 abortThread
  platform.db.db
    .prepare('UPDATE receipts SET created_at = ? WHERE id = ?')
    .run(Date.now() - RECEIPT_GIVE_UP_MS - 60_000, receiptId);

  await platform.abortThread(fx.dmKey);
  const r = getReceipt(platform.db.db, receiptId)!;
  assert.equal(r.status, 'pending');
  assert.equal(r.attemptSeq, 1);
  assert.equal(r.failureRetries, 0);
  assert.equal(r.activeRequestId, `${receiptId}:re`);
  assert.deepEqual(exhaustedNotes(fx), []);
});

test('12. 运行期判死后迟到落地（#499 现场）：窗口内 entry 进转录 → 下一拍 sweep 回滚成 delivered，不重交也不写「没能送到」', async () => {
  const fx = await fixture('ReceiptLateLanding');
  const workId = 'sa-late-landing';
  await fakeRunning(fx.dmId);
  const receiptId = seedCompletedSubagent(fx, workId, Date.now() - 20 * 60_000);

  // 判死那一拍底座里读不到这条记录（读 / 写可见性竞态）→ 满 15 分钟走 timeout 判 exhausted
  ageReceipt(receiptId, 20);
  await platform.sweepReceiptsOnce();
  const judged = getReceipt(platform.db.db, receiptId)!;
  assert.equal(judged.status, 'exhausted');
  assert.ok((judged.nextCheckAt ?? 0) > Date.now(), '判死即进观察窗口');
  assert.deepEqual(exhaustedNotes(fx), [], '判死那一拍不写「没能送到」');
  assert.equal(deliveredAtOf(workId), null);

  // 十几秒之后那条记录才真的进转录（原 id 上出现 entry）：账本还停在 exhausted
  await queueTracked(fx, receiptId, workId);
  await landQueued(fx, receiptId, workId);

  // 下一拍 sweep：窗口内复查命中 entry → 回滚成 delivered（成员一并盖章），note 一个字都不写
  await platform.sweepReceiptsOnce();
  assert.equal(getReceipt(platform.db.db, receiptId)?.status, 'delivered');
  assert.ok((deliveredAtOf(workId) ?? 0) > 0, '回滚时成员行一并盖章');
  assert.deepEqual(exhaustedNotes(fx), [], '回滚后不许残留「没能送到」');

  // 终态吸收：再扫、再把窗口拨到过期也翻不动它，也不重交
  const settled = submissionsOf(fx).length;
  expireLateLandingWatch(receiptId);
  await platform.sweepReceiptsOnce();
  await platform.sweepReceiptsOnce();
  assert.equal(getReceipt(platform.db.db, receiptId)?.status, 'delivered');
  assert.equal(submissionsOf(fx).length, settled);
  assert.deepEqual(exhaustedNotes(fx), []);
});
