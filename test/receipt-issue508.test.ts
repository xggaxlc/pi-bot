/**
 * #508 的三条回执边界（#506 / #507 之后的第三轮复核）。三个用例都走真路径：真 Platform、真 `node:sqlite` 账本、
 * 真底座（`harness.submit` / `settleSubmission` / `placeSubmission`）、真巡检（`platform.sweepReceiptsOnce()`）。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 一批两行共用 `receipt_id`：首行已经把 `receipt_id` 认领成 `:re`（`receipt_attempts` 已是 1），进程在 `submit` 之前被杀（底座里没有 `:re` 的记录） | 这一拍巡检必须把**认领过的那把 `:re`** 交出去；不许改用同批另一行的原 id 再交一次（原 id 已死，D42 交回同一条死记录），否则这条回执永远没入队 |
 * | 2 | 从 v0.38.4 升级上来的批：副本证据挂在**已经盖章**的那一行上（旧版按行盖章），同批另一行还是 `required`，副本早已进转录 | 剩下的那一行要按共享证据判成送达（整批盖章），不许在 15 分钟之后判 `exhausted`、再念一条「没能送到」 |
 * | 3 | 同一条回执的副本还在队列里、账本也记着它（`receipt-copy:<workId>:<token>`，token 是**被撤那一条**的 id，不是这次重投的队列 id） | 清场（`supersedeQueuedReceiptCopies`）不许撤掉账本记着的副本：它还能送达（清场拿的是账本的**读取器**，不是异步之前的快照） |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-issue508-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-issue508-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { InboxDoc, LiveDoc } = await import('@earendil-works/pi-durable');
const { DatabaseSync } = await import('node:sqlite');
const { receiptStateOf, registeredReceiptCopies } = await import('../src/runtime/delivery-ledger.js');
const { supersedeQueuedReceiptCopies } = await import('../src/runtime/receipt-queue.js');
const workIds = await import('../src/runtime/work-ids.js');
const { RECEIPT_GIVE_UP_MS } = await import('../src/runtime/delivery-sweep.js');
type ReceiptStateOfRow = import('../src/runtime/delivery-ledger.js').ReceiptStateOfRow;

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
  // 父会话忙：回执交出来只会排队（用户现场就是这样），不会在边界那一刻被顺手放进转录。
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, fx.dmId as never);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
  assert.equal((await platform.liveState(fx.dmKey)).running, true, 'dm 现在是「忙」的');
  return fx;
}

interface SeedRow {
  readonly id: string;
  readonly owner: string;
  readonly origin: string;
  readonly receiptId?: string;
  readonly copies?: readonly string[];
  readonly attempts?: number;
  readonly completedAt: number;
  readonly deliveredAt?: number;
  readonly receipt?: 'required' | 'exhausted';
}

/**
 * 手写一行回执账本（正常路径由刷桶器 / 巡检写这些键；这里只摆那个状态）。
 *
 * `delivered_at` 非空 + `receipt_copies` 挂在同一行上，就是从 v0.38.4 升级上来的那张形状：旧版按行盖章，而副本
 * 只记在被撤的那一行上（#508-2）。
 */
function seedRow(row: SeedRow): void {
  const meta: Record<string, unknown> = { receipt: row.receipt ?? 'required' };
  if (row.receiptId !== undefined) meta.receipt_id = row.receiptId;
  if (row.attempts !== undefined) meta.receipt_attempts = row.attempts;
  if (row.copies !== undefined) meta.receipt_copies = [...row.copies];
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', ?, ?, '', 3, 0, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.owner,
      row.owner,
      row.origin,
      `分身 ${row.id}`,
      `真实路径：分身 ${row.id} 跑完了。`,
      row.completedAt,
      row.completedAt,
      row.completedAt,
      row.deliveredAt ?? null,
      JSON.stringify(meta),
    );
}

function rowOf(workId: string): { delivered_at: number | null; meta: string } {
  return platform.db.db.prepare('SELECT delivered_at, meta FROM work_items WHERE id = ?').get(workId) as {
    delivered_at: number | null;
    meta: string;
  };
}

function stateOf(workId: string): ReceiptStateOfRow {
  return receiptStateOf(rowOf(workId).meta);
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

async function inboxItems(fx: Fixture): Promise<Array<{ id: number; taskId?: string }>> {
  return platform.harnessInstance.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, fx.dmId as never);
    const items = inbox.items as unknown as Array<{ id: number; entry?: { data?: { taskId?: unknown } } }>;
    return items.map((item) => ({
      id: Number(item.id),
      ...(item.entry?.data?.taskId === undefined ? {} : { taskId: String(item.entry.data.taskId) }),
    }));
  }, ctx);
}

