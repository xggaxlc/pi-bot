/**
 * 历史回执从 `work_items.meta.receipt*` 到 Outbox（`receipts` + `receipt_work_items`）的一次性迁移与压测（D258 / #508-2 / #510）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const { migrateBotDb } = await import('../src/db/schema.js');
const { openDb } = await import('../src/util/db.js');
const { bootWorkItems } = await import('../src/runtime/work-items-boot.js');
const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { createWorkItemEventsSchema } = await import('../src/runtime/work-status.js');
const { createReceiptOutbox } = await import('../src/runtime/delivery/receipt-outbox.js');
const {
  getReceipt,
  getReceiptForWork,
  listAllPendingReceipts,
} = await import('../src/runtime/delivery/receipt-outbox-store.js');
type ReceiptRecord = import('../src/runtime/delivery/confirm.js').ReceiptRecord;

const T0 = 1_700_000_000_000;

/** 模拟 Outbox 之前版本的 `bot.db`：已有 `work_items` 表，尚无 `receipts` / `receipt_work_items`。 */
function preparePreOutboxDb(db: DatabaseSync): void {
  migrateBotDb(db);
  createWorkItemsSchema(db);
  createWorkItemEventsSchema(db);
  db.exec('DROP TABLE IF EXISTS receipt_work_items; DROP TABLE IF EXISTS receipts;');
}

