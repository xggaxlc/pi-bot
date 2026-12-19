import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BotDb } from '../src/db.js';
import {
  enqueueOrCoalesceSwarmWakeTx,
  getSwarmMemberRow,
  getSwarmRow,
  getSwarmWakeRow,
  insertSwarm,
  insertSwarmMemberRow,
  listQueuedSwarmWakes,
  listRunningSwarmWakes,
  listSwarmMessageRows,
  markSwarmWakeRunning,
  settleSwarmWake,
  updateSwarmMemberStateRow,
} from '../src/db/swarms.js';
import { EventBus } from '../src/runtime/events.js';
import { SwarmRouter } from '../src/runtime/swarm/router.js';
import { ALL_WORKERS_IDLE_TEXT, MAX_FALLBACK_BODY_CHARS, PAIR_PING_PONG_LIMIT } from '../src/runtime/swarm/types.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-router-'));
const botDb = new BotDb(path.join(dir, 'bot.db'));
const sql = botDb.db;

after(() => {
  botDb.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface FakeSubmitCall {
  conversationId: string;
  input: Record<string, unknown>;
}

let nextEntryId = 1;
let nextConversationId = 1000;

function makeHarnessFixture(options: { inspectTasks?: Array<{ record: { id: number; kind: string }; state: { kind: string } }> } = {}) {
  const submits: FakeSubmitCall[] = [];
  const aborts: number[] = [];
  const fakeHarness = {
    async conversation(cid: unknown) {
      const id = String(cid);
      return {
        async submit(input: Record<string, unknown>) {
          submits.push({ conversationId: id, input });
          const entry = nextEntryId++;
          return {
            async wait() {
              return { entry };
            },
          };
        },
      };
    },
    async abortTask(taskId: number) {
      aborts.push(taskId);
    },
    async inspect() {
      return { tasks: options.inspectTasks ?? [] };
    },
  };
  return { harness: fakeHarness as unknown as import('@earendil-works/pi-durable').Harness, submits, aborts };
}

function seedSwarm(
  id: string,
  memberNames: string[],
  overrides: Partial<{ maxConcurrent: number; maxBoardMessages: number; maxAutoWakes: number; deadlineAt: number }> = {},
  now = 1_700_000_000_000,
) {
  const coordCid = String(nextConversationId++);
  insertSwarm(sql, {
    id,
    botId: 'bot-r',
    coordinatorConversationId: coordCid,
    title: id,
    goal: `Goal for ${id}`,
    maxMembers: 6,
    maxConcurrent: overrides.maxConcurrent ?? 2,
    maxBoardMessages: overrides.maxBoardMessages ?? 80,
    maxAutoWakes: overrides.maxAutoWakes ?? 24,
    deadlineAt: overrides.deadlineAt,
    now,
  });
  return memberNames.map((name) => {
    const memberCid = String(nextConversationId++);
    insertSwarmMemberRow(sql, {
      swarmId: id,
      name,
      botId: 'bot-r',
      conversationId: memberCid,
      role: 'worker',
      workspaceMode: 'inherit',
      now,
    });
    return memberCid;
  });
}

test('max_concurrent limits running worker wakes and queues extras until settled', async () => {
  let fakeNow = 1_700_000_100_000;
  const events = new EventBus();
  const { harness } = makeHarnessFixture();
  const dispatched: Array<{ wakeId: string; memberName: string }> = [];
  let seqTaskId = 100;

  const router = new SwarmRouter(
    { db: botDb, events, harness: () => harness, now: () => fakeNow },
    async (_owner, input) => {
      dispatched.push({ wakeId: input.wakeId, memberName: input.memberName });
      return String(seqTaskId++);
    },
  );
  seedSwarm('sw_conc', ['a', 'b', 'c'], { maxConcurrent: 2 }, fakeNow);

  await router.postMessage({
    swarmId: 'sw_conc',
    author: 'user',
    body: '@a @b @c start work',
    skipAutoWakeBudget: true,
  });
  await router.pump('sw_conc');

  assert.equal(dispatched.length, 2);
  assert.equal(listRunningSwarmWakes(sql, 'sw_conc').length, 2);
  assert.equal(listQueuedSwarmWakes(sql, 'sw_conc').length, 1);

  // Settle first worker -> third worker is dispatched automatically.
  const first = dispatched[0]!;
  fakeNow += 100;
  settleSwarmWake(sql, first.wakeId, 'done', fakeNow);
  updateSwarmMemberStateRow(sql, 'sw_conc', first.memberName, { state: 'waiting', activeWakeId: '', now: fakeNow });
  await router.onWakeSettled('sw_conc', first.memberName);

  assert.equal(dispatched.length, 3);
  assert.equal(listQueuedSwarmWakes(sql, 'sw_conc').length, 0);
});

test('working member coalesces non-urgent wakes and receives urgent steer immediately', async () => {
  let fakeNow = 1_700_000_200_000;
  const events = new EventBus();
  const { harness, submits } = makeHarnessFixture();
  const dispatched: string[] = [];

  const router = new SwarmRouter(
    { db: botDb, events, harness: () => harness, now: () => fakeNow },
    async (_owner, input) => {
      dispatched.push(input.memberName);
      return '200';
    },
  );
  const [devCid] = seedSwarm('sw_steer', ['dev'], { maxConcurrent: 2 }, fakeNow);
  updateSwarmMemberStateRow(sql, 'sw_steer', 'dev', { state: 'working', now: fakeNow });

  await router.postMessage({ swarmId: 'sw_steer', author: 'coordinator', body: '@dev first note', skipAutoWakeBudget: true });
  await router.postMessage({ swarmId: 'sw_steer', author: 'coordinator', body: '@dev second note', skipAutoWakeBudget: true });
  await router.pump('sw_steer');

  assert.equal(dispatched.length, 0);
  const queued = listQueuedSwarmWakes(sql, 'sw_steer');
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.fromSeq, 1);
  assert.equal(queued[0]!.toSeq, 2);

  // Urgent message triggers steer directly on the working member conversation.
  fakeNow += 50;
  await router.postMessage({
    swarmId: 'sw_steer',
    author: 'coordinator',
    body: '@dev urgent stop',
    urgent: true,
    skipAutoWakeBudget: true,
  });
  assert.equal(submits.length, 1);
  assert.equal(submits[0]!.conversationId, devCid);
  assert.equal(submits[0]!.input.whenBusy, 'steer');
});

test('autoPostFallbackReply clips body to 2000 chars and pings @coordinator', async () => {
  const fakeNow = 1_700_000_300_000;
  const events = new EventBus();
  const { harness } = makeHarnessFixture();
  const router = new SwarmRouter(
    { db: botDb, events, harness: () => harness, now: () => fakeNow },
    async () => '300',
  );
  seedSwarm('sw_fb', ['dev'], {}, fakeNow);

  await router.autoPostFallbackReply('sw_fb', 'dev', 'x'.repeat(MAX_FALLBACK_BODY_CHARS + 500));
  const msgs = listSwarmMessageRows(sql, 'sw_fb');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.author, 'dev');
  assert.deepEqual(msgs[0]!.mentions, ['coordinator']);
  assert.match(msgs[0]!.body, /自动代发/);
  assert.match(msgs[0]!.body, /正文已截断/);
});

