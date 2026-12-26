import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BotDb } from '../src/db.js';
import {
  appendSwarmMessageTx,
  enqueueOrCoalesceSwarmWakeTx,
  getCoordinatorLastDeliveredSeq,
  getSwarmMemberRow,
  getSwarmWakeRow,
  insertSwarm,
  insertSwarmMemberRow,
  listQueuedSwarmWakes,
  listSwarmMessageRows,
  markSwarmWakeRunning,
  recordSteeredSwarmMessage,
  settleSwarmWake,
  updateSwarmMemberStateRow,
} from '../src/db/swarms.js';
import { EventBus } from '../src/runtime/events.js';
import {
  DELIVERY_LATEST_RULE_LINE,
  SUMMARY_LINE_CHARS_COORDINATOR,
  SUMMARY_LINE_CHARS_MEMBER,
  formatBoardDelivery,
  loadUnreadSwarmMessages,
} from '../src/runtime/swarm/board-delivery.js';
import { SwarmRouter } from '../src/runtime/swarm/router.js';
import { reconcileSwarmOnBoot } from '../src/runtime/swarm/router-reconcile.js';
import { createSwarmTurnTask } from '../src/runtime/swarm/turn-task.js';
import { MAX_DELIVERY_BYTES } from '../src/runtime/swarm/types.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-stale-'));
const botDb = new BotDb(path.join(tmpDir, 'bot.db'));
const sql = botDb.db;

