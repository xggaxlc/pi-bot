/**
 * 对话线第 2 批：竞态与生命周期（R4 / R5 / R6 / worker 替换）。
 *
 * Every test here spawns a **real `tsx` process** (`test/fixtures/dialog-race-child.mts`) with its own data dir, its own
 * harness and its own scripted model provider. The provider holds HTTP responses open, so "the run is in flight" is a
 * real in-flight model request — no forged `LiveDoc.run`, no sleeping mock — and two rounds can be released in the same
 * tick, which is what makes these races races. The child prints one `RESULT <json>` line; the assertions below are all
 * on behaviour (DB rows, submission / idempotency keys, transcript text, quota), never on source text.
 */
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The parent never boots a platform: it only orchestrates child processes. Keep it isolated anyway (same guard as every
// other test file), so a stray import can never touch a real data dir.
const parentData = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-race-parent-'));
process.env.PI_BOT_DATA = parentData;

const repoRoot = path.resolve(import.meta.dirname, '..');
const childPath = path.join(repoRoot, 'test', 'fixtures', 'dialog-race-child.mts');

interface ChildResult {
  [key: string]: any;
}

/** Run one scenario in its own process and return the JSON it printed. */
function runScenario(scenario: string, timeoutMs = 180_000): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = child_process.spawn(process.execPath, ['--import', 'tsx', childPath, scenario], {
      cwd: repoRoot,
      env: { ...process.env, PI_BOT_TEST: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`scenario ${scenario} timed out after ${timeoutMs}ms\n--- stderr ---\n${stderr.slice(-4000)}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = stdout.split('\n').find((entry) => entry.startsWith('RESULT '));
      if (!line) {
        reject(
          new Error(
            `scenario ${scenario} exited ${code} without a RESULT line\n--- stdout ---\n${stdout.slice(-2000)}` +
              `\n--- stderr ---\n${stderr.slice(-4000)}`,
          ),
        );
        return;
      }
      try {
        resolve(JSON.parse(line.slice('RESULT '.length)) as ChildResult);
      } catch (error) {
        reject(new Error(`scenario ${scenario} printed an unparseable RESULT: ${String(error)}\n${line.slice(0, 2000)}`));
      }
    });
  });
}

const requestIds = (rows: { request_id: string }[]) => rows.map((row) => row.request_id).sort();

/** `<kind>:<worker conversation>:<submission>` — the shape the product builds and the base keys idempotency on. */
const splitReceipt = (requestId: string) => {
  const parts = requestId.split(':');
  assert.equal(parts.length, 3, `回执幂等键形状不对: ${requestId}`);
  return { kind: parts[0], worker: parts[1], submission: parts[2] };
};

test('R4 两个 worker 同拍完成：各一条回执，键各自不同且都挂在自己的轮次上', async () => {
  const r = await runScenario('two-workers-same-tick');
  const taskId = r.taskId as string;

  // The window: both rounds are genuinely in flight (their model requests are held open by the provider).
  assert.equal(r.beforeRelease.ready, true, '两个 worker 的模型请求必须同时挂在空中');
  const beforeRounds = r.beforeRelease.workerRounds as { id: number; conversation_id: number; request_id: string; status: string }[];
  assert.deepEqual(requestIds(beforeRounds), [`worker:${taskId}:1`, `worker:${taskId}:2`]);
  assert.notEqual(beforeRounds[0].conversation_id, beforeRounds[1].conversation_id, '两个 worker 必须是两个会话');
  for (const round of beforeRounds) assert.notEqual(round.status, 'done', '释放前这一轮不能已经结束');

  const after = r.afterRelease as {
    workerRounds: { id: number; conversation_id: number; request_id: string; status: string }[];
    workerdone: { id: number; conversation_id: number; request_id: string; status: string }[];
    receipts: string[];
    row: { status: string };
  };
  // Both rounds settled in the same tick...
  assert.deepEqual(
    after.workerRounds.map((round) => round.status).sort(),
    ['done', 'done'],
    '同一拍释放后两轮都必须落成 done',
  );
  // ...and each produced its own receipt: not one, not a merged one.
  assert.equal(after.workerdone.length, 2, '两个 worker 各一条回执，不是只回一条');
  const receipts = requestIds(after.workerdone);
  assert.equal(new Set(receipts).size, 2, '`workerdone:<会话>:<submission>` 幂等键必须各不同');
  for (const requestId of receipts) {
    const parts = splitReceipt(requestId);
    assert.equal(parts.kind, 'workerdone');
    const round = after.workerRounds.find((entry) => String(entry.id) === parts.submission);
    assert.ok(round, `回执 ${requestId} 指向了不存在的轮次`);
    assert.equal(
      String(round.conversation_id),
      parts.worker,
      `回执 ${requestId} 必须挂在轮次 ${round.request_id} 自己的会话上`,
    );
    assert.equal(round.status, 'done');
  }
  // Both receipts really reached the executor's transcript, each with its own round wording.
  assert.equal(after.receipts.length, 2, '两条回执都要送达执行方会话');
  assert.equal(
    after.receipts.filter((text) => text.includes('这一轮：已完成')).length,
    2,
  );
  // The task itself has no conclusion yet: a round receipt is not the task's result.
  assert.equal(after.row.status, 'running');
});

test('R4 一失败一成功：先到的终态不能把后到的回执吞掉', async () => {
  const r = await runScenario('one-fails-one-succeeds');
  const taskId = r.taskId as string;
  const after = r.afterRelease as {
    workerRounds: { id: number; conversation_id: number; request_id: string; status: string; reason?: string }[];
    workerdone: { id: number; request_id: string; status: string }[];
    receipts: string[];
    row: { status: string };
  };

  assert.equal(after.workerRounds.length, 2);
  const failed = after.workerRounds.filter((round) => round.status === 'unanswered');
  const succeeded = after.workerRounds.filter((round) => round.status === 'done');
  assert.equal(failed.length, 1, '一条失败（unanswered）');
  assert.equal(failed[0].reason, 'model_error');
  assert.equal(succeeded.length, 1, '一条成功（done）');

  assert.equal(after.workerdone.length, 2, '失败的那条也要送达，不能被先到的成功回执吞掉');
  assert.equal(new Set(requestIds(after.workerdone)).size, 2);
  assert.deepEqual(
    requestIds(after.workerdone).map((id) => splitReceipt(id).submission),
    after.workerRounds.map((round) => String(round.id)).sort(),
  );
  // The wording differs per round: the executor must be able to tell which worker failed.
  assert.equal(after.receipts.length, 2);
  assert.equal(after.receipts.filter((text) => text.includes('这一轮：已完成')).length, 1);
  assert.equal(after.receipts.filter((text) => text.includes('这一轮：未完成（model_error）')).length, 1);
  assert.equal(after.row.status, 'running', '一轮失败不是任务失败：任务还没有结论');
});

test('R5 cancel 与 announce 撞车：取消后不会被改回已完成，迟到的 announce 不重开任务', async () => {
  const r = await runScenario('cancel-vs-announce');
  assert.equal(r.cancel.ok, true);
  assert.equal(r.justAfter.status, 'cancelled');

  assert.equal(r.settledRow.status, 'cancelled', '取消后迟到的 worker 终态不能把状态改回 completed');
  assert.equal(r.settledRow.result, '', '取消的行不能有结果正文');
  assert.equal(r.settledRow.completedAt !== null, true);

  // `announceTask` on a terminal row: a real return value and a real "nothing was written".
  assert.equal(r.lateAnnounce, false, 'announceTask 对终态必须返回 false');
  assert.equal(r.afterLateAnnounce.status, 'cancelled');
  assert.equal(r.afterLateAnnounce.announcedStatus, undefined, '迟到的宣布不能写进行里');
  assert.equal(r.afterLateAnnounce.updatedAt, r.settledRow.updatedAt, '迟到的宣布不能改写行');

  // And the executor is told the round will never produce a result — not that it finished.
  assert.equal(r.receipts.filter((text) => text.includes('这一轮不会再有结果')).length, 1);
  assert.equal(r.receipts.filter((text) => text.includes('这一轮：已完成')).length, 0);
});

test('R5 先 announce 再 cancel：最终行与用户看到的回执不矛盾', async () => {
  const r = await runScenario('announce-then-cancel');
  assert.equal(r.announced, true, '先宣布成功');
  assert.equal(r.afterAnnounce.status, 'running');
  assert.equal(r.afterAnnounce.announcedStatus, 'completed');

  assert.equal(r.cancel.ok, true, '宣布过的任务在报告前仍然可以取消');
  assert.equal(r.settledRow.status, 'cancelled');
  assert.equal(r.settledRow.result, '', '取消后不能把没送出的结论写进结果');

  // What the delegator was actually told: the cancel card, and no completion. Status and receipt agree.
  const delegatorText = (r.delegatorTranscript as string[]).join('\n');
  assert.match(delegatorText, /已取消/);
  assert.doesNotMatch(delegatorText, /甲部分已经做完/, '取消之后不能再给委托方送去「完成」的结论');
  assert.equal(r.receipts.filter((text) => text.includes('这一轮：已完成')).length, 0);
  assert.equal(r.receipts.filter((text) => text.includes('这一轮不会再有结果')).length, 1);
});

test('R6 Bot 删除时任务在跑：行不收敛、配额被孤儿行占死（真 bug，见回执）', async () => {
  const r = await runScenario('bot-deleted-with-running-task');
  const deletedBotId = r.deletedBotId as string;

  assert.deepEqual(
    (r.beforeDelete as { status: string }[]).map((row) => row.status),
    ['running', 'running'],
  );
  assert.equal(r.runningBefore, 2);
  assert.equal(r.deleteStatus, 200, '删除走的是真实 /api/bots/:id');
  assert.deepEqual(JSON.parse(String(r.deleteBody)), { ok: true });

  // Actual behaviour, measured (20s after the deleted bot's rounds finished): both rows are still `running`.
  // BUG: nothing converges them — the executor is gone, so nobody can `finish_task`, and the task only ends at
  // `runtime.taskTimeoutMin` (default 180 min). See the PR receipt for the reproduction.
  assert.deepEqual(
    (r.settled as { status: string }[]).map((row) => row.status),
    ['running', 'running'],
  );
  // The startup reconciliation is the documented repair for stuck rows; it does not repair these (the harness task is
  // still alive, parked in `awaiting`), so a restart does not help either.
  assert.deepEqual(r.reconciled, { failed: 0, skipped: 0 });
  assert.deepEqual(
    (r.afterReconcile as { status: string }[]).map((row) => row.status),
    ['running', 'running'],
  );
  // The quota really is held by the orphan rows: a bot re-created with the same id cannot be given work.
  assert.equal(r.runningAfter, 2);
  assert.equal(r.redispatch.ok, false, 'BUG: 孤儿行占着并发配额，重建同 id 的 Bot 派不出去');
  assert.match(String(r.redispatch.message), /已经有 2 个任务在跑/);
  // The only escape today: the delegator cancels by hand — which frees the quota, proving it was the rows' doing.
  assert.deepEqual(
    (r.cancels as { ok: boolean }[]).map((entry) => entry.ok),
    [true, true],
  );
  assert.equal(r.runningAfterCancel, 0);
  assert.equal(r.redispatchAfterCancel.ok, true, '手工取消之后配额释放，派活恢复正常');
  assert.equal(typeof r.redispatchAfterCancel.taskId, 'string');
  assert.equal(typeof deletedBotId, 'string');
});

test('worker 替换：fresh 开新 worker 不串记录，轮次号连续且各自回执', async () => {
  const r = await runScenario('worker-replacement-rounds');
  const taskId = r.taskId as string;
  assert.equal(r.gotRound2, true, '第一轮结束后必须能开第二轮');
  assert.equal(r.gotRound3, true, '第二轮结束后必须能开第三轮');

  const rounds = r.workerRounds as { id: number; conversation_id: number; request_id: string; status: string }[];
  // Round numbers are continuous and each round is its own submission.
  assert.deepEqual(requestIds(rounds), [
    `worker:${taskId}:1`,
    `worker:${taskId}:2`,
    `worker:${taskId}:3`,
  ]);
  assert.deepEqual(
    rounds.map((round) => round.status),
    ['done', 'done', 'done'],
  );
  const [round1, round2, round3] = rounds;
  // `fresh: true` opens a second conversation; a round without it reuses that one.
  assert.notEqual(round1.conversation_id, round2.conversation_id, 'fresh: true 必须换一个新 worker 会话');
  assert.equal(round3.conversation_id, round2.conversation_id, '不开 fresh 的下一轮复用同一个 worker 会话');

  // The row follows the newest worker, and the old worker's records stay where they were: no round of one worker
  // appears under the other one.
  assert.equal(String(r.rowRound1.workerConversationId), String(round1.conversation_id));
  assert.equal(String(r.rowRound2.workerConversationId), String(round2.conversation_id));
  assert.equal(String(r.finalRow.workerConversationId), String(round2.conversation_id));
  assert.equal(round1.request_id, `worker:${taskId}:1`);
  assert.equal(round2.request_id, `worker:${taskId}:2`);

  const done = r.workerdone as { id: number; request_id: string }[];
  const requestIdSet = new Set(requestIds(done));
  for (const round of rounds) {
    assert.ok(
      requestIdSet.has(`workerdone:${round.conversation_id}:${round.id}`),
      `轮次 ${round.request_id} 必须有挂在自己会话上的回执`,
    );
  }

  // KNOWN BUG (reported, not fixed): after a `fresh: true` replacement the *first* worker conversation also gets a
  // receipt for the *third* round — one round ends up with two wake-ups, one of them naming the wrong worker. The
  // assertion below pins today's behaviour so the defect is visible in CI; when the fix lands this line turns red
  // and has to be updated to `assert.deepEqual(strayReceipts, [])`.
  const strayReceipts = requestIds(done).filter(
    (requestId) => requestId.startsWith(`workerdone:${round1.conversation_id}:`) && !requestId.endsWith(`:${round1.id}`),
  );
  assert.deepEqual(strayReceipts, [`workerdone:${round1.conversation_id}:${round3.id}`]);
});

test('顺手验：目标忙时 send_message 的真实行为（排队送达，不抛错也不丢）', async () => {
  const r = await runScenario('send-message-while-busy');
  assert.equal(r.inFlight, true, '必须先真的有一轮在跑');
  // `sendBotMessage` has no ConversationBusy fallback; the question was what it does when the target is busy.
  assert.equal(r.steer.ok, true, '目标忙时 steer 不抛错');
  assert.equal(r.followUp.ok, true, '目标忙时 followUp 不抛错');
  assert.equal(r.steer.message, '已发送给 b。');
  // Both were admitted as queued inputs instead of being rejected or silently dropped.
  const queued = (r.queuedNow as { status: string }[]).filter((row) => row.status === 'queued');
  assert.equal(queued.length, 2, '两条消息都进了会话队列');
  // And both land in the transcript once the busy run ends.
  assert.equal(r.steerDelivered, true, 'steer 消息最终要进入会话');
  assert.equal(r.followUpDelivered, true, 'followUp 消息最终要进入会话');
});
