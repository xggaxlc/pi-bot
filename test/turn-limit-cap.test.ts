/**
 * 撞工具轮次上限：可见、可继续（Phase 1 turn-limit / D146）。
 *
 * 事故背景：`pi-bot-2` 做 W-b 时撞上 `runtime.maxTurns`（默认 200），界面只写「运行未产出结果」。
 * 底座其实把那次 spec 提交结算成 `unanswered` + `reason: 'turn_limit'` + `detail: "N turns"`
 * （pi-durable 1.5.0 `dist/harness/live.d.ts:93/104`），工单 `run` 读到了 `settled.reason` 又丢掉了。
 *
 * 这份测试用**真 harness**（脚本化的假 provider，同 `test/scheduler.test.ts` / `test/dialog-batch3-cron.test.ts`
 * 的做法）+ 小 `maxTurns`，所以判定走的是生产那条路，不是对 `markSettled` 的桩调用：
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 工单跑到上限 | `failed`、`failure_reason=turn_limit`、两句文案逐字、回执标题带「已达轮次上限」 |
 * | 2 | 继续一次 + 再点一次 | 只有一次 `type:'continue'`、`resume_round=1`、第二次 `already:true`、最终 `completed` |
 * | 3 | 无 reason 的失败 | `error` 仍是「运行未产出结果」、`failure_reason` 空 |
 * | 4 | 墙钟超时 | `error`=`任务执行超时`、`progress`=`执行超时`、标题仍是 `[任务 #<id> 超时]`（D136 回归） |
 * | 5 | drain 时已有半句助手文本 | 结算仍是 `turn_limit`，不被洗成 `completed` |
 * | 6 | turn_limit 终态上 `message_task`；普通 failed 上再调 | 前者 `ok:true` 且正文不进会话；后者仍是「如需继续请新建任务」 |
 * | 7 | 供应商限流 / 配额（`model_error`） | `failure_reason=provider_error`、`error` 带原文；`message_task` 仍拒；恢复后点「重试」→ 同一个任务会话里跑完 |
 * | 8 | 无任务会话的 `provider_error` | claim 后回滚：`failed`、原因仍 `provider_error`、`resume_round=1`、进度「这次没开起来…」 |
 *
 * 表里第 3 行那个「无 reason 的失败」现在入库为 `failure_reason='unknown'`：三个取值就位后，「失败但说不出
 * 原因」也得有个名字，否则前端分不清「不能继续的普通失败」和「没结算的旧行」。
 *
 * 真实数据的形状（脱敏）：生产库里那条是 `status='failed'`、`error` 旧值「运行未产出结果」、会话里
 * `pi.generation` 恰好等于 `maxTurns` 的条数。这里不贴任何真实文本，只对齐形状（`failed` + 一个会话 + 一条回执）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { cleanupTurnLimitHarness, startTurnLimitHarness } from './helpers/turn-limit-harness.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-turn-limit-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-turn-limit-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const {
  platform,
  provider,
  pm,
  dev,
  pmDm,
  ctx,
  phases,
  boardRow,
  waitFor,
  phaseRuntime,
  assignmentInput,
  liveOwner,
  waitForEntries,
} = await startTurnLimitHarness({ home, data });

after(() => cleanupTurnLimitHarness({ platform, provider, home, data }));

const { turnLimitCopy } = await import('../src/runtime/turn-limit.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { taskContinueRequestId } = await import('../src/runtime/work-ids.js');

// ------------------------------------------------------------------------- 1 + 2

/**
 * The one real end-to-end task of this file: dispatch → hit the cap → read the copy → continue → finish.
 *
 * It is one `test()` because the second half reads the state the first half produced; every assertion is numbered so
 * a failure names the spec row it belongs to.
 */
