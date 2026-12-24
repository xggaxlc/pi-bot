/**
 * 升级前遗留同 id 状态的回收站到期清理回归测试：
 * - live：同 id 存活 Bot 与旧回收站条目 A 并存时，A 到期只移除 A 目录，不得删除存活 Bot 的对话与关联数据；
 * - two-entries：同 id 存在较旧条目 A 与较新条目 B 时，A 到期只移除 A 目录，恢复 B 后对话与关联数据完整；
 * - last-entry：最后一个同 id 条目到期且没有存活 Bot 时，之前保留的数据会被清干净，id 可重新建新对话；
 * - same-ms：同毫秒两个条目（无后缀与 `-1`）同批到期时，较旧条目跳过清库、较新条目完成清库，两目录均删除；
 * - single-entry：普通单条目到期行为不变（purged = 1、清会话、保留 bot scope ext_state）；
 * - fail-closed：trash/ 不可读时不得删库行也不得删目录。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-trash-legacy-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = path.join(ROOT, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, JSON.stringify({ providers: {} }));

const { app, platform } = await import('../src/server.js');
const { MaintenanceService } = await import('../src/runtime/maintenance.js');
const { fsStamp } = await import('../src/util/files.js');
const {
  TRASH_RETENTION_DAYS,
  listTrash,
  trashRoot,
} = await import('../src/domain/trash.js');

const DAY = 24 * 60 * 60 * 1000;

after(async () => {
  await platform.stop();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

async function appendUserMessage(conversationId: number, text: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversationId as never, {
      kind: 'app.chat',
      model: [{ role: 'user', content: [{ type: 'text', text }] }],
      data: { text, author: 'user' },
    } as never);
  }, BACKGROUND_CONTEXT);
}

function makeMaintenance(nowMs: number) {
  return new MaintenanceService({
    dataDir: ROOT,
    botIds: () => platform.store.listBots().map((bot) => bot.id),
    quotaMb: () => 2048,
    now: () => nowMs,
    botRetention: (entries) => platform.applyTrashRetention(entries),
  });
}

function transcriptTexts(entries: readonly { text: string }[]): string[] {
  return entries.map((entry) => entry.text);
}

function countRows(db: { prepare(sql: string): { get(...args: unknown[]): unknown } }, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...params) as { n?: unknown } | undefined;
  return Number(row?.n ?? 0);
}

function copyDirRecursive(src: string, dst: string): void {
  fs.cpSync(src, dst, { recursive: true });
}

interface SideFixtureIds {
  dmId: string;
  botId: string;
  secretReqId: string;
  followUpId: string;
  bgJobId: string;
  webhookEndpointId: string;
  webhookEventId: string;
  wakeRequestId: string;
  swarmId: string;
  swarmMemberConvId: string;
  memoryEntryId: string;
  extBotKey: string;
  extConvKey: string;
}

function seedSideRows(botId: string, dmId: string, createdAt: number): SideFixtureIds {
  const db = platform.db.db;
  const tag = `${botId}-${Math.floor(createdAt)}`;
  const ids: SideFixtureIds = {
    dmId,
    botId,
    secretReqId: `sr-${tag}`,
    followUpId: `fu-${tag}`,
    bgJobId: `bg-${tag}`,
    webhookEndpointId: `wh-ep-${tag}`,
    webhookEventId: `wh-ev-${tag}`,
    wakeRequestId: `wake-${tag}`,
    swarmId: `sw-${tag}`,
    swarmMemberConvId: `sw-mem-${tag}`,
    memoryEntryId: `mem-${tag}`,
    extBotKey: `ext-bot-${tag}`,
    extConvKey: `ext-conv-${tag}`,
  };

  db.prepare(
    `INSERT INTO dm_topics (conversation_id, topic_index, first_entry_id, first_seq, last_seq, started_at, entry_count, has_content, preview)
     VALUES (?, 0, 'e0', 1, 1, ?, 1, 1, 'hello')`,
  ).run(dmId, createdAt);
  db.prepare(
    'INSERT INTO dm_topic_state (conversation_id, scanned_seq, updated_at) VALUES (?, 1, ?)',
  ).run(dmId, createdAt);
  db.prepare(
    `INSERT INTO secret_requests (id, bot_id, conversation_id, key_name, label, reason, status, created_at)
     VALUES (?, ?, ?, 'TEST_KEY', 'Test', 'legacy test', 'pending', ?)`,
  ).run(ids.secretReqId, botId, dmId, createdAt);
  db.prepare(
    `INSERT INTO follow_ups (id, bot_id, conversation_id, reason, fire_at, status, runtime_task_id, created_at)
     VALUES (?, ?, ?, 'legacy followup', ?, 'pending', NULL, ?)`,
  ).run(ids.followUpId, botId, dmId, createdAt + DAY, createdAt);
  db.prepare(
    `INSERT INTO background_jobs (id, bot_id, conversation_id, kind, command, status, log_path, created_at, started_at)
     VALUES (?, ?, ?, 'shell', 'echo ok', 'exited', '', ?, ?)`,
  ).run(ids.bgJobId, botId, dmId, createdAt, createdAt);
  db.prepare(
    `INSERT INTO webhook_endpoints (id, bot_id, name, source, secret_hash, secret_prefix, enabled, created_at, updated_at)
     VALUES (?, ?, 'legacy-ep', 'generic', 'hash', 'wh_', 1, ?, ?)`,
  ).run(ids.webhookEndpointId, botId, createdAt, createdAt);
  db.prepare(
    `INSERT INTO webhook_events (id, bot_id, endpoint_id, source, external_event_id, event_type, headers_json, payload_json, status, created_at)
     VALUES (?, ?, ?, 'generic', ?, 'push', '{}', '{}', 'pending', ?)`,
  ).run(ids.webhookEventId, botId, ids.webhookEndpointId, `ext-${tag}`, createdAt);
  db.prepare(
    `INSERT INTO acp_pending_wakes (bot_id, conversation_id, request_id, source_kind, source_id, session_kind, model_prompt, display_text, entry_kind, entry_data_json, created_at)
     VALUES (?, ?, ?, 'webhook_batch', ?, 'dm', 'prompt', 'display', 'app.chat', '{}', ?)`,
  ).run(botId, dmId, ids.wakeRequestId, ids.webhookEventId, createdAt);
  db.prepare(
    `INSERT INTO swarms (id, bot_id, coordinator_conversation_id, title, goal, status, created_at, updated_at)
     VALUES (?, ?, ?, 'legacy-swarm', 'keep me', 'completed', ?, ?)`,
  ).run(ids.swarmId, botId, dmId, createdAt, createdAt);
  db.prepare(
    `INSERT INTO swarm_members (swarm_id, name, bot_id, conversation_id, role, state, created_at, updated_at)
     VALUES (?, 'worker-1', ?, ?, 'worker', 'killed', ?, ?)`,
  ).run(ids.swarmId, botId, ids.swarmMemberConvId, createdAt, createdAt);

  const memDb = (platform.memoryDb as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): { lastInsertRowid: number | bigint } } } }).db;
  const chunkRes = memDb.prepare(
    `INSERT INTO chunks (conversation_id, entry_id, bot_id, kind, ts, text) VALUES (?, ?, ?, 'chat', ?, 'legacy recall chunk')`,
  ).run(dmId, ids.memoryEntryId, botId, createdAt);
  memDb.prepare('INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)').run(chunkRes.lastInsertRowid, 'legacy recall chunk');

  const extDb = platform.extensionHost.db.db;
  extDb.prepare(
    `INSERT INTO ext_state (ext_id, scope_type, scope_id, key, value_json, updated_at) VALUES ('ext-test', 'bot', ?, ?, '{}', ?)`,
  ).run(botId, ids.extBotKey, createdAt);
  extDb.prepare(
    `INSERT INTO ext_state (ext_id, scope_type, scope_id, key, value_json, updated_at) VALUES ('ext-test', 'conversation', ?, ?, '{}', ?)`,
  ).run(dmId, ids.extConvKey, createdAt);

  return ids;
}

function assertSideRowsPresence(ids: SideFixtureIds, expectPresent: boolean, expectBotScopePresent = true): void {
  const expected = expectPresent ? 1 : 0;
  const db = platform.db.db;
  const memDb = (platform.memoryDb as unknown as { db: { prepare(sql: string): { get(...args: unknown[]): unknown } } }).db;
  const extDb = platform.extensionHost.db.db;

  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM dm_topics WHERE conversation_id = ?', ids.dmId), expected, 'dm_topics');
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM dm_topic_state WHERE conversation_id = ?', ids.dmId), expected, 'dm_topic_state');
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM secret_requests WHERE id = ?', ids.secretReqId), expected, 'secret_requests');
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM follow_ups WHERE id = ?', ids.followUpId), expected, 'follow_ups');
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM background_jobs WHERE id = ?', ids.bgJobId), expected, 'background_jobs');
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM webhook_endpoints WHERE id = ?', ids.webhookEndpointId), expected, 'webhook_endpoints');
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM webhook_events WHERE id = ?', ids.webhookEventId), expected, 'webhook_events');
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM acp_pending_wakes WHERE request_id = ?', ids.wakeRequestId), expected, 'acp_pending_wakes');
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM swarms WHERE id = ?', ids.swarmId), expected, 'swarms');
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM swarm_members WHERE swarm_id = ?', ids.swarmId), expected, 'swarm_members');
  if (expectPresent) {
    assert.equal(countRows(memDb, 'SELECT COUNT(*) AS n FROM chunks WHERE conversation_id = ? AND entry_id = ?', ids.dmId, ids.memoryEntryId), 1, 'memory chunk');
  } else {
    assert.equal(countRows(memDb, 'SELECT COUNT(*) AS n FROM chunks WHERE conversation_id = ?', ids.dmId), 0, 'memory chunks');
  }
  assert.equal(countRows(extDb, "SELECT COUNT(*) AS n FROM ext_state WHERE scope_type = 'conversation' AND scope_id = ? AND key = ?", ids.dmId, ids.extConvKey), expected, 'ext_state conversation');
  assert.equal(countRows(extDb, "SELECT COUNT(*) AS n FROM ext_state WHERE scope_type = 'bot' AND scope_id = ? AND key = ?", ids.botId, ids.extBotKey), expectBotScopePresent ? 1 : 0, 'ext_state bot');
}

function createLegacyTrashCopy(botId: string, deletedAt: number, suffix = ''): string {
  const dirname = `${botId}--${fsStamp(deletedAt)}${suffix}`;
  const dst = path.join(trashRoot({ dataDir: ROOT }), dirname);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  copyDirRecursive(path.join(ROOT, 'bots', botId), dst);
  return dirname;
}

async function createBotWithDm(id: string, name: string, firstMsg: string) {
  const res = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, name, soul: `# ${name}\n` }),
  });
  assert.equal(res.status, 200);
  const thread = await platform.ensureDmThread(id);
  const dmId = String(thread.id);
  await appendUserMessage(Number(dmId), firstMsg);
  return dmId;
}

test('live：存活 Bot 与旧回收站条目 A 并存时，A 到期只删 A 目录，存活 Bot 对话与关联数据完整保留', async () => {
  const botId = 'legacy-live-bot';
  const t0 = Date.now();
  const dmId = await createBotWithDm(botId, 'Legacy Live', 'old msg before A');
  const sideIds = seedSideRows(botId, dmId, t0);

  // 模拟升级前遗留状态：旧条目 A（deletedAt = t1 > t0）在回收站，同时同 id 的存活 Bot 仍在运行并继续写入 d0。
  const t1 = t0 + 10_000;
  const dirnameA = createLegacyTrashCopy(botId, t1);
  // 即使 A 在旧版本里曾留下 .purging 标记，也必须跳过清库并把 A 与标记一起移除。
  fs.writeFileSync(path.join(trashRoot({ dataDir: ROOT }), `${dirnameA}.purging`), `${t1}\n`);
  await appendUserMessage(Number(dmId), 'new msg after A');

  const result = await makeMaintenance(t1 + (TRASH_RETENTION_DAYS + 1) * DAY).runOnce({ force: true });
  assert.equal(result.ok, true, result.error ?? result.note);
  assert.equal(result.trashRemoved.includes(dirnameA), true, '旧条目 A 的目录应当正常移除，不能卡住');
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), dirnameA)), false);
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), `${dirnameA}.purging`)), false);

  assert.equal(platform.store.getBot(botId)?.id, botId);
  const texts = transcriptTexts(await platform.transcript(dmId));
  assert.deepEqual(texts, ['old msg before A', 'new msg after A']);
  assert.equal((await platform.listThreads(botId)).length, 1);
  assertSideRowsPresence(sideIds, true, true);
});

test('two-entries + last-entry：A 到期保留 B 的全部数据；恢复 B 完整；最终条目到期后保留数据被清干净', async () => {
  const botId = 'legacy-two-entries';
  const t0 = Date.now();
  const dmId = await createBotWithDm(botId, 'Legacy Two', 'old msg from A');
  const sideIds = seedSideRows(botId, dmId, t0);

  // 构造旧条目 A（t1）与新实例（复用 d0 并继续写入）被删后的新条目 B（t2）。
  const t1 = t0 + 10_000;
  const t2 = t0 + 3 * DAY;
  const dirnameA = createLegacyTrashCopy(botId, t1);
  await appendUserMessage(Number(dmId), 'new msg from B');
  const delRes = await app.request(`http://localhost/api/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  const rawB = listTrash({ dataDir: ROOT }).find((item) => item.botId === botId && item.dirname !== dirnameA);
  assert.ok(rawB);
  const dirnameB = `${botId}--${fsStamp(t2)}`;
  fs.renameSync(path.join(trashRoot({ dataDir: ROOT }), rawB.dirname), path.join(trashRoot({ dataDir: ROOT }), dirnameB));

  // 第一阶段：A 到期（t1 + 8d），B 尚未到期（t2 + 7d）。
  const roundA = await makeMaintenance(t1 + (TRASH_RETENTION_DAYS + 1) * DAY).runOnce({ force: true });
  assert.equal(roundA.ok, true, roundA.error ?? roundA.note);
  assert.equal(roundA.trashRemoved.includes(dirnameA), true, '旧条目 A 目录应当删除');
  assert.equal(roundA.trashRemoved.includes(dirnameB), false, '未到期条目 B 目录应当保留');
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), dirnameA)), false);
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), dirnameB)), true);

  // 恢复 B 后，对话与所有关联数据必须完整。
  const restoreRes = await app.request(`http://localhost/api/trash/${encodeURIComponent(dirnameB)}/restore`, {
    method: 'POST',
  });
  assert.equal(restoreRes.status, 200);
  assert.deepEqual(transcriptTexts(await platform.transcript(dmId)), ['old msg from A', 'new msg from B']);
  assert.equal((await platform.listThreads(botId)).length, 1);
  assertSideRowsPresence(sideIds, true, true);

  // 第二阶段：再次删除 B 作为最后一条记录 C（无存活 Bot、无更新条目），到期后保留数据必须清干净。
  const t3 = t0 + 4 * DAY;
  const delRes2 = await app.request(`http://localhost/api/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' });
  assert.equal(delRes2.status, 200);
  const rawC = listTrash({ dataDir: ROOT }).find((item) => item.botId === botId);
  assert.ok(rawC);
  const dirnameC = `${botId}--${fsStamp(t3)}`;
  fs.renameSync(path.join(trashRoot({ dataDir: ROOT }), rawC.dirname), path.join(trashRoot({ dataDir: ROOT }), dirnameC));

  const roundC = await makeMaintenance(t3 + (TRASH_RETENTION_DAYS + 1) * DAY).runOnce({ force: true });
  assert.equal(roundC.ok, true, roundC.error ?? roundC.note);
  assert.equal(roundC.trashRemoved.includes(dirnameC), true);
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), dirnameC)), false);
  assert.deepEqual(await platform.transcript(dmId), []);
  assert.equal((await platform.listThreads(botId)).length, 0);
  assert.equal(countRows(platform.db.db, 'SELECT COUNT(*) AS n FROM thread_index WHERE conversation_id = ? AND purged_at <> 0', dmId), 1);
  // 普通回收站过期清理带 createdBefore，按既有口径保留 ext_state bot scope。
  assertSideRowsPresence(sideIds, false, true);

  // 清除后同 id 可新建且拿到全新对话。
  const recreateRes = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: botId, name: 'Legacy Recreated' }),
  });
  assert.equal(recreateRes.status, 200);
  const freshDm = String((await platform.ensureDmThread(botId)).id);
  assert.notEqual(freshDm, dmId);
});

test('same-ms：同毫秒两个条目按后缀排序，旧条目跳过清库、新条目完成清库且两目录均删', async () => {
  const botId = 'legacy-same-ms';
  const t0 = Date.now();
  const dmId = await createBotWithDm(botId, 'Legacy Same Ms', 'same ms body');
  const sideIds = seedSideRows(botId, dmId, t0);

  const t1 = t0 + 10_000;
  const dirnameA = createLegacyTrashCopy(botId, t1);
  const dirnameB = createLegacyTrashCopy(botId, t1, '-1');
  fs.rmSync(path.join(ROOT, 'bots', botId), { recursive: true, force: true });
  platform.store.invalidateBotsListing();
  platform.store.invalidateBotCache(botId);

  const entries = listTrash({ dataDir: ROOT }).filter((item) => item.botId === botId);
  const entryA = entries.find((item) => item.dirname === dirnameA)!;
  const entryB = entries.find((item) => item.dirname === dirnameB)!;
  assert.ok(entryA && entryB);

  // 刻意按旧 -> 新顺序传入，验证 A 跳过且不阻塞、B 执行清理。
  const outcome = await platform.applyTrashRetention([entryA, entryB]);
  assert.equal(outcome.ok, true, outcome.failures.join(';'));
  assert.deepEqual(outcome.blocked, []);
  assert.equal(outcome.purged, 1);

  const pruned = await makeMaintenance(t1 + (TRASH_RETENTION_DAYS + 1) * DAY).runOnce({ force: true });
  assert.equal(pruned.ok, true, pruned.error ?? pruned.note);
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), dirnameA)), false);
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir: ROOT }), dirnameB)), false);
  assert.deepEqual(await platform.transcript(dmId), []);
  assertSideRowsPresence(sideIds, false, true);
});

test('single-entry：普通单条目过期行为不变', async () => {
  const botId = 'legacy-single-entry';
  const t0 = Date.now();
  const dmId = await createBotWithDm(botId, 'Single Entry', 'single body');
  const sideIds = seedSideRows(botId, dmId, t0);

  const t1 = t0 + 10_000;
  const dirname = createLegacyTrashCopy(botId, t1);
  fs.rmSync(path.join(ROOT, 'bots', botId), { recursive: true, force: true });
  platform.store.invalidateBotsListing();
  platform.store.invalidateBotCache(botId);

  const entry = listTrash({ dataDir: ROOT }).find((item) => item.dirname === dirname)!;
  assert.ok(entry);
  const outcome = await platform.applyTrashRetention([entry]);
  assert.equal(outcome.ok, true, outcome.failures.join(';'));
  assert.equal(outcome.purged, 1);
  assert.deepEqual(outcome.blocked, []);
  assert.deepEqual(await platform.transcript(dmId), []);
  assert.equal((await platform.listThreads(botId)).length, 0);
  assertSideRowsPresence(sideIds, false, true);
});

test('fail-closed：trash/ 不可读时 applyTrashRetention 不删库行并把条目记入 blocked', async (t) => {
  if (process.getuid?.() === 0) {
    t.skip('root 权限会绕过 chmod 000');
    return;
  }
  const botId = 'legacy-fail-closed';
  const dmId = await createBotWithDm(botId, 'Fail Closed', 'do not drop');
  const t1 = Date.now() + 10_000;
  const dirname = createLegacyTrashCopy(botId, t1);
  fs.rmSync(path.join(ROOT, 'bots', botId), { recursive: true, force: true });
  platform.store.invalidateBotsListing();
  platform.store.invalidateBotCache(botId);

  const entry = listTrash({ dataDir: ROOT }).find((item) => item.dirname === dirname)!;
  const rootTrash = trashRoot({ dataDir: ROOT });
  const prevMode = fs.statSync(rootTrash).mode & 0o777;
  try {
    fs.chmodSync(rootTrash, 0o000);
    const outcome = await platform.applyTrashRetention([entry]);
    assert.equal(outcome.ok, false);
    assert.deepEqual(outcome.blocked, [dirname]);
    assert.equal(outcome.purged, 0);
  } finally {
    fs.chmodSync(rootTrash, prevMode);
  }
  assert.deepEqual(transcriptTexts(await platform.transcript(dmId)), ['do not drop']);
  assert.equal(fs.existsSync(path.join(rootTrash, dirname)), true);
});
