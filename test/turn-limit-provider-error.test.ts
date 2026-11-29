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

/**
 * When set, the work-order session's requests fail at the provider instead of answering.
 *
 * The body carries Zhipu/Z.ai's code `1308` (usage limit reached), which pi-ai treats as **non-retryable**
 * (`pi-ai/dist/utils/retry.js`: `"code"\s*:\s*"?1308`), so the run fails at once instead of burning 3 retries.
 */
let providerError: string | null = null;

/**
 * 每个用例自己的剧本：给「这个键的第几次请求」挑一种回法。默认剧本就是用例 1 依赖的那个——工单会话的第一轮
 * 先跑一次工具（`maxTurns=1`，于是那一次就撞上限）。
 */
let replyFor: (key: string, n: number) => 'tool' | 'answer' = (key, n) => (key === 'work-order' && n === 1 ? 'tool' : 'answer');

/**
 * 把工单会话的请求挂住不答（P0-2 用例需要「这一轮还在 `running`」的那个窗口），
 * {@link releaseHeldWorkOrders} 一次性收尾。
 */
let holdWorkOrder = false;

const {
  platform,
  provider,
  pm,
  dev,
  pmDm,
  ctx,
  fakeModel,
  boardRow,
  waitFor,
  waitForEntries,
  delegatorInputs,
  liveOwner,
  releaseHeldWorkOrders,
} = await startTurnLimitHarness({
  home,
  data,
  flags: {
    getProviderError: () => providerError,
    getReplyFor: () => replyFor,
    getHoldWorkOrder: () => holdWorkOrder,
    setHoldWorkOrder: (value) => {
      holdWorkOrder = value;
    },
  },
});

after(() => cleanupTurnLimitHarness({ platform, provider, home, data }));

const { conversationIdOf } = await import('../src/runtime/ids.js');
const { taskContinueRequestId, reportRequestId } = await import('../src/runtime/work-ids.js');
const { enqueueReceipt, getReceipt, markReceiptDelivered } = await import('../src/runtime/receipt-outbox-store.js');
const { isMergeable } = await import('../src/runtime/receipt-merge-policy.js');

// ------------------------------------------------------- 7（D263：同一句兜底还抹平了供应商错误）

/**
 * `provider_error`：供应商把原因写在 `errorMessage` 里（限流 / 配额 / 配置错），底座的 `model_error` 还把它
 * 放进了 `settled.detail`（`generation.js:334`）。
 *
 * D146 把这类失败归成「可读但不可续跑」；D263 把可续跑集合放宽成 `['turn_limit','provider_error']`：
 * 配额 / 鉴权恢复后在**原任务会话**里重试（同一路由、同一张卡），不是重派。本用例是该行为的端到端证据：
 *   1. 失败：`failure_reason=provider_error`、原文进 `error` 与回执；
 *   2. `message_task` 仍然拒（工具边界有意不放宽，§1.4），正文一个字都不进会话；
 *   3. 假供应商恢复 → `continueTask` 不再 400，`round:1`，同一个 `taskConversationId`，最终 `completed`；
 *   4. `task-continue:<id>:1` / `report:<id>:1` 都在账本里；第一轮的「未完成」回执不被撤回。
 */
