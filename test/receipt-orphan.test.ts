/**
 * H4b 收尾：`receipt_id` 已经写下、**来源会话却没了**的那条回执要收口（D172 的补完）。
 *
 * 坏窗口：批已经交出去（行上有 `receipt_id`），之后来源会话列被清空（迁移遗留）或被删。这时
 * `WorkReceipts.receiptConversationOf`（`work-receipts.ts`） 解析不出会话 → 巡检的 `record()` 恒「没有记录」→ `resubmit` 抛 →
 * 每扫一次记一条同样的错，行既不变 `waived` 也不变 `exhausted`，父会话永远收不到这条回执、也没有用户可见痕迹。
 *
 * 现在：**一次巡检**就收口成 `exhausted` + 一条 display-only 的「没送到」note（投这条回执主人的 dm），
 * 之后它不再是候选（`receipt` 不再是 `required`）。
 *
 * 真 Platform（`src/server.js`，与 `test/work-wire.test.ts` 同一个造法）+ 模型目录夹具（不联网、不叫模型）。
 * 不真等：巡检用 `platform.sweepReceiptsOnce()` 手动跑。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 批的 2 行有 `receipt_id`、来源会话为空 | 一次巡检后两行都 `exhausted`、`delivered_at` 仍 NULL；主人 dm 里**一条** `app.note`；再扫一次不多一条 |
 * | 2 | 单条回执（`report:<id>`）同样空列 | 同样收口；note 是单条形状，带「来源会话已不在」 |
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
const { pendingReceipts, receiptStateOf } = await import('../src/runtime/delivery-ledger.js');
const { reportBatchRequestId, reportExhaustedRequestId, reportRequestId } = await import(
  '../src/runtime/work-ids.js'
);
const { RECEIPT_ROLLBACK_WATCH_MS } = await import('../src/runtime/delivery-sweep.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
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

interface WorkRow {
  id: unknown;
  delivered_at: unknown;
  meta: unknown;
}

function workRow(workId: string): WorkRow {
  const row = platform.db.db
    .prepare('SELECT id, delivered_at, meta FROM work_items WHERE id = ?')
    .get(workId) as WorkRow | undefined;
  assert.ok(row, `${workId} 应该在 work_items 里`);
  return row;
}

/**
 * 手写一行「批已经交出去、来源会话列却空了」的行（正常路径由刷桶器写 `receipt_id`，这里只摆那个状态）。
 *
 * `origin_conversation_id: null` 就是这一单的前提：`receipt_id` 在，来源会话列解析不出会话。
 */
