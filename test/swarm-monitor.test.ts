import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BotDb } from '../src/db.js';
import {
  appendSwarmMessageTx,
  insertSwarm,
  insertSwarmMemberRow,
  updateSwarmStatusRow,
} from '../src/db/swarms.js';
import { SwarmStallMonitor } from '../src/runtime/swarm/monitor.js';

function withTempDb(fn: (db: BotDb) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-mon-'));
  const db = new BotDb(path.join(dir, 'bot.db'));
  return fn(db).finally(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('SwarmStallMonitor alerts coordinator once per stall episode, ignores paused, and resets on new activity', async () => {
  await withTempDb(async (db) => {
    let clock = 1_000_000;
    const notices: Array<{ swarmId: string; body: string }> = [];
    insertSwarm(db.db, {
      id: 'sw_m1',
      botId: 'bot-a',
      coordinatorConversationId: '10',
      title: 'Monitor Test',
      goal: 'check stalls',
      now: clock,
    });
    insertSwarmMemberRow(db.db, {
      swarmId: 'sw_m1',
      name: 'worker',
      botId: 'bot-a',
      conversationId: '11',
      role: 'worker',
      state: 'working',
      now: clock,
    });

    const monitor = new SwarmStallMonitor({
      db,
      now: () => clock,
      stallTimeoutMs: 60_000,
      checkIntervalMs: 60_000,
      listPendingApprovals: (cids) =>
        cids.includes('11')
          ? [{ id: 'ap1', botId: 'bot-a', conversationId: '11', tool: 'bash', capability: 'shell.exec', reason: 'test', args: {}, status: 'pending', createdAt: clock }]
          : [],
      notifyCoordinatorStall: async (swarmId, body) => {
        notices.push({ swarmId, body });
        appendSwarmMessageTx(db.db, {
          swarmId,
          author: 'system',
          kind: 'system',
          mentions: ['coordinator'],
          body,
          now: clock,
        });
      },
    });

    // Before threshold: no alert.
    clock += 30_000;
    assert.deepEqual(await monitor.checkStalls(), []);
    assert.equal(notices.length, 0);

    // Past threshold: emits 1 alert mentioning pending approval & working member.
    clock += 35_000;
    assert.deepEqual(await monitor.checkStalls(), ['sw_m1']);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.body, /1 条成员待审批/);
    assert.match(notices[0]!.body, /worker/);

    // Same stall episode: no repeat spam even far past threshold.
    clock += 120_000;
    assert.deepEqual(await monitor.checkStalls(), []);
    assert.equal(notices.length, 1);

    // Fresh non-stall board message resets episode.
    appendSwarmMessageTx(db.db, {
      swarmId: 'sw_m1',
      author: 'worker',
      kind: 'update',
      mentions: [],
      body: 'still going',
      now: clock,
    });
    clock += 65_000;
    assert.deepEqual(await monitor.checkStalls(), ['sw_m1']);
    assert.equal(notices.length, 2);

    // Paused swarm is ignored.
    updateSwarmStatusRow(db.db, 'sw_m1', { status: 'paused', pauseReason: 'user_paused', now: clock });
    appendSwarmMessageTx(db.db, {
      swarmId: 'sw_m1',
      author: 'user',
      kind: 'user_note',
      mentions: [],
      body: 'paused check',
      now: clock,
    });
    clock += 120_000;
    assert.deepEqual(await monitor.checkStalls(), []);
    assert.equal(notices.length, 2);
    monitor.stop();
  });
});

test('A5: SwarmStallMonitor skips swarms whose bot no longer exists', async () => {
  await withTempDb(async (db) => {
    const clock = 2_000_000;
    const notices: string[] = [];
    insertSwarm(db.db, {
      id: 'sw_orphan',
      botId: 'deleted-bot',
      coordinatorConversationId: '20',
      title: 'Orphan',
      goal: 'should skip',
      now: clock,
    });
    insertSwarmMemberRow(db.db, {
      swarmId: 'sw_orphan',
      name: 'worker',
      botId: 'deleted-bot',
      conversationId: '21',
      role: 'worker',
      state: 'working',
      now: clock,
    });
    const monitor = new SwarmStallMonitor({
      db,
      now: () => clock + 120_000,
      stallTimeoutMs: 60_000,
      checkIntervalMs: 60_000,
      hasBot: (botId) => botId !== 'deleted-bot',
      notifyCoordinatorStall: async (swarmId) => { notices.push(swarmId); },
    });
    assert.deepEqual(await monitor.checkStalls(), []);
    assert.deepEqual(notices, []);
    monitor.stop();
  });
});
