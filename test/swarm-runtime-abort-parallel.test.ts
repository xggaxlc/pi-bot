import assert from 'node:assert/strict';
import test from 'node:test';

import {
  executeSwarmRuntimeAbortPlan,
  type SwarmAbortExecuteHost,
  type SwarmRuntimeAbortPlan,
} from '../src/runtime/swarm/runtime-abort.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHost(overrides: Partial<SwarmAbortExecuteHost>): SwarmAbortExecuteHost {
  return {
    db: {} as any,
    harness: () =>
      ({
        async abortTask() {},
        async conversation() {
          return { async abort() {} };
        },
      }) as any,
    async abortAcpRun() {},
    ...overrides,
  };
}

test('executeSwarmRuntimeAbortPlan：多个成员同时开始停止，慢成员不阻塞其他成员', async () => {
  const gateA = deferred();
  const bothConvStarted = deferred();
  const convStarted = new Set<string>();
  const events: string[] = [];

  const plan: SwarmRuntimeAbortPlan = {
    runtimeTaskIds: [],
    members: [
      { conversationId: '101', abortConversation: true, memberName: 'a' },
      { conversationId: '102', abortConversation: true, memberName: 'b' },
    ],
    backgroundJobStops: [
      { conversationId: '101', reason: 'stop' },
      { conversationId: '102', reason: 'stop' },
    ],
  };

  const host = makeHost({
    harness: () =>
      ({
        async abortTask() {},
        async conversation(cid: unknown) {
          const id = String(cid);
          return {
            async abort() {
              events.push(`conv-start:${id}`);
              convStarted.add(id);
              if (convStarted.has('101') && convStarted.has('102')) bothConvStarted.resolve();
              if (id === '101') await gateA.promise;
              events.push(`conv-end:${id}`);
            },
          };
        },
      }) as any,
    async abortAcpRun(cid) {
      events.push(`acp:${cid}`);
    },
    async stopBackgroundJobsForConversation(cid) {
      events.push(`bg:${cid}`);
    },
  });

  const run = executeSwarmRuntimeAbortPlan(plan, host);
  const race = await Promise.race([
    bothConvStarted.promise.then(() => 'parallel' as const),
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 300)),
  ]);
  assert.equal(race, 'parallel', '多个成员必须同时开始停止对话，不能串行等待 101');

  // 即使 101 仍卡住，102 也应已经完成「停对话 → 停后台任务」
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(events.includes('conv-end:102'), '慢成员不得阻塞快成员停对话');
  assert.ok(events.includes('bg:102'), '慢成员不得阻塞快成员停后台任务');
  assert.equal(events.includes('bg:101'), false, '101 对话尚未结束，不应提前停其后台任务');

  gateA.resolve();
  await run;

  // 成员内部顺序：先停 ACP、再停对话、最后停后台任务
  for (const id of ['101', '102']) {
    const acpIdx = events.indexOf(`acp:${id}`);
    const csIdx = events.indexOf(`conv-start:${id}`);
    const ceIdx = events.indexOf(`conv-end:${id}`);
    const bgIdx = events.indexOf(`bg:${id}`);
    assert.ok(acpIdx >= 0 && acpIdx < csIdx && csIdx < ceIdx && ceIdx < bgIdx, `${id} 内部顺序错误: ${events}`);
  }
});