function seedOrphan(input: {
  id: string;
  owner: string;
  receiptId: string;
  completedAt: number;
  kind?: 'assignment' | 'subagent';
  result?: string;
}): void {
  const values: Record<string, unknown> = {
    id: input.id,
    kind: input.kind ?? 'assignment',
    owner_bot_id: input.owner,
    executor_bot_id: input.owner,
    origin_conversation_id: null,
    status: 'completed',
    title: `孤儿 ${input.id}`,
    result: input.result ?? `结果 ${input.id}`,
    error: '',
    turns: 2,
    resume_round: 0,
    created_at: 0,
    updated_at: input.completedAt,
    completed_at: input.completedAt,
    delivered_at: null,
    meta: JSON.stringify({ receipt: 'required', receipt_id: input.receiptId }),
  };
  const columns = Object.keys(values);
  platform.db.db
    .prepare(`INSERT INTO work_items (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...(Object.values(values) as (string | number | null)[]));
}

/** 主人 dm 里的 note（display-only：`app.note`，没有模型回合）。 */
async function notes(dm: string): Promise<ThreadEntry[]> {
  const entries = await platform.transcript(dm);
  return entries.filter((entry) => entry.kind === 'app.note');
}

test('1. 批已交、来源会话列为空：一次巡检收口成 exhausted 并留一条 note，之后不再是候选', async () => {
  const bot = await newBot();
  const batchId = reportBatchRequestId('9001', 0);
  const t0 = Date.now();
  seedOrphan({ id: 'orphan-a', owner: bot.id, receiptId: batchId, completedAt: t0 });
  seedOrphan({ id: 'orphan-b', owner: bot.id, receiptId: batchId, completedAt: t0 + 1, kind: 'subagent' });

  const scanned = await platform.sweepReceiptsOnce();
  assert.equal(scanned.skipped, false, '第一次扫要真跑（不是被重叠旗标丢掉的那一次）');

  for (const id of ['orphan-a', 'orphan-b']) {
    const row = workRow(id);
    assert.equal(receiptStateOf(row.meta).receipt, 'exhausted', `${id} 在这一扫里就该收口`);
    assert.equal(row.delivered_at, null, '没送到：不盖章');
  }

  const written = await notes(bot.dm);
  assert.equal(written.length, 1, '「有一条回执没送到」要在界面上留痕，而且只留一条');
  assert.match(written[0]!.text, /回执没能送到/);
  assert.match(written[0]!.text, /orphan-a/);
  assert.match(written[0]!.text, /orphan-b/, '批的 note 一条盖住整批，不按行各写一条');
  assert.match(written[0]!.text, /来源会话已不在/, 'note 要说清楚为什么没送到');

  // display-only：`write` 提交，落 `app.note`，没有模型回合；id 是 `report-exhausted:` 加批 id（幂等键）。
  const record = await platform.harnessInstance.commit(
    (tx) => tx.submissionByRequest(conversationIdOf(bot.dm), reportExhaustedRequestId(batchId)),
    BACKGROUND_CONTEXT,
  );
  assert.ok(record, 'note 的 requestId 是 report-exhausted:<批 id>');
  assert.equal(record.type, 'write', 'display-only：不是 input，不叫醒模型');

  // 收口之后**不再重交**：候选里只剩「等它迟到落地」的观察行（`exhausted` 且没盖章）。那是回滚那一臂
  // （生产 2026-11-24：放弃之后 `:re` 才进转录，`delivered_at` 永远是 NULL），它只读记录、不提交、不写 note。
  const watching = pendingReceipts(platform.db.db).filter((row) => row.workId.startsWith('orphan-'));
  assert.deepEqual(
    watching.map((row) => row.exhausted),
    [true, true],
    '收口之后不再是「重交」候选，只剩观察（回滚）这一种',
  );
  assert.deepEqual(
    pendingReceipts(platform.db.db, Date.now() + RECEIPT_ROLLBACK_WATCH_MS + 1).filter((row) =>
      row.workId.startsWith('orphan-'),
    ),
    [],
    '观察窗口之外这一行彻底退出扫描（不会永远每 15 分钟读一次不存在的记录）',
  );

  // 再扫一次：一个字符都不变（不改回 required、不多一条 note）。
  await platform.sweepReceiptsOnce();
  assert.equal((await notes(bot.dm)).length, 1, '重放撞同一个 note id，不会多一条');
  assert.equal(receiptStateOf(workRow('orphan-a').meta).receipt, 'exhausted');
});

test('2. 单条回执（长度 1 的桶）空列：同样是 exhausted + 单条形状的 note', async () => {
  const bot = await newBot();
  const requestId = reportRequestId('orphan-single');
  seedOrphan({ id: 'orphan-single', owner: bot.id, receiptId: requestId, completedAt: Date.now() });

  await platform.sweepReceiptsOnce();

  assert.equal(receiptStateOf(workRow('orphan-single').meta).receipt, 'exhausted');
  const written = await notes(bot.dm);
  assert.equal(written.length, 1);
  assert.match(written[0]!.text, /任务 #orphan-single 的回执没能送到：来源会话已不在/);

  const record = await platform.harnessInstance.commit(
    (tx) => tx.submissionByRequest(conversationIdOf(bot.dm), reportExhaustedRequestId('orphan-single')),
    BACKGROUND_CONTEXT,
  );
  assert.equal(record?.type, 'write', '单条也用 report-exhausted:<workId>');
});