after(() => {
  botDb.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let swarmCounter = 0;
function seed(prefix: string, members: string[], now = 1_700_010_000_000) {
  swarmCounter += 1;
  const swarmId = `${prefix}_${swarmCounter}`;
  insertSwarm(sql, {
    id: swarmId,
    botId: 'bot-1',
    coordinatorConversationId: `dm-${swarmId}`,
    title: 'Stale wake test',
    goal: 'verify single-pass delivery',
    now,
  });
  for (const name of members) {
    insertSwarmMemberRow(sql, {
      swarmId,
      name,
      botId: 'bot-1',
      conversationId: `sw:${swarmId}:${name}`,
      role: name === 'qa' ? 'verifier' : 'worker',
      state: 'waiting',
      now,
    });
  }
  return swarmId;
}

function makeFakeHarness(opts: {
  delivered?: string[];
  answer?: string;
  onSubmit?: (content: string) => Promise<void>;
}) {
  return {
    async conversation() {
      return {
        async submit(input: any) {
          if (input?.type === 'input') {
            const content = String(input.content ?? '');
            opts.delivered?.push(content);
            if (opts.onSubmit) await opts.onSubmit(content);
          }
          return {
            async wait() {
              return { status: 'answered', entry: 1 };
            },
          };
        },
        async entries() {
          if (!opts.answer) return { items: [] };
          return {
            items: [{ kind: 'pi.assistant', model: [{ role: 'assistant', content: opts.answer }] }],
          };
        },
      };
    },
    async snapshot() {
      return { swarmKickoffDelivered: false };
    },
    async commit() {},
  };
}

function makeTask(params: {
  harness: any;
  callbacks?: any;
  runAcpTurn?: any;
  store?: any;
  now?: () => number;
}) {
  return createSwarmTurnTask({
    db: botDb,
    harness: () => params.harness,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
    callbacks: params.callbacks ?? {
      onWakeSettled: async () => {},
      autoPostFallbackReply: async () => {},
      publishEvent: () => {},
    },
    ...(params.runAcpTurn ? { runAcpTurn: params.runAcpTurn } : {}),
    ...(params.store ? { store: params.store } : {}),
    ...(params.now ? { now: params.now } : {}),
  });
}

async function runPhase(task: any, input: { swarmId: string; wakeId: string; memberName: string }, startedAt: number) {
  let terminal: any;
  await task.definition.phases.run(
    { input, state: { checkpoint: { phase: 'run', startedAt } } } as any,
    { commit: async (fn: any) => { terminal = fn(); }, setTimer: () => () => {} } as any,
    { abortSignal: new AbortController().signal } as any,
  );
  return terminal;
}

test('real-shape replay: 30 long messages with 3 @kernel (latest is reject) run in ONE turn with full reject and no stale follow-up', async () => {
  const now = 1_700_010_000_000;
  const swarmId = seed('sw_replay', ['kernel', 'ui', 'qa'], now);
  const filler = '无关成员的长进度汇报细节。'.repeat(50);
  const mentionSeqs = new Set([8, 20, 28]);

  for (let i = 1; i <= 30; i += 1) {
    const isReject = i === 28;
    const isMention = mentionSeqs.has(i);
    appendSwarmMessageTx(sql, {
      swarmId,
      author: isReject ? 'qa' : isMention ? 'coordinator' : 'ui',
      kind: isReject ? 'verdict' : isMention ? 'update' : 'update',
      verdict: isReject ? 'fail' : undefined,
      reviewed: isReject ? ['kernel'] : undefined,
      mentions: isMention ? ['kernel'] : ['ui'],
      body: isReject
        ? '@kernel 退回修改：请修复边界条件 NPE 并补充单元测试！\n详细退回原因如下：' + '第28条退回正文'.repeat(40)
        : isMention
          ? `@kernel 第${i}条指令内容。` + '指令正文'.repeat(40)
          : `@ui 第${i}条首行结论\n${filler}`,
      now: now + i,
    });
  }

  // Wake originally only pointed to #8, plus an older queued wake covering #20.
  const { wake: w1 } = enqueueOrCoalesceSwarmWakeTx(sql, {
    id: `wk_rep1_${swarmId}`,
    swarmId,
    memberName: 'kernel',
    fromSeq: 1,
    toSeq: 8,
    now: now + 40,
  });
  markSwarmWakeRunning(sql, w1.id, now + 40);
  const { wake: w2 } = enqueueOrCoalesceSwarmWakeTx(sql, {
    id: `wk_rep2_${swarmId}`,
    swarmId,
    memberName: 'kernel',
    fromSeq: 9,
    toSeq: 20,
    now: now + 41,
  });

  const delivered: string[] = [];
  const continuations: Array<[number, number]> = [];
  const task = makeTask({
    harness: makeFakeHarness({ delivered }),
    callbacks: {
      onWakeSettled: async () => {},
      autoPostFallbackReply: async () => {},
      publishEvent: () => {},
      enqueueContinuationWake: (_s: string, _m: string, f: number, t: number) => continuations.push([f, t]),
    },
    now: () => now + 50,
  });

  await runPhase(task, { swarmId, wakeId: w1.id, memberName: 'kernel' }, now + 40);

  assert.equal(delivered.length, 1);
  const prompt = delivered[0]!;
  assert.ok(prompt.startsWith(`<event kind="swarm_board" swarm="${swarmId}" member="kernel">\n${DELIVERY_LATEST_RULE_LINE}`));
  assert.ok(prompt.includes('退回修改：请修复边界条件 NPE'));
  assert.ok(prompt.includes('第28条退回正文'));
  assert.ok(prompt.includes('第8条指令内容'));
  assert.ok(prompt.includes('第20条指令内容'));
  // Non-@kernel messages must be summarized to a single line (no full filler body).
  assert.ok(prompt.includes('#1 ui (update) 第1条首行结论'));
  assert.ok(prompt.includes('#30 ui (update) 第30条首行结论'));
  assert.equal(prompt.includes('无关成员的长进度汇报细节。'), false);
  // Watermark advances to latest board seq (30); covered queued wake w2 is cancelled; no extra wakes.
  assert.equal(getSwarmMemberRow(sql, swarmId, 'kernel')?.lastDeliveredSeq, 30);
  assert.equal(getSwarmWakeRow(sql, w2.id)?.status, 'cancelled');
  assert.equal(listQueuedSwarmWakes(sql, swarmId).length, 0);
  assert.deepEqual(continuations, []);
});

test('concurrent new @mention arriving mid-turn survives settlement and is delivered next without duplication', async () => {
  const now = 1_700_010_100_000;
  const swarmId = seed('sw_conc', ['kernel', 'ui'], now);
  for (let i = 1; i <= 5; i += 1) {
    appendSwarmMessageTx(sql, {
      swarmId,
      author: 'coordinator',
      kind: 'update',
      mentions: i === 5 ? ['kernel'] : ['ui'],
      body: `before-${i}`,
      now: now + i,
    });
  }
  const { wake: w1 } = enqueueOrCoalesceSwarmWakeTx(sql, {
    id: `wk_c1_${swarmId}`,
    swarmId,
    memberName: 'kernel',
    fromSeq: 1,
    toSeq: 2,
    now: now + 10,
  });
  markSwarmWakeRunning(sql, w1.id, now + 10);
  // Stale covered wake (toSeq=4 <= 5) should be cancelled, then upgraded when #6 arrives.
  const { wake: wCovered } = enqueueOrCoalesceSwarmWakeTx(sql, {
    id: `wk_cc_${swarmId}`,
    swarmId,
    memberName: 'kernel',
    fromSeq: 3,
    toSeq: 4,
    now: now + 11,
  });

  const delivered: string[] = [];
  const task1 = makeTask({
    harness: makeFakeHarness({
      delivered,
      onSubmit: async () => {
        // New @kernel arrives AFTER turn 1 captured boardSeq=5.
        const m6 = appendSwarmMessageTx(sql, {
          swarmId,
          author: 'coordinator',
          kind: 'update',
          mentions: ['kernel'],
          body: 'after-start-6',
          now: now + 20,
        }).message;
        enqueueOrCoalesceSwarmWakeTx(sql, {
          id: `wk_c2_${swarmId}`,
          swarmId,
          memberName: 'kernel',
          fromSeq: 1,
          toSeq: m6.seq,
          now: now + 20,
        });
        // Unrelated @ui arrives mid-turn.
        appendSwarmMessageTx(sql, {
          swarmId,
          author: 'coordinator',
          kind: 'update',
          mentions: ['ui'],
          body: 'unrelated-7',
          now: now + 21,
        });
      },
    }),
    now: () => now + 30,
  });

  await runPhase(task1, { swarmId, wakeId: w1.id, memberName: 'kernel' }, now + 10);

  assert.equal(getSwarmMemberRow(sql, swarmId, 'kernel')?.lastDeliveredSeq, 5);
  // wCovered coalesced with #6 so its toSeq became 6 (> 5) and survived settlement.
  const surviving = listQueuedSwarmWakes(sql, swarmId).filter((w) => w.memberName === 'kernel');
  assert.equal(surviving.length, 1);
  assert.equal(surviving[0]!.id, wCovered.id);
  assert.equal(surviving[0]!.toSeq, 6);

  markSwarmWakeRunning(sql, surviving[0]!.id, now + 40);
  const task2 = makeTask({ harness: makeFakeHarness({ delivered }), now: () => now + 45 });
  await runPhase(task2, { swarmId, wakeId: surviving[0]!.id, memberName: 'kernel' }, now + 40);

  assert.equal(delivered.length, 2);
  assert.ok(delivered[0]!.includes('before-5'));
  assert.equal(delivered[0]!.includes('after-start-6'), false);
  // Turn 2 delivers only #6 and #7 (zero redelivery of #1..#5).
  assert.equal(delivered[1]!.includes('before-5'), false);
  assert.ok(delivered[1]!.includes('after-start-6'));
  assert.ok(delivered[1]!.includes('#7 coordinator (update) unrelated-7'));
  assert.equal(getSwarmMemberRow(sql, swarmId, 'kernel')?.lastDeliveredSeq, 7);
  assert.equal(listQueuedSwarmWakes(sql, swarmId).length, 0);
});

test('over-budget delivery downgrades older @me, discloses omitted seq ranges, handles head-skip, and ignores non-@me continuations', () => {
  const big = '中'.repeat(6000); // ~18KB UTF-8 each
  const msgs = [
    { seq: 1, author: 'ui', kind: 'update' as const, mentions: ['ui'], body: 'chatter-1' },
    { seq: 2, author: 'coordinator', kind: 'update' as const, mentions: ['kernel'], body: `old-mention-2 ${big}` },
    { seq: 3, author: 'coordinator', kind: 'update' as const, mentions: ['all'], body: `mid-all-3 ${big}` },
    { seq: 4, author: 'user', kind: 'user_note' as const, mentions: ['kernel'], body: `newest-user-4 ${big}` },
  ];
  const res = formatBoardDelivery('sw_b', 'kernel', msgs);
  assert.equal(Buffer.byteLength(res.content, 'utf8') <= MAX_DELIVERY_BYTES + 256, true);
  assert.deepEqual(res.fullSeqs, [3, 4]);
  assert.deepEqual(res.summarySeqs, [1, 2]);
  assert.match(res.content, /以序号最新的要求为准，旧要求可能已被取代。/);
  assert.match(res.content, /#2 coordinator \(update\) old-mention-2.*（@我，全文请用 swarm_read 查看）/);
  assert.ok(res.content.includes('mid-all-3'));
  assert.ok(res.content.includes('newest-user-4'));

  // Extreme small budget: even 1-line summaries must be explicitly reported as omitted with @me counts.
  const tight = formatBoardDelivery(
    'sw_t',
    'kernel',
    [
      { seq: 1, author: 'coordinator', kind: 'update', mentions: ['kernel'], body: 'm1' },
      { seq: 2, author: 'ui', kind: 'update', mentions: ['ui'], body: 'm2' },
      { seq: 3, author: 'coordinator', kind: 'update', mentions: ['kernel'], body: 'm3' },
      { seq: 4, author: 'ui', kind: 'update', mentions: ['ui'], body: 'm4' },
    ],
    { maxBytes: 120 },
  );
  assert.deepEqual(tight.fullSeqs, [3]);
  assert.ok(tight.omittedRanges.length > 0);
  assert.match(tight.content, /已省略 #1–#2，共 2 条，含 1 条 @我；请用 swarm_read\(\{ afterSeq: 0 \}\) 查看。/);
  assert.match(tight.content, /已省略 #4，共 1 条；请用 swarm_read\(\{ afterSeq: 3 \}\) 查看。/);

  // loadUnreadSwarmMessages tail fallback when backlog > maxScan.
  const now = 1_700_010_200_000;
  const swarmId = seed('sw_scan', ['kernel'], now);
  for (let i = 1; i <= 15; i += 1) {
    appendSwarmMessageTx(sql, { swarmId, author: 'coordinator', kind: 'update', mentions: ['kernel'], body: `s-${i}`, now: now + i });
  }
  const tail = loadUnreadSwarmMessages(sql, swarmId, 0, 15, 10);
  assert.equal(tail.rows.length, 10);
  assert.equal(tail.rows[0]!.seq, 6);
  assert.equal(tail.rows[9]!.seq, 15);
  assert.deepEqual(tail.skippedHead, { fromSeq: 1, toSeq: 5 });

  // Non-@me trailing range never enqueues a continuation wake.
  const swarmNonMe = seed('sw_nonme', ['kernel', 'ui'], now);
  for (let i = 1; i <= 5; i += 1) {
    appendSwarmMessageTx(sql, { swarmId: swarmNonMe, author: 'ui', kind: 'update', mentions: ['ui'], body: `u-${i}`, now: now + i });
  }
  const router = new SwarmRouter({ db: botDb, events: new EventBus(), harness: () => makeFakeHarness({}) as any, now: () => now + 10 }, async () => '1');
  router.callbacks.enqueueContinuationWake?.(swarmNonMe, 'kernel', 1, 5, now + 10);
  assert.equal(listQueuedSwarmWakes(sql, swarmNonMe).length, 0);
});

test('auto-fallback skips when no @me is newer than member last post, and fires when a newer @me exists (native and ACP)', async () => {
  const now = 1_700_010_300_000;
  // 1) Native: stale delivery (only old @dev seq 1 <= dev post seq 2, plus non-@dev seq 3) -> NO fallback.
  const swNoWork = seed('sw_fb_skip', ['dev', 'ui'], now);
  appendSwarmMessageTx(sql, { swarmId: swNoWork, author: 'coordinator', kind: 'brief', mentions: ['dev'], body: 'old task', now: now + 1 });
  appendSwarmMessageTx(sql, { swarmId: swNoWork, author: 'dev', kind: 'handoff', mentions: ['coordinator'], body: 'done old task', now: now + 2 });
  appendSwarmMessageTx(sql, { swarmId: swNoWork, author: 'ui', kind: 'update', mentions: ['ui'], body: 'other chat', now: now + 3 });
  const wSkip = enqueueOrCoalesceSwarmWakeTx(sql, { id: `wk_s_${swNoWork}`, swarmId: swNoWork, memberName: 'dev', fromSeq: 1, toSeq: 3, now: now + 4 }).wake;
  markSwarmWakeRunning(sql, wSkip.id, now + 4);
  const postedSkip: string[] = [];
  await runPhase(
    makeTask({
      harness: makeFakeHarness({ answer: '已完成，可以合并' }), // Does NOT mention "no new content"
      callbacks: { onWakeSettled: async () => {}, autoPostFallbackReply: async (_s: string, _m: string, t: string) => { postedSkip.push(t); }, publishEvent: () => {} },
      now: () => now + 10,
    }),
    { swarmId: swNoWork, wakeId: wSkip.id, memberName: 'dev' },
    now + 10,
  );
  assert.deepEqual(postedSkip, []);

  // 2) Native: newer @dev (seq 3 > dev post seq 2) -> MUST fire fallback even if text literally says "没有新内容".
  const swHasWork = seed('sw_fb_go', ['dev'], now);
  appendSwarmMessageTx(sql, { swarmId: swHasWork, author: 'coordinator', kind: 'brief', mentions: ['dev'], body: 'task 1', now: now + 1 });
  appendSwarmMessageTx(sql, { swarmId: swHasWork, author: 'dev', kind: 'handoff', mentions: ['coordinator'], body: 'done 1', now: now + 2 });
  appendSwarmMessageTx(sql, { swarmId: swHasWork, author: 'coordinator', kind: 'update', mentions: ['dev'], body: 'task 2', now: now + 3 });
  const wGo = enqueueOrCoalesceSwarmWakeTx(sql, { id: `wk_g_${swHasWork}`, swarmId: swHasWork, memberName: 'dev', fromSeq: 1, toSeq: 3, now: now + 4 }).wake;
  markSwarmWakeRunning(sql, wGo.id, now + 4);
  const postedGo: string[] = [];
  await runPhase(
    makeTask({
      harness: makeFakeHarness({ answer: '没有新内容' }),
      callbacks: { onWakeSettled: async () => {}, autoPostFallbackReply: async (_s: string, _m: string, t: string) => { postedGo.push(t); }, publishEvent: () => {} },
      now: () => now + 10,
    }),
    { swarmId: swHasWork, wakeId: wGo.id, memberName: 'dev' },
    now + 10,
  );
  assert.deepEqual(postedGo, ['没有新内容']);

  // 3) ACP member: same suppression check applies on the ACP branch.
  const swAcp = seed('sw_fb_acp', ['dev', 'ui'], now);
  sql.prepare("UPDATE swarm_members SET acp_agent_id = 'fake-acp' WHERE swarm_id = ? AND name = 'dev'").run(swAcp);
  appendSwarmMessageTx(sql, { swarmId: swAcp, author: 'coordinator', kind: 'brief', mentions: ['dev'], body: 'old acp', now: now + 1 });
  appendSwarmMessageTx(sql, { swarmId: swAcp, author: 'dev', kind: 'update', mentions: ['coordinator'], body: 'acp posted', now: now + 2 });
  appendSwarmMessageTx(sql, { swarmId: swAcp, author: 'ui', kind: 'update', mentions: ['ui'], body: 'noise', now: now + 3 });
  const wAcp = enqueueOrCoalesceSwarmWakeTx(sql, { id: `wk_a_${swAcp}`, swarmId: swAcp, memberName: 'dev', fromSeq: 1, toSeq: 3, now: now + 4 }).wake;
  markSwarmWakeRunning(sql, wAcp.id, now + 4);
  const postedAcp: string[] = [];
  await runPhase(
    makeTask({
      harness: makeFakeHarness({}),
      runAcpTurn: async () => ({ status: 'completed', text: 'acp stale reply' }),
      callbacks: { onWakeSettled: async () => {}, autoPostFallbackReply: async (_s: string, _m: string, t: string) => { postedAcp.push(t); }, publishEvent: () => {} },
      now: () => now + 10,
    }),
    { swarmId: swAcp, wakeId: wAcp.id, memberName: 'dev' },
    now + 10,
  );
  assert.deepEqual(postedAcp, []);
});

test('urgent steer dedup scans up to boardSeq, coordinator gets full @coordinator + DM relay + wider summaries + kickoff', async () => {
  const now = 1_700_010_400_000;
  // 1) Urgent steer beyond wake.toSeq is still skipped and advances watermark cleanly.
  const swSteer = seed('sw_steer_wide', ['dev'], now);
  for (let i = 1; i <= 5; i += 1) {
    appendSwarmMessageTx(sql, {
      swarmId: swSteer,
      author: 'coordinator',
      kind: 'update',
      mentions: ['dev'],
      body: `st-msg-${i}`,
      urgent: i === 4,
      now: now + i,
    });
  }
  recordSteeredSwarmMessage(sql, { id: `wk_st_${swSteer}`, swarmId: swSteer, memberName: 'dev', seq: 4, now: now + 4 });
  const wSt = enqueueOrCoalesceSwarmWakeTx(sql, { id: `wk_s1_${swSteer}`, swarmId: swSteer, memberName: 'dev', fromSeq: 1, toSeq: 2, now: now + 6 }).wake;
  markSwarmWakeRunning(sql, wSt.id, now + 6);
  const steeredOut: string[] = [];
  await runPhase(makeTask({ harness: makeFakeHarness({ delivered: steeredOut }), now: () => now + 10 }), { swarmId: swSteer, wakeId: wSt.id, memberName: 'dev' }, now + 6);
  assert.ok(steeredOut[0]!.includes('st-msg-3') && steeredOut[0]!.includes('st-msg-5'));
  assert.equal(steeredOut[0]!.includes('st-msg-4'), false);
  assert.equal(getSwarmMemberRow(sql, swSteer, 'dev')?.lastDeliveredSeq, 5);

  // All-steered unread batch settles empty, advances watermark, cancels covered queued wakes, and queues no continuation.
  const swAllSt = seed('sw_all_st', ['dev'], now);
  appendSwarmMessageTx(sql, { swarmId: swAllSt, author: 'coordinator', kind: 'update', mentions: ['dev'], body: 'only-steered', urgent: true, now: now + 1 });
  recordSteeredSwarmMessage(sql, { id: `wk_as_${swAllSt}`, swarmId: swAllSt, memberName: 'dev', seq: 1, now: now + 1 });
  const wAs = enqueueOrCoalesceSwarmWakeTx(sql, { id: `wk_as1_${swAllSt}`, swarmId: swAllSt, memberName: 'dev', fromSeq: 1, toSeq: 1, now: now + 2 }).wake;
  markSwarmWakeRunning(sql, wAs.id, now + 2);
  const wAsCov = enqueueOrCoalesceSwarmWakeTx(sql, { id: `wk_asc_${swAllSt}`, swarmId: swAllSt, memberName: 'dev', fromSeq: 1, toSeq: 1, now: now + 3 }).wake;
  const term = await runPhase(makeTask({ harness: makeFakeHarness({}), now: () => now + 5 }), { swarmId: swAllSt, wakeId: wAs.id, memberName: 'dev' }, now + 2);
  assert.equal(term.outcome.result.status, 'empty');
  assert.equal(getSwarmMemberRow(sql, swAllSt, 'dev')?.lastDeliveredSeq, 1);
  assert.equal(getSwarmWakeRow(sql, wAsCov.id)?.status, 'cancelled');

  // 2) Coordinator: @coordinator and [主对话转达] in full; non-@coordinator gets longer 240-char summary; kickoff preserved.
  const swCoord = seed('sw_coord_deliv', ['dev', 'ui'], now);
  sql.prepare("UPDATE swarms SET coordinator_work_conversation_id = 'swc:sw_coord' WHERE id = ?").run(swCoord);
  const longSummary = '详'.repeat(260);
  appendSwarmMessageTx(sql, { swarmId: swCoord, author: 'dev', kind: 'update', mentions: ['ui'], body: longSummary, now: now + 1 });
  appendSwarmMessageTx(sql, { swarmId: swCoord, author: 'coordinator', kind: 'update', mentions: ['coordinator'], body: '来自主对话的转达正文', now: now + 2 });
  appendSwarmMessageTx(sql, { swarmId: swCoord, author: 'dev', kind: 'handoff', mentions: ['coordinator'], body: '请协调者验收最终成果', now: now + 3 });
  const wCoord = enqueueOrCoalesceSwarmWakeTx(sql, { id: `wk_co_${swCoord}`, swarmId: swCoord, memberName: 'coordinator', fromSeq: 1, toSeq: 1, now: now + 5 }).wake;
  markSwarmWakeRunning(sql, wCoord.id, now + 5);
  const coordOut: string[] = [];
  await runPhase(makeTask({ harness: makeFakeHarness({ delivered: coordOut }), now: () => now + 10 }), { swarmId: swCoord, wakeId: wCoord.id, memberName: 'coordinator' }, now + 5);
  assert.equal(coordOut.length, 1);
  assert.ok(coordOut[0]!.includes('[主对话转达]'));
  assert.ok(coordOut[0]!.includes('来自主对话的转达正文'));
  assert.ok(coordOut[0]!.includes('请协调者验收最终成果'));
  assert.ok(coordOut[0]!.includes(DELIVERY_LATEST_RULE_LINE));
  // Kickoff context is present on first coordinator wake.
  assert.ok(coordOut[0]!.includes('Stale wake test'));
  // Non-@coordinator summary is wider than member summary (240 vs 120).
  assert.ok(SUMMARY_LINE_CHARS_COORDINATOR > SUMMARY_LINE_CHARS_MEMBER);
  const summaryLine = coordOut[0]!.split('\n').find((l) => l.startsWith('#1 dev (update) '))!;
  assert.ok(summaryLine);
  assert.ok(Array.from(summaryLine).length > SUMMARY_LINE_CHARS_MEMBER + 30);
  assert.equal(getCoordinatorLastDeliveredSeq(sql, swCoord), 3);
});

test('boot reconcile keeps failed watermark intact and resumed queued wake catches up to latest boardSeq', async () => {
  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-rec-s3-'));
  const isoDb = new BotDb(path.join(isoDir, 'bot.db'));
  const now = 1_700_010_500_000;
  try {
    insertSwarm(isoDb.db, { id: 'sw_rec_s3', botId: 'bot-live', coordinatorConversationId: 'dm-r', title: 'rec', goal: 'g', now });
    insertSwarmMemberRow(isoDb.db, { swarmId: 'sw_rec_s3', name: 'dev', botId: 'bot-live', conversationId: 'sw:rec:dev', role: 'worker', state: 'working', now });
    appendSwarmMessageTx(isoDb.db, { swarmId: 'sw_rec_s3', author: 'coordinator', kind: 'brief', mentions: ['dev'], body: 'm1', now: now + 1 });
    appendSwarmMessageTx(isoDb.db, { swarmId: 'sw_rec_s3', author: 'coordinator', kind: 'update', mentions: ['dev'], body: 'm2-latest', now: now + 2 });
    const wRun = enqueueOrCoalesceSwarmWakeTx(isoDb.db, { id: 'wk_rec_run', swarmId: 'sw_rec_s3', memberName: 'dev', fromSeq: 1, toSeq: 1, now: now + 3 }).wake;
    markSwarmWakeRunning(isoDb.db, wRun.id, now + 3);
    updateSwarmMemberStateRow(isoDb.db, 'sw_rec_s3', 'dev', { state: 'working', activeWakeId: wRun.id, now: now + 3 });

    const pumped: string[] = [];
    await reconcileSwarmOnBoot({
      db: isoDb,
      harness: () => ({ inspect: async () => ({ tasks: [] }) }) as any,
      now: () => now + 10,
      bgCtx: undefined as any,
      hasBot: (id: string) => id === 'bot-live',
      publishMessage: () => {},
      enqueueCoordinatorWake: (swarmId, seq, at) => {
        enqueueOrCoalesceSwarmWakeTx(isoDb.db, { id: `wk_rc_${seq}`, swarmId, memberName: 'coordinator', fromSeq: 1, toSeq: seq, now: at });
      },
      pump: async (swarmId) => { pumped.push(swarmId); },
    });

    // Interrupted running wake failed cleanly; watermark stayed 0; coordinator notified and swarm pumped.
    assert.equal(getSwarmWakeRow(isoDb.db, wRun.id)?.status, 'failed');
    assert.equal(getSwarmMemberRow(isoDb.db, 'sw_rec_s3', 'dev')?.lastDeliveredSeq, 0);
    assert.equal(getSwarmMemberRow(isoDb.db, 'sw_rec_s3', 'dev')?.state, 'stopped');
    assert.ok(pumped.includes('sw_rec_s3'));
    assert.ok(listSwarmMessageRows(isoDb.db, 'sw_rec_s3').some((m) => m.author === 'system' && m.mentions.includes('coordinator')));
    // Resumed worker wake (originally toSeq: 1) catches up to latest boardSeq including m2-latest and system notice.
    const wRetry = enqueueOrCoalesceSwarmWakeTx(isoDb.db, { id: 'wk_rec_retry', swarmId: 'sw_rec_s3', memberName: 'dev', fromSeq: 1, toSeq: 1, now: now + 11 }).wake;
    markSwarmWakeRunning(isoDb.db, wRetry.id, now + 11);
    const retryOut: string[] = [];
    const retryTask = createSwarmTurnTask({
      db: isoDb,
      harness: () => makeFakeHarness({ delivered: retryOut }) as any,
      threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as any,
      callbacks: { onWakeSettled: async () => {}, autoPostFallbackReply: async () => {}, publishEvent: () => {} },
      now: () => now + 12,
    });
    await runPhase(retryTask, { swarmId: 'sw_rec_s3', wakeId: wRetry.id, memberName: 'dev' }, now + 11);
    assert.equal(retryOut.length, 1);
    assert.ok(retryOut[0]!.includes('m1') && retryOut[0]!.includes('m2-latest'));
    assert.equal(getSwarmMemberRow(isoDb.db, 'sw_rec_s3', 'dev')?.lastDeliveredSeq, 3);
    void settleSwarmWake;
  } finally {
    isoDb.close();
    fs.rmSync(isoDir, { recursive: true, force: true });
  }
});


test('#1063: interleaved backlog with scattered omission notices stays within UTF-8 body budget and prioritizes newest @me', () => {
  const extractBody = (content: string) =>
    content.replace(/^<event [^>]*>\n/, '').replace(/\n<\/event>$/, '');

  const payload = 'x'.repeat(930);
  const msgs = Array.from({ length: 100 }, (_, idx) => {
    const seq = idx + 1;
    const target = seq % 2 === 1 ? 'ops' : 'dev';
    return {
      seq,
      author: 'coordinator',
      kind: 'update' as const,
      mentions: [target],
      body: payload,
    };
  });

  const res = formatBoardDelivery('sw_1063', 'dev', msgs);
  const body = extractBody(res.content);
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  assert.ok(bodyBytes <= MAX_DELIVERY_BYTES, `bodyBytes ${bodyBytes} exceeded MAX_DELIVERY_BYTES ${MAX_DELIVERY_BYTES}`);
  assert.ok(res.omittedRanges.length > 1, 'expected scattered omitted ranges');
  assert.ok(res.fullSeqs.length > 0 && res.fullSeqs.length < 50, `unexpected fullSeqs.length=${res.fullSeqs.length}`);
  // Newest @dev messages form a contiguous suffix of even seqs ending at 100.
  const expectedSuffix = Array.from({ length: res.fullSeqs.length }, (_, i) => 100 - (res.fullSeqs.length - 1 - i) * 2);
  assert.deepEqual(res.fullSeqs, expectedSuffix);

  // Multi-byte UTF-8 (CJK) interleaved backlog with skippedHead also strictly respects body budget.
  const cjkPayload = '中'.repeat(320); // 960 UTF-8 bytes
  const cjkMsgs = Array.from({ length: 100 }, (_, idx) => {
    const seq = idx + 201;
    return {
      seq,
      author: 'coordinator',
      kind: 'update' as const,
      mentions: [seq % 2 === 1 ? 'ops' : 'dev'],
      body: cjkPayload,
    };
  });
  const cjkRes = formatBoardDelivery('sw_1063_cjk', 'dev', cjkMsgs, { skippedHead: { fromSeq: 1, toSeq: 200 } });
  const cjkBodyBytes = Buffer.byteLength(extractBody(cjkRes.content), 'utf8');
  assert.ok(cjkBodyBytes <= MAX_DELIVERY_BYTES, `cjkBodyBytes ${cjkBodyBytes} exceeded ${MAX_DELIVERY_BYTES}`);
  assert.equal(cjkRes.fullSeqs[cjkRes.fullSeqs.length - 1], 300);
});
