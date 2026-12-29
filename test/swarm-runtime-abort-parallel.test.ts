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
