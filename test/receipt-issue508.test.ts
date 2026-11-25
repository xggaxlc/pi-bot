/**
 * #508 回归（D258 Outbox 版）：
 * 1. Outbox 已 CAS 推进 `attempt_seq = 1`（`:re`）却崩在 `submit` 之前：下一拍巡检按 `active_request_id` 补交，落地后整批成员一并盖章。
 * 2. 从旧版升级上来的混态按行盖章批（首行已有 `delivered_at + receipt_copies`，次行未盖章）：通过一次迁移 + 遗留对账整批自愈为 `delivered`。
 * 3. 升级前在途 `receipt-copy:` 正在队列中：启动 `reconcileLegacyReceipts()` 直接收编为唯一活跃提交，不误杀也不重复提交。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-508-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-508-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { InboxDoc, LiveDoc } = await import('@earendil-works/pi-durable');
const {
  advanceReceiptAttempt,
  enqueueReceipt,
  getReceipt,
  migrateLegacyReceiptsToOutbox,
} = await import('../src/runtime/receipt-outbox-store.js');
const workIds = await import('../src/runtime/work-ids.js');
const { RECEIPT_GIVE_UP_MS } = await import('../src/runtime/delivery-sweep.js');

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
  const fx = { botId: bot.id, dmKey: String(dm.id), dmId: Number(dm.id) };
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, fx.dmId as never);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
  assert.equal((await platform.liveState(fx.dmKey)).running, true);
  return fx;
}

function seedWork(input: {
  id: string;
  owner: string;
  origin: string;
  completedAt: number;
  deliveredAt?: number;
  meta?: Record<string, unknown>;
}): void {
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', ?, '回执正文', '', 2, 0, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.owner,
      input.owner,
      input.origin,
      `分身 ${input.id}`,
      input.completedAt,
      input.completedAt,
      input.completedAt,
      input.deliveredAt ?? null,
      JSON.stringify(input.meta ?? {}),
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

function submissionOf(fx: Fixture, requestId: string): { id: number; status?: string } | undefined {
  return submissionsOf(fx).find((submission) => submission.requestId === requestId);
}

function exhaustedNotes(fx: Fixture): string[] {
  return submissionsOf(fx)
    .map((submission) => submission.requestId ?? '')
    .filter((requestId) => requestId.startsWith(workIds.REPORT_EXHAUSTED_PREFIX));
}

async function queueBotMessage(fx: Fixture, input: { requestId?: string; workId: string; text: string }): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  const submission = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: input.text }],
      whenBusy: 'followUp',
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      entry: {
        kind: 'app.bot-message',
        data: {
          from: fx.botId,
          to: fx.botId,
          text: input.text,
          direction: 'reply',
          taskId: input.workId,
          notice: 'subagent-done',
          at: Date.now(),
        },
      } as never,
    },
    ctx,
  );
  return Number(submission.id);
}

async function land(fx: Fixture, id: number, workId: string): Promise<void> {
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
        text: `［分身 #${workId} 完成] 回执正文`,
        direction: 'reply',
        taskId: workId,
        notice: 'subagent-done',
        roundStatus: 'done',
        at: Date.now(),
      },
      model: [{ role: 'user', content: [{ type: 'text', text: '回执正文' }] }],
    } as never);
    tx.placeSubmission(id as never, entry.id);
    items.splice(index, 1);
  }, ctx);
}

test('1. 已推进 `:re` 却崩在 submit 之前：下一拍 sweep 按唯一 `active_request_id` 补交 `:re`，落地后全员盖章', async () => {
  const fx = await fixture('Receipt508Claimed');
  const base = workIds.reportBatchRequestId('50801', 0);
  const retry = workIds.receiptRetryRequestId(base);
  const head = 'sa-508-claimed-a';
  const mate = 'sa-508-claimed-b';
  const t0 = Date.now() - 60_000;

  seedWork({ id: head, owner: fx.botId, origin: fx.dmKey, completedAt: t0 });
  seedWork({ id: mate, owner: fx.botId, origin: fx.dmKey, completedAt: t0 + 1 });
  enqueueReceipt(platform.db.db, {
    id: base,
    kind: 'batch',
    conversationId: fx.dmKey,
    workIds: [head, mate],
    createdAt: t0,
    now: t0,
  });
  // 模拟进程在 CAS 推进到 `:re` 后、submit 之前崩溃
  assert.equal(
    advanceReceiptAttempt(platform.db.db, {
      receiptId: base,
      expectedAttemptSeq: 0,
      nextAttemptSeq: 1,
      nextRequestId: retry,
      incrementFailureRetry: true,
      now: t0 + 10_000,
    }),
    true,
  );

  await platform.sweepReceiptsOnce();

  const retryRecord = submissionOf(fx, retry);
  assert.ok(retryRecord, '已推进的 `:re` 必须真的交出去');
  assert.equal(retryRecord!.status, 'queued');

  await land(fx, retryRecord!.id, head);
  platform.db.db.prepare('UPDATE receipts SET next_check_at = 0 WHERE id = ?').run(base);
  await platform.sweepReceiptsOnce();

  assert.equal(getReceipt(platform.db.db, base)?.status, 'delivered');
  assert.equal(typeof deliveredAtOf(head), 'number');
  assert.equal(deliveredAtOf(mate), deliveredAtOf(head));
  assert.deepEqual(exhaustedNotes(fx), []);
});

test('2. 升级遗留批（成员 A 已盖章并带 `receipt_copies`，成员 B 未盖章）：迁入 Outbox 后整批自愈为 delivered', async () => {
  const fx = await fixture('Receipt508Upgrade');
  const base = workIds.reportBatchRequestId('50802', 0);
  const stamped = 'sa-508-upgrade-a';
  const pending = 'sa-508-upgrade-b';
  const t0 = Date.now() - RECEIPT_GIVE_UP_MS - 60_000;

  const copyId = `receipt-copy:${stamped}:777`;
  const subId = await queueBotMessage(fx, { requestId: copyId, workId: stamped, text: '已落地旧副本' });
  await land(fx, subId, stamped);

  seedWork({
    id: stamped,
    owner: fx.botId,
    origin: fx.dmKey,
    completedAt: t0,
    deliveredAt: t0 + 1_000,
    meta: { receipt: 'required', receipt_id: base, receipt_copies: [copyId] },
  });
  seedWork({
    id: pending,
    owner: fx.botId,
    origin: fx.dmKey,
    completedAt: t0 + 1,
    meta: { receipt: 'required', receipt_id: base },
  });

  const mig = migrateLegacyReceiptsToOutbox(platform.db.db, { now: Date.now() });
  assert.equal(mig.healedMembers, 1, '未盖章成员在迁移事务内立即自愈');
  await platform.sweepReceiptsOnce();

  assert.equal(typeof deliveredAtOf(pending), 'number');
  assert.equal(getReceipt(platform.db.db, base)?.status, 'delivered');
  assert.deepEqual(exhaustedNotes(fx), []);
});

test('3. 升级前在途 `receipt-copy:` 还在排队：迁移后由启动对账收编为唯一活跃提交，随后 Stop 推进 `:a2`', async () => {
  const fx = await fixture('Receipt508Adopt');
  const base = workIds.reportBatchRequestId('50803', 0);
  const workId = 'sa-508-adopt';
  const legacyCopy = `receipt-copy:${workId}:999`;
  const subId = await queueBotMessage(fx, { requestId: legacyCopy, workId, text: '在途旧副本' });

  seedWork({
    id: workId,
    owner: fx.botId,
    origin: fx.dmKey,
    completedAt: Date.now() - RECEIPT_GIVE_UP_MS - 60_000,
    meta: { receipt: 'required', receipt_id: base, receipt_copies: [legacyCopy] },
  });

  migrateLegacyReceiptsToOutbox(platform.db.db, { now: Date.now() });
  const recReport = await (
    platform as unknown as { workRuntime: { reconcileLegacyReceipts(): Promise<{ adopted: number }> } }
  ).workRuntime.reconcileLegacyReceipts();
  assert.equal(recReport.adopted, 1);

  const row = getReceipt(platform.db.db, base)!;
  assert.equal(row.activeRequestId, legacyCopy);
  assert.equal(submissionsOf(fx).find((s) => s.id === subId)?.status, 'queued');

  // Stop 撤回：Outbox 认出正在队列里的收编 id 并推进到 `:a2`
  await platform.abortThread(fx.dmKey);
  assert.equal(getReceipt(platform.db.db, base)?.activeRequestId, `${base}:a2`);
});