test('撞上限 → 可见 → 一键继续（真 harness，maxTurns=1）', async () => {
  const dispatched = await platform.assignTask({
    fromConversationId: pmDm,
    toBotId: dev.id,
    title: '把 W-b 的收尾做完',
    spec: '做两轮工具调用就够',
  });
  assert.equal(dispatched.ok, true, dispatched.message);
  const taskId = dispatched.task!.id;

  // ---- 1: the cap is reported as a named failure, not as an unknown one.
  await waitFor(() => platform.db.getTask(taskId)?.status === 'failed', 'the task to stop at its cap');
  const capped = platform.db.getTask(taskId)!;
  const copy = turnLimitCopy(1, 1);
  assert.equal(capped.failureReason, 'turn_limit', 'failure_reason carries the base reason');
  assert.equal(capped.error, copy.error);
  assert.equal(capped.error, '已达工具轮次上限（1/1）。上下文还在，可以继续，不要重派。');
  assert.equal(capped.progress, copy.progress);
  assert.equal(capped.progress, '已达轮次上限（1/1）');
  assert.notEqual(capped.error, '运行未产出结果', 'the accident string must be gone for this branch');
  assert.equal(capped.resumeRound, 0, 'nothing was resumed yet');
  assert.ok(capped.taskConversationId, 'the work-order session is recorded, which is what a continue reuses');

  const receipts = await waitForEntries(
    pmDm,
    (entries) => entries.some((entry) => entry.text.includes(`[任务 #${taskId} 未完成：已达轮次上限]`)),
    'the round-cap receipt',
  );
  const cappedReceipt = receipts.find((entry) => entry.text.includes(`[任务 #${taskId} 未完成：已达轮次上限]`));
  assert.ok(cappedReceipt, 'the delegator must see 已达轮次上限 in the header');
  assert.match(cappedReceipt!.text, /已达工具轮次上限（1\/1）/);

  // ---- 5 (spec §6.6): the half sentence the run managed to write must not turn the stop into a completion.
  const drain = phaseRuntime();
  await phases.drain(
    {
      input: assignmentInput(taskId),
      state: {
        phase: 'drain',
        checkpoint: {
          phase: 'drain',
          dmConversationId: platform.db.getTask(taskId)!.conversationId ?? '',
          sessionConversationId: capped.taskConversationId!,
          startedAt: Date.now(),
          failureReason: 'turn_limit',
          turns: 1,
          maxTurns: 1,
        },
      },
    } as never,
    drain.runtime as never,
    ctx,
  );
  const drained = drain.commits.find(
    (commit): commit is { checkpoint: { status: string; failureReason: string } } =>
      typeof commit === 'object' && commit !== null && 'checkpoint' in commit,
  );
  assert.ok(drained, 'drain commits a checkpoint');
  assert.equal(drained!.checkpoint.status, 'failed', 'a round-capped run stays failed even with assistant text');
  assert.equal(drained!.checkpoint.failureReason, 'turn_limit');

  // ---- 2: 连点两次「继续」只开一轮。
  const first = await platform.continueTask({ taskId });
  assert.equal(first.ok, true, first.message);
  assert.equal(first.round, 1, 'the claim hands back the round that keys the request ids');
  const second = await platform.continueTask({ taskId });
  assert.equal(second.ok, true, 'a second click is not an error — the row is already running');
  assert.equal(second.already, true);
  assert.equal(second.message, '已经在继续这一轮。');
  const continuing = platform.db.getTask(taskId)!;
  assert.equal(continuing.resumeRound, 1, 'the second click did not open a second round');
  assert.equal(continuing.status, 'running');
  assert.equal(continuing.completedAt, null);
  assert.match(continuing.progress, /继续中（第 1 轮）/);

  // Exactly one `type:'continue'` submission exists for round 1 (the same key for both clicks, D42).
  const continueId = await platform.harnessInstance.commit(
    async (tx) =>
      tx.submissionByRequest(
        conversationIdOf(capped.taskConversationId!),
        taskContinueRequestId(taskId, 1),
      ),
    ctx,
  );
  assert.ok(continueId, 'the continue is admitted under task-continue:<id>:<round>');
  const continued = await platform.harnessInstance.commit(
    async (tx) =>
      (
        await tx.scanSubmissions(
          { conversationId: conversationIdOf(capped.taskConversationId!) },
          100,
          undefined,
          ctx,
        )
      ).items,
    ctx,
  ).catch(() => undefined);
  if (continued) {
    const continues = continued.filter((record) => String(record.requestId ?? '').startsWith('task-continue:'));
    assert.equal(continues.length, 1, 'one continue for the two clicks');
  }

  // ---- 2/5: the second run starts the turn count over, so it can reach the end even with maxTurns=1.
  await waitFor(() => platform.db.getTask(taskId)?.status === 'completed', 'the continued round to finish');
  const done = platform.db.getTask(taskId)!;
  assert.equal(done.status, 'completed');
  assert.equal(done.failureReason, '', 'a finished round clears the reason');
  assert.equal(done.resumeRound, 1);
  // D249：终态回执完成即直投，不再等待合批窗口。
  const doneHeader = `[任务 #${taskId} 完成]`;
  const doneReceipts = await waitForEntries(
    pmDm,
    (entries) => entries.some((entry) => entry.text.includes(doneHeader)),
    'the second round receipt',
  );
  assert.ok(
    doneReceipts.some((entry) => entry.text.includes(doneHeader)),
    'the second round reports its own receipt',
  );

  // The second receipt keyed by its round, otherwise the first round's id would swallow it (spec §3.4).
  const roundReceipt = await platform.harnessInstance.commit(
    async (tx) => {
      const base = await tx.submissionByRequest(conversationIdOf(pmDm), `report:${taskId}`);
      const round = await tx.submissionByRequest(conversationIdOf(pmDm), `report:${taskId}:1`);
      return { base, round };
    },
    ctx,
  );
  assert.ok(roundReceipt.base, 'round 0 keeps the plain key');
  assert.ok(roundReceipt.round, 'round 1 uses report:<id>:1');

  // ---- 2: a third click on a completed row is refused, and the message says why.
  const third = await platform.continueTask({ taskId });
  assert.equal(third.ok, false);
  assert.equal(third.message, `任务 #${taskId} 不是可继续的失败（只有轮次上限和供应商报错可以接着跑）。`);

  // ---- 6 (spec §6.7): `message_task` is the tool name (D133) but the text never reaches the session.
  const resumedAgain = await platform.messageTask({
    taskId,
    text: '这是追加要求，不应该进会话',
    mode: 'steer',
    fromBotId: pm.id,
  });
  assert.equal(resumedAgain.ok, false, 'a completed row is still closed to message_task');
  assert.match(resumedAgain.message, /如需继续请新建任务/);

  // ---- 6: 这一轮继续跑出来的行要收尾，否则它会占着 dev 的并发槽位，后面的 provider_error 用例会被
  // 「已经有 N 个任务在跑」拦在闸门外（那里断的是续跑文案，不是并发文案）。
  await waitFor(
    () => platform.db.getTask(taskId)?.status !== 'running',
    'the continued turn-limit task to settle before the next case',
  );
});

