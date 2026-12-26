import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BotDb } from '../src/db.js';
import { BOT_DB_SCHEMA_VERSION } from '../src/db/schema.js';
import {
  appendSwarmMessageTx,
  countRecentPairwiseExchanges,
  enqueueOrCoalesceSwarmWakeTx,
  getActiveSwarmByConversation,
  getCoordinatorLastDeliveredSeq,
  getSwarmRow,
  insertSwarm,
  countSwarmRows,
  insertSwarmMemberRow,
  listSwarmMemberConversationIds,
  listSwarmMemberRows,
  listSwarmRows,
  listSwarmRowsPaged,
  markSwarmWakeRunning,
  settleSwarmWake,
  toSwarmView,
  updateSwarmMemberStateRow,
  updateSwarmOverviewRow,
  updateSwarmStatusRow,
} from '../src/db/swarms.js';
import { normalizeSwarmOverviewForStatus } from '../src/contracts/swarm.js';
import { decodeWorkCursor } from '../src/db/work-items-read.js';
import { extractAndValidateMentions } from '../src/runtime/swarm/mentions.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-store-'));
const botDb = new BotDb(path.join(dir, 'bot.db'));
const sql = botDb.db;

after(() => {
  botDb.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('BOT_DB_SCHEMA_VERSION bumped to 25 and swarms tables exist', () => {
  assert.equal(BOT_DB_SCHEMA_VERSION, 25);
  const tables = sql
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'swarm%' ORDER BY name")
    .all() as { name: string }[];
  assert.deepEqual(
    tables.map((r) => r.name),
    ['swarm_members', 'swarm_messages', 'swarm_wakes', 'swarms'],
  );
});

test('idx_swarms_active_dm enforces at most one non-terminal swarm per DM', () => {
  const now = 1_700_000_000_000;
  insertSwarm(sql, {
    id: 'sw_one',
    botId: 'bot-a',
    coordinatorConversationId: '101',
    title: 'One',
    goal: 'First room',
    maxMembers: 6,
    maxConcurrent: 3,
    maxBoardMessages: 80,
    maxAutoWakes: 24,
    now,
  });
  assert.equal(getActiveSwarmByConversation(sql, '101')?.id, 'sw_one');

  assert.throws(() => {
    insertSwarm(sql, {
      id: 'sw_two',
      botId: 'bot-a',
      coordinatorConversationId: '101',
      title: 'Two',
      goal: 'Duplicate active room',
      maxMembers: 6,
      maxConcurrent: 3,
      maxBoardMessages: 80,
      maxAutoWakes: 24,
      now: now + 1,
    });
  }, /UNIQUE constraint failed/);

  // Closing sw_one frees the DM slot.
  updateSwarmStatusRow(sql, 'sw_one', { status: 'completed', now: now + 2, closedAt: now + 2 });
  assert.equal(getActiveSwarmByConversation(sql, '101'), undefined);

  insertSwarm(sql, {
    id: 'sw_two',
    botId: 'bot-a',
    coordinatorConversationId: '101',
    title: 'Two',
    goal: 'Second room after completion',
    maxMembers: 6,
    maxConcurrent: 3,
    maxBoardMessages: 80,
    maxAutoWakes: 24,
    now: now + 3,
  });
  assert.equal(getActiveSwarmByConversation(sql, '101')?.id, 'sw_two');
});

test('appendSwarmMessageTx atomically increments board_seq and bot_message_count', () => {
  const now = 1_700_000_010_000;
  insertSwarm(sql, {
    id: 'sw_msg',
    botId: 'bot-a',
    coordinatorConversationId: '202',
    title: 'Msgs',
    goal: 'Atomic seq',
    maxMembers: 6,
    maxConcurrent: 3,
    maxBoardMessages: 80,
    maxAutoWakes: 24,
    now,
  });

  const m1 = appendSwarmMessageTx(sql, {
    swarmId: 'sw_msg',
    author: 'user',
    kind: 'user_note',
    mentions: ['alpha'],
    body: 'human note',
    now: now + 1,
  });
  assert.equal(m1.message.seq, 1);
  assert.equal(m1.swarm.boardSeq, 1);
  assert.equal(m1.swarm.botMessageCount, 0);

  const m2 = appendSwarmMessageTx(sql, {
    swarmId: 'sw_msg',
    author: 'system',
    kind: 'system',
    mentions: [],
    body: 'system note',
    now: now + 2,
  });
  assert.equal(m2.message.seq, 2);
  assert.equal(m2.swarm.boardSeq, 2);
  assert.equal(m2.swarm.botMessageCount, 0);

  const m3 = appendSwarmMessageTx(sql, {
    swarmId: 'sw_msg',
    author: 'alpha',
    kind: 'update',
    mentions: ['beta'],
    body: '@beta ping',
    now: now + 3,
  });
  assert.equal(m3.message.seq, 3);
  assert.equal(getSwarmRow(sql, 'sw_msg')?.botMessageCount, 1);

  const m4 = appendSwarmMessageTx(sql, {
    swarmId: 'sw_msg',
    author: 'beta',
    kind: 'update',
    mentions: ['alpha'],
    body: '@alpha pong',
    now: now + 4,
  });
  assert.equal(m4.message.seq, 4);
  assert.equal(countRecentPairwiseExchanges(sql, 'sw_msg', 'alpha', 'beta'), 2);

  // Coordinator / user message breaks pairwise streak.
  appendSwarmMessageTx(sql, {
    swarmId: 'sw_msg',
    author: 'coordinator',
    kind: 'update',
    mentions: [],
    body: 'reset streak',
    now: now + 5,
  });
  assert.equal(countRecentPairwiseExchanges(sql, 'sw_msg', 'alpha', 'beta'), 0);
});

test('wake coalescing, coordinator delivered watermark, and member conversation list', () => {
  const now = 1_700_000_020_000;
  insertSwarm(sql, {
    id: 'sw_wake',
    botId: 'bot-w',
    coordinatorConversationId: '303',
    title: 'Wakes',
    goal: 'Coalesce',
    maxMembers: 6,
    maxConcurrent: 3,
    maxBoardMessages: 80,
    maxAutoWakes: 24,
    now,
  });
  insertSwarmMemberRow(sql, {
    swarmId: 'sw_wake',
    name: 'worker-a',
    botId: 'bot-w',
    conversationId: '304',
    role: 'worker',
    now,
  });
  assert.deepEqual(listSwarmMemberConversationIds(sql, 'bot-w'), ['304']);

  const first = enqueueOrCoalesceSwarmWakeTx(sql, {
    id: 'wk_1',
    swarmId: 'sw_wake',
    memberName: 'worker-a',
    fromSeq: 1,
    toSeq: 2,
    urgent: false,
    now,
  });
  assert.equal(first.coalesced, false);
  const second = enqueueOrCoalesceSwarmWakeTx(sql, {
    id: 'wk_2',
    swarmId: 'sw_wake',
    memberName: 'worker-a',
    fromSeq: 3,
    toSeq: 5,
    urgent: true,
    now: now + 1,
  });
  assert.equal(second.coalesced, true);
  assert.equal(second.wake.id, 'wk_1');
  assert.equal(second.wake.fromSeq, 1);
  assert.equal(second.wake.toSeq, 5);
  assert.equal(second.wake.urgent, true);

  assert.equal(getCoordinatorLastDeliveredSeq(sql, 'sw_wake'), 0);
  const c1 = enqueueOrCoalesceSwarmWakeTx(sql, {
    id: 'wk_c1',
    swarmId: 'sw_wake',
    memberName: 'coordinator',
    fromSeq: 1,
    toSeq: 7,
    now: now + 2,
  });
  markSwarmWakeRunning(sql, c1.wake.id, now + 3);
  settleSwarmWake(sql, c1.wake.id, 'done', now + 4);
  assert.equal(getCoordinatorLastDeliveredSeq(sql, 'sw_wake'), 7);
});

test('extractAndValidateMentions enforces @all, @killed, unknown explicit, email, self-strip', () => {
  const now = 1_700_000_030_000;
  insertSwarm(sql, {
    id: 'sw_mentions',
    botId: 'bot-m',
    coordinatorConversationId: '404',
    title: 'Mentions',
    goal: 'Parse mentions',
    maxMembers: 6,
    maxConcurrent: 3,
    maxBoardMessages: 80,
    maxAutoWakes: 24,
    now,
  });
  insertSwarmMemberRow(sql, {
    swarmId: 'sw_mentions',
    name: 'dev',
    botId: 'bot-m',
    conversationId: '405',
    role: 'worker',
    now,
  });
  insertSwarmMemberRow(sql, {
    swarmId: 'sw_mentions',
    name: 'qa',
    botId: 'bot-m',
    conversationId: '406',
    role: 'verifier',
    now,
  });
  insertSwarmMemberRow(sql, {
    swarmId: 'sw_mentions',
    name: 'gone',
    botId: 'bot-m',
    conversationId: '407',
    role: 'worker',
    state: 'killed',
    now,
  });
  const members = listSwarmMemberRows(sql, 'sw_mentions');

  // Coordinator can @all -> alive workers only.
  const allOk = extractAndValidateMentions({
    body: '@all please start',
    author: 'coordinator',
    members,
  });
  assert.deepEqual(allOk, { ok: true, mentions: ['dev', 'qa'] });

  // Worker cannot @all.
  const allDenied = extractAndValidateMentions({
    body: '@all help',
    author: 'dev',
    members,
  });
  assert.equal(allDenied.ok, false);

  // @killed rejected.
  const killedDenied = extractAndValidateMentions({
    body: 'cc @gone',
    author: 'coordinator',
    members,
  });
  assert.equal(killedDenied.ok, false);

  // Explicit unknown rejected, prose unknown & email ignored, self stripped.
  const explicitUnknown = extractAndValidateMentions({
    body: 'hello',
    explicitMentions: ['ghost'],
    author: 'coordinator',
    members,
  });
  assert.equal(explicitUnknown.ok, false);

  const proseAndEmail = extractAndValidateMentions({
    body: 'mail foo@example.com, ping @unknownword, self @dev, target @qa and @coordinator',
    author: 'dev',
    members,
  });
  assert.deepEqual(proseAndEmail, { ok: true, mentions: ['qa', 'coordinator'] });
});

test('G5: insertSwarm fallback defaults match SQL defaults (48/8/400/160/2/6)', () => {
  const row = insertSwarm(sql, {
    id: 'sw_defaults',
    botId: 'bot-def',
    coordinatorConversationId: '505',
    title: 'Defaults',
    goal: 'Check default budgets',
    now: 1_700_000_040_000,
  });
  assert.equal(row.maxMembers, 48);
  assert.equal(row.maxConcurrent, 8);
  assert.equal(row.maxBoardMessages, 400);
  assert.equal(row.maxAutoWakes, 160);
  assert.equal(row.maxDepth, 2);
  assert.equal(row.maxChildrenPerMember, 6);
});

test('P2: Chinese-adjacent @mention matches without matching email addresses', () => {
  const members = [
    { swarmId: 'sw_cn', name: 'dev', botId: 'b1', conversationId: 'c1', role: 'worker' as const, state: 'waiting' as const, lastDeliveredSeq: 0, lastReadSeq: 0, wakeCount: 0, error: '', createdAt: 0, updatedAt: 0 },
  ];
  const res = extractAndValidateMentions({
    body: '请@dev看一下，不要误判first.last@example.com',
    author: 'coordinator',
    members,
  });
  assert.deepEqual(res, { ok: true, mentions: ['dev'] });
});

test('A5: deleteSwarmsForBot cascades all 4 tables and respects createdBefore', () => {
  const t0 = 1_700_005_000_000;
  insertSwarm(sql, { id: 'sw_del_old', botId: 'bot-del', coordinatorConversationId: '901', title: 'old', goal: 'g', now: t0 });
  insertSwarmMemberRow(sql, { swarmId: 'sw_del_old', name: 'a', botId: 'bot-del', conversationId: '902', role: 'worker', now: t0 });
  appendSwarmMessageTx(sql, { swarmId: 'sw_del_old', author: 'a', kind: 'update', mentions: [], body: 'hi', now: t0 });
  enqueueOrCoalesceSwarmWakeTx(sql, { id: 'wk_del_old', swarmId: 'sw_del_old', memberName: 'a', fromSeq: 1, toSeq: 1, now: t0 });

  insertSwarm(sql, { id: 'sw_del_new', botId: 'bot-del', coordinatorConversationId: '903', title: 'new', goal: 'g', now: t0 + 10_000 });
  insertSwarm(sql, { id: 'sw_keep', botId: 'bot-keep', coordinatorConversationId: '904', title: 'keep', goal: 'g', now: t0 });

  assert.equal(botDb.deleteSwarmsForBot('bot-del', t0 + 5_000), 1);
  assert.equal(getSwarmRow(sql, 'sw_del_old'), undefined);
  assert.equal((sql.prepare('SELECT COUNT(*) AS c FROM swarm_members WHERE swarm_id = ?').get('sw_del_old') as any).c, 0);
  assert.equal((sql.prepare('SELECT COUNT(*) AS c FROM swarm_messages WHERE swarm_id = ?').get('sw_del_old') as any).c, 0);
  assert.equal((sql.prepare('SELECT COUNT(*) AS c FROM swarm_wakes WHERE swarm_id = ?').get('sw_del_old') as any).c, 0);
  assert.ok(getSwarmRow(sql, 'sw_del_new'));
  assert.ok(getSwarmRow(sql, 'sw_keep'));

  assert.equal(botDb.deleteSwarmsForBot('bot-del'), 1);
  assert.equal(getSwarmRow(sql, 'sw_del_new'), undefined);
  assert.ok(getSwarmRow(sql, 'sw_keep'));
});

test('P2: v16 -> v18 bot.db migration creates all 4 swarm tables idempotently', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { migrateBotDb } = await import('../src/db/schema.js');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-mig-'));
  const raw = new DatabaseSync(path.join(migDir, 'legacy.db'));
  try {
    migrateBotDb(raw);
    raw.exec('DROP TABLE IF EXISTS swarm_wakes; DROP TABLE IF EXISTS swarm_messages; DROP TABLE IF EXISTS swarm_members; DROP TABLE IF EXISTS swarms; PRAGMA user_version = 16;');
    migrateBotDb(raw);
    migrateBotDb(raw);
    const uv = (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    assert.equal(uv, BOT_DB_SCHEMA_VERSION);
    for (const table of ['swarms', 'swarm_members', 'swarm_messages', 'swarm_wakes']) {
      const hit = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      assert.ok(hit, `table ${table} must exist after v16 -> v18 migration`);
    }
  } finally {
    raw.close();
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

test('v17 -> v18 bot.db migration adds swarm_members.acp_agent_id idempotently and keeps rows', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { migrateBotDb } = await import('../src/db/schema.js');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-mig18-'));
  const raw = new DatabaseSync(path.join(migDir, 'legacy.db'));
  try {
    migrateBotDb(raw);
    // 回到 v17：去掉 v18 新增的列，并写入一个旧成员行。
    raw.exec('ALTER TABLE swarm_members DROP COLUMN acp_agent_id');
    raw.exec('PRAGMA user_version = 17');
    raw.prepare(
      `INSERT INTO swarm_members (swarm_id, name, bot_id, conversation_id, role, state, model_provider, model_id, thinking_level, forked_from, workspace_mode, workspace_path, workspace_branch, base_commit, last_delivered_seq, last_read_seq, active_wake_id, wake_count, error, created_at, updated_at)
       VALUES ('sw_old', 'dev', 'bot-old', '9101', 'worker', 'waiting', 'p', 'm', 'high', '', 'inherit', '', '', '', 0, 0, '', 0, '', 1, 1)`,
    ).run();

    migrateBotDb(raw);
    migrateBotDb(raw);
    assert.equal((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, BOT_DB_SCHEMA_VERSION);
    const columns = (raw.prepare('PRAGMA table_info(swarm_members)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(columns.includes('acp_agent_id'), 'v17 -> v18 应补上 acp_agent_id 列');
    const row = raw.prepare("SELECT acp_agent_id, model_id FROM swarm_members WHERE swarm_id = 'sw_old' AND name = 'dev'").get() as {
      acp_agent_id: string;
      model_id: string;
    };
    assert.equal(row.acp_agent_id, '', '旧行默认空串（原生成员）');
    assert.equal(row.model_id, 'm', '旧行的原生模型字段保留');
  } finally {
    raw.close();
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

test('P2: mentions ignore URLs, assignments, inline code, and fenced code blocks', () => {
  const members = [
    { swarmId: 'sw_url', name: 'dev', botId: 'b1', conversationId: 'c1', role: 'worker' as const, state: 'waiting' as const, lastDeliveredSeq: 0, lastReadSeq: 0, wakeCount: 0, error: '', createdAt: 0, updatedAt: 0 },
    { swarmId: 'sw_url', name: 'qa', botId: 'b1', conversationId: 'c2', role: 'verifier' as const, state: 'waiting' as const, lastDeliveredSeq: 0, lastReadSeq: 0, wakeCount: 0, error: '', createdAt: 0, updatedAt: 0 },
  ];
  const res = extractAndValidateMentions({
    body: 'see https://x.com/@dev and x=@dev and `@dev` and\n```\n@dev\n```\nping @qa',
    author: 'coordinator',
    members,
  });
  assert.deepEqual(res, { ok: true, mentions: ['qa'] });
});

test('P2: deleteSwarmsForBot with createdBefore also cleans orphan members/messages/wakes', () => {
  const t0 = 1_700_006_000_000;
  sql.prepare(`INSERT INTO swarm_members (swarm_id, name, bot_id, conversation_id, role, state, workspace_mode, workspace_path, workspace_branch, base_commit, last_delivered_seq, last_read_seq, active_wake_id, wake_count, error, created_at, updated_at) VALUES (?, ?, ?, ?, 'worker', 'waiting', 'inherit', '', '', '', 0, 0, '', 0, '', ?, ?)`).run('sw_ghost', 'g1', 'bot-ghost', '991', t0, t0);
  sql.prepare(`INSERT INTO swarm_messages (swarm_id, seq, author, kind, mentions_json, urgent, body, created_at) VALUES (?, 1, 'a', 'update', '[]', 0, 'orphan', ?)`).run('sw_ghost', t0);
  sql.prepare(`INSERT INTO swarm_wakes (id, swarm_id, member_name, from_seq, to_seq, urgent, status, request_id, runtime_task_id, error, created_at) VALUES (?, ?, 'g1', 1, 1, 0, 'queued', 'r_ghost', '', '', ?)`).run('wk_ghost', 'sw_ghost', t0);

  botDb.deleteSwarmsForBot('bot-ghost', t0 + 1000);
  assert.equal((sql.prepare('SELECT COUNT(*) AS c FROM swarm_members WHERE swarm_id = ?').get('sw_ghost') as any).c, 0);
  assert.equal((sql.prepare('SELECT COUNT(*) AS c FROM swarm_messages WHERE swarm_id = ?').get('sw_ghost') as any).c, 0);
  assert.equal((sql.prepare('SELECT COUNT(*) AS c FROM swarm_wakes WHERE swarm_id = ?').get('sw_ghost') as any).c, 0);
});

test('normalizeSwarmOverviewForStatus and toSwarmView normalize terminal overviews without masking raw DB rows', () => {
  assert.equal(normalizeSwarmOverviewForStatus('completed', undefined), undefined);
  const emptyOverview = { summary: 'Only summary', groups: [], updatedAt: 100 };
  assert.equal(normalizeSwarmOverviewForStatus('completed', emptyOverview), emptyOverview);
  assert.equal(normalizeSwarmOverviewForStatus('cancelled', emptyOverview), emptyOverview);

  const rawOverview = {
    summary: 'Phase 1',
    groups: [
      { id: 'g-pending', title: 'Pending', status: 'pending' as const, members: ['dev'], note: 'wait' },
      { id: 'g-running', title: 'Running', status: 'in_progress' as const, members: ['dev', 'qa'], note: 'working' },
      { id: 'g-blocked', title: 'Blocked', status: 'blocked' as const, note: 'needs input' },
      { id: 'g-done', title: 'Done', status: 'done' as const },
      { id: 'g-legacy', title: 'Legacy', status: 'unknown_legacy' as 'pending' },
    ],
    updatedAt: 200,
  };
  const snapshot = structuredClone(rawOverview);

  for (const activeStatus of ['active', 'paused', 'closing'] as const) {
    assert.equal(normalizeSwarmOverviewForStatus(activeStatus, rawOverview), rawOverview);
  }

  const completed = normalizeSwarmOverviewForStatus('completed', rawOverview);
  assert.ok(completed);
  assert.equal(completed.summary, 'Phase 1');
  assert.equal(completed.updatedAt, 200);
  assert.deepEqual(completed.groups, [
    { id: 'g-pending', title: 'Pending', status: 'done', members: ['dev'], note: 'wait' },
    { id: 'g-running', title: 'Running', status: 'done', members: ['dev', 'qa'], note: 'working' },
    { id: 'g-blocked', title: 'Blocked', status: 'done', note: 'needs input' },
    { id: 'g-done', title: 'Done', status: 'done' },
    { id: 'g-legacy', title: 'Legacy', status: 'done' },
  ]);
  // Already normalized overview keeps the same reference.
  assert.equal(normalizeSwarmOverviewForStatus('completed', completed), completed);

  const cancelled = normalizeSwarmOverviewForStatus('cancelled', rawOverview);
  assert.ok(cancelled);
  assert.equal(cancelled.summary, 'Phase 1');
  assert.equal(cancelled.updatedAt, 200);
  assert.deepEqual(cancelled.groups, [
    { id: 'g-pending', title: 'Pending', status: 'pending', members: ['dev'], note: 'wait' },
    { id: 'g-running', title: 'Running', status: 'pending', members: ['dev', 'qa'], note: 'working' },
    { id: 'g-blocked', title: 'Blocked', status: 'blocked', note: 'needs input' },
    { id: 'g-done', title: 'Done', status: 'done' },
    { id: 'g-legacy', title: 'Legacy', status: 'unknown_legacy' },
  ]);
  assert.deepEqual(rawOverview, snapshot);

  // Legacy terminal DB rows: raw getSwarmRow keeps stored JSON, while toSwarmView returns normalized groups.
  const t0 = 1_700_007_000_000;
  insertSwarm(sql, {
    id: 'sw_legacy_done',
    botId: 'bot-a',
    coordinatorConversationId: 'legacy-dm-done',
    title: 'LegacyDone',
    goal: 'Read normalization',
    now: t0,
  });
  updateSwarmOverviewRow(sql, 'sw_legacy_done', rawOverview, t0 + 1);
  assert.equal(toSwarmView(getSwarmRow(sql, 'sw_legacy_done')!, []).overview?.groups[1]?.status, 'in_progress');
  updateSwarmStatusRow(sql, 'sw_legacy_done', { status: 'completed', closedAt: t0 + 2, now: t0 + 2 });
  assert.equal(getSwarmRow(sql, 'sw_legacy_done')!.overview?.groups[1]?.status, 'in_progress');
  const doneView = toSwarmView(getSwarmRow(sql, 'sw_legacy_done')!, []);
  assert.equal(doneView.overview?.summary, 'Phase 1');
  assert.ok(doneView.overview?.groups.every((g) => g.status === 'done'));

  insertSwarm(sql, {
    id: 'sw_legacy_cancel',
    botId: 'bot-a',
    coordinatorConversationId: 'legacy-dm-cancel',
    title: 'LegacyCancel',
    goal: 'Cancel read normalization',
    now: t0 + 10,
  });
  updateSwarmOverviewRow(sql, 'sw_legacy_cancel', rawOverview, t0 + 11);
  updateSwarmStatusRow(sql, 'sw_legacy_cancel', { status: 'cancelled', closedAt: t0 + 12, now: t0 + 12 });
  assert.equal(getSwarmRow(sql, 'sw_legacy_cancel')!.overview?.groups[1]?.status, 'in_progress');
  const cancelView = toSwarmView(getSwarmRow(sql, 'sw_legacy_cancel')!, []);
  assert.equal(cancelView.overview?.groups.some((g) => g.status === 'in_progress'), false);
  assert.equal(cancelView.overview?.groups[1]?.status, 'pending');
  assert.equal(cancelView.overview?.groups[2]?.status, 'blocked');
});

test('v18 -> v19 bot.db migration adds hierarchy columns idempotently and preserves rows', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { migrateBotDb } = await import('../src/db/schema.js');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-mig19-'));
  const raw = new DatabaseSync(path.join(migDir, 'legacy.db'));
  try {
    migrateBotDb(raw);
    raw.exec('ALTER TABLE swarms DROP COLUMN max_depth');
    raw.exec('ALTER TABLE swarms DROP COLUMN max_children_per_member');
    raw.exec('ALTER TABLE swarm_members DROP COLUMN parent_name');
    raw.exec('ALTER TABLE swarm_members DROP COLUMN depth');
    raw.exec('PRAGMA user_version = 18');
    raw.prepare(
      `INSERT INTO swarms (id, bot_id, coordinator_conversation_id, title, goal, status, created_at, updated_at)
       VALUES ('sw_v18', 'bot-old', '9200', 'Old', 'Goal', 'active', 1, 1)`,
    ).run();
    raw.prepare(
      `INSERT INTO swarm_members (swarm_id, name, bot_id, conversation_id, role, state, acp_agent_id, created_at, updated_at)
       VALUES ('sw_v18', 'dev', 'bot-old', '9201', 'worker', 'waiting', '', 1, 1)`,
    ).run();

    migrateBotDb(raw);
    migrateBotDb(raw);
    assert.equal((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, BOT_DB_SCHEMA_VERSION);
    const sw = raw.prepare("SELECT max_depth, max_children_per_member FROM swarms WHERE id = 'sw_v18'").get() as {
      max_depth: number;
      max_children_per_member: number;
    };
    assert.equal(sw.max_depth, 2);
    assert.equal(sw.max_children_per_member, 6);
    const mem = raw.prepare("SELECT parent_name, depth FROM swarm_members WHERE swarm_id = 'sw_v18' AND name = 'dev'").get() as {
      parent_name: string;
      depth: number;
    };
    assert.equal(mem.parent_name, '');
    assert.equal(mem.depth, 1);
  } finally {
    raw.close();
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

test('P1-B: listSwarmMessageRows filters mentionsMember in SQL beyond the old 120-row window', async () => {
  const { listSwarmMessageRows } = await import('../src/db/swarms.js');
  const now = 1_700_009_000_000;
  insertSwarm(sql, {
    id: 'sw_mentions_win',
    botId: 'bot-mw',
    coordinatorConversationId: '99101',
    title: 'MentionsWindow',
    goal: 'Search all messages',
    maxMembers: 6,
    maxConcurrent: 3,
    maxBoardMessages: 500,
    maxAutoWakes: 24,
    now,
  });
  for (let i = 1; i <= 180; i += 1) {
    appendSwarmMessageTx(sql, {
      swarmId: 'sw_mentions_win',
      author: i === 170 ? 'dev' : 'qa',
      kind: 'update',
      mentions: i === 170 ? ['coordinator'] : i === 40 ? ['coordinator'] : [],
      body: `m${i}`,
      now: now + i,
    });
  }
  const latest = listSwarmMessageRows(sql, 'sw_mentions_win', {
    mentionsMember: 'coordinator',
    tail: true,
    limit: 1,
  });
  assert.deepEqual(latest.map((m) => m.seq), [170], 'tail mentionsMe returns latest match, not first window');
  const after = listSwarmMessageRows(sql, 'sw_mentions_win', {
    afterSeq: 100,
    mentionsMember: 'coordinator',
    limit: 5,
  });
  assert.deepEqual(after.map((m) => m.seq), [170], 'afterSeq mentionsMe scans forward in SQL');
  const latestFive = listSwarmMessageRows(sql, 'sw_mentions_win', {
    mentionsMember: 'coordinator',
    tail: true,
    limit: 5,
  });
  assert.deepEqual(latestFive.map((m) => m.seq), [40, 170], 'tail returns recent mentions ascending');
  const before = listSwarmMessageRows(sql, 'sw_mentions_win', {
    beforeSeq: 170,
    mentionsMember: 'coordinator',
    limit: 5,
  });
  assert.deepEqual(before.map((m) => m.seq), [40], 'beforeSeq+mentionsMe returns earlier match ascending');
});

test('P1-F: unresolved mention scanning skips code/URLs/self and explicit errors include roster + fix hints', async () => {
  const { findUnresolvedMentionTokens } = await import('../src/runtime/swarm/mentions.js');
  const members = [
    { swarmId: 'sw_u', name: 'dev', botId: 'b1', conversationId: 'c1', role: 'worker' as const, state: 'waiting' as const, lastDeliveredSeq: 0, lastReadSeq: 0, wakeCount: 0, error: '', createdAt: 0, updatedAt: 0 },
    { swarmId: 'sw_u', name: 'gone', botId: 'b1', conversationId: 'c2', role: 'worker' as const, state: 'killed' as const, lastDeliveredSeq: 0, lastReadSeq: 0, wakeCount: 0, error: '', createdAt: 0, updatedAt: 0 },
  ];
  assert.deepEqual(
    findUnresolvedMentionTokens({
      body: 'ping @ghost @all @user @system @dev @coordinator `@inline` https://x.com/@urlping\n```\n@fenced\n```',
      author: 'dev',
      members,
    }),
    ['ghost'],
  );
  const unknown = extractAndValidateMentions({ body: 'hi', explicitMentions: ['nobody'], author: 'coordinator', members });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.match(unknown.error, /当前可提及：coordinator、dev/);
    assert.match(unknown.error, /@成员名/);
  }
  const killed = extractAndValidateMentions({ body: 'hi', explicitMentions: ['gone'], author: 'coordinator', members });
  assert.equal(killed.ok, false);
  if (!killed.ok) {
    assert.match(killed.error, /已被终止/);
    assert.match(killed.error, /当前可提及：coordinator、dev/);
    assert.match(killed.error, /@成员名/);
  }
  const allDenied = extractAndValidateMentions({ body: '@all hi', author: 'dev', members });
  assert.equal(allDenied.ok, false);
  if (!allDenied.ok) assert.match(allDenied.error, /引用 @all 请放在反引号内/);
  const ignored = extractAndValidateMentions({
    body: '@all @gone @ghost @dev hello',
    explicitMentions: ['dev'],
    author: 'coordinator',
    members,
    ignoreProseMentions: true,
  });
  assert.deepEqual(ignored, { ok: true, mentions: ['dev'] });
});

test('Commit 1: wake summary excludes queued/steer rows and toSwarmView masks non-active coordinator failures', async () => {
  const {
    enqueueOrCoalesceSwarmWakeTx,
    getSwarmCoordinatorWakeSummary,
    markSwarmWakeRunning,
    recordSteeredSwarmMessage,
    settleSwarmWake,
  } = await import('../src/db/swarms.js');
  const t = 1_700_010_000_000;
  insertSwarm(sql, {
    id: 'sw_sum_mask',
    botId: 'bot-sm',
    coordinatorConversationId: '99201',
    title: 'SummaryMask',
    goal: 'Check wakeCount and non-active masking',
    now: t,
  });
  const w1 = enqueueOrCoalesceSwarmWakeTx(sql, { id: 'wk_sm_1', swarmId: 'sw_sum_mask', memberName: 'coordinator', fromSeq: 1, toSeq: 1, now: t + 1 });
  markSwarmWakeRunning(sql, w1.wake.id, t + 2);
  settleSwarmWake(sql, w1.wake.id, 'failed', t + 3, 'boom 500');
  // Queued row must not count as dispatched.
  enqueueOrCoalesceSwarmWakeTx(sql, { id: 'wk_sm_q', swarmId: 'sw_sum_mask', memberName: 'coordinator', fromSeq: 2, toSeq: 2, now: t + 4 });
  // Steer row must not count as dispatched.
  recordSteeredSwarmMessage(sql, { id: 'wk_sm_steer', swarmId: 'sw_sum_mask', memberName: 'coordinator', seq: 3, now: t + 5 });

  const summary = getSwarmCoordinatorWakeSummary(sql, 'sw_sum_mask');
  assert.equal(summary.status, 'failed');
  assert.equal(summary.lastError, 'boom 500');
  assert.equal(summary.wakeCount, 1);
  assert.equal(getSwarmRow(sql, 'sw_sum_mask')!.updatedAt, t + 3);

  const activeView = toSwarmView(getSwarmRow(sql, 'sw_sum_mask')!, [], summary);
  assert.equal(activeView.coordinatorStatus, 'failed');
  assert.equal(activeView.coordinatorLastError, 'boom 500');

  for (const status of ['paused', 'closing', 'completed', 'cancelled'] as const) {
    updateSwarmStatusRow(sql, 'sw_sum_mask', { status, pauseReason: status === 'paused' ? 'user_paused' : '', now: t + 10 });
    const maskedView = toSwarmView(getSwarmRow(sql, 'sw_sum_mask')!, [], summary);
    assert.equal(maskedView.coordinatorStatus, 'idle', `${status} must mask coordinatorStatus to idle`);
    assert.equal(maskedView.coordinatorLastError, undefined, `${status} must omit coordinatorLastError`);
  }
});

test('listSwarmRows and listSwarmRowsPaged paginate stably with created_at DESC, id DESC tie-break', () => {
  const convId = 'conv-page-test';
  const botId = 'bot-page-test';
  const expectedIds: string[] = [];

  // Insert 65 terminal swarms across tied timestamps (5 rows share each createdAt).
  for (let i = 0; i < 65; i += 1) {
    const id = `sw_pg_${String(i).padStart(3, '0')}`;
    const createdAt = 1_800_000_000_000 + Math.floor(i / 5) * 1000;
    insertSwarm(sql, {
      id,
      botId,
      coordinatorConversationId: convId,
      title: `Room ${i}`,
      goal: 'Pagination test',
      now: createdAt,
    });
    updateSwarmStatusRow(sql, id, {
      status: i % 2 === 0 ? 'completed' : 'cancelled',
      closedAt: createdAt + 10,
      now: createdAt + 10,
    });
    expectedIds.push(id);
  }
  // Insert 1 active swarm sharing the newest timestamp tie group.
  const newestTs = 1_800_000_000_000 + Math.floor(64 / 5) * 1000;
  insertSwarm(sql, {
    id: 'sw_pg_z_active',
    botId,
    coordinatorConversationId: convId,
    title: 'Active Room',
    goal: 'Active tie-break',
    now: newestTs,
  });
  expectedIds.push('sw_pg_z_active');

  // Expected order: created_at DESC, id DESC.
  const rowsAll = listSwarmRows(sql, { conversationId: convId, limit: 200 });
  assert.equal(rowsAll.length, 66);
  const expectedOrder = [...rowsAll]
    .sort((a, b) => (b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map((r) => r.id);
  assert.deepEqual(
    rowsAll.map((r) => r.id),
    expectedOrder,
  );
  assert.equal(rowsAll[0]!.id, 'sw_pg_z_active');

  // Counts cover the whole scope (ignoring status/cursor/limit).
  assert.deepEqual(countSwarmRows(sql, { conversationId: convId }), {
    total: 66,
    active: 1,
    archived: 65,
  });

  // Walk pages of 20 using nextCursor: no duplicates, no gaps, exact order.
  const seen: string[] = [];
  let cursor = undefined;
  let pages = 0;
  while (true) {
    const page = listSwarmRowsPaged(sql, { conversationId: convId, cursor, limit: 20 });
    pages += 1;
    assert.deepEqual(page.counts, { total: 66, active: 1, archived: 65 });
    seen.push(...page.rows.map((r) => r.id));
    if (!page.nextCursor) break;
    const decoded = decodeWorkCursor(page.nextCursor);
    assert.ok(decoded, 'nextCursor must decode cleanly');
    cursor = decoded;
    assert.ok(pages < 10, 'pagination must terminate');
  }
  assert.equal(pages, 4);
  assert.deepEqual(seen, expectedOrder);
  assert.equal(new Set(seen).size, 66);

  // Filtered by terminal status: counts still reflect scope, rows only include completed/cancelled.
  const termPage1 = listSwarmRowsPaged(sql, {
    conversationId: convId,
    status: ['completed', 'cancelled'],
    limit: 50,
  });
  assert.equal(termPage1.rows.length, 50);
  assert.ok(termPage1.nextCursor);
  assert.ok(termPage1.rows.every((r) => r.status === 'completed' || r.status === 'cancelled'));
  assert.deepEqual(termPage1.counts, { total: 66, active: 1, archived: 65 });

  const termPage2 = listSwarmRowsPaged(sql, {
    conversationId: convId,
    status: ['completed', 'cancelled'],
    cursor: decodeWorkCursor(termPage1.nextCursor!),
    limit: 50,
  });
  assert.equal(termPage2.rows.length, 15);
  assert.equal(termPage2.nextCursor, null);
  assert.deepEqual(
    [...termPage1.rows, ...termPage2.rows].map((r) => r.id),
    expectedOrder.filter((id) => id !== 'sw_pg_z_active'),
  );
});

test('issue #1068: updateSwarmMemberStateRow advances swarms.updated_at only on actual state changes without regressing', () => {
  const t0 = 1_700_020_000_000;
  insertSwarm(sql, {
    id: 'sw_1068',
    botId: 'bot-1068',
    coordinatorConversationId: 'conv-1068',
    title: 'MemberTs',
    goal: 'Advance room updatedAt when member state changes',
    now: t0,
  });
  insertSwarmMemberRow(sql, {
    swarmId: 'sw_1068',
    name: 'dev',
    botId: 'bot-1068',
    conversationId: 'sw:sw_1068:dev',
    role: 'worker',
    state: 'working',
    now: t0,
  });
  insertSwarmMemberRow(sql, {
    swarmId: 'sw_1068',
    name: 'ops',
    botId: 'bot-1068',
    conversationId: 'sw:sw_1068:ops',
    role: 'worker',
    state: 'working',
    now: t0,
  });
  assert.equal(getSwarmRow(sql, 'sw_1068')!.updatedAt, t0);

  // Ordinary member working -> waiting advances room updatedAt.
  const devWaiting = updateSwarmMemberStateRow(sql, 'sw_1068', 'dev', {
    state: 'waiting',
    activeWakeId: '',
    now: t0 + 5000,
  });
  assert.equal(devWaiting?.state, 'waiting');
  assert.equal(getSwarmRow(sql, 'sw_1068')!.updatedAt, t0 + 5000);

  // Idempotent same-state update must not bump room updatedAt.
  updateSwarmMemberStateRow(sql, 'sw_1068', 'dev', {
    state: 'waiting',
    error: '',
    now: t0 + 9000,
  });
  assert.equal(getSwarmRow(sql, 'sw_1068')!.updatedAt, t0 + 5000);

  // Older timestamp must not regress room updatedAt.
  const devWorking = updateSwarmMemberStateRow(sql, 'sw_1068', 'dev', {
    state: 'working',
    now: t0 + 1000,
  });
  assert.equal(devWorking?.state, 'working');
  assert.equal(getSwarmRow(sql, 'sw_1068')!.updatedAt, t0 + 5000);

  // Later state change advances room updatedAt again.
  const devStopped = updateSwarmMemberStateRow(sql, 'sw_1068', 'dev', {
    state: 'stopped',
    error: 'boom',
    now: t0 + 12_000,
  });
  assert.equal(devStopped?.state, 'stopped');
  assert.equal(getSwarmRow(sql, 'sw_1068')!.updatedAt, t0 + 12_000);

  // Missing member returns undefined and leaves room updatedAt untouched.
  assert.equal(
    updateSwarmMemberStateRow(sql, 'sw_1068', 'ghost', { state: 'waiting', now: t0 + 20_000 }),
    undefined,
  );
  assert.equal(getSwarmRow(sql, 'sw_1068')!.updatedAt, t0 + 12_000);
});
