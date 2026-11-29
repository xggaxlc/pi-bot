/**
 * #511 补修：升级首启绝不能被一条毒行拖死（真 `Platform` + 真 `start()` + 真 Outbox）。
 *
 * `Platform.start()` 里的 `reconcileLegacyReceipts()` 会逐行 `readRecord` / `resolveTarget` / `ensureDmThread`；
 * 任一行抛错（门禁里出现过 `database is not open` / `Session is closed`）就会冒到 `start()` → 不 listen、
 * `/health` 挂，升级首启整个起不来。这里让真实 Outbox 的 `readRecord` 对某一条遗留回执抛错，断言：
 *
 * 1. `start()` 照常成功（负对照：去掉逐行 try/catch → 这里 reject / 正常的行不再被处理）；
 * 2. 同一批里正常的遗留行照旧被收编（`legacy_copies_json` 清空）；
 * 3. 毒行原样留着，下次启动重试。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-outbox-boot-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-outbox-boot-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { createPlatform, Platform } = await import('../src/cli/create-platform.js');

const T0 = 1_700_000_000_000;
/** 毒行的目标会话：`readRecord` 对这个 id 一律抛错。 */
const POISON_CONVERSATION = '424242';

function insertLegacyReceipt(
  db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } },
  row: {
    id: string;
    conversationId: string | null;
    status: string;
    createdAt: number;
    legacyCopies: { checkLateLanding: boolean; copies: string[] };
  },
): void {
  db.prepare(
    `INSERT INTO receipts (
       id, kind, conversation_id, status, attempt_seq, active_request_id,
       active_submission_id, failure_retries, next_check_at, created_at, delivered_at, updated_at, legacy_copies_json
     ) VALUES (?, 'assignment', ?, ?, 0, ?, NULL, 0, NULL, ?, NULL, ?, ?)`,
  ).run(
    row.id,
    row.conversationId,
    row.status,
    row.id,
    row.createdAt,
    row.createdAt,
    JSON.stringify(row.legacyCopies),
  );
}

function legacyCopiesJsonOf(
  db: { prepare: (sql: string) => { get: (...args: unknown[]) => unknown } },
  receiptId: string,
): string | null {
  const row = db.prepare('SELECT legacy_copies_json FROM receipts WHERE id = ?').get(receiptId) as
    | { legacy_copies_json: unknown }
    | undefined;
  if (row === undefined) return null;
  return row.legacy_copies_json === null ? null : String(row.legacy_copies_json);
}

test('#511 升级首启：一条遗留回执 readRecord 抛错也不阻断启动，正常行照旧收编', async () => {
  const platform = createPlatform();
  let stopped = false;
  try {
    const db = platform.db.db;
    insertLegacyReceipt(db, {
      id: 'report:boot-poison',
      conversationId: POISON_CONVERSATION,
      status: 'pending',
      createdAt: T0,
      legacyCopies: { checkLateLanding: false, copies: ['receipt-copy:boot-poison:1'] },
    });
    insertLegacyReceipt(db, {
      id: 'report:boot-good',
      conversationId: null,
      status: 'exhausted',
      createdAt: T0 + 1_000,
      legacyCopies: { checkLateLanding: true, copies: [] },
    });

    // 让真实端口的 `readRecord` 对毒行抛错：其余路径（对账循环、锁、DB 写入）全是生产实现。
    const receipts = (
      platform as unknown as {
        workRuntime: { receipts: { readRecord(conversationId: string, requestId: string): Promise<unknown> } };
      }
    ).workRuntime.receipts;
    const realReadRecord = receipts.readRecord.bind(receipts);
    receipts.readRecord = async (conversationId: string, requestId: string) => {
      if (conversationId === POISON_CONVERSATION) throw new Error('database is not open');
      return await realReadRecord(conversationId, requestId);
    };

    await platform.start(); // ← 负对照：去掉逐行 try/catch，这一行就 reject / 或正常的行不再被处理
    stopped = true;

    assert.equal(legacyCopiesJsonOf(db, 'report:boot-good'), null, '正常的遗留行必须照旧被收编');
    assert.notEqual(legacyCopiesJsonOf(db, 'report:boot-poison'), null, '毒行原样保留，留待下次启动重试');
    const poisonStatus = (
      db.prepare("SELECT status FROM receipts WHERE id = 'report:boot-poison'").get() as { status: string }
    ).status;
    assert.equal(poisonStatus, 'pending', '毒行状态不动，不误判送达也不误判放弃');
  } finally {
    if (stopped) await platform.stop();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});
