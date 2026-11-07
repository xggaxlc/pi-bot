import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-retention-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');

const CHUNKS_KEPT = 2000;
const AUDIT_KEPT = 2000;
const APPROVALS_KEPT = 500;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** Chunks are the recall index, keyed by (conversation, entry). `ts` is the indexing time, never the entry time. */
const indexChunk = (conversationId: string, entryId: number, text: string) =>
  platform.memoryDb.indexChunk({
    conversationId,
    entryId: String(entryId),
    botId: 'bot-retention',
    kind: 'user',
    // Deliberately the *indexing* order, not the entry order: a reindex would stamp every old entry as new.
    ts: Date.now(),
    text,
  });

const chunkStats = (conversationId: string) =>
  platform.memoryDb.db
    .prepare('SELECT COUNT(*) AS n, MIN(CAST(entry_id AS INTEGER)) AS oldest, MAX(CAST(entry_id AS INTEGER)) AS newest FROM chunks WHERE conversation_id = ?')
    .get(conversationId) as { n: number; oldest: number | null; newest: number | null };

const auditCount = () =>
  (platform.db.db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n;

const approvalCounts = () => {
  const rows = platform.db.db.prepare('SELECT status, COUNT(*) AS n FROM approvals GROUP BY status').all() as {
    status: string;
    n: number;
  }[];
  return Object.fromEntries(rows.map((row) => [row.status, row.n])) as Record<string, number>;
};

test('chunks: one conversation keeps its newest 2000 entries by entry id, the 500 oldest go', () => {
  const conversationId = 'retention-single';
  for (let entryId = 1; entryId <= 2500; entryId += 1) indexChunk(conversationId, entryId, `chunk ${entryId}`);

  const pruned = platform.memoryDb.pruneChunks();
  assert.ok(pruned.removed >= 500, `pruned at least the overflow, got ${pruned.removed}`);

  const stats = chunkStats(conversationId);
  assert.equal(stats.n, CHUNKS_KEPT, 'keeps exactly the retention window');
  // The boundary is by entry id: 501..2500 survive, 1..500 are gone. `ts` is identical for every row here, so a
  // time-based prune would be arbitrary — this assertion is what pins the ordering to `entry_id`.
  assert.equal(stats.oldest, 501, 'the oldest surviving entry is #501');
  assert.equal(stats.newest, 2500, 'the newest entry is untouched');
});

test('chunks: retention is per conversation, never a global count', () => {
  const big = 'retention-a';
  const small = 'retention-b';
  for (let entryId = 1; entryId <= 2500; entryId += 1) indexChunk(big, entryId, `a chunk ${entryId}`);
  for (let entryId = 1; entryId <= 300; entryId += 1) indexChunk(small, entryId, `b chunk ${entryId}`);

  const pruned = platform.memoryDb.pruneChunks();
  assert.ok(pruned.conversations >= 1);

  const a = chunkStats(big);
  const b = chunkStats(small);
  assert.equal(a.n, CHUNKS_KEPT, 'the long conversation is trimmed to the window');
  assert.equal(a.oldest, 501);
  assert.equal(b.n, 300, 'the short conversation is left whole — retention is not a shared budget');
  assert.equal(b.oldest, 1);
});

test('chunks: the FTS index is pruned with the table (no phantom rows, integrity-check passes)', () => {
  const conversationId = 'retention-fts';
  // Markers are distinct and long enough for the trigram tokenizer.
  for (let entryId = 1; entryId <= 2500; entryId += 1) {
    indexChunk(conversationId, entryId, entryId <= 500 ? `OLDCHUNKMARKER ${entryId}` : `KEEPCHUNKMARKER ${entryId}`);
  }
  platform.memoryDb.pruneChunks();

  const match = (query: string): number =>
    (platform.memoryDb.db.prepare('SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?').get(query) as {
      n: number;
    }).n;

  assert.equal(match('OLDCHUNKMARKER'), 0, 'a deleted chunk leaves no rowid behind in the index');
  assert.ok(match('KEEPCHUNKMARKER') > 0, 'kept chunks are still searchable');

  // Kept as a smoke test only: `integrity-check` does NOT detect a rowid left behind in the index (measured — it
  // still reports ok against a dirty index). The `match()` assertions above are the real check.
  assert.doesNotThrow(() => platform.memoryDb.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('integrity-check')"));
});

test('audit keeps 2000 and answered approvals keep 500, pending approvals are never touched', () => {
  for (let i = 0; i < 2500; i += 1) {
    platform.db.audit({ botId: 'bot-retention', tool: 'bash', capability: 'shell', decision: 'allowed', detail: `row ${i}` });
  }
  assert.equal(platform.db.pruneAudit(), 2500 - AUDIT_KEPT);
  assert.equal(auditCount(), AUDIT_KEPT, 'audit is capped');
  const oldest = platform.db.db.prepare('SELECT MIN(id) AS id FROM audit').get() as { id: number };
  assert.ok(oldest.id > 1, `the newest rows survive, the head is gone (min id ${oldest.id})`);

  // 600 answered + 3 pending: only the answered ones compete for the 500-row window.
  for (let i = 0; i < 600; i += 1) {
    platform.db.createApproval({
      id: `answered-${i}`,
      botId: 'bot-retention',
      conversationId: '1',
      taskId: null,
      tool: 'bash',
      capability: 'shell',
      args: {},
      reason: '',
      status: 'pending',
      createdAt: 1_000 + i,
    });
    platform.db.decideApproval(`answered-${i}`, 'allowed');
  }
  for (let i = 0; i < 3; i += 1) {
    platform.db.createApproval({
      id: `live-${i}`,
      botId: 'bot-retention',
      conversationId: '1',
      taskId: null,
      tool: 'bash',
      capability: 'shell',
      args: {},
      reason: '',
      status: 'pending',
      createdAt: 5_000 + i,
    });
  }

  assert.equal(platform.db.pruneTerminalApprovals(), 600 - APPROVALS_KEPT);
  const counts = approvalCounts();
  assert.equal(counts.allowed, APPROVALS_KEPT, 'answered approvals keep the newest 500');
  assert.equal(counts.pending, 3, 'a pending approval is live work, never pruned');
  // The survivors are the newest by created_at: the three pending rows are newer than all of them and stay.
  const kept = platform.db.db.prepare("SELECT MIN(created_at) AS oldest FROM approvals WHERE status = 'allowed'").get() as {
    oldest: number;
  };
  assert.equal(kept.oldest, 1_000 + 100, 'the oldest 100 answered approvals are the ones dropped');
});

test('a failing prune is swallowed: start() still resolves and the platform keeps working', async () => {
  const memoryDb = platform.memoryDb as unknown as { pruneChunks: () => unknown };
  const original = memoryDb.pruneChunks;
  memoryDb.pruneChunks = () => {
    throw new Error('boom: disk image is malformed');
  };
  try {
    // `start()` awaits exactly this method, so "does not reject" is the property that matters.
    const result = await platform.applyRetention();
    assert.equal(result.ok, false, 'a failed step is reported, not thrown');
    assert.match(result.failures.join('; '), /boom/);
  } finally {
    memoryDb.pruneChunks = original as typeof memoryDb.pruneChunks;
  }

  // The other steps still ran, and the platform is usable right after.
  assert.ok(platform.store.listBots().length >= 0);
  const healthy = await platform.applyRetention();
  assert.equal(healthy.ok, true, 'the next start prunes normally again');
});
