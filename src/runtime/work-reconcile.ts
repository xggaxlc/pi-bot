import { neutralizeIdentityPrefixes } from '../security/external-content.js';
import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Harness, TaskId } from '@earendil-works/pi-durable';
import { isResumableFailureReason } from '../contracts/work.js';
import { STALE_RUNNING_LIST_LIMIT } from '../db.js';
import type { BoardTask } from '../domain/types.js';
import { createLogger } from '../log.js';
import { errorMessage } from './errors.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { HEALTH_STALE_WORK_ITEMS, STALE_RUNNING_MIN_AGE_MS, classifyStaleRunning } from './stale-work.js';
import type { HarnessTaskView, StaleRunningReport } from './stale-work.js';
import { TURN_LIMIT_REASON, turnLimitCopy } from './turn-limit.js';
import type { WorkDeps } from './work.js';
import { reportRequestId } from './work-ids.js';
import { applyWorkStatus } from './work-status.js';

const log = createLogger('work');
const ctx: Context = BACKGROUND_CONTEXT;

/** Read a floored integer bot setting with a minimum bound, falling back when missing or out of range. */
export function configuredInt(
  values: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number,
  min: number,
): number {
  const value = Number(values[key]);
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
}

/** Best-effort harness task abort used during cancellation and reconciliation cleanup. */
export async function tryAbortTask(harness: Harness, runtimeTaskId: string, label: string): Promise<void> {
  try {
    await harness.abortTask(Number(runtimeTaskId) as TaskId, ctx);
  } catch (error) {
    log.warn(`aborting ${label} failed`, error);
  }
}

/**
 * A harness task that must not keep a board row `running` (D131).
 *
 * `blocked` is the harness verdict after a failed migration. A v1 `app.assignment` that is still `sleeping`
 * has not reached that verdict: resume does not migrate it until the timer is due, and the row would hold
 * `countRunning` until then. `version` is absent on a test double that only stubs `{ id, state }`.
 */
function staleAssignment(task: { record: { kind?: string; version?: number }; state: { kind: string } }): boolean {
  if (task.state.kind === 'blocked') return true;
  return task.record.kind === 'app.assignment' && typeof task.record.version === 'number' && task.record.version < 2;
}

/** A subagent row whose harness task is gone, blocked, or still an old self-run definition (D131). */
function staleSubagent(task: { record: { kind?: string }; state: { kind: string } }): boolean {
  if (task.state.kind === 'blocked') return true;
  return typeof task.record.kind === 'string' && task.record.kind.length > 0 && task.record.kind !== 'app.subagent_run';
}

/**
 * Undo a claim whose continue never got admitted (D146 / D263).
 *
 * `failure_reason` stays and `resume_round` is not decremented: the next click claims the *next* round, with a
 * fresh request id, rather than replaying a dead one. The reason is carried over as-is, so a `provider_error` row
 * keeps offering 「重试」(the card would otherwise turn into a turn-limit row with the wrong copy); only an
 * unrecognised value falls back to `turn_limit` (the column's four values, D146).
 */
export function revertContinueRow(deps: Pick<WorkDeps, 'db' | 'events'>, row: BoardTask): void {
  // `failed→running` 的反向：CAS 写回 `failed`，原因照原值保留（下一轮 report 会盖掉），
  // `resume_round` **不减**（旧 `revertContinue` 就不减）：下一次点击用下一个 round、新的 requestId。
  // 进度用中性文案：这一条对两种可续跑原因都要成立，不能把自己写成对方的原因。
  // `startedAt: null` 是**反向的一部分**：claim 把 `started_at` 刷成了本次点击的时刻（本轮起点），回退时这一轮
  // 根本没跑，留着它会让卡片「耗时」变成 ≈0（以前是 created → completed 的整段）。清回 NULL 后前端退 `createdAt`。
  const reason = row.failureReason;
  applyWorkStatus(deps.db.db, {
    workId: row.id,
    from: 'running',
    to: 'failed',
    now: Date.now(),
    progress: '这次没开起来（任务会话不可用），可以再点一次',
    error: row.error ?? '',
    failureReason: isResumableFailureReason(reason) ? reason : TURN_LIMIT_REASON,
    startedAt: null,
  });
  const next = deps.db.getTask(row.id);
  if (next) deps.events.publish({ type: 'task', data: next });
}

