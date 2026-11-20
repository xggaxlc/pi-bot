import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-retention-'));
process.env.PI_BOT_DATA = tmpRoot;

const { ExtensionsDb, ExtensionStateQuotaError, EXT_STATE_MAX_BYTES_PER_EXT } = await import(
  '../src/db/extensions.js'
);
const { MaintenanceService } = await import('../src/runtime/maintenance.js');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;

/** #446 m8：卡片 / telemetry 只增不减，单扩展 state 也没有配额。 */
test('扩展数据保留期与单扩展状态配额（#446 m8）', () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'case-db-'));
  const db = new ExtensionsDb(path.join(dir, 'extensions.db'));
  const now = Date.parse('2026-11-20T00:00:00.000Z');

  const card = (cardId: string, status: 'active' | 'closed', at: number) =>
    db.upsertCard({ cardId, extId: 'ret-ext', conversationId: 'conv-a', status, blocks: [] }, at);
  card('closed-old', 'closed', now - 40 * DAY);
  card('closed-fresh', 'closed', now - 1 * DAY);
  card('active-old', 'active', now - 40 * DAY);
  db.recordEntryTelemetry({ entryId: 'tel-old', conversationId: 'conv-a', ttftMs: 12, now: now - 40 * DAY });
  db.recordEntryTelemetry({ entryId: 'tel-fresh', conversationId: 'conv-a', ttftMs: 13, now: now - 1 * DAY });

  assert.deepEqual(db.pruneRetention({ now }), { cards: 1, telemetry: 1 });
  assert.equal(db.getCard('closed-old'), undefined, 'a card closed 40 days ago must be gone');
  assert.ok(db.getCard('closed-fresh'), 'a card closed yesterday must stay');
  assert.ok(db.getCard('active-old'), 'an active card is never garbage');
  assert.equal(db.getEntryTelemetry('tel-old'), undefined);
  assert.ok(db.getEntryTelemetry('tel-fresh'));

  // 单扩展 state 总量：2 MiB 上限，覆盖写按差值算。
  const half = 'x'.repeat(Math.floor(EXT_STATE_MAX_BYTES_PER_EXT * 0.6));
  db.setState('ret-ext', 'global', 'global', 'blob', { blob: half }, now);
  assert.throws(
    () => db.setState('ret-ext', 'global', 'global', 'other', { blob: half }, now),
    (error: unknown) => error instanceof ExtensionStateQuotaError && /上限/.test((error as Error).message),
  );
  // 同一个 key 写小一点必须放行：限额是总量，不是「写多了就永久拒绝这个扩展」。
  assert.doesNotThrow(() => db.setState('ret-ext', 'global', 'global', 'blob', { blob: 'small' }, now));
  // 别的扩展有自己的额度。
  assert.doesNotThrow(() => db.setState('other-ext', 'global', 'global', 'blob', { blob: half }, now));
});

/** #446 m8：保留扫描必须在每日维护 pass 里跑，不能只是一段没人调用的代码。 */
test('每日维护 pass 会调用扩展保留扫描（#446 m8）', async () => {
  const dataDir = fs.mkdtempSync(path.join(tmpRoot, 'case-maintenance-'));
  let calls = 0;
  const service = new MaintenanceService({
    dataDir,
    botIds: () => [],
    quotaMb: () => 2048,
    backup: (async () => ({ files: [], dir: path.join(dataDir, 'backups', 'daily'), ok: true })) as never,
    extensionRetention: () => {
      calls += 1;
      return { cards: 2, telemetry: 3 };
    },
  });
  const result = await service.runOnce({ force: true });
  assert.equal(calls, 1, 'the daily pass must run the extension retention step');
  assert.deepEqual(result.extensionRetention, { cards: 2, telemetry: 3 });
});