test('executeSwarmRuntimeAbortPlan：单个成员失败不影响其他成员，协调者顺序与错误处理保持不变', async () => {
  // 场景 1：协调者在成员之前（prepareSwarmAbortActiveWork）
  const events: string[] = [];
  const plan: SwarmRuntimeAbortPlan = {
    runtimeTaskIds: [],
    members: [
      { conversationId: '100', abortConversation: true, isCoordinator: true },
      { conversationId: '101', abortConversation: true, memberName: 'a', logAbortError: true },
      { conversationId: '102', abortConversation: true, memberName: 'b' },
    ],
    backgroundJobStops: [
      { conversationId: '100', reason: 'stop' },
      { conversationId: '101', reason: 'stop' },
      { conversationId: '102', reason: 'stop' },
      { conversationId: '103', reason: 'stop' },
    ],
  };

  const host = makeHost({
    harness: () =>
      ({
        async abortTask() {},
        async conversation(cid: unknown) {
          const id = String(cid);
          return {
            async abort() {
              events.push(`conv:${id}`);
              if (id === '101') throw new Error('101 abort boom');
            },
          };
        },
      }) as any,
    async abortAcpRun(cid) {
      events.push(`acp:${cid}`);
    },
    async stopBackgroundJobsForConversation(cid) {
      events.push(`bg:${cid}`);
      if (cid === '101') throw new Error('101 bg boom');
    },
  });

  const ret = await executeSwarmRuntimeAbortPlan(plan, host);
  assert.equal(ret, undefined);
  assert.ok(events.indexOf('conv:100') < events.indexOf('acp:101'), `协调者应先于成员: ${events}`);
  assert.ok(events.indexOf('bg:100') < events.indexOf('acp:102'), `协调者后台任务应先于成员: ${events}`);
  assert.ok(events.includes('bg:101'));
  assert.ok(events.includes('conv:102'));
  assert.ok(events.includes('bg:102'));
  assert.ok(events.includes('bg:103'));

  // 场景 2：协调者在成员之后（service-close）
  const closeEvents: string[] = [];
  await executeSwarmRuntimeAbortPlan(
    {
      runtimeTaskIds: [],
      members: [
        { conversationId: '201', abortConversation: true, memberName: 'a' },
        { conversationId: '202', abortConversation: true, memberName: 'b' },
        { conversationId: '200', abortConversation: true, isCoordinator: true },
      ],
      backgroundJobStops: [
        { conversationId: '201', reason: 'close' },
        { conversationId: '202', reason: 'close' },
        { conversationId: '200', reason: 'close' },
      ],
    },
    makeHost({
      async abortAcpRun(cid) {
        closeEvents.push(`acp:${cid}`);
      },
      async stopBackgroundJobsForConversation(cid) {
        closeEvents.push(`bg:${cid}`);
      },
    }),
  );
  assert.ok(closeEvents.indexOf('bg:201') < closeEvents.indexOf('acp:200'), `close 场景协调者应在成员后: ${closeEvents}`);
  assert.ok(closeEvents.indexOf('bg:202') < closeEvents.indexOf('acp:200'), `close 场景协调者应在成员后: ${closeEvents}`);

  // 场景 3：某个成员 abortAcpRun 抛错：其他成员仍应停完，最后抛出原始错误
  const failEvents: string[] = [];
  const acpFailErr = new Error('acp-101 boom');
  await assert.rejects(
    () =>
      executeSwarmRuntimeAbortPlan(
        {
          runtimeTaskIds: [],
          members: [
            { conversationId: '101', abortConversation: true, memberName: 'a' },
            { conversationId: '102', abortConversation: true, memberName: 'b' },
          ],
          backgroundJobStops: [{ conversationId: '102', reason: 'stop' }],
        },
        makeHost({
          async abortAcpRun(cid) {
            failEvents.push(`acp:${cid}`);
            if (cid === '101') throw acpFailErr;
          },
          async stopBackgroundJobsForConversation(cid) {
            failEvents.push(`bg:${cid}`);
          },
        }),
      ),
    (err) => err === acpFailErr,
  );
  assert.ok(failEvents.includes('acp:102'), '101 abortAcpRun 失败不得妨碍 102');
  assert.ok(failEvents.includes('bg:102'), '101 abortAcpRun 失败不得妨碍 102 停后台任务');
});