test('供应商配额/限流：原文进 error，归类 provider_error；恢复后同一会话重试到完成', async () => {
  providerError = JSON.stringify({
    error: { code: '1308', message: '已达到 5 小时的使用上限，请稍后再试' },
  });
  try {
    const dispatched = await platform.assignTask({
      fromConversationId: pmDm,
      toBotId: dev.id,
      title: '撞供应商配额',
      spec: '这一轮会被供应商拒绝',
    });
    assert.equal(dispatched.ok, true, dispatched.message);
    const taskId = dispatched.task!.id;

    await waitFor(
      () => platform.db.getTask(taskId)?.status === 'failed',
      'the provider error to settle the task',
      60_000,
    );
    const row = platform.db.getTask(taskId)!;
    assert.equal(row.failureReason, 'provider_error', 'the second named reason is stored');
    assert.equal(row.progress, '模型服务出错');
    assert.match(row.error, /^模型服务出错：/, 'the copy says who failed');
    assert.match(row.error, /1308/, 'the provider code survives into tasks.error');
    assert.match(row.error, /已达到 5 小时的使用上限/, 'the original words are shown, not swallowed');
    assert.notEqual(row.error, '运行未产出结果', 'the fallback sentence must not cover a named provider error');
    assert.equal(row.resumeRound, 0, 'nothing was resumed yet');
    assert.ok(row.taskConversationId, 'the work-order session is recorded, which is what a retry reuses');

    // D249：终态回执完成即直投，不再等待合批窗口。
    const receipts = await waitForEntries(
      pmDm,
      (entries) =>
        entries.some(
          (entry) => entry.text.includes(`[任务 #${taskId} 未完成]`) && entry.text.includes('模型服务出错：'),
        ),
      'the provider-error receipt',
    );
    const receiptText = receipts.map((entry) => entry.text).join('\n');
    assert.match(receiptText, /模型服务出错：/);
    assert.match(receiptText, /1308/);

    // ---- 2 (spec §6.1 case 5): `message_task` 有意不放宽。它没有「一句话」可递——续跑不提交 user 消息——
    // 所以它对 provider_error 仍然拒，但文案要指到卡片上的「重试」，不能让人回去重派；那句正文一个字都不许进会话。
    const steered = await platform.messageTask({
      taskId,
      text: '这段追加要求不应该进会话',
      mode: 'steer',
      fromBotId: pm.id,
    });
    assert.equal(steered.ok, false, 'the tool boundary is not widened (spec §1.4)');
    assert.match(steered.message, /卡片上点「重试」/);
    assert.equal(
      steered.message,
      `任务 #${taskId} 是供应商报错停住的，请在卡片上点「重试」（这条工具不递正文）。`,
    );
    const failedSession = await platform.harnessInstance.conversation(
      conversationIdOf(row.taskConversationId!),
      ctx,
    );
    const afterSteer = await failedSession!.entries({ order: 'ascending' }, 100, undefined, ctx);
    assert.equal(
      afterSteer.items.some((record) => JSON.stringify(record.data ?? '').includes('这段追加要求不应该进会话')),
      false,
      'a refused message_task submits nothing: the body must not appear in the work-order session',
    );
    assert.equal(platform.db.getTask(taskId)!.resumeRound, 0, 'the refused message_task opened no round either');

    // ---- 3 (spec §6.1 case 4): 供应商恢复 → 同一个会话重试。
    providerError = null;
    const retried = await platform.continueTask({ taskId });
    assert.equal(retried.ok, true, retried.message);
    assert.equal(retried.round, 1, 'the claim hands back the round that keys the request ids');
    assert.equal(retried.message, `任务 #${taskId} 重试中（第 1 轮）：从原任务会话接着跑，不是重派。`);
    assert.equal(platform.db.getTask(taskId)!.resumeRound, 1);
    assert.equal(
      platform.db.getTask(taskId)!.progress,
      '重试中（第 1 轮）',
      'the row says retry, not continue (the turn_limit copy would be a lie here)',
    );
    assert.equal(platform.db.getTask(taskId)!.taskConversationId, row.taskConversationId, 'same session');

    // ---- 3b (D263): 连点两次只开一轮。第二次由 `continueTask` 顶上那条「已经在跑」的早返拦住；
    // 它没拦住时还有 `failed→running` 的 CAS（`test/work-status.test.ts` 已经钉了「第二次 0 行」）。
    // 这里量的是路由层：同一行不会因为多一次点击多开一轮，也不会多出一条 `<id>:2` 的请求。
    const secondClick = await platform.continueTask({ taskId });
    assert.equal(secondClick.ok, true, 'a second click is not an error');
    assert.equal(secondClick.already, true, 'the second click opens no round');
    assert.equal(secondClick.round, 1);
    assert.equal(platform.db.getTask(taskId)!.resumeRound, 1, 'the round did not advance twice');
    const secondContinue = await platform.harnessInstance.commit(
      async (tx) =>
        tx.submissionByRequest(conversationIdOf(row.taskConversationId!), taskContinueRequestId(taskId, 2)),
      ctx,
    );
    assert.equal(secondContinue, undefined, 'no task-continue:<id>:2 was ever admitted');

    await waitFor(() => platform.db.getTask(taskId)?.status === 'completed', 'the retried round to finish', 60_000);
    const done = platform.db.getTask(taskId)!;
    assert.equal(done.taskConversationId, row.taskConversationId, 'the retry reused the original session');
    assert.equal(done.resumeRound, 1);
    assert.equal(done.failureReason, '', 'a finished round clears the reason');

    // 账本：继续占了它那一轮的 request id，报告也有自己的 round 键。
    const ledger = await platform.harnessInstance.commit(async (tx) => ({
      cont: await tx.submissionByRequest(conversationIdOf(row.taskConversationId!), taskContinueRequestId(taskId, 1)),
      receipt: await tx.submissionByRequest(conversationIdOf(pmDm), `report:${taskId}:1`),
    }), ctx);
    assert.ok(ledger.cont, 'the continue is admitted under task-continue:<id>:1');
    assert.ok(ledger.receipt, 'the retry round has its own receipt');

    // ---- 第一轮的「未完成」回执仍在（不撤回），第二轮是单独一条「完成」。
    const finalReceipts = await waitForEntries(
      pmDm,
      (entries) => entries.some((entry) => entry.text.includes(`[任务 #${taskId} 完成]`)),
      'the retry receipt',
    );
    assert.ok(
      finalReceipts.some(
        (entry) => entry.text.includes(`[任务 #${taskId} 未完成]`) && entry.text.includes('1308'),
      ),
      'the first round\'s 未完成 receipt is the ledger: it is never withdrawn',
    );
    assert.ok(
      finalReceipts.some((entry) => entry.text.includes(`[任务 #${taskId} 完成]`)),
      'the retry reports its own completion',
    );
  } finally {
    providerError = null;
  }
});