test('onWakeSettled wakes coordinator once when all workers become idle', async () => {
  let fakeNow = 1_700_000_400_000;
  const events = new EventBus();
  const { harness } = makeHarnessFixture();
  const dispatched: string[] = [];

  const router = new SwarmRouter(
    { db: botDb, events, harness: () => harness, now: () => fakeNow },
    async (_owner, input) => {
      dispatched.push(input.memberName);
      return '400';
    },
  );
  seedSwarm('sw_idle', ['dev'], {}, fakeNow);
  await router.postMessage({ swarmId: 'sw_idle', author: 'user', body: 'initial task', skipAutoWakeBudget: true });
  await router.onWakeSettled('sw_idle', 'dev');
  // Calling twice must not emit duplicate system idle notices.
  await router.onWakeSettled('sw_idle', 'dev');

  const sysMsgs = listSwarmMessageRows(sql, 'sw_idle').filter((m) => m.body === ALL_WORKERS_IDLE_TEXT);
  assert.equal(sysMsgs.length, 1);
  assert.deepEqual(dispatched, ['coordinator']);
});

test('pairwise ping-pong limit blocks peer wake and notifies coordinator', async () => {
  let fakeNow = 1_700_000_500_000;
  const events = new EventBus();
  const { harness } = makeHarnessFixture();
  const router = new SwarmRouter(
    { db: botDb, events, harness: () => harness, now: () => fakeNow },
    async () => '500',
  );
  seedSwarm('sw_pair', ['alice', 'bob'], { maxAutoWakes: 50 }, fakeNow);

  for (let i = 0; i < PAIR_PING_PONG_LIMIT; i += 1) {
    fakeNow += 10;
    const from = i % 2 === 0 ? 'alice' : 'bob';
    const to = i % 2 === 0 ? 'bob' : 'alice';
    const res = await router.postMessage({ swarmId: 'sw_pair', author: from, body: `@${to} turn ${i}` });
    assert.equal(res.ok, true);
    assert.equal(res.blockedPeerWakes, undefined);
  }

  fakeNow += 10;
  const blocked = await router.postMessage({ swarmId: 'sw_pair', author: 'alice', body: '@bob one too many' });
  assert.equal(blocked.ok, true);
  assert.deepEqual(blocked.blockedPeerWakes, ['bob']);
  const sysMsgs = listSwarmMessageRows(sql, 'sw_pair').filter((m) => m.author === 'system');
  assert.equal(sysMsgs.length, 1);
  assert.deepEqual(sysMsgs[0]!.mentions, ['coordinator']);
});

