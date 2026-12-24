/**
 * 对话线第 2 批里仍然成立的两条：删 Bot 时在跑的工单当场失败（R6），以及目标忙时 `send_message` 排队送达。
 *
 * 旧的 worker 轮次回执竞态（R4 / R5 / fresh 换 worker）随 D131 一起下线：没有 `worker-done`，也没有多轮 `continue_in_background`。
 *
 * Every test here spawns a **real `tsx` process** (`test/fixtures/dialog-race-child.mts`) with its own data dir, its own
 * harness and its own scripted model provider. The child prints one `RESULT <json>` line.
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
      env: { ...process.env, PI_BOT_TEST: '1', PI_BOT_RACE_SCRATCH: parentData },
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

test('R6 Bot 删除时任务在跑：行当场收敛为失败，配额不被孤儿行占死', async () => {
  const r = await runScenario('bot-deleted-with-running-task');
  const deletedBotId = r.deletedBotId as string;

  // The window the defect lived in: two tasks genuinely running, both rows non-terminal, both counted by the quota.
  assert.deepEqual(
    (r.beforeDelete as { status: string }[]).map((row) => row.status),
    ['running', 'running'],
  );
  assert.equal(r.runningBefore, 2, '两条 running 行确实占着并发配额（这条因果链是删后配额干净的对照）');

  assert.equal(r.deleteStatus, 200, '删除走的是真实 /api/bots/:id');
  assert.deepEqual(JSON.parse(String(r.deleteBody)), { ok: true });

  // D119: the delete settles them itself — a deleted executor can never call `finish_task`.
  assert.deepEqual(
    (r.afterDelete as { status: string; progress: string }[]).map((row) => row.status),
    ['failed', 'failed'],
    '删除当场把执行方未完成的任务收敛成明确终态',
  );
  for (const row of r.afterDelete as { progress: string; error: string; completedAt: number | null }[]) {
    assert.match(row.progress, /执行方已删除/);
    assert.match(row.error, /已被删除/);
    assert.ok(row.completedAt, '终态行必须有结束时间');
  }
  assert.equal(r.runningRightAfterDelete, 0, '配额在删除返回时就已经释放，不需要手工取消');

  // The delegator is told in its own conversation: who, which task, and why it ended.
  const delegatorTexts = r.delegatorAfterDelete as string[];
  for (const taskId of r.taskIds as string[]) {
    assert.ok(
      delegatorTexts.some((text) => text.includes(taskId) && text.includes('已被删除')),
      `派单方会话里必须能看懂任务 #${taskId} 因为执行方被删而结束`,
    );
  }

  // Nothing is left to converge 20s later either: the rounds that were in flight finishing changes nothing.
  assert.deepEqual(
    (r.settled as { status: string }[]).map((row) => row.status),
    ['failed', 'failed'],
  );
  // The startup reconciliation agrees there is nothing to repair — and it would catch an orphan if there were one.
  assert.deepEqual(r.reconciled, { failed: 0, skipped: 0 });
  assert.deepEqual(
    (r.afterReconcile as { status: string }[]).map((row) => row.status),
    ['failed', 'failed'],
  );
  assert.equal(r.runningAfter, 0);

  // Trash reserves the id: re-creating the same id while the deleted bot is still in `trash/` must be refused.
  assert.equal(r.recreateWhileTrashed.ok, false, '回收站里同 id 时不能直接重建');
  assert.equal(r.recreateWhileTrashed.isTrashError, true, '拒绝必须是 BotIdInTrashError');
  assert.equal(r.recreateWhileTrashed.name, 'BotIdInTrashError');
  assert.match(String(r.recreateWhileTrashed.message), /回收站/);

  // Once the trashed copy expires (DB rows purged, directory deleted), the id is free again.
  assert.equal((r.expiredTrashDirnames as string[]).length, 1, '过期扫描应看到这条回收站条目');
  assert.equal(r.retention.ok, true, `到期清理的库行一步失败：${JSON.stringify(r.retention)}`);
  assert.deepEqual(r.retention.blocked, [], '过期清理的库行一步不应被卡住');
  assert.ok(
    (r.trashPruned as string[]).includes((r.expiredTrashDirnames as string[])[0]),
    '过期后回收站目录应被清掉',
  );
  assert.equal(r.recreatedId, deletedBotId, '回收站清掉后同 id 可以重新创建');

  // The quota is clean for a bot re-created under the same id: dispatch goes through with no manual cancel.
  assert.equal(r.redispatch.ok, true, `重建同 id 后必须能派活，实际：${String(r.redispatch.message)}`);
  assert.equal(typeof r.redispatch.taskId, 'string');
  assert.equal(typeof deletedBotId, 'string');
  // A late cancel is refused *because the rows already ended* — the old escape hatch is gone, not merely unused.
  assert.deepEqual(
    (r.cancels as { ok: boolean; message: string }[]).map((entry) => entry.ok),
    [false, false],
  );
  for (const entry of r.cancels as { message: string }[]) assert.match(entry.message, /已结束/);
  // The only row left is the one dispatched above — the two orphans never come back.
  assert.equal(r.runningAfterCancel, 1, '剩下在跑的只有删后新派的那一单');
});

test('顺手验：目标忙时 send_message 的真实行为（排队送达，不抛错也不丢）', async () => {
  const r = await runScenario('send-message-while-busy');
  assert.equal(r.inFlight, true, '必须先真的有一轮在跑');
  // `sendBotMessage` has no ConversationBusy fallback; the question was what it does when the target is busy.
  assert.equal(r.steer.ok, true, '目标忙时 steer 不抛错');
  assert.equal(r.followUp.ok, true, '目标忙时 followUp 不抛错');
  assert.match(String(r.steer.message), /^已发送给 b。/);
  assert.match(String(r.steer.message), /对方会在它自己的主对话里处理.*传话到此结束/);
  // Both were admitted as queued inputs instead of being rejected or silently dropped.
  const queued = (r.queuedNow as { status: string }[]).filter((row) => row.status === 'queued');
  assert.equal(queued.length, 2, '两条消息都进了会话队列');
  // And both land in the transcript once the busy run ends.
  assert.equal(r.steerDelivered, true, 'steer 消息最终要进入会话');
  assert.equal(r.followUpDelivered, true, 'followUp 消息最终要进入会话');
});