/** 交一条 `app.bot-message`（父会话忙 → 排队）。回执、匿名副本、带 id 的副本都是这个形状。 */
async function queueBotMessage(
  fx: Fixture,
  input: { requestId?: string; workId: string; text: string },
): Promise<number> {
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

/** 把队列里的这一条结算成「被撤掉」（`stop` 那一刻的形状：终态、没有 entry）。 */
async function withdraw(fx: Fixture, id: number): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, fx.dmId as never);
    const items = inbox.items as unknown as Array<{ id: number }>;
    const index = items.findIndex((item) => String(item.id) === String(id));
    assert.ok(index >= 0, `队列里应该有 ${id}`);
    tx.settleSubmission(id as never, { status: 'unanswered', reason: 'aborted' });
    items.splice(index, 1);
  }, ctx);
  assert.equal(
    submissionsOf(fx).find((submission) => submission.id === id)?.status,
    'unanswered',
    '被撤掉的那条是终态（`unanswered`，没有 entry）',
  );
}

/** 让队列里的这一条真的进转录（底座原语：`appendEntry` + `placeSubmission`）。 */
async function land(fx: Fixture, id: number, workId: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, fx.dmId as never);
    const items = inbox.items as unknown as Array<{ id: number }>;
    const index = items.findIndex((item) => String(item.id) === String(id));
    assert.ok(index >= 0, `队列里应该有 ${id}`);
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

/**
 * 「停止 → 重新入队」那条真形状的副本：先有一条被撤掉的回执，再以 `receipt-copy:<workId>:<token>` 重投，
 * **token 是被撤那一条的 id**，而重投出来的这一条拿到的是**新的**队列 id。
 */
async function requeuedCopy(
  fx: Fixture,
  workId: string,
): Promise<{ requestId: string; withdrawnId: number; copyId: number }> {
  const withdrawnId = await queueBotMessage(fx, { workId, text: `［分身 #${workId} 完成] 回执正文（会被撤掉）` });
  await withdraw(fx, withdrawnId);
  const requestId = workIds.receiptCopyRequestId(workId, String(withdrawnId));
  const copyId = await queueBotMessage(fx, { workId, requestId, text: `［分身 #${workId} 完成] 回执正文（副本）` });
  assert.notEqual(String(copyId), String(withdrawnId), '重投出来的这一条拿到的是新的队列 id');
  return { requestId, withdrawnId, copyId };
}

// ---------------------------------------------------------------------------------------------------------------

test('1. 认领了 `:re` 却没交出去（崩在 submit 之前）：这一拍要把 `:re` 补交，不许改用另一行的原 id', async () => {
  const fx = await fixture('Receipt508Retry');
  const base = workIds.reportBatchRequestId('50801', 0);
  const retry = workIds.receiptRetryRequestId(base);
  const t0 = Date.now() - 60_000;
  const head = 'sa-508-retry-a';
  const mate = 'sa-508-retry-b';

  // 原 id 的记录已经死了（父会话忙 → 交了、排队、这次停止把它撤掉）。D42：同一个 id 再交只交回这条死记录。
  const baseId = await queueBotMessage(fx, { requestId: base, workId: head, text: '［回执］原 id' });
  await withdraw(fx, baseId);

  // 首行已经赢下 `:re` 的认领（`receipt_attempts` 1、`receipt_id` 换成 `:re`），进程在 submit 之前被杀：
  // 底座里没有 `:re` 的记录。同批另一行还拿着原 id。
  seedRow({ id: head, owner: fx.botId, origin: fx.dmKey, receiptId: retry, attempts: 1, completedAt: t0 });
  seedRow({ id: mate, owner: fx.botId, origin: fx.dmKey, receiptId: base, completedAt: t0 + 1 });

  await platform.sweepReceiptsOnce();

  const retryRecord = submissionOf(fx, retry);
  const after = { head: stateOf(head), mate: stateOf(mate), retry: retryRecord ?? null };
  console.log('[508-1] 一拍巡检之后', JSON.stringify(after));
  assert.ok(retryRecord, '认领过的那把 `:re` 必须真的交出去（否则这条重试永远没入队）');
  assert.equal(retryRecord.status, 'queued', '父会话忙：`:re` 排在队列里');
  assert.equal(stateOf(head).receiptId, retry, '首行的 `receipt_id` 还是 `:re`');
  assert.ok(
    [base, retry].includes(stateOf(mate).receiptId ?? ''),
    '同批另一行只看得见原 id 或那把 `:re`，不会有第三个 id',
  );

  // 交出去的那条落地：整批按共享 `receipt_id` 一起盖章，`receipt` 仍是 `required`（送达的唯一真相是 `delivered_at`）。
  await land(fx, retryRecord.id, head);
  await platform.sweepReceiptsOnce();
  for (const workId of [head, mate]) {
    const row = rowOf(workId);
    console.log(`[508-1] ${workId} 落地之后`, JSON.stringify({ delivered_at: row.delivered_at, state: stateOf(workId) }));
    assert.equal(typeof row.delivered_at, 'number', `${workId} 该盖章`);
    assert.equal(stateOf(workId).receipt, 'required', '送达之后 `receipt` 不改（只有 `delivered_at` 说话）');
  }
  assert.deepEqual(exhaustedNotes(fx), [], '送达了就不许写「没能送到」');
});