test('max_auto_wakes breaker pauses swarm and writes a server decision card', async () => {
  let fakeNow = 1_700_000_600_000;
  const events = new EventBus();
  const { harness, submits } = makeHarnessFixture();
  const router = new SwarmRouter(
    { db: botDb, events, harness: () => harness, now: () => fakeNow },
    async () => '600',
  );
  seedSwarm('sw_budget', ['a', 'b'], { maxAutoWakes: 2 }, fakeNow);

  const r1 = await router.postMessage({ swarmId: 'sw_budget', author: 'a', body: '@b step 1' });
  assert.equal(r1.paused, undefined);

  const r2 = await router.postMessage({ swarmId: 'sw_budget', author: 'b', body: '@a step 2' });
  assert.equal(r2.paused, true);
  assert.equal(r2.pauseReason, 'auto_wake_limit');
  assert.equal(getSwarmRow(sql, 'sw_budget')?.status, 'paused');
  assert.equal(listQueuedSwarmWakes(sql, 'sw_budget').length, 0);

  // Server decision card written directly into coordinator DM.
  const cardWrite = submits.find((s) => s.input.type === 'write');
  assert.ok(cardWrite, 'expected decision card write submission');
  const entry = cardWrite.input.entry as { kind: string; data: { workId: string; kind: string } };
  assert.equal(entry.kind, 'app.work-progress');
  assert.equal(entry.data.workId, 'swarm:sw_budget');
  assert.equal(entry.data.kind, 'decision');
});

test('board_limit and injected deadline_at pause swarm cleanly', async () => {
  let fakeNow = 1_700_000_700_000;
  const events = new EventBus();
  const { harness } = makeHarnessFixture();
  const router = new SwarmRouter(
    { db: botDb, events, harness: () => harness, now: () => fakeNow },
    async () => '700',
  );

  seedSwarm('sw_board', ['a'], { maxBoardMessages: 1 }, fakeNow);
  const resBoard = await router.postMessage({ swarmId: 'sw_board', author: 'a', body: 'first bot msg' });
  assert.equal(resBoard.paused, true);
  assert.equal(resBoard.pauseReason, 'board_limit');

  seedSwarm('sw_dl', ['a'], { deadlineAt: fakeNow + 5000 }, fakeNow);
  fakeNow += 5000; // advance injected clock past deadline
  const resDl = await router.postMessage({ swarmId: 'sw_dl', author: 'a', body: 'after deadline' });
  assert.equal(resDl.paused, true);
  assert.equal(resDl.pauseReason, 'deadline');
});

test('reconcileOnBoot marks orphaned running wakes failed and resumes queued wakes', async () => {
  let fakeNow = 1_700_000_800_000;
  const events = new EventBus();
  const { harness } = makeHarnessFixture({ inspectTasks: [] });
  const dispatched: string[] = [];
  const router = new SwarmRouter(
    { db: botDb, events, harness: () => harness, now: () => fakeNow },
    async (_owner, input) => {
      dispatched.push(input.memberName);
      return '801';
    },
  );
  seedSwarm('sw_boot', ['orphan'], {}, fakeNow);
  // Seed an orphan running wake directly (postMessage pumps synchronously).
  const { wake } = enqueueOrCoalesceSwarmWakeTx(sql, {
    id: 'wk_orphan_boot',
    swarmId: 'sw_boot',
    memberName: 'orphan',
    fromSeq: 1,
    toSeq: 1,
    now: fakeNow,
  });
  markSwarmWakeRunning(sql, wake.id, fakeNow);
  updateSwarmMemberStateRow(sql, 'sw_boot', 'orphan', { state: 'working', activeWakeId: wake.id, now: fakeNow });

  const res = await router.reconcileOnBoot();
  assert.ok(res.failed >= 1);
  assert.equal(getSwarmWakeRow(sql, wake.id)?.status, 'failed');
  assert.equal(getSwarmMemberRow(sql, 'sw_boot', 'orphan')?.state, 'stopped');
  // Boot reconcile enqueues coordinator notice and pumps it.
  assert.ok(dispatched.includes('coordinator'));
});