// ------------------------------------------------------------------------------ 3 + 4

test('无 reason 的失败仍是「运行未产出结果」，墙钟超时文案一字不改（D136 回归）', async () => {
  const plain = boardRow({ id: 'tturn-plain-fail' });
  platform.db.upsertTask(plain);
  const plainRuntime = phaseRuntime();
  await phases.report(
    {
      input: assignmentInput(plain.id),
      state: {
        phase: 'report',
        checkpoint: {
          phase: 'report',
          dmConversationId: pmDm,
          workerConversationId: pmDm,
          result: '',
          error: '运行未产出结果',
          status: 'failed',
          failureReason: '',
        },
      },
    } as never,
    plainRuntime.runtime as never,
    ctx,
  );
  const failed = platform.db.getTask(plain.id)!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, '运行未产出结果', 'the unnamed failure keeps the old sentence');
  assert.equal(failed.progress, '运行未产出结果');
  assert.equal(failed.failureReason, 'unknown', 'a failed row without a name is classified as unknown');

  const timedOut = boardRow({ id: 'tturn-timeout' });
  platform.db.upsertTask(timedOut);
  const timeoutRuntime = phaseRuntime();
  await phases.report(
    {
      input: assignmentInput(timedOut.id),
      state: {
        phase: 'report',
        checkpoint: {
          phase: 'report',
          dmConversationId: pmDm,
          workerConversationId: pmDm,
          result: '',
          error: '任务执行超时',
          status: 'timeout',
          failureReason: '',
        },
      },
    } as never,
    timeoutRuntime.runtime as never,
    ctx,
  );
  const stopped = platform.db.getTask(timedOut.id)!;
  assert.equal(stopped.status, 'timeout');
  assert.equal(stopped.error, '任务执行超时');
  assert.equal(stopped.progress, '任务执行超时');
  assert.equal(stopped.failureReason, '');
  const timeoutHeader = `[任务 #${timedOut.id} 超时]`;
  const timeoutReceipts = await waitForEntries(
    pmDm,
    (entries) => entries.some((entry) => entry.text.includes(timeoutHeader)),
    'the timeout receipt',
  );
  assert.ok(
    timeoutReceipts.some((entry) => entry.text.includes(timeoutHeader)),
    'the timeout header is unchanged: [任务 #<id> 超时]',
  );
});

