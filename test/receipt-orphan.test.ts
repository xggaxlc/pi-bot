/**
 * Outbox 孤儿收口（D172 / D258）：`origin_conversation_id` 为空或来源会话已被删时，
 * 巡检一次收口成 `exhausted` + 唯一一条人类可读 `app.note`（兜底投主人 DM），之后不再入待扫候选。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-orphan-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-orphan-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { enqueueReceipt, getReceipt, listDueReceipts } = await import('../src/runtime/delivery/receipt-outbox-store.js');
const { reportBatchRequestId, reportExhaustedRequestId, reportRequestId } = await import(
  '../src/runtime/work-ids.js'
);
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
type ThreadEntry = import('../src/runtime/live-view.js').ThreadEntry;

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

const MODEL = { provider: 'pi-test', modelId: 'test-plain' };
let botSeq = 0;

async function newBot(): Promise<{ id: string; dm: string }> {
  botSeq += 1;
  const bot = platform.store.createBot({ name: `Orphan${botSeq}`, model: MODEL });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  return { id: bot.id, dm };
}

function deliveredAtOf(workId: string): number | null {
  const row = platform.db.db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get(workId) as
    | { delivered_at: unknown }
    | undefined;
  assert.ok(row, `${workId} 应该在 work_items 里`);
  return row.delivered_at == null ? null : Number(row.delivered_at);
}

function seedOrphanWork(input: {
  id: string;
  owner: string;
  completedAt: number;
  kind?: 'assignment' | 'subagent';
  result?: string;
}): void {
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, ?, ?, ?, NULL, 'completed', ?, ?, '', 2, 0, 0, ?, ?, NULL, '{}')`,
    )
    .run(
      input.id,
      input.kind ?? 'assignment',
      input.owner,
      input.owner,
      `孤儿 ${input.id}`,
      input.result ?? `结果 ${input.id}`,
      input.completedAt,
      input.completedAt,
    );
}

async function notes(dm: string): Promise<ThreadEntry[]> {
  const entries = await platform.transcript(dm);
  return entries.filter((entry) => entry.kind === 'app.note');
}

test('1. 批已入队、来源会话列为空：一次巡检收口成 exhausted 并留一条 note，之后退出候选', async () => {
  const bot = await newBot();
  const batchId = reportBatchRequestId('9001', 0);
  const t0 = Date.now();
  seedOrphanWork({ id: 'orphan-a', owner: bot.id, completedAt: t0 });
  seedOrphanWork({ id: 'orphan-b', owner: bot.id, completedAt: t0 + 1, kind: 'subagent' });
  enqueueReceipt(platform.db.db, {
    id: batchId,
    kind: 'batch',
    conversationId: null,
    workIds: ['orphan-a', 'orphan-b'],
    createdAt: t0,
    now: t0,
  });

  const scanned = await platform.sweepReceiptsOnce();
  assert.equal(scanned.skipped, false, '第一次扫要真跑');

  const receipt = getReceipt(platform.db.db, batchId);
  assert.equal(receipt?.status, 'exhausted');
  for (const id of ['orphan-a', 'orphan-b']) {
    assert.equal(deliveredAtOf(id), null, '没送到：不盖章');
  }

  const written = await notes(bot.dm);
  assert.equal(written.length, 1, '主人 DM 只留一条兜底 app.note');
  assert.match(written[0]!.text, /回执没能送到/);
  assert.match(written[0]!.text, /orphan-a/);
  assert.match(written[0]!.text, /orphan-b/);
  assert.match(written[0]!.text, /来源会话已不在/);

  const record = await platform.harnessInstance.commit(
    (tx) => tx.submissionByRequest(conversationIdOf(bot.dm), reportExhaustedRequestId(batchId)),
    BACKGROUND_CONTEXT,
  );
  assert.ok(record);
  assert.equal(record.type, 'write', 'display-only：不是 input，不叫醒模型');

  // 收口之后退出待巡检集合
  const remaining = listDueReceipts(platform.db.db, Date.now() + 60_000).filter((r) => r.id === batchId);
  assert.equal(remaining.length, 0);

  // 再扫一次：幂等，不多写一条 note
  await platform.sweepReceiptsOnce();
  assert.equal((await notes(bot.dm)).length, 1);
  assert.equal(getReceipt(platform.db.db, batchId)?.status, 'exhausted');
});

test('2. 单条回执空列：同样一次收口为 exhausted + 单条形状的 note', async () => {
  const bot = await newBot();
  const requestId = reportRequestId('orphan-single');
  const now = Date.now();
  seedOrphanWork({ id: 'orphan-single', owner: bot.id, completedAt: now });
  enqueueReceipt(platform.db.db, {
    id: requestId,
    kind: 'assignment',
    conversationId: null,
    workIds: ['orphan-single'],
    createdAt: now,
    now,
  });

  await platform.sweepReceiptsOnce();

  assert.equal(getReceipt(platform.db.db, requestId)?.status, 'exhausted');
  const written = await notes(bot.dm);
  assert.equal(written.length, 1);
  assert.match(written[0]!.text, /任务 #orphan-single 的回执没能送到：来源会话已不在/);

  const record = await platform.harnessInstance.commit(
    (tx) => tx.submissionByRequest(conversationIdOf(bot.dm), reportExhaustedRequestId('orphan-single')),
    BACKGROUND_CONTEXT,
  );
  assert.equal(record?.type, 'write');
});
