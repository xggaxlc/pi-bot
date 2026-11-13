import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-task-phases-'));
process.env.PI_BOT_DATA = data;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { BotDb } = await import('../src/db.js');
const { waitBounded } = await import('../src/runtime/assignment.js');
const { applyWorkStatus } = await import('../src/runtime/work-status.js');
const { WorkService } = await import('../src/runtime/work.js');
const { defineWorkTask } = await import('../src/runtime/work-task.js');
const phases = await import('../src/runtime/work-task-phases.js');
const routinePhases = await import('../src/runtime/work-phase-routine.js');
const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

const ctx = BACKGROUND_CONTEXT;
const T0 = 1_700_000_000_000;

test('work-task-phases.ts 保持对 work-phase-routine.ts 导出面的 re-export 兼容', () => {
  assert.equal(phases.awaitPhase, routinePhases.awaitPhase);
  assert.equal(phases.routineExecRequestId, routinePhases.routineExecRequestId);
  assert.equal(phases.renderRoutineExecutionPrompt, routinePhases.renderRoutineExecutionPrompt);
});

test('assignment waitBounded 与 runAssignment 重放：按 checkpoint.startedAt 与 runtime.now() 计算剩余墙钟', async () => {
  const timeoutMs = 15 * 60_000;
  const timers: number[] = [];
  const fakeSubmission = {
    wait: async () => ({ status: 'done' as const }),
    abort: async () => 'aborted' as const,
  };

  // 直接验证 waitBounded：已过 12 分钟，只剩 3 分钟；若已超窗，下限钳到 1ms。
  await waitBounded(
    fakeSubmission,
    {
      now: () => T0 + 12 * 60_000,
      setTimer: (_fn, ms) => {
        timers.push(ms);
        return () => undefined;
      },
    },
    ctx,
    timeoutMs,
    T0,
  );
  await waitBounded(
    fakeSubmission,
    {
      now: () => T0 + 20 * 60_000,
      setTimer: (_fn, ms) => {
        timers.push(ms);
        return () => undefined;
      },
    },
    ctx,
    timeoutMs,
    T0,
  );
  assert.deepEqual(timers, [3 * 60_000, 1]);

  // 通过 app.work 的 run 相位重放验证：15 分钟窗口，startedAt 在 11 分钟前 → 定时器只等 4 分钟。
  const runTimers: number[] = [];
  const commits: unknown[] = [];
  const workTask = defineWorkTask({
    now: () => T0 + 11 * 60_000,
    apply: () => ({ applied: true }),
    stampOpenColumns: () => undefined,
    createWorker: async () => ({ conversationId: 'tc-replay' }),
    abortWorker: async () => undefined,
    transcript: async () => [],
    session: {
      conversationBusy: async () => false,
      conversationById: async () => ({
        entries: async () => ({ items: [{ id: 1, model: [{ role: 'assistant', content: 'done' }] }] }),
        abort: async () => undefined,
      }) as never,
    },
    delivery: {
      routine: async () => undefined,
      terminal: async () => undefined,
      cancel: async () => undefined,
    },
  });

  await workTask.definition.phases.run(
    {
      input: {
        workId: 't-replay',
        kind: 'assignment',
        title: '重放超时测试',
        timeoutMin: 15,
        executorBotId: 'dev',
        fromBotId: 'pm',
        originConversationId: 'dm-pm',
        spec: '跑完它',
      },
      state: {
        phase: 'run',
        checkpoint: {
          phase: 'run',
          sessionConversationId: 'tc-replay',
          dmConversationId: 'dm-dev',
          startedAt: T0,
          failureReason: '',
        },
      },
    } as never,
    {
      taskId: 101 as never,
      now: () => T0 + 11 * 60_000,
      signal: new AbortController().signal,
      commit: async (fn: (tx: unknown) => unknown) => {
        const res = await fn({ submissionByRequest: async () => undefined });
        if (res !== undefined) commits.push(res);
        return undefined as never;
      },
      sleepUntil: async () => undefined,
      setTimer: (_fn: () => void, ms: number) => {
        runTimers.push(ms);
        return () => undefined;
      },
      conversation: async () =>
        ({
          submit: async () => fakeSubmission,
          abort: async () => 'aborted',
        }) as never,
    } as never,
    ctx,
  );

  assert.deepEqual(runTimers, [4 * 60_000]);
  assert.equal(commits.length, 1);
});

