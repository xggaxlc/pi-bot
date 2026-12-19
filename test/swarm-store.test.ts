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
  insertSwarmMemberRow,
  listSwarmMemberConversationIds,
  listSwarmMemberRows,
  markSwarmWakeRunning,
  settleSwarmWake,
  updateSwarmStatusRow,
} from '../src/db/swarms.js';
import { extractAndValidateMentions } from '../src/runtime/swarm/mentions.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-store-'));
const botDb = new BotDb(path.join(dir, 'bot.db'));
const sql = botDb.db;

after(() => {
  botDb.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('BOT_DB_SCHEMA_VERSION bumped to 17 and swarms tables exist', () => {
  assert.equal(BOT_DB_SCHEMA_VERSION, 17);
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
    workspaceMode: 'inherit',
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
    workspaceMode: 'inherit',
    now,
  });
  insertSwarmMemberRow(sql, {
    swarmId: 'sw_mentions',
    name: 'qa',
    botId: 'bot-m',
    conversationId: '406',
    role: 'verifier',
    workspaceMode: 'inherit',
    now,
  });
  insertSwarmMemberRow(sql, {
    swarmId: 'sw_mentions',
    name: 'gone',
    botId: 'bot-m',
    conversationId: '407',
    role: 'worker',
    state: 'killed',
    workspaceMode: 'inherit',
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

test('G5: insertSwarm fallback defaults match SQL defaults (32/6/240/80)', () => {
  const row = insertSwarm(sql, {
    id: 'sw_defaults',
    botId: 'bot-def',
    coordinatorConversationId: '505',
    title: 'Defaults',
    goal: 'Check default budgets',
    now: 1_700_000_040_000,
  });
  assert.equal(row.maxMembers, 32);
  assert.equal(row.maxConcurrent, 6);
  assert.equal(row.maxBoardMessages, 240);
  assert.equal(row.maxAutoWakes, 80);
});
