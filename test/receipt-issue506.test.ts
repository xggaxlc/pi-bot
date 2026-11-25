/**
 * Outbox 批回执原子性与并发恢复回归（原 #506 边界，D258）：
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 同批两条共享同一个 `receipt` 行：Stop 撤回后 Outbox 推进 `:re`；落地后同批全部成员同一瞬间盖章，零状态分裂 |
 * | 2 | 16 分钟 `stopAllWork` 撤回恢复窗口（`beforeRescan`）与后台 `sweepReceiptsOnce()` 正面并发 → 巡检跳过恢复中会话，绝不误判 exhausted |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-506-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-506-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { InboxDoc, LiveDoc } = await import('@earendil-works/pi-durable');
const { enqueueReceipt, getReceipt } = await import('../src/runtime/receipt-outbox-store.js');
const { reportBatchRequestId, reportRequestId } = await import('../src/runtime/work-ids.js');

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
  const bot = platform.store.createBot({ name: `${name}${botSeq}`, model: MODEL });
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

function seedCompletedSubagent(fx: Fixture, workId: string, completedAt: number): void {
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', ?, ?, '', 3, 0, ?, ?, ?, NULL, '{}')`,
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
    );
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

function exhaustedNotes(fx: Fixture): string[] {
  return submissionsOf(fx)
    .map((submission) => submission.requestId ?? '')
    .filter((requestId) => requestId.startsWith('report-exhausted:'));
}

async function landQueued(fx: Fixture, requestId: string, text: string): Promise<void> {
  const id = submissionIdOf(fx, requestId);
  assert.ok(id !== undefined, `排队项 ${requestId} 应该在`);
  await platform.harnessInstance.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, fx.dmId as never);
    const items = inbox.items as unknown as Array<{ id: number }>;
    const index = items.findIndex((item) => String(item.id) === String(id));
    assert.ok(index >= 0);
    const entry = await tx.appendEntry(fx.dmId as never, {
      kind: 'app.bot-message',
      data: {
        from: fx.botId,
        to: fx.botId,
        text,
        direction: 'reply',
        at: Date.now(),
      },
      model: [{ role: 'user', content: [{ type: 'text', text }] }],
    } as never);
    tx.placeSubmission(id as never, entry.id);
    items.splice(index, 1);
  }, ctx);
}

test('边界 1：一批两条共享同一个 Outbox 批回执，Stop 撤回后推进 `:re` 落地并原子盖章全部成员', async () => {
  const fx = await fixture('Issue506Batch');
  const first = 'sa-506-batch-1';
  const second = 'sa-506-batch-2';
  const completedAt = Date.now() - 20 * 60_000;
  await fakeRunning(fx.dmId);
  seedCompletedSubagent(fx, first, completedAt);
  seedCompletedSubagent(fx, second, completedAt + 1_000);

  const batchId = reportBatchRequestId(fx.dmKey, completedAt);
  enqueueReceipt(platform.db.db, {
    id: batchId,
    kind: 'batch',
    conversationId: fx.dmKey,
    workIds: [first, second],
    createdAt: completedAt,
    now: completedAt,
  });

  await platform.flushReceiptBatches();
  assert.equal(submissionIdOf(fx, batchId) !== undefined, true, '批回执已入队');

  // Stop 撤回整批：Outbox 推进到 `:re`，不拆批、不消耗故障配额
  await platform.abortThread(fx.dmKey);
  const retryId = `${batchId}:re`;
  const row = getReceipt(platform.db.db, batchId)!;
  assert.equal(row.activeRequestId, retryId);
  assert.equal(row.attemptSeq, 1);
  assert.equal(row.failureRetries, 0);
  assert.equal(submissionsOf(fx).find((s) => s.requestId === retryId)?.status, 'queued');

  await landQueued(fx, retryId, '[本窗口 2 项回执]');
  await platform.sweepReceiptsOnce();

  assert.equal(getReceipt(platform.db.db, batchId)?.status, 'delivered');
  assert.ok(deliveredAtOf(first) !== null);
  assert.equal(deliveredAtOf(second), deliveredAtOf(first), '整批所有成员同一次原子盖章');
  assert.deepEqual(exhaustedNotes(fx), [], '绝不写没能送到 note');
});

test('边界 2：超 15 分钟 stopAllWork 恢复窗口与并发 sweepReceiptsOnce() 正面交错 → 巡检跳过保护会话，不误判 exhausted', async () => {
  const fx = await fixture('Issue506Stale');
  const workId = 'sa-506-stale';
  const completedAt = Date.now() - 20 * 60_000;
  await fakeRunning(fx.dmId);
  seedCompletedSubagent(fx, workId, completedAt);
  const receiptId = reportRequestId(workId);
  enqueueReceipt(platform.db.db, {
    id: receiptId,
    kind: 'subagent',
    conversationId: fx.dmKey,
    workIds: [workId],
    createdAt: completedAt,
    now: completedAt,
  });

  await platform.flushReceiptBatches();
  assert.equal(submissionIdOf(fx, receiptId) !== undefined, true);

  let sweepInsideRecoverySkipped = 0;
  await platform.stopAllWork(fx.botId, {
    conversationId: fx.dmKey,
    beforeRescan: async () => {
      // 此时 abortWithQueueRecovery 刚把回执从队列撤到内存 withdrawn，requeueWithdrawn 还没跑：
      // 并发巡检必须看到 isConversationRecovering=true 而跳过，绝不能此刻把它判死或重复重交。
      platform.db.db.prepare('UPDATE receipts SET next_check_at = 0 WHERE id = ?').run(receiptId);
      const outcome = await platform.sweepReceiptsOnce();
      sweepInsideRecoverySkipped = outcome.skippedItems ?? 0;
    },
  });

  assert.ok(sweepInsideRecoverySkipped >= 1, '恢复保护窗口内巡检必须跳过该会话');
  const after = getReceipt(platform.db.db, receiptId)!;
  assert.equal(after.status, 'pending');
  assert.equal(after.attemptSeq, 1);
  assert.equal(after.failureRetries, 0);
  assert.equal(after.activeRequestId, `${receiptId}:re`);
  assert.equal(submissionsOf(fx).find((s) => s.requestId === `${receiptId}:re`)?.status, 'queued');
  assert.deepEqual(exhaustedNotes(fx), []);
});