test('app.work 的 run：剩余墙钟只按注入的 deps.now 算（与写 startedAt 的同一个时钟），不看 runtime.now()', async () => {
  const fakeSubmission = {
    wait: async () => ({ status: 'done' as const }),
    abort: async () => 'aborted' as const,
  };
  const workTask = defineWorkTask({
    now: () => T0 + 11 * 60_000,
    apply: () => ({ applied: true }),
    stampOpenColumns: () => undefined,
    createWorker: async () => ({ conversationId: 'tc-clock' }),
    abortWorker: async () => undefined,
    transcript: async () => [],
    session: {
      conversationBusy: async () => false,
      conversationById: async () =>
        ({
          entries: async () => ({ items: [{ id: 1, model: [{ role: 'assistant', content: 'done' }] }] }),
          abort: async () => undefined,
        }) as never,
    },
    delivery: {
      routine: async () => undefined,
      terminal: async () => undefined,
      cancel: async () => undefined,
    },
  });
  const runOnce = async (input: Record<string, unknown>): Promise<number[]> => {
    const timers: number[] = [];
    await workTask.definition.phases.run(
      {
        input,
        state: {
          phase: 'run',
          checkpoint: { phase: 'run', sessionConversationId: 'tc-clock', startedAt: T0, failureReason: '' },
        },
      } as never,
      {
        taskId: 102 as never,
        // 与 deps.now 故意不一致：若剩余时间读的是 runtime.now()，就会等满 13 分钟而不是 4 分钟。
        now: () => T0 + 2 * 60_000,
        signal: new AbortController().signal,
        commit: async (fn: (tx: unknown) => unknown) => {
          await fn({ submissionByRequest: async () => undefined });
          return undefined as never;
        },
        sleepUntil: async () => undefined,
        setTimer: (_fn: () => void, ms: number) => {
          timers.push(ms);
          return () => undefined;
        },
        conversation: async () =>
          ({
            submit: async () => fakeSubmission,
            abort: async () => 'aborted',
          }) as never,
      } as never,
      ctx,
    );
    return timers;
  };

  const assignment = await runOnce({
    workId: 't-clock',
    kind: 'assignment',
    title: '时钟一致',
    timeoutMin: 15,
    executorBotId: 'dev',
    fromBotId: 'pm',
    originConversationId: 'dm-pm',
    spec: '跑完它',
  });
  assert.deepEqual(assignment, [4 * 60_000], '任务：15 分钟窗口按 deps.now 已过 11 分钟');

  const subagent = await runOnce({
    workId: 'sa-clock',
    kind: 'subagent',
    title: '时钟一致',
    timeoutMin: 15,
    botId: 'dev',
    parentConversationId: 'dm-dev',
    spec: '跑完它',
  });
  assert.deepEqual(subagent, [4 * 60_000], '分身：同一个时钟');
});