test('2. 升级遗留批：副本证据挂在已盖章的成员上 → 剩下的行按共享证据判送达，不许误报失败', async () => {
  const fx = await fixture('Receipt508Upgrade');
  const base = workIds.reportBatchRequestId('50802', 0);
  const stamped = 'sa-508-upgrade-a';
  const pending = 'sa-508-upgrade-b';
  // 15 分钟之前就结束了：只看这一行的话，这一拍巡检会判它死。
  const t0 = Date.now() - RECEIPT_GIVE_UP_MS - 60_000;

  // 原 id 死过一次（被撤掉），「停止 → 重新入队」的副本才是真正送达的那条。
  const copy = await requeuedCopy(fx, stamped);
  await land(fx, copy.copyId, stamped);
  assert.equal(submissionsOf(fx).find((submission) => submission.id === copy.copyId)?.status, 'placed');

  // 旧版按行盖章：拿着副本证据的那一行盖了，同批另一行没有（就是「升级上来」的那张形状）。
  seedRow({
    id: stamped,
    owner: fx.botId,
    origin: fx.dmKey,
    receiptId: base,
    copies: [copy.requestId],
    completedAt: t0,
    deliveredAt: t0 + 1000,
  });
  seedRow({ id: pending, owner: fx.botId, origin: fx.dmKey, receiptId: base, completedAt: t0 + 1 });

  await platform.sweepReceiptsOnce();

  const after = { pending: stateOf(pending), deliveredAt: rowOf(pending).delivered_at, notes: exhaustedNotes(fx) };
  console.log('[508-2] 一拍巡检之后', JSON.stringify(after));
  assert.equal(typeof rowOf(pending).delivered_at, 'number', '整批早就送达了：剩下这一行也要盖章');
  assert.equal(stateOf(pending).receipt, 'required', '送达的行不许停在 exhausted');
  assert.deepEqual(after.notes, [], '不许写「本窗口 N 项回执没能送到」');
});

test('3. 账本记着的副本还排着队：清场不许把它撤掉（token 不是队列 id）', async () => {
  const fx = await fixture('Receipt508Cleanup');
  const base = workIds.reportBatchRequestId('50803', 0);
  const workId = 'sa-508-cleanup';
  const copy = await requeuedCopy(fx, workId);

  seedRow({
    id: workId,
    owner: fx.botId,
    origin: fx.dmKey,
    receiptId: base,
    copies: [copy.requestId],
    completedAt: Date.now() - RECEIPT_GIVE_UP_MS - 60_000,
  });

  // 清场拿到的是账本的**读取器**（`exhaustReceipt` 交出去的就是它）：读发生在事务里、拿到 inbox 之后，
  // 所以「登记 → 清场」之间不会再有一条刚入队的副本被漏掉（#508）。
  const removed = await supersedeQueuedReceiptCopies({
    harness: platform.harnessInstance,
    conversationId: fx.dmKey,
    workId,
    registeredCopies: () => registeredReceiptCopies(platform.db.db, base),
  });

  const after = {
    removed,
    copy: submissionsOf(fx).find((submission) => submission.id === copy.copyId) ?? null,
    inbox: (await inboxItems(fx)).filter((item) => item.taskId === workId),
  };
  console.log('[508-3] 清场之后', JSON.stringify(after));
  assert.equal(removed, 0, '账本记着的副本一条都不许清');
  assert.equal(after.copy?.status, 'queued', '副本还在队列里（它还能送达）');
  assert.deepEqual(
    after.inbox.map((item) => item.id),
    [copy.copyId],
    '队列里那一条还在',
  );
});
