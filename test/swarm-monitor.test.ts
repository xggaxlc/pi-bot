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
import { SwarmActivityTracker } from '../src/runtime/swarm/activity.js';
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

test('Commit 1: SwarmStallMonitor enforces deadlineAt, checks coordinator work approvals, alerts on 0 members, and honors live activity', async () => {
  const { setSwarmCoordinatorWorkConversation } = await import('../src/db/swarms.js');
  await withTempDb(async (db) => {
    let clock = 3_000_000;
    const notices: Array<{ swarmId: string; body: string }> = [];
    const deadlines: string[] = [];
    const approvalQueries: string[][] = [];

    // 0-member active swarm with coordinator work session.
    insertSwarm(db.db, {
      id: 'sw_empty_mon',
      botId: 'bot-a',
      coordinatorConversationId: '30',
      title: 'EmptyMonitor',
      goal: 'alert even with zero members',
      now: clock,
    });
    setSwarmCoordinatorWorkConversation(db.db, 'sw_empty_mon', 'swc:sw_empty_mon', clock);

    // Active swarm with deadline.
    insertSwarm(db.db, {
      id: 'sw_deadline_mon',
      botId: 'bot-a',
      coordinatorConversationId: '31',
      title: 'DeadlineMonitor',
      goal: 'pause at deadline',
      deadlineAt: clock + 20_000,
      now: clock,
    });
    // Pre-existing stall reminder must NOT block deadline enforcement.
    appendSwarmMessageTx(db.db, {
      swarmId: 'sw_deadline_mon',
      author: 'system',
      kind: 'system',
      mentions: ['coordinator'],
      body: '停滞巡检提醒：旧提醒',
      now: clock,
    });

    // Active swarm with streaming worker tracked by SwarmActivityTracker.
    insertSwarm(db.db, {
      id: 'sw_stream_mon',
      botId: 'bot-a',
      coordinatorConversationId: '32',
      title: 'StreamMonitor',
      goal: 'skip stall while streaming',
      now: clock,
    });
    insertSwarmMemberRow(db.db, {
      swarmId: 'sw_stream_mon',
      name: 'dev',
      botId: 'bot-a',
      conversationId: '33',
      role: 'worker',
      state: 'working',
      now: clock,
    });

    const tracker = new SwarmActivityTracker();
    let emitActivity: (() => void) | undefined;
    const baseSubscribe = (_cid: string, onActivity: () => void) => {
      emitActivity = onActivity;
      return () => {
        emitActivity = undefined;
      };
    };
    const wrappedSubscribe = tracker.wrap(baseSubscribe, () => clock);
    const unsub1 = wrappedSubscribe('33', () => {});
    const unsub2 = wrappedSubscribe('33', () => {});

    const monitor = new SwarmStallMonitor({
      db,
      now: () => clock,
      stallTimeoutMs: 60_000,
      checkIntervalMs: 60_000,
      listPendingApprovals: (cids) => {
        approvalQueries.push([...cids]);
        return cids.includes('swc:sw_empty_mon')
          ? [{ id: 'ap-c', botId: 'bot-a', conversationId: 'swc:sw_empty_mon', tool: 'bash', capability: 'shell.exec', reason: 'coord', args: {}, status: 'pending', createdAt: clock }]
          : [];
      },
      getLastLiveActivityAt: (cids) => tracker.getLastActivityAt(cids),
      onDeadlineReached: async (swarmId) => {
        deadlines.push(swarmId);
        updateSwarmStatusRow(db.db, swarmId, { status: 'paused', pauseReason: 'deadline', now: clock });
      },
      notifyCoordinatorStall: async (swarmId, body) => {
        notices.push({ swarmId, body });
      },
    });

    // At +30s: deadline reached (20s), worker emits streaming activity.
    clock += 30_000;
    emitActivity?.();
    assert.deepEqual(await monitor.checkStalls(), []);
    assert.deepEqual(deadlines, ['sw_deadline_mon']);

    // At +65s: empty swarm alerts (including coordinator work session approval), streaming worker stays un-flagged.
    clock += 35_000;
    assert.deepEqual(await monitor.checkStalls(), ['sw_empty_mon']);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.body, /1 条成员待审批/);
    assert.match(notices[0]!.body, /当前无存活成员/);
    assert.ok(approvalQueries.some((q) => q.includes('swc:sw_empty_mon')));

    // Unsubscribing one of two overlapping refs keeps the tracked activity alive.
    unsub1();
    assert.equal(tracker.getLastActivityAt(['33']), 3_030_000);
    unsub2();
    assert.equal(tracker.getLastActivityAt(['33']), 0);

    // Once activity clears and exceeds threshold, worker now alerts.
    clock += 30_000;
    assert.deepEqual(await monitor.checkStalls(), ['sw_stream_mon']);
    monitor.stop();
  });
});
