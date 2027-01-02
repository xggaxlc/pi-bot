/**
 * 真 Platform 路径（D258）：分身回执经 Outbox 入队后，在父 DM 忙碌队列中经历 Stop（`abortThread`）撤回与重放，
 * 由 `ConversationQueue.requeueWithdrawn → Outbox.recoverWithdrawn` 原子推进到 `:re` / `:a<k>`，
 * `failure_retries` 保持为 0，队列中始终至多一条活跃回执，不伤害其它工作与用户排队消息。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-queue-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-queue-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { LiveDoc } = await import('@earendil-works/pi-durable');
const { enqueueReceipt, getReceipt } = await import('../src/runtime/delivery/receipt-outbox-store.js');
const { subagentReportRequestId } = await import('../src/runtime/work-ids.js');

type QueuedSubmission = import('../src/contracts/thread.js').QueuedSubmission;

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

const MODEL = { provider: 'pi-test', modelId: 'test-plain' };
const RUN_ID = 'sa-real-path';
const OTHER_RUN_ID = 'sa-decoy';

interface Fixture {
  botId: string;
  dmKey: string;
  dmId: number;
}

async function fixture(name: string): Promise<Fixture> {
  const bot = platform.store.createBot({ name, model: MODEL });
  const dm = await platform.ensureDmThread(bot.id);
  return { botId: bot.id, dmKey: String(dm.id), dmId: Number(dm.id) };
}

async function fakeRunning(dmId: number): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, dmId);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, BACKGROUND_CONTEXT);
  assert.equal((await platform.liveState(String(dmId))).running, true);
}

async function clearRunning(dmId: number): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, dmId);
    delete (live as never as { run?: unknown }).run;
  }, BACKGROUND_CONTEXT);
}

async function queueInput(
  fx: Fixture,
  input: { requestId: string | null; text: string; kind?: string; data?: Record<string, unknown> },
): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId, BACKGROUND_CONTEXT);
  const submission = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: input.text }],
      whenBusy: 'followUp',
      ...(input.requestId === null ? {} : { requestId: input.requestId }),
      entry: { kind: input.kind ?? 'app.chat', data: { text: input.text, at: Date.now(), ...input.data } } as never,
    },
    BACKGROUND_CONTEXT,
  );
  return Number(submission.id);
}

function seedCompletedSubagent(fx: Fixture, workId: string, completedAt: number): string {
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
      `真实路径：分身 ${workId} 跑完了。`,
      completedAt,
      completedAt,
      completedAt,
    );
  const receiptId = subagentReportRequestId(workId);
  enqueueReceipt(platform.db.db, {
    id: receiptId,
    kind: 'subagent',
    conversationId: fx.dmKey,
    workIds: [workId],
    createdAt: completedAt,
    now: completedAt,
  });
  return receiptId;
}

async function queue(fx: Fixture): Promise<QueuedSubmission[]> {
  const live = await platform.liveState(fx.dmKey);
  return live.queue;
}

function submissionsOf(fx: Fixture): Array<{ id: number; requestId?: string; status?: string }> {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const rows = db
      .prepare(
        "SELECT id, request_id AS requestId, status FROM submissions WHERE conversation_id = ? ORDER BY id",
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

async function drain(fx: Fixture): Promise<void> {
  await clearRunning(fx.dmId);
  const inspection = await platform.harnessInstance.inspect(BACKGROUND_CONTEXT);
  for (const submission of inspection.submissions) {
    if (submission.conversationId !== fx.dmId || submission.status !== 'queued') continue;
    await platform.harnessInstance.abortSubmission(submission.id, BACKGROUND_CONTEXT, fx.dmId);
  }
}

test('1. 分身回执进队列后遭 abortThread 撤回 → Outbox 原子推进到 :re、不伤害其它消息、sweep 只等不重交', async () => {
  const fx = await fixture('RealPathOutboxStop');
  const now = Date.now();
  await fakeRunning(fx.dmId);

  const decoyId = await queueInput(fx, {
    requestId: null,
    text: '［分身 #sa-decoy 完成] 这是另一项工作，别动我',
    kind: 'app.bot-message',
    data: { taskId: OTHER_RUN_ID, direction: 'reply', notice: 'subagent-done', from: fx.botId, to: fx.botId },
  });
  const userMsgId = await queueInput(fx, {
    requestId: null,
    text: '用户自己还没发出去的那句话',
    data: { author: 'user' },
  });

  const receiptId = seedCompletedSubagent(fx, RUN_ID, now - 120_000);
  await platform.flushReceiptBatches();

  let queued = await queue(fx);
  assert.equal(queued.length, 3, 'decoy + 用户消息 + 真回执共 3 项');
  assert.equal(getReceipt(platform.db.db, receiptId)?.activeRequestId, receiptId);

  // Stop 当前轮：三条都被撤回，其中受 Outbox 管理的回执走 recoverWithdrawnReceipt 原位推进到 :re
  await platform.abortThread(fx.dmKey);

  const afterStop = getReceipt(platform.db.db, receiptId)!;
  assert.equal(afterStop.status, 'pending');
  assert.equal(afterStop.attemptSeq, 1);
  assert.equal(afterStop.activeRequestId, `${receiptId}:re`);
  assert.equal(afterStop.failureRetries, 0, 'Stop 撤回恢复绝不消耗 failureRetries');

  const subsAfterStop = submissionsOf(fx);
  const original = subsAfterStop.find((s) => s.requestId === receiptId);
  const retried = subsAfterStop.find((s) => s.requestId === `${receiptId}:re`);
  assert.equal(original?.status, 'unanswered');
  assert.equal(retried?.status, 'queued', ':re 已作为唯一活跃提交入队');

  queued = await queue(fx);
  assert.equal(queued.filter((item) => item.text.includes(`分身 ${RUN_ID} 跑完了`)).length, 1);
  assert.ok(queued.some((item) => item.text.includes('这是另一项工作，别动我')));
  assert.ok(queued.some((item) => item.text.includes('用户自己还没发出去的那句话')));
  assert.notEqual(decoyId, 0);
  assert.notEqual(userMsgId, 0);

  // 再扫一次巡检：`:re` 还在排队中，只能等，绝不再交第三条
  await platform.sweepReceiptsOnce();
  assert.equal(getReceipt(platform.db.db, receiptId)?.attemptSeq, 1);
  assert.equal((await queue(fx)).filter((item) => item.text.includes(`分身 ${RUN_ID} 跑完了`)).length, 1);

  await drain(fx);
});

test('2. 连续 Stop 五次：attemptSeq 顺滑推进到 5（:a5），failureRetries 保持为 0，队列恒为单条', async () => {
  const fx = await fixture('RealPathMultiStop');
  const now = Date.now();
  const runId = `${RUN_ID}-multi`;
  await fakeRunning(fx.dmId);

  const receiptId = seedCompletedSubagent(fx, runId, now - 60_000);
  await platform.flushReceiptBatches();

  for (let round = 1; round <= 5; round += 1) {
    await platform.abortThread(fx.dmKey);
    const r = getReceipt(platform.db.db, receiptId)!;
    assert.equal(r.attemptSeq, round);
    assert.equal(r.failureRetries, 0);
    assert.equal(
      (await queue(fx)).filter((item) => item.text.includes(`分身 ${runId} 跑完了`)).length,
      1,
      `第 ${round} 次 Stop 后队列里仍只有一条回执`,
    );
  }
  assert.equal(getReceipt(platform.db.db, receiptId)?.activeRequestId, `${receiptId}:a5`);
  await drain(fx);
});

test('3. abortWithQueueRecovery consumes atomic abort().withdrawn: late arrivals, child filtering, and intent clearing', async () => {
  const { abortWithQueueRecovery } = await import('../src/runtime/conversation-queue/recovery.js');
  const marked: string[] = [];
  const cleared: string[] = [];
  const submissions = new Map<number, { requestId?: string }>();
  submissions.set(202, { requestId: 'late-receipt:1' });

  const state = {
    deps: {
      liveState: async () => ({ running: true }),
      queuedHandoffs: async () => [],
      markInterruptedHandoffs: async () => [],
      releaseApprovals: () => {},
      markWithdrawnReceipt: (id: string) => { marked.push(id); },
      clearWithdrawnReceipt: (id: string) => { cleared.push(id); },
      harness: () => ({
        submission: async (id: number) => {
          const rec = submissions.get(id);
          return rec ? { status: async () => ({ type: 'input', status: 'unanswered', reason: 'aborted', ...rec }) } : undefined;
        },
      }),
    },
  } as never;

  const conversation = {
    abort: async () => ({
      withdrawn: [
        // Present in snapshot (withdrawn): keeps snapshot requestId, must NOT be cleared.
        { id: 101, conversationId: 10, mode: 'followUp', content: [{ type: 'text', text: 'kept-snap' }], entry: { kind: 'app.chat', data: {} } },
        // Child conversation withdrawn item: must be filtered out and never replayed into parent.
        { id: 999, conversationId: 99, mode: 'followUp', content: [{ type: 'text', text: 'child-msg' }], entry: { kind: 'app.chat', data: {} } },
        // Late arrival between snapshot and abort(): requestId resolved via harness and marked withdrawn.
        { id: 202, conversationId: 10, mode: 'steer', content: [{ type: 'text', text: 'late-msg' }], entry: { kind: 'app.bot-message', data: {} } },
      ],
    }),
  } as never;

  const preSnapshot = [
    { id: '101', mode: 'followUp' as const, content: [{ type: 'text' as const, text: 'kept-snap' }], requestId: 'snap-withdrawn' },
    // Not in abort().withdrawn (already placed/settled): intent must be cleared.
    { id: '102', mode: 'followUp' as const, content: [{ type: 'text' as const, text: 'already-ran' }], requestId: 'snap-not-withdrawn' },
  ];

  const { withdrawn } = await abortWithQueueRecovery(state, conversation, '10', { queued: preSnapshot });
  assert.deepEqual(
    withdrawn.map((item) => ({ id: item.id, mode: item.mode, requestId: item.requestId })),
    [
      { id: '101', mode: 'followUp', requestId: 'snap-withdrawn' },
      { id: '202', mode: 'steer', requestId: 'late-receipt:1' },
    ],
  );
  assert.deepEqual(marked, ['snap-withdrawn', 'snap-not-withdrawn', 'late-receipt:1']);
  assert.deepEqual(cleared, ['snap-not-withdrawn']);
});

test('4. abortWithQueueRecovery treats withdrawn: [] as authoritative and falls back when absent', async () => {
  const { abortWithQueueRecovery } = await import('../src/runtime/conversation-queue/recovery.js');
  const cleared: string[] = [];
  const state = {
    deps: {
      liveState: async () => ({ running: true }),
      queuedHandoffs: async () => [],
      markInterruptedHandoffs: async () => [],
      releaseApprovals: () => {},
      markWithdrawnReceipt: () => {},
      clearWithdrawnReceipt: (id: string) => { cleared.push(id); },
      harness: () => ({
        submission: async (id: number) =>
          id === 101
            ? { status: async () => ({ type: 'input', status: 'unanswered', reason: 'aborted', requestId: 'req-101' }) }
            : undefined,
      }),
    },
  } as never;
  const preSnapshot = [
    { id: '101', mode: 'followUp' as const, content: [{ type: 'text' as const, text: 'snap-item' }], requestId: 'req-101' },
  ];

  // Authoritative empty withdrawn: [] means nothing was withdrawn; clear all snapshot intents.
  const emptyRes = await abortWithQueueRecovery(
    state,
    { abort: async () => ({ withdrawn: [] }) } as never,
    '10',
    { queued: preSnapshot },
  );
  assert.deepEqual(emptyRes.withdrawn, []);
  assert.deepEqual(cleared, ['req-101']);

  // Absent withdrawn falls back to withdrawnQueuedItems (legacy behavior).
  cleared.length = 0;
  const legacyRes = await abortWithQueueRecovery(
    state,
    { abort: async () => ({}) } as never,
    '10',
    { queued: preSnapshot },
  );
  assert.deepEqual(legacyRes.withdrawn.map((item) => item.id), ['101']);
  assert.deepEqual(cleared, []);
});