/**
 * 执行方 Bot 被删时发回派活会话的那段话。标题和 Bot 名都是模型 / 用户写的：伪造的身份前缀中和掉（D233 评审 #4）。
 */
export function executorGoneNotice(task: Pick<BoardTask, 'id' | 'title'>, botName: string): { header: string; body: string } {
  return {
    header: `[任务 #${task.id} 未完成] ${neutralizeIdentityPrefixes(task.title)}`,
    body: `执行方 Bot「${neutralizeIdentityPrefixes(botName)}」已被删除，任务无法继续，已标记失败。需要的话请派给别的 Bot。`,
  };
}

async function notifyDelegatorExecutorGone(
  harness: Harness,
  task: BoardTask,
  botName: string,
): Promise<void> {
  const conversationId = task.fromConversationId;
  if (!conversationId) return;
  const { header, body } = executorGoneNotice(task, botName);
  try {
    const conversation = await harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return;
    await conversation.submit(
      {
        type: 'input',
        content: `${header}\n\n${body}`,
        whenBusy: 'followUp',
        requestId: reportRequestId(task.id),
        entry: {
          kind: 'app.bot-message',
          data: {
            from: task.toBotId,
            to: task.fromBotId,
            text: `${header}\n\n${body}`,
            direction: 'reply',
            taskId: task.id,
            at: Date.now(),
          },
        },
      },
      ctx,
    );
  } catch (error) {
    log.warn(`notifying ${conversationId} about the deleted executor of task ${task.id} failed`, error);
  }
}

/**
 * Settle every unfinished task whose **executor** is a bot that is about to be deleted (D119).
 *
 * The work-order session will not finish on its own once the executor is gone. Stop the harness task (it owns
 * that session), settle the row as `failed`, then tell the delegator with the report request id so a late
 * report cannot double-deliver.
 */
export async function settleTasksOfDeletedBotRuns(
  deps: Pick<WorkDeps, 'db' | 'events' | 'harness'>,
  cancelSubagent: (input: { runId: string; reason?: string; fromBotId?: string }) => Promise<{ ok: boolean; message: string }>,
  input: { botId: string; botName: string },
): Promise<{ settled: number }> {
  const rows = deps.db.listTasks({ botId: input.botId, status: ['queued', 'running'], limit: 500 });
  const harness = deps.harness();
  let settled = 0;
  for (const row of rows) {
    if (row.runtimeTaskId) {
      await tryAbortTask(harness, row.runtimeTaskId, `the harness task of the deleted bot ${input.botId} (task ${row.id})`);
    }
    const next = deps.db.upsertTask({
      ...row,
      status: 'failed',
      progress: '失败（执行方已删除）',
      error: `执行方 Bot「${input.botName}」已被删除，任务无法继续，已标记失败。`,
      // 执行方没了不是可续跑的失败：不带上旧的 `failure_reason`，否则卡片会挂着一个点不动的「重试」/「继续交代」
      // （P1-3）。与「可续跑原因 + resume 任务丢了」那条分支相反：那里会话还在，原因必须留住。
      failureReason: '',
      updatedAt: Date.now(),
      completedAt: Date.now(),
    });
    deps.events.publish({ type: 'task', data: next });
    settled += 1;
    await notifyDelegatorExecutorGone(harness, next, input.botName);
  }
  // Private subagents of the deleted bot have nobody left to read the follow-up. Stop them too.
  for (const run of deps.db.listSubagents({ botId: input.botId, status: ['queued', 'running'], limit: 500 })) {
    try {
      await cancelSubagent({ runId: run.id, reason: '所属 Bot 已删除' });
    } catch (error) {
      log.warn(`cancelling subagent ${run.id} of the deleted bot failed`, error);
    }
  }
  if (settled > 0) log.warn(`settled ${settled} unfinished task(s) of the deleted bot ${input.botId}`);
  return { settled };
}