test('WorkService.continueTask：并发达上限时拒绝（不抢占、不提交）；running 幂等优先；createTask 抛错时 best-effort abort 并回滚', async () => {
  const db = new BotDb(path.join(data, 'work-continue.db'));
  createEmptyLedger(db.db);
  try {
    const events: unknown[] = [];
    let submitCalls = 0;
    let abortCalls = 0;
    let createShouldThrow = false;

    const work = new WorkService({
      db,
      store: {} as never,
      events: { publish: (ev: unknown) => events.push(ev) } as never,
      threads: {} as never,
      harness: () =>
        ({
          conversation: async () => ({
            submit: async () => {
              submitCalls += 1;
              return { id: 'sub-cont' };
            },
            abort: async () => {
              abortCalls += 1;
              return 'aborted';
            },
          }),
          commit: async (fn: (tx: unknown) => Promise<unknown>) =>
            fn({
              submissionByRequest: async () => undefined,
              createTask: async () => {
                if (createShouldThrow) throw new Error('boom createTask');
                return 888;
              },
            }),
        }) as never,
      assignmentTask: () => ({}) as never,
      assignmentResumeTask: () => ({}) as never,
      subagentTask: () => ({}) as never,
      workTask: () => ({}) as never,
      whoIs: async () => ({}) as never,
      ensureDmThread: async () => ({}) as never,
      refreshBeforeDispatch: async () => undefined,
      noteActivity: () => undefined,
    });

    // 默认 runtime.concurrency = 2；先放两张 dev 的 running 任务占满槽位。
    for (const id of ['t-run-1', 't-run-2']) {
      db.upsertTask({
        id,
        title: id,
        spec: 'busy',
        priority: 'normal',
        status: 'running',
        fromBotId: 'pm',
        fromConversationId: 'dm-pm',
        toBotId: 'dev',
        conversationId: 'dm-dev',
        taskConversationId: `tc-${id}`,
        runtimeTaskId: `rt-${id}`,
        depth: 1,
        progress: '执行中',
        result: '',
        error: '',
        createdAt: T0,
        updatedAt: T0,
        completedAt: null,
      });
    }

    db.upsertTask({
      id: 't-capped',
      title: '撞上限的工单',
      spec: 'do work',
      priority: 'normal',
      status: 'failed',
      fromBotId: 'pm',
      fromConversationId: 'dm-pm',
      toBotId: 'dev',
      conversationId: 'dm-dev',
      taskConversationId: 'tc-capped',
      runtimeTaskId: 'rt-old',
      depth: 1,
      progress: '已达最大轮次',
      result: '',
      error: 'reached turn limit',
      failureReason: 'turn_limit',
      resumeRound: 0,
      createdAt: T0,
      updatedAt: T0,
      completedAt: T0 + 1_000,
    });

    // 1) 并发满时拒绝，且不改行状态 / 不提交 continue。
    const blocked = await work.continueTask({ taskId: 't-capped' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /并发上限 2/);
    assert.equal(db.getTask('t-capped')?.status, 'failed');
    assert.equal(db.getTask('t-capped')?.resumeRound, 0);
    assert.equal(submitCalls, 0);

    // 2) 已经是 running 时，即使并发满也先幂等返回 already: true。
    db.upsertTask({
      id: 't-already',
      title: '已经在跑',
      spec: 'do work',
      priority: 'normal',
      status: 'running',
      fromBotId: 'pm',
      fromConversationId: 'dm-pm',
      toBotId: 'dev',
      conversationId: 'dm-dev',
      taskConversationId: 'tc-already',
      runtimeTaskId: 'rt-already',
      depth: 1,
      progress: '继续中（第 1 轮）',
      result: '',
      error: '',
      failureReason: 'turn_limit',
      resumeRound: 1,
      createdAt: T0,
      updatedAt: T0,
      completedAt: null,
    });
    const already = await work.continueTask({ taskId: 't-already' });
    assert.deepEqual(already, {
      ok: true,
      already: true,
      round: 1,
      message: '已经在继续这一轮。',
    });

    // 3) 释放并发槽位，模拟 createTask 抛错 → best-effort abort 会话并把行回滚到 failed(turn_limit)。
    applyWorkStatus(db.db, { workId: 't-run-1', from: 'running', to: 'completed', now: T0 + 2_000, result: 'ok' });
    applyWorkStatus(db.db, { workId: 't-run-2', from: 'running', to: 'completed', now: T0 + 2_000, result: 'ok' });
    applyWorkStatus(db.db, { workId: 't-already', from: 'running', to: 'completed', now: T0 + 2_000, result: 'ok' });

    createShouldThrow = true;
    const failedCreate = await work.continueTask({ taskId: 't-capped' });
    assert.equal(failedCreate.ok, false);
    assert.match(failedCreate.message, /继续没建起来：boom createTask/);
    assert.equal(submitCalls, 1);
    assert.equal(abortCalls, 1, 'createTask 失败后必须 best-effort abort 已提交的会话');
    const reverted = db.getTask('t-capped')!;
    assert.equal(reverted.status, 'failed');
    assert.equal(reverted.failureReason, 'turn_limit');
    assert.equal(reverted.resumeRound, 1);
    assert.ok(events.length >= 2);
  } finally {
    db.close();
  }
});