// -------------------------------------------------------------- 8（D263：无任务会话的 provider_error）

/**
 * 无任务会话的 `provider_error`（规格 §6.1 用例 6）：按钮仍然在（UI 不做预判），点下去先 claim，发现没有
 * 会话就回滚。回滚必须**保留原因**，否则卡片会从一个「重试」变成「继续交代」，文案就错了。
 *
 * 用一个自己的执行方 Bot：这篇文件其他用例会在 `dev` 上留下 running 行，撞 `runtime.concurrency` 的话
 * 这里断的就不是回滚了。
 */
test('无任务会话的 provider_error：claim 后回滚，原因仍是 provider_error、round 仍是 1', async () => {
  const lonely = platform.store.createBot({ name: 'TL-NOSESSION', model: fakeModel });
  const dm = String((await platform.ensureDmThread(lonely.id)).id);
  const row = boardRow({
    id: 'tturn-provider-nosession',
    toBotId: lonely.id,
    status: 'failed',
    failureReason: 'provider_error',
    error: '模型服务出错：quota exceeded',
    progress: '模型服务出错',
    completedAt: Date.now(),
    conversationId: dm,
    // 没有工单会话：真实形状是「会话还没建起来就失败了」。
    taskConversationId: undefined,
    resumeRound: 0,
  });
  platform.db.upsertTask(row);

  const refused = await platform.continueTask({ taskId: row.id });
  assert.equal(refused.ok, false);
  assert.equal(refused.message, `任务 #${row.id} 没有任务会话，无法继续。`);

  const after = platform.db.getTask(row.id)!;
  assert.equal(after.status, 'failed');
  assert.equal(after.failureReason, 'provider_error', '回滚保原因：卡片还能给「重试」');
  assert.equal(after.progress, '这次没开起来（任务会话不可用），可以再点一次');
  assert.equal(after.resumeRound, 1, 'round 不减：下一次点击用第 2 轮、新的 requestId');
  assert.equal(after.error, '模型服务出错：quota exceeded', '供应商原文不被回滚洗掉');
});

// ------------------------------------------------- P0-1（PR #543 评审：回执要按本轮取，不能泛查历史轮次）

/**
 * P0-1：`provider_error` → 重试 → 第 1 轮撞 `turn_limit`，**第 1 轮的回执必须真的送达**。
 *
 * 故障链路（不修就必现）：
 * 1. 第 0 轮 `provider_error` 在 `receipts` 里留下一条 `report:<id>`（本用例显式种下这条行：D263 之前
 *    `provider_error` 是可合并的，升级上来的库正是这个形状；P0-2 之后新数据不会再产生它）；
 * 2. 用户点「重试」，第 1 轮撞 `turn_limit` —— 这种原因**不入队**，所以第 1 轮的回执在 Outbox 里根本没有行；
 * 3. `deliverTerminalWork` 若泛查「这个工作项任意一条回执」，摸到的是第 0 轮那条（已 `delivered`），
 *    交给 `reconcile` 只会拿到 `noop` —— 第 1 轮的回执被静默吞掉，派单方永远收不到。
 *
 * 断言落在两处：Outbox/账本（`report:<id>:1` 真的进了转录、且它**不**在 `receipts` 表里），以及派单方会话里
 * 那条按**第 1 轮**原因写的「未完成：已达轮次上限」。
 */