/** Startup reconciliation for non-terminal board tasks against the durable harness inspection. */
export async function reconcileBoardTaskRows(
  deps: Pick<WorkDeps, 'db' | 'store' | 'events' | 'harness'>,
): Promise<{ failed: number; skipped: number }> {
  const result = { failed: 0, skipped: 0 };
  const harness = deps.harness();
  if (!harness) return result;
  try {
    const inspection = await harness.inspect(ctx);
    // v1 has no migrate(). `blocked` is the verdict after the harness tries; a `sleeping` v1 task has not
    // been tried yet (resume waits for the timer) and would otherwise stay `running` and hold the quota.
    const inspected = new Map(inspection.tasks.map((task) => [String(task.record.id), task]));
    for (const row of deps.db.listTasks({ status: ['queued', 'running'], limit: 500 })) {
      if (!deps.store.getBot(row.toBotId)) {
        const next = deps.db.upsertTask({
          ...row,
          status: 'failed',
          progress: '失败（执行方已删除）',
          error: '启动对账：执行方 Bot 已不存在，任务无法继续',
          // 同上：这一行再也跑不了，清掉旧原因，别让卡片提供一个按下去也没用的「重试」（P1-3）。
          failureReason: '',
          updatedAt: Date.now(),
          completedAt: Date.now(),
        });
        deps.events.publish({ type: 'task', data: next });
        result.failed += 1;
        log.warn(`reconciled board task ${row.id}: its executor ${row.toBotId} does not exist`);
        if (row.runtimeTaskId) {
          await tryAbortTask(harness, row.runtimeTaskId, `the harness task of the missing executor (task ${row.id})`);
        }
        continue;
      }
      if (!row.runtimeTaskId) {
        result.skipped += 1;
        continue;
      }
      const found = inspected.get(row.runtimeTaskId);
      if (isResumableFailureReason(row.failureReason) && !found) {
        // A continued round whose resume task is gone while the row still says `running` (D146 / D263). Put it back
        // to the failure it came from, keep `failure_reason` so the card still offers 「继续交代」/「重试」, and do
        // **not** abort the work-order session: the context in it is exactly what the next round needs. The copy
        // comes from the reason: `turn_limit` keeps the turn-limit words, `provider_error` keeps the provider text
        // instead of having it washed into 「已达工具轮次上限」.
        const copy =
          row.failureReason === TURN_LIMIT_REASON
            ? turnLimitCopy(undefined, undefined)
            : { progress: '模型服务出错', error: row.error || '模型服务出错（启动对账时已丢失原文）' };
        const next = deps.db.upsertTask({
          ...row,
          status: 'failed',
          progress: copy.progress,
          error: copy.error,
          updatedAt: Date.now(),
          completedAt: Date.now(),
        });
        deps.events.publish({ type: 'task', data: next });
        result.failed += 1;
        log.warn(`reconciled continued task ${row.id}: its resume task is gone`);
        continue;
      }
      if (found && !staleAssignment(found)) continue;
      const reason = found
        ? '启动对账：任务定义已升级，旧的挂起状态无法继续'
        : '启动对账：任务在运行时侧已不存在';
      deps.db.upsertTask({
        ...row,
        status: 'failed',
        progress: '失败（启动对账）',
        error: reason,
        // 任务过期 / 运行时侧已不存在：同样不是「可以接着跑」的失败，清掉旧原因（P1-3）。
        failureReason: '',
        updatedAt: Date.now(),
        completedAt: Date.now(),
      });
      result.failed += 1;
      log.warn(`reconciled board task ${row.id}: ${reason}`);
      if (found) {
        await tryAbortTask(harness, row.runtimeTaskId, `the stale harness task of ${row.id}`);
      }
    }
    if (result.skipped > 0) {
      log.warn(`${result.skipped} non-terminal board row(s) have no runtime task id; left untouched`);
    }
  } catch (error) {
    log.warn('board reconciliation failed', error);
  }
  return result;
}

/**
 * Startup reconciliation for `subagent_runs` (D131). A row left `running` after the harness task is gone keeps
 * occupying `countRunningSubagents` until someone cancels it by hand. Rows with no runtime id are skipped:
 * spawn writes the row before `createTask` returns, and a restart cannot tell that window from a dispatch.
 */