function seedLegacyWorkItem(
  db: DatabaseSync,
  input: {
    id: string;
    kind?: string;
    status?: string;
    origin?: string | null;
    createdAt?: number;
    completedAt?: number;
    deliveredAt?: number | null;
    resumeRound?: number;
    meta: Record<string, unknown>;
  },
): void {
  const created = input.createdAt ?? T0;
  const completed = input.completedAt ?? created + 1_000;
  db.prepare(
    `INSERT INTO work_items (
       id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status,
       title, spec, progress, result, error, failure_reason, resume_round,
       created_at, updated_at, completed_at, delivered_at, meta
     ) VALUES (?, ?, 'owner-1', 'worker-1', ?, ?, ?, '', '', ?, '', '', ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.kind ?? 'assignment',
    input.origin === undefined ? 'dm-1' : input.origin,
    input.status ?? 'completed',
    `工作 ${input.id}`,
    `正文 ${input.id}`,
    input.resumeRound ?? 0,
    created,
    completed,
    completed,
    input.deliveredAt ?? null,
    JSON.stringify(input.meta),
  );
}

function workRow(db: DatabaseSync, id: string): { delivered_at: number | null; meta: Record<string, unknown> } {
  const row = db.prepare('SELECT delivered_at, meta FROM work_items WHERE id = ?').get(id) as {
    delivered_at: unknown;
    meta: string;
  };
  return {
    delivered_at: row.delivered_at == null ? null : Number(row.delivered_at),
    meta: JSON.parse(row.meta) as Record<string, unknown>,
  };
}

test('1. clean 实例不触发 VACUUM INTO 备份（backupPath=null）；有遗留回执才先写校验通过的备份', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mig-backup-'));
  const dbPath = path.join(dataDir, 'bot.db');
  const db = openDb(dbPath);
  try {
    migrateBotDb(db);
    const cleanReport = bootWorkItems(db, { dataDir, now: () => T0 });
    assert.equal(cleanReport.backupPath, null);
    assert.equal(fs.existsSync(path.join(dataDir, 'backups')), false);

    seedLegacyWorkItem(db, {
      id: 'legacy-1',
      meta: { receipt: 'required', receipt_id: 'report:legacy-1', custom_note: 'keep-me' },
    });

    const migReport = bootWorkItems(db, { dataDir, now: () => T0 + 5_000 });
    assert.ok(migReport.backupPath, '命中旧回执键必须返回 backupPath');
    assert.equal(fs.existsSync(migReport.backupPath!), true);

    const backupDb = openDb(migReport.backupPath!, { readOnly: true });
    try {
      const check = backupDb.prepare('PRAGMA integrity_check').get() as { integrity_check: unknown };
      assert.equal(check.integrity_check, 'ok');
      const oldMeta = JSON.parse(
        (backupDb.prepare('SELECT meta FROM work_items WHERE id = ?').get('legacy-1') as { meta: string }).meta,
      ) as Record<string, unknown>;
      assert.equal(oldMeta.receipt, 'required', '备份保留了迁移前原貌');
    } finally {
      backupDb.close();
    }

    const row = workRow(db, 'legacy-1');
    assert.equal(row.meta.receipt, undefined);
    assert.equal(row.meta.receipt_id, undefined);
    assert.equal(row.meta.custom_note, 'keep-me', '无关 meta 字段必须完整保留');
    assert.equal(getReceiptForWork(db, 'legacy-1')?.status, 'pending');
  } finally {
    db.close();
  }
});

test('2. #510-2 三态混杂批（delivered + required + exhausted）与 #508-2 副本批自愈并清掉全部旧 JSON 键', () => {
  const db = new DatabaseSync(':memory:');
  preparePreOutboxDb(db);
  const batch510 = 'report-batch:dm-1:1700000000000';
  seedLegacyWorkItem(db, {
    id: 'm1',
    deliveredAt: T0 + 10_000,
    meta: { receipt: 'required', receipt_id: batch510, receipt_attempts: 1 },
  });
  seedLegacyWorkItem(db, {
    id: 'm2',
    deliveredAt: null,
    meta: { receipt: 'required', receipt_id: `${batch510}:re`, receipt_attempts: 1, next_check_at: T0 + 20_000 },
  });
  seedLegacyWorkItem(db, {
    id: 'm3',
    deliveredAt: null,
    meta: {
      receipt: 'exhausted',
      receipt_id: batch510,
      receipt_copies: ['receipt-copy:m3:7'],
      trigger: 'manual',
    },
  });

  const batch508 = 'report-batch:dm-1:1700000050000';
  seedLegacyWorkItem(db, {
    id: 's1',
    deliveredAt: T0 + 60_000,
    meta: { receipt: 'required', receipt_id: batch508, receipt_copies: ['receipt-copy:s1:9'] },
  });
  seedLegacyWorkItem(db, {
    id: 's2',
    deliveredAt: null,
    meta: { receipt: 'required', receipt_id: batch508 },
  });

  bootWorkItems(db, { now: () => T0 + 100_000 });

  for (const id of ['m1', 'm2', 'm3']) {
    const r = workRow(db, id);
    assert.equal(r.delivered_at, T0 + 10_000, `${id} 必须被同批自愈成同一送达时间`);
    assert.equal(r.meta.receipt, undefined);
    assert.equal(r.meta.receipt_id, undefined);
    assert.equal(r.meta.receipt_attempts, undefined);
    assert.equal(r.meta.next_check_at, undefined);
    assert.equal(r.meta.receipt_copies, undefined);
  }
  assert.equal(workRow(db, 'm3').meta.trigger, 'manual', '非回执 meta 字段保留');
  const healed510 = getReceipt(db, batch510)!;
  assert.equal(healed510.status, 'delivered');
  assert.deepEqual(healed510.workIds, ['m1', 'm2', 'm3']);

  assert.equal(workRow(db, 's2').delivered_at, T0 + 60_000, '#508-2 未盖章成员必须同步补齐');
  assert.equal(getReceipt(db, batch508)?.status, 'delivered');
});

test('3. 升级前在途 receipt-copy: 与 24h 内 exhausted 迟到落地在 reconcileLegacyReceipts() 一次收编与自愈', async () => {
  const db = new DatabaseSync(':memory:');
  preparePreOutboxDb(db);

  seedLegacyWorkItem(db, {
    id: 'inflight',
    createdAt: T0,
    meta: {
      receipt: 'required',
      receipt_id: 'report:inflight',
      receipt_copies: ['receipt-copy:inflight:55'],
    },
  });
  seedLegacyWorkItem(db, {
    id: 'late-ex',
    createdAt: T0,
    completedAt: T0 + 1_000,
    meta: { receipt: 'exhausted', receipt_id: 'report:late-ex:re', receipt_attempts: 1 },
  });

  const bootAt = T0 + 120_000;
  bootWorkItems(db, { now: () => bootAt });

  const harness = new Map<string, ReceiptRecord>([
    ['report:inflight', { type: 'input', status: 'unanswered' }],
    ['receipt-copy:inflight:55', { type: 'input', status: 'queued', submissionId: 55 }],
    ['report:late-ex:re', { type: 'input', status: 'done', entry: { ok: 1 }, submissionId: 99 }],
  ]);
  const submits: string[] = [];

  const outbox = createReceiptOutbox({
    db,
    now: () => bootAt + 1_000,
    resolveTarget: () => ({ conversationId: 'dm-1' }),
    readRecord: async (_cid, reqId) => harness.get(reqId),
    submit: async (_target, reqId) => {
      submits.push(reqId);
      const rec: ReceiptRecord = { type: 'input', status: 'queued', submissionId: 100 + submits.length };
      harness.set(reqId, rec);
      return { submissionId: rec.submissionId!, record: rec };
    },
    writeExhaustedNote: async () => undefined,
  });

  const migReport = await outbox.reconcileLegacyReceipts();
  assert.equal(migReport.delivered, 1, 'late-ex 从 exhausted 迟到落地治愈为 delivered');
  assert.equal(migReport.adopted, 1, 'receipt-copy:inflight:55 收编为唯一活跃提交');
  assert.equal(submits.length, 0, '在途副本排队中：不发重复提交');

  assert.equal(getReceipt(db, 'report:late-ex')?.status, 'delivered');
  assert.ok(workRow(db, 'late-ex').delivered_at !== null);

  const adopted = getReceipt(db, 'report:inflight')!;
  assert.equal(adopted.activeRequestId, 'receipt-copy:inflight:55');
  assert.equal(adopted.legacyCopies, null);

  harness.set('receipt-copy:inflight:55', { type: 'input', status: 'unanswered' });
  const recovered = await outbox.recoverWithdrawn('receipt-copy:inflight:55');
  assert.equal(recovered, 'handled');
  assert.deepEqual(submits, ['report:inflight:a2']);
  assert.equal(getReceipt(db, 'report:inflight')?.activeRequestId, 'report:inflight:a2');
});

test('4. #510-1 两万条 pending 遗留行迁移、游标分页巡检与清仓不触 SQLite 参数上限', async () => {
  const db = new DatabaseSync(':memory:');
  preparePreOutboxDb(db);
  const count = 20_000;
  db.exec('BEGIN IMMEDIATE');
  const stmt = db.prepare(
    `INSERT INTO work_items (
       id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status,
       title, spec, progress, result, error, failure_reason, resume_round,
       created_at, updated_at, completed_at, delivered_at, meta
     ) VALUES (?, 'assignment', 'owner-1', 'worker-1', 'dm-1', 'completed', 't', '', '', 'ok', '', '', 0, ?, ?, ?, NULL, ?)`,
  );
  for (let i = 0; i < count; i += 1) {
    const id = `bulk_${String(i).padStart(5, '0')}`;
    stmt.run(id, T0 + i, T0 + i, T0 + i, JSON.stringify({ receipt: 'required', receipt_id: `report:${id}` }));
  }
  db.exec('COMMIT');

  bootWorkItems(db, { now: () => T0 + count + 1_000 });
  assert.equal(listAllPendingReceipts(db, { limit: count }).length, count);

  const outbox = createReceiptOutbox({
    db,
    now: () => T0 + count + 2_000,
    resolveTarget: () => ({ conversationId: 'dm-1' }),
    readRecord: async () => ({ type: 'input', status: 'done', entry: { ok: true }, submissionId: 1 }),
    submit: async () => ({ submissionId: 1 }),
    writeExhaustedNote: async () => undefined,
  });

  const stats = await outbox.sweepDueOnce();
  assert.equal(stats.scanned, count);
  assert.equal(stats.delivered, count);
  assert.equal(listAllPendingReceipts(db, { limit: 10 }).length, 0);
  const deliveredCount = (
    db.prepare('SELECT COUNT(*) AS n FROM work_items WHERE delivered_at IS NOT NULL').get() as { n: number }
  ).n;
  assert.equal(deliveredCount, count);
});

test('6. #511 巡检毒行：最老一条 readRecord 抛错只算 failed，同拍其余回执照投，下一拍照常推进', async () => {
  const db = new DatabaseSync(':memory:');
  preparePreOutboxDb(db);
  for (const [index, id] of ['poison', 'healthy-1', 'healthy-2'].entries()) {
    seedLegacyWorkItem(db, {
      id,
      createdAt: T0 + index * 1_000,
      meta: { receipt: 'required', receipt_id: `report:${id}` },
    });
  }
  bootWorkItems(db, { now: () => T0 + 10_000 });

  let now = T0 + 20_000;
  const submits: string[] = [];
  const outbox = createReceiptOutbox({
    db,
    now: () => now,
    resolveTarget: () => ({ conversationId: 'dm-1' }),
    readRecord: async (_conversationId, requestId) => {
      // 门禁里真实出现过的形态：底座连接已关 / SQLite 句柄失效。
      if (requestId.startsWith('report:poison')) throw new Error('database is not open');
      return { type: 'input', status: 'done', entry: { ok: true }, submissionId: 7 };
    },
    submit: async (_target, requestId) => {
      submits.push(requestId);
      return { submissionId: 7 };
    },
    writeExhaustedNote: async () => undefined,
  });

  const first = await outbox.sweepDueOnce();
  assert.equal(first.scanned, 3);
  assert.equal(first.failed, 1, '毒行必须被逐行兜住并计数');
  assert.equal(first.delivered, 2, '同一次扫描里其余两条照常投递');
  assert.deepEqual(submits, [], '已落进转录的回执直接盖章，不需要重交');
  assert.equal(getReceipt(db, 'report:poison')?.status, 'pending', '毒行不误判送达也不误判放弃');
  assert.equal(getReceipt(db, 'report:healthy-1')?.status, 'delivered');
  assert.equal(getReceipt(db, 'report:healthy-2')?.status, 'delivered');

  now += 60_000;
  const second = await outbox.sweepDueOnce();
  assert.equal(second.scanned, 1, '下一拍照常推进：只剩毒行还在 pending');
  assert.equal(second.failed, 1, '毒行每拍重试一次，不吞异常也不静默停摆');
  assert.equal(second.delivered, 0);
  assert.equal(second.retried + second.exhausted, 0);
});

test('7. #511 迁移把旧 `receipt_attempts=1` 只当「已认领」：故障重试从 0 起，仍留一次 `:re` 重交', async () => {
  const db = new DatabaseSync(':memory:');
  preparePreOutboxDb(db);
  seedLegacyWorkItem(db, {
    id: 'claimed-once',
    createdAt: T0,
    meta: { receipt: 'required', receipt_id: 'report:claimed-once', receipt_attempts: 1 },
  });
  bootWorkItems(db, { now: () => T0 + 5_000 });

  const migrated = getReceipt(db, 'report:claimed-once')!;
  assert.equal(migrated.status, 'pending');
  assert.equal(migrated.attemptSeq, 0, '没有 `:re` 后缀 = 没换过 key');
  assert.equal(migrated.failureRetries, 0, '旧 `receipt_attempts=1` 只是「已认领」，不算一次故障重试');

  const submits: string[] = [];
  const outbox = createReceiptOutbox({
    db,
    now: () => T0 + 10 * 60_000,
    resolveTarget: () => ({ conversationId: 'dm-1' }),
    // 升级前已经交过一次，那次提交死了、也不在队列里 → 正是「该给唯一一次 `:re`」的形态
    readRecord: async () => ({ type: 'input', status: 'unanswered' }),
    submit: async (_target, requestId) => {
      submits.push(requestId);
      return { submissionId: 9 };
    },
    writeExhaustedNote: async () => undefined,
  });

  const stats = await outbox.sweepDueOnce();
  assert.equal(stats.exhausted, 0, '升级前在途的回执不能一升级就判死');
  assert.equal(stats.retried, 1, '唯一一次故障重交必须还在');
  assert.deepEqual(submits, ['report:claimed-once:re']);

  const after = getReceipt(db, 'report:claimed-once')!;
  assert.equal(after.status, 'pending');
  assert.equal(after.attemptSeq, 1);
  assert.equal(after.activeRequestId, 'report:claimed-once:re');
  assert.equal(after.failureRetries, 1, '这一次真的用掉了故障重试额度');
});

test('5. 二次启动完全幂等：noop-cleaned、零新备份、Outbox 状态保持原样', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mig-idempotent-'));
  const db = openDb(path.join(dataDir, 'bot.db'));
  try {
    preparePreOutboxDb(db);
    seedLegacyWorkItem(db, { id: 'once-1', meta: { receipt: 'required', receipt_id: 'report:once-1' } });
    const first = bootWorkItems(db, { dataDir, now: () => T0 });
    assert.ok(first.backupPath);

    const backupDirsBefore = fs.readdirSync(path.join(dataDir, 'backups'));
    const second = bootWorkItems(db, { dataDir, now: () => T0 + 10_000 });
    assert.equal(second.action, 'noop-cleaned');
    assert.equal(second.backupPath, null);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'backups')), backupDirsBefore);
    assert.equal(getReceipt(db, 'report:once-1')?.status, 'pending');
  } finally {
    db.close();
  }
});