test('P0-1：provider_error → 重试 → 第 1 轮撞 turn_limit，report:<id>:1 真的送达', async () => {
  providerError = JSON.stringify({ error: { code: '1308', message: '已达到 5 小时的使用上限，请稍后再试' } });
  try {
    const dispatched = await platform.assignTask({
      fromConversationId: pmDm,
      toBotId: dev.id,
      title: 'P0-1 丢回执回归',
      spec: '第 0 轮会被供应商拒绝，第 1 轮会撞轮次上限',
    });
    assert.equal(dispatched.ok, true, dispatched.message);
    const taskId = dispatched.task!.id;

    await waitFor(() => platform.db.getTask(taskId)?.status === 'failed', '第 0 轮 provider_error 落库', 60_000);
    const round0 = platform.db.getTask(taskId)!;
    assert.equal(round0.failureReason, 'provider_error');
    assert.ok(round0.taskConversationId, '第 1 轮要用这个会话接着跑');

    // 升级前的库形状：第 0 轮的回执行还在 `receipts` 里（那条回执其实已经投过了）。
    const staleId = reportRequestId(taskId);
    enqueueReceipt(platform.db.db, {
      id: staleId,
      kind: 'assignment',
      conversationId: pmDm,
      workIds: [taskId],
      createdAt: Date.now(),
      now: Date.now(),
    });
    assert.equal(markReceiptDelivered(platform.db.db, staleId, Date.now()), true, '夹具：第 0 轮那条已 delivered');

    // 第 1 轮：供应商"恢复了"（不再 429），但这一轮只烧一个工具轮就撞上 `maxTurns=1`。
    providerError = null;
    replyFor = (key) => (key === 'work-order' ? 'tool' : 'answer');
    const retried = await platform.continueTask({ taskId });
    assert.equal(retried.ok, true, retried.message);
    assert.equal(retried.round, 1);

    await waitFor(
      () => platform.db.getTask(taskId)?.status === 'failed' && platform.db.getTask(taskId)?.resumeRound === 1,
      '第 1 轮撞上轮次上限',
      60_000,
    );
    const round1 = platform.db.getTask(taskId)!;
    assert.equal(round1.failureReason, 'turn_limit', '第 1 轮的原因是 turn_limit（不入队的那种）');

    // ---- 证据 1：派单方会话收到的是**第 1 轮**的回执（标题按第 1 轮的原因）。
    const header1 = `[任务 #${taskId} 未完成：已达轮次上限]`;
    const receipts = await waitForEntries(
      pmDm,
      (entries) => entries.some((entry) => entry.text.includes(header1)),
      '第 1 轮的 turn_limit 回执',
    );
    assert.ok(receipts.some((entry) => entry.text.includes(header1)), '第 1 轮的回执不能被第 0 轮那条吞掉');
    assert.ok(
      receipts.some((entry) => entry.text.includes(`[任务 #${taskId} 未完成]`) && entry.text.includes('模型服务出错')),
      '第 0 轮那条仍然是它自己的「模型服务出错」',
    );

    // ---- 证据 2：账本按轮次分开。
    const ledger = await platform.harnessInstance.commit(
      async (tx) => ({
        round0: await tx.submissionByRequest(conversationIdOf(pmDm), reportRequestId(taskId)),
        round1: await tx.submissionByRequest(conversationIdOf(pmDm), reportRequestId(taskId, 1)),
      }),
      ctx,
    );
    assert.ok(ledger.round0, '第 0 轮的回执键不带轮次');
    assert.ok(ledger.round1, '第 1 轮用 report:<id>:1 交回执');
    assert.equal(
      getReceipt(platform.db.db, reportRequestId(taskId, 1)),
      undefined,
      'turn_limit 不入队：它是直投的，Outbox 里不该有这一轮的行',
    );
    assert.equal(getReceipt(platform.db.db, staleId)?.status, 'delivered', '第 0 轮那条没被改写');
  } finally {
    providerError = null;
    replyFor = (key, n) => (key === 'work-order' && n === 1 ? 'tool' : 'answer');
  }
});

// ------------------------------- P0-2（PR #543 评审：pending 回执不能按 running 行拼成假的「完成」）