export async function reconcileSubagentRunRows(
  deps: Pick<WorkDeps, 'db' | 'harness'>,
): Promise<{ failed: number; skipped: number }> {
  const result = { failed: 0, skipped: 0 };
  const harness = deps.harness();
  if (!harness) return result;
  try {
    const inspection = await harness.inspect(ctx);
    const inspected = new Map(inspection.tasks.map((task) => [String(task.record.id), task]));
    for (const run of deps.db.listSubagents({ status: ['queued', 'running'], limit: 500 })) {
      if (!run.runtimeTaskId) {
        result.skipped += 1;
        continue;
      }
      const found = inspected.get(run.runtimeTaskId);
      if (found && !staleSubagent(found)) continue;
      const reason = found
        ? '启动对账：分身在运行时侧已无法继续'
        : '启动对账：分身在运行时侧已不存在';
      deps.db.upsertSubagent({
        ...run,
        status: 'failed',
        progress: '失败（启动对账）',
        error: reason,
        updatedAt: Date.now(),
        completedAt: Date.now(),
      });
      result.failed += 1;
      log.warn(`reconciled subagent ${run.id}: ${reason}`);
      if (found) {
        await tryAbortTask(harness, run.runtimeTaskId, `the stale harness task of subagent ${run.id}`);
      }
    }
    if (result.skipped > 0) {
      log.warn(`${result.skipped} non-terminal subagent row(s) have no runtime task id; left untouched`);
    }
  } catch (error) {
    log.warn('subagent reconciliation failed', error);
  }
  return result;
}

/**
 * 「看板说在跑、但已经没人能推进」的行（G-31）。判据、阈值与理由在 `src/runtime/stale-work.ts` 的文件头。
 *
 * 先查 `bot.db` 的候选（廉价、走 `status` 索引）；**没有候选就不读 harness**——这是常态，也是它敢每轮扫一次
 * 的原因。`inspect()` 失败时返回 `ok:false`：不能说「没有」。
 */
export async function queryStaleRunningWork(
  deps: Pick<WorkDeps, 'db' | 'store' | 'harness'>,
  options: { now?: number; minAgeMs?: number; limit?: number } = {},
): Promise<StaleRunningReport> {
  const now = options.now ?? Date.now();
  const minAgeMs = options.minAgeMs ?? STALE_RUNNING_MIN_AGE_MS;
  const limit = options.limit ?? HEALTH_STALE_WORK_ITEMS;
  const candidates = deps.db.listStaleRunningCandidates(now - minAgeMs);
  if (candidates.length === 0) {
    return { ok: true, checkedAt: now, minAgeMs, total: 0, truncated: false, items: [] };
  }
  try {
    const inspection = await deps.harness().inspect(ctx);
    // 只要 id + 状态；`until` 是 `sleeping` 的唤醒时刻，`reason` 是 `blocked` 的原因（`task_too_old` 之类）。
    const live: HarnessTaskView[] = inspection.tasks.map((task) => {
      const state = task.state;
      return {
        id: String(task.record.id),
        state:
          state.kind === 'sleeping'
            ? { kind: state.kind, until: state.until }
            : state.kind === 'blocked'
              ? { kind: state.kind, reason: state.reason }
              : { kind: state.kind },
      };
    });
    const botNames = new Map(deps.store.listBots().map((bot) => [bot.id, bot.name]));
    const classified = classifyStaleRunning({ candidates, live, now, minAgeMs, botNames, limit });
    return {
      ok: true,
      checkedAt: now,
      minAgeMs,
      total: classified.total,
      // 候选行读满了库层上限：可能还有没看到的。
      truncated: classified.truncated || candidates.length >= STALE_RUNNING_LIST_LIMIT,
      items: classified.items,
    };
  } catch (error) {
    log.warn('卡住的行扫描：读 harness 在跑任务失败（这次不能判断）', error);
    return {
      ok: false,
      checkedAt: now,
      minAgeMs,
      total: 0,
      truncated: false,
      items: [],
      error: errorMessage(error),
    };
  }
}