test('executeSwarmRuntimeAbortPlan：成员 A 的 abortTask 挂起不阻塞成员 B 的全流程，且 A 严格按 abortTask → 停对话 → restoreStopped → 停后台任务 执行', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { BotDb } = await import('../src/db.js');
  const {
    enqueueOrCoalesceSwarmWakeTx,
    getSwarmMemberRow,
    insertSwarm,
    insertSwarmMemberRow,
    markSwarmWakeRunning,
    setSwarmWakeRuntimeTaskId,
    updateSwarmMemberStateRow,
  } = await import('../src/db/swarms.js');
  const { prepareSwarmAbortActiveWork } = await import('../src/runtime/swarm/runtime-abort.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-abort-par-'));
  const botDb = new BotDb(path.join(tmpDir, 'bot.db'));
  const db = botDb.db;
  try {
    const now = 1_700_010_000_000;
    insertSwarm(db, {
      id: 'sw_par_task',
      botId: 'bot_1',
      coordinatorConversationId: '1',
      title: 'parallel task abort',
      goal: 'test',
      maxMembers: 6,
      maxConcurrent: 2,
      maxBoardMessages: 80,
      maxAutoWakes: 24,
      now,
    });
    insertSwarmMemberRow(db, {
      swarmId: 'sw_par_task',
      name: 'a',
      botId: 'bot_1',
      conversationId: '101',
      role: 'worker',
      now,
    });
    insertSwarmMemberRow(db, {
      swarmId: 'sw_par_task',
      name: 'b',
      botId: 'bot_1',
      conversationId: '102',
      role: 'worker',
      now,
    });
    updateSwarmMemberStateRow(db, 'sw_par_task', 'a', { state: 'working', now });
    updateSwarmMemberStateRow(db, 'sw_par_task', 'b', { state: 'working', now });
    const wakeA = enqueueOrCoalesceSwarmWakeTx(db, {
      id: 'wk_a',
      swarmId: 'sw_par_task',
      memberName: 'a',
      fromSeq: 1,
      toSeq: 1,
      now,
    }).wake;
    markSwarmWakeRunning(db, wakeA.id, now);
    setSwarmWakeRuntimeTaskId(db, wakeA.id, '1001');
    const wakeB = enqueueOrCoalesceSwarmWakeTx(db, {
      id: 'wk_b',
      swarmId: 'sw_par_task',
      memberName: 'b',
      fromSeq: 1,
      toSeq: 1,
      now,
    }).wake;
    markSwarmWakeRunning(db, wakeB.id, now);
    setSwarmWakeRuntimeTaskId(db, wakeB.id, '1002');
    const wakeOrphan = enqueueOrCoalesceSwarmWakeTx(db, {
      id: 'wk_orphan',
      swarmId: 'sw_par_task',
      memberName: 'ghost',
      fromSeq: 1,
      toSeq: 1,
      now,
    }).wake;
    markSwarmWakeRunning(db, wakeOrphan.id, now);
    setSwarmWakeRuntimeTaskId(db, wakeOrphan.id, '1099');

    const plan = await prepareSwarmAbortActiveWork(
      db,
      'sw_par_task',
      now + 1,
      { backgroundJobStopReason: 'Swarm已暂停' },
      { onMemberStopped: () => {} },
    );

    // 成员归属任务应挂在各成员上；找不到归属的任务（ghost -> 1099）留在顶层 runtimeTaskIds 仍会被停掉
    const memberA = plan.members.find((m) => m.conversationId === '101');
    const memberB = plan.members.find((m) => m.conversationId === '102');
    assert.deepEqual(memberA?.runtimeTaskIds, [1001]);
    assert.deepEqual(memberB?.runtimeTaskIds, [1002]);
    assert.deepEqual(plan.runtimeTaskIds, [1099]);

    const gateA = deferred();
    const events: string[] = [];
    const taskStarted = new Set<number>();
    const bDone = deferred();

    const host = makeHost({
      db,
      harness: () =>
        ({
          async abortTask(taskId: number) {
            taskStarted.add(taskId);
            events.push(`task-start:${taskId}`);
            if (taskId === 1001) {
              await gateA.promise;
              // 模拟 turn-task 在 abortTask 期间把成员 A 改写回 waiting，restoreStopped 必须在 abortTask 后把它拉回 stopped
              updateSwarmMemberStateRow(db, 'sw_par_task', 'a', {
                state: 'waiting',
                activeWakeId: '',
                now: now + 2,
              });
            }
            events.push(`task-end:${taskId}`);
          },
          async conversation(cid: unknown) {
            const id = String(cid);
            return {
              async abort() {
                events.push(`conv:${id}`);
              },
            };
          },
        }) as any,
      async abortAcpRun(cid) {
        events.push(`acp:${cid}`);
      },
      async stopBackgroundJobsForConversation(cid) {
        events.push(`bg:${cid}`);
        if (cid === '102') bDone.resolve();
      },
    });

    const run = executeSwarmRuntimeAbortPlan(plan, host);
    const race = await Promise.race([
      bDone.promise.then(() => 'b-finished' as const),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 300)),
    ]);
    assert.equal(race, 'b-finished', `成员 A abortTask 挂起期间，成员 B 应已完成全流程，实际事件: ${events}`);
    assert.ok(taskStarted.has(1099), '找不到归属的任务 1099 仍必须被停掉');
    assert.ok(events.includes('task-end:1002'), '成员 B 的 abortTask 应已完成');
    assert.ok(events.includes('conv:102'), '成员 B 的停对话应已完成');
    assert.ok(events.includes('bg:102'), '成员 B 的停后台任务应已完成');
    assert.equal(events.includes('acp:101'), false, '成员 A abortTask 未结束前不应提前进入停对话');
    assert.equal(events.includes('conv:101'), false, '成员 A abortTask 未结束前不应提前停对话');
    assert.equal(events.includes('bg:101'), false, '成员 A abortTask 未结束前不应提前停后台任务');

    gateA.resolve();
    await run;

    const aOrder = [
      events.indexOf('task-start:1001'),
      events.indexOf('task-end:1001'),
      events.indexOf('acp:101'),
      events.indexOf('conv:101'),
      events.indexOf('bg:101'),
    ];
    assert.ok(
      aOrder[0] >= 0 && aOrder[0] < aOrder[1] && aOrder[1] < aOrder[2] && aOrder[2] < aOrder[3] && aOrder[3] < aOrder[4],
      `成员 A 内部顺序错误: ${events}`,
    );
    assert.equal(getSwarmMemberRow(db, 'sw_par_task', 'a')?.state, 'stopped', 'restoreStopped 应在 A 的 abortTask 后回写 stopped');
  } finally {
    botDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('executeSwarmRuntimeAbortPlan：单个成员 abortTask 抛错只记 warn，不阻断自身与其余成员，且协调者顺序不变', async () => {
  const events: string[] = [];
  const plan: SwarmRuntimeAbortPlan = {
    runtimeTaskIds: [],
    members: [
      { conversationId: '300', abortConversation: true, isCoordinator: true, runtimeTaskIds: [3001 as any] },
      { conversationId: '301', abortConversation: true, memberName: 'a', runtimeTaskIds: [3002 as any] },
      { conversationId: '302', abortConversation: true, memberName: 'b', runtimeTaskIds: [3003 as any] },
    ],
    backgroundJobStops: [
      { conversationId: '300', reason: 'stop' },
      { conversationId: '301', reason: 'stop' },
      { conversationId: '302', reason: 'stop' },
    ],
  };

  await executeSwarmRuntimeAbortPlan(
    plan,
    makeHost({
      harness: () =>
        ({
          async abortTask(taskId: number) {
            events.push(`task:${taskId}`);
            if (taskId === 3002) throw new Error('task 3002 boom');
          },
          async conversation(cid: unknown) {
            const id = String(cid);
            return {
              async abort() {
                events.push(`conv:${id}`);
              },
            };
          },
        }) as any,
      async abortAcpRun(cid) {
        events.push(`acp:${cid}`);
      },
      async stopBackgroundJobsForConversation(cid) {
        events.push(`bg:${cid}`);
      },
    }),
  );

  // 协调者任务、对话、后台任务均先于成员开始
  assert.ok(events.indexOf('task:3001') < events.indexOf('conv:300'));
  assert.ok(events.indexOf('bg:300') < events.indexOf('task:3002'));
  assert.ok(events.indexOf('bg:300') < events.indexOf('task:3003'));
  // 3002 抛错后，301 和 302 均完整执行
  assert.ok(events.includes('conv:301') && events.includes('bg:301'));
  assert.ok(events.includes('task:3003') && events.includes('conv:302') && events.includes('bg:302'));
});