/**
 * P0-2：第 0 轮的回执还 `pending` 时点重试，**不许**发出假的 `[任务 #<id> 完成]`。
 *
 * `WorkReceipts.submit` 是按**当前**行拼正文的（`receiptCopyOfRow`：`running` → `completed`）。所以只要「上一轮的
 * 回执还 `pending`」与「用户已经点了重试」同时成立，Outbox 巡检 / `stop_recovery` 重投就会往派单方会话里塞一条
 * 假完成回执。本用例把行固定在 `running`（把工单会话的模型请求挂住），然后手动巡检一次。
 *
 * 两层都要在：
 * 1. `provider_error` 不再进 `MERGEABLE_FAILURE_REASONS`（新数据根本不会有这种 pending 行）；
 * 2. 重投时看到行已经不是终态就**作废这一轮**（升级前留下的 pending 行，`test/receipt-merge-policy.test.ts`
 *    钉的是第 1 层，这里钉第 2 层）。
 */
test('P0-2：report:<id> 还是 pending 时点重试，不许发出假的「[任务 #<id> 完成]」', async () => {
  // 第一层：可续跑的失败一律不进可合并集合（`receipt-merge-policy.ts`）。把 `provider_error` 放回那张表 → 这一条先红。
  assert.equal(
    isMergeable({ kind: 'assignment', status: 'failed', failureReason: 'provider_error' }),
    false,
    'provider_error 可续跑，就不能与下一轮抢同一条回执',
  );
  const retryBot = platform.store.createBot({ name: 'TL-PENDING', model: fakeModel });
  const retryDm = String((await platform.ensureDmThread(retryBot.id)).id);
  const row = boardRow({
    id: 'tturn-pending-retry',
    toBotId: retryBot.id,
    status: 'failed',
    failureReason: 'provider_error',
    progress: '模型服务出错',
    error: '模型服务出错：quota exceeded',
    completedAt: Date.now(),
    conversationId: retryDm,
    resumeRound: 0,
  });
  platform.db.upsertTask(row);
  const ownerRuntimeId = await liveOwner(`pending-${row.id}`);
  const session = await platform.createTaskWorkerConversation({
    botId: retryBot.id,
    boardTaskId: row.id,
    title: row.title,
    depth: 1,
    runtimeTaskId: ownerRuntimeId as never,
    fresh: true,
  });
  platform.db.upsertTask({ ...row, taskConversationId: session.conversationId });

  // 升级前留下的那条回执：第 0 轮 `provider_error` 入过 Outbox，但还没投出去。
  const staleId = reportRequestId(row.id);
  enqueueReceipt(platform.db.db, {
    id: staleId,
    kind: 'assignment',
    conversationId: pmDm,
    workIds: [row.id],
    createdAt: Date.now(),
    now: Date.now(),
  });
  // 周期巡检（默认 30s 首扫 / 60s 一次）不许抢跑：这个窗口由本用例自己开、自己扫。
  platform.db.db
    .prepare('UPDATE receipts SET next_check_at = ? WHERE id = ?')
    .run(Date.now() + 3_600_000, staleId);

  holdWorkOrder = true;
  try {
    const retried = await platform.continueTask({ taskId: row.id });
    assert.equal(retried.ok, true, retried.message);
    assert.equal(retried.round, 1);
    const running = platform.db.getTask(row.id)!;
    assert.equal(running.status, 'running', '这一轮是 running —— 正是会被拼成 completed 的那种行');

    // 到期 + 手动巡检一次（模拟 Outbox 巡检 / `stop_recovery` 的重投）。
    platform.db.db.prepare('UPDATE receipts SET next_check_at = ? WHERE id = ?').run(Date.now() - 1, staleId);
    await platform.sweepReceiptsOnce();

    assert.equal(
      getReceipt(platform.db.db, staleId)?.status,
      'waived',
      '行已经不是终态：这一轮的回执作废（不能重投，更不能拼成「完成」）',
    );
    const seen = await delegatorInputs(pmDm);
    assert.equal(
      seen.some((entry) => entry.text.includes(`[任务 #${row.id} 完成]`)),
      false,
      '假的「[任务 #<id> 完成]」一条都不许出现',
    );
    assert.equal(
      seen.some((entry) => entry.text.includes(`[任务 #${row.id}`)),
      false,
      '那条 pending 回执一个字都没被送出去（第 1 轮会自己交一条）',
    );
  } finally {
    releaseHeldWorkOrders();
    await waitFor(() => platform.db.getTask(row.id)?.status !== 'running', '收尾：这一轮离 running', 60_000).catch(
      () => undefined,
    );
    if (platform.db.getTask(row.id)?.status === 'running') {
      await platform.cancelTask({ taskId: row.id, reason: '测试收尾', fromBotId: pm.id });
    }
  }
});