// ---------------------------------------------------------------------------------- 6

test('turn_limit 的行上 message_task 放行：开一轮，正文不进会话', async () => {
  const capped = boardRow({ id: 'tturn-message-capped', status: 'failed', failureReason: 'turn_limit' });
  platform.db.upsertTask(capped);
  // A real session, so `continueTask` has somewhere to submit the continue into.
  const ownerRuntimeId = await liveOwner(`turn-limit-${capped.id}`);
  const session = await platform.createTaskWorkerConversation({
    botId: dev.id,
    boardTaskId: capped.id,
    title: capped.title,
    depth: 1,
    runtimeTaskId: ownerRuntimeId as never,
    fresh: true,
  });
  platform.db.upsertTask({
    ...capped,
    taskConversationId: session.conversationId,
    conversationId: String((await platform.ensureDmThread(dev.id)).id),
  });

  // Seed a user turn **without starting a run**: history only, so the sessions stays idle (`type:'continue'` rejects
  // a busy conversation with `ConversationBusy`, which is the base's rule, not this feature's).
  await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(conversationIdOf(session.conversationId), {
        kind: 'app.chat',
        data: { author: 'user' },
        model: [{ role: 'user', content: '先把这一轮跑完' }],
      } as never),
    ctx,
  );
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(session.conversationId), ctx);

  const result = await platform.messageTask({
    taskId: capped.id,
    text: '不应进会话的正文',
    mode: 'steer',
    fromBotId: pm.id,
  });
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /没有把你的正文送进会话/);
  const row = platform.db.getTask(capped.id)!;
  assert.equal(row.resumeRound, 1, 'the claim opened exactly one round');
  assert.equal(row.status, 'running');

  // The text never became an input of the session: no `app.bot-message` carries it.
  const entries = await conversation!.entries({ order: 'ascending' }, 100, undefined, ctx);
  const leaked = entries.items.some((record) =>
    JSON.stringify(record.data ?? '').includes('不应进会话的正文'),
  );
  assert.equal(leaked, false, 'a continue submits no user message, so the text must not appear anywhere');

  // A row that is `failed` for another reason stays closed to `message_task`.
  const other = boardRow({ id: 'tturn-message-plain', status: 'failed', failureReason: '' });
  platform.db.upsertTask(other);
  const refused = await platform.messageTask({ taskId: other.id, text: 'x', mode: 'steer', fromBotId: pm.id });
  assert.equal(refused.ok, false);
  assert.equal(refused.message, `任务 #${other.id} 已结束（failed），如需继续请新建任务。`);

  // 这一轮 `message_task` 开出来的续跑也要收尾：它会占着 dev 的并发槽位，把后面的用例挤到闸门外。
  await waitFor(() => platform.db.getTask(capped.id)?.status !== 'running', 'the message_task continue to settle');
});
