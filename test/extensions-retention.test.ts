import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-telemetry-retention-'));
process.env.PI_BOT_DATA = tmpRoot;

const { EntryTelemetryDb } = await import('../src/db/entry-telemetry.js');
const { MaintenanceService } = await import('../src/runtime/maintenance.js');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;

test('EntryTelemetryDb prunes rows older than 30 days while preserving fresh rows', () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'case-db-'));
  const db = new EntryTelemetryDb(path.join(dir, 'entry-telemetry.db'));
  try {
    const now = Date.parse('2026-11-20T00:00:00.000Z');
    db.record({ entryId: 'tel-old', conversationId: 'conv-a', ttftMs: 12, now: now - 40 * DAY });
    db.record({ entryId: 'tel-fresh', conversationId: 'conv-a', ttftMs: 13, now: now - 1 * DAY });

    assert.deepEqual(db.pruneRetention({ now }), { telemetry: 1 });
    assert.equal(db.get('tel-old'), undefined);
    assert.deepEqual(db.get('tel-fresh'), { ttftMs: 13 });
  } finally {
    db.close();
  }
});

test('MaintenanceService runs telemetryRetention during daily pass', async () => {
  const dataDir = fs.mkdtempSync(path.join(tmpRoot, 'case-maintenance-'));
  let calls = 0;
  const service = new MaintenanceService({
    dataDir,
    botIds: () => [],
    quotaMb: () => 2048,
    backup: (async () => ({ files: [], dir: path.join(dataDir, 'backups', 'daily'), ok: true })) as never,
    telemetryRetention: () => {
      calls += 1;
      return { telemetry: 3 };
    },
  });
  const result = await service.runOnce({ force: true });
  assert.equal(calls, 1);
  assert.deepEqual(result.telemetryRetention, { telemetry: 3 });
});
