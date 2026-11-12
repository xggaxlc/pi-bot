/**
 * 定时任务「这一轮跑完了」的收尾：只动调度账，然后归档执行会话、重新武装唤醒（G4b-settle）。
 *
 * 拆自 `SchedulerService.finalizeRun`（`docs/archive/refactor/c1g-g4b-plan.md` §2，D163 进 0.4.0）。搬过来的是
 * **调度账那一半**：`scheduled_tasks` 的那几列（`next_run_at` / `enabled` / `running_run_id` / `runtime_task_id` /
 * `last_*` / `run_count` / `consecutive_failures` / `updated_at`）、`deleteAfterRun` 的删行、归档 + `unsubscribe`、
 * `armTimer()`。
 *
 * **留在 `finalizeRun` 的三件事**（本刀不动它们的语义）：
 *
 * 1. **运行行的 `status` / `result` / `error` / `completed_at` 不在这里写。** 新路径（`app.work`）由 `apply` 写（G1）；
 *    旧路径（`defineRunTask`）在调用 settle **之前**仍用现有 `upsertScheduledTaskRun` 写——那是旧任务的收尾，不是
 *    第二套写口（§2.3）。settle 只窄写 `apply` 不接受的两列 `turns` / `cost`（`WHERE id AND status = 目标态`）。
 * 2. **不通知**：`shouldDeliverRunResult` 的静默判定、`notifyOwningBot`、journal 一句都留在包装里（H4 换的是适配器）。
 * 3. **不往旧表 `scheduled_task_runs` 插行**：热路径运行行已经在 `work_items` 上（§2.4，步骤 7 之前旧表不是写口）。
 *
 * ## 账只动一次
 *
 * **调用方不能在事务里调。** 整段自带 `BEGIN IMMEDIATE`（含重入 / `already` 分支），嵌进别人的事务会在 SQLite 抛
 * `cannot start a transaction within a transaction`。0.5.0 接线（`app.work` 的 `report` 之后调它）必须先落盘再调，
 * 不要为了「原子」把 settle 塞进调用方的事务。
 *
 * 整段在一个 `BEGIN IMMEDIATE` 里，幂等闸按 §2.3：只有计划行**还握着本 run 的 `running_run_id`** 时才写
 * `run_count` / `consecutive_failures` / `next_run_at`。`launchRun` 认领槽位时（`claimScheduledRunSlot`）已经把
 * `next_run_at` 推到下一次，所以这里那次重算是兜底：看到下一格已经在未来就不动，重入也不会连推两格。
 *
 * - 计划行不在 → `already`（`deleteAfterRun` 删过，或别人删了）。不抛。
 * - `running_run_id` 不是本 run（NULL = 上次已经结算完；别的 id = 下一轮已占坑）→ `already`，账一个数不动。
 * - `running_run_id` 是本 run、但运行行仍是 `running` → `retry`：**不清坑、不 +1**。这挡的是「忘了 apply 就 settle」。
 * - `completedAt` 用运行行上**已有**的 `completed_at`，没有才用调用方的 now：重入时的 now 可能已经跨过下一次槽位，
 *   拿它去和 `next_run_at` 比会把下一格再推一格。
 *
 * `countRun: false`（取消 / abort）：清 `running_run_id` / `runtime_task_id`、写 `last_*`，**不** +1、**不**改
 * `consecutive_failures`、**不**重算 next——取消不是「这一格跑完了」。
 *
 * 归档 / `unsubscribe` / `armTimer()` 在事务**之外**（重入再做一次是安全的：归档是幂等标记，`armTimer()` 先拆旧
 * timer），失败只打日志，不影响返回值。
 */
import type { BotDb } from '../db.js';
import { computeNextRunAt, type ScheduleSpec } from '../domain/cron.js';
import type { ScheduledDelivery, ScheduledRunStatus, ScheduledTask } from '../domain/types.js';
import { createLogger } from '../log.js';

const log = createLogger('routine-settle');

/** settle 只收「这一轮完了」的状态：`running` / `skipped` 不是结算，`skipped` 走 `recordOverlapSkip`。 */
export type RoutineSettleStatus = Extract<ScheduledRunStatus, 'completed' | 'failed' | 'timeout' | 'cancelled'>;

export interface RoutineSettleInput {
  scheduleId: string;
  runId: string;
  status: RoutineSettleStatus;
  trigger: 'scheduled' | 'manual';
  result: string;
  error: string;
  /** `apply` 不接受的运行行统计。没有就不写。 */
  turns?: number;
  cost?: number;
  /** 有值才归档 + `unsubscribe`。 */
  workerConversationId?: string;
  /**
   * 默认 `true`。abort / 取消传 `false`：清坑、写 `last_*`，但不 +1 `run_count`、不改 `consecutive_failures`、
   * 不重算 `next_run_at`（next 已在 claim 时推过）。
   */
  countRun?: boolean;
}

export interface RoutineSettleDeps {
  db: BotDb;
  /** 完成时刻的来源（测试注入假时钟）。默认 `Date.now`。 */
  now?: () => number;
  /** 计划行变了通知界面；`deletedId` 是 `deleteAfterRun` 那一刀。在 COMMIT **之后**才发。 */
  publish?: (botId: string, schedule?: ScheduledTask, deletedId?: string) => void;
  /** 归档执行会话；失败只日志。 */
  archiveThread?: (conversationId: string, archived: boolean) => Promise<void>;
  unsubscribe?: (conversationId: string) => void;
  /** 重新武装唤醒循环（`SchedulerService.armTimer`）。漏了，下一次要等进程里别的写入去重新武装。 */
  armTimer?: () => void;
}

export interface RoutineSettleResult {
  /** 计划行不在，或者这一轮的坑已经不在自己手上：账一个数都没动。 */
  already: boolean;
  /** 坑还握着本 run，但运行行仍是 `running`（忘了 apply）：账一个数都没动，调用方应当重试。 */
  retry: boolean;
  /** 删行之前从计划行读到的投递方式；计划行已经没了就是 `null`。 */
  deliver: ScheduledDelivery | null;
  /** `deleteAfterRun` 把计划行删掉了。 */
  deleted: boolean;
}

/** COMMIT 之后才发的那一条界面事件（不在事务里广播未提交的状态）。 */
type PendingPublish = { botId: string; schedule?: ScheduledTask; deletedId?: string };

/**
 * 把这一次运行的终态结算进调度账。调用方必须**不在事务里**（本函数自己 `BEGIN IMMEDIATE`）。
 *
 * 顺序：`apply`（或在途旧任务的 `upsertScheduledTaskRun`）之后、通知之前（§2.3 的时机）。
 */
export async function settleRoutine(
  info: RoutineSettleInput,
  deps: RoutineSettleDeps,
): Promise<RoutineSettleResult> {
  const db = deps.db;
  const now = deps.now ? deps.now() : Date.now();
  const countRun = info.countRun !== false;

  let already = false;
  let retry = false;
  let deliver: ScheduledDelivery | null = null;
  let deleted = false;
  let pending: PendingPublish | null = null;

  // 「读计划行 + 读运行行 + 改计划 + 删行」是一步：两个并发的结算（重入、两条路径同时收尾）不能各 +1 一次。
  db.db.exec('BEGIN IMMEDIATE');
  try {
    const existingSchedule = db.getScheduledTask(info.scheduleId);
    const run = db.getScheduledTaskRun(info.runId);

    if (!existingSchedule) {
      // 计划已经没了：`deleteAfterRun` 删过，或者被人删了。没有账可结，也不该炸掉这次收尾。
      already = true;
    } else {
      deliver = existingSchedule.deliver;
      if (existingSchedule.runningRunId !== info.runId) {
        // NULL = 上一次 settle 已经把坑让出去了（重入）；别的 id = 下一轮已经占坑。两种都不该再动账。
        already = true;
      } else if (run?.status === 'running') {
        // 忘了 apply：坑还握着，但运行行没到终态。清坑就等于替 `apply` 作决定，+1 也证明不了这一轮真的完了。
        retry = true;
      } else {
        // 运行行上已有的 `completed_at` 优先：重入时用它，`next_run_at` 才不会被推第二格。
        const completedAt = run?.completedAt ?? now;
        if (existingSchedule.deleteAfterRun && info.status === 'completed' && existingSchedule.kind === 'at') {
          db.deleteScheduledTask(existingSchedule.id);
          deleted = true;
          pending = { botId: existingSchedule.botId, deletedId: existingSchedule.id };
        } else {
          const spec: ScheduleSpec = {
            kind: existingSchedule.kind,
            cronExpr: existingSchedule.cronExpr,
            everyMs: existingSchedule.everyMs,
            atMs: existingSchedule.atMs,
            timezone: existingSchedule.timezone,
          };
          let nextRunAt = existingSchedule.nextRunAt;
          let enabled = existingSchedule.enabled;
          // `countRun === false`（取消）不是「这一格跑完了」：不重算 next，`claim` 时已经推过。
          if (countRun) {
            if (existingSchedule.kind === 'at' && info.trigger === 'scheduled') {
              enabled = false;
              nextRunAt = null;
            } else if (enabled && (nextRunAt === null || nextRunAt <= completedAt)) {
              nextRunAt = computeNextRunAt(spec, completedAt, { lastRunAt: completedAt });
              if (nextRunAt === null) enabled = false;
            }
          }

          const runCount = countRun ? existingSchedule.runCount + 1 : existingSchedule.runCount;
          const consecutiveFailures = !countRun
            ? existingSchedule.consecutiveFailures
            : info.status === 'completed'
              ? 0
              : existingSchedule.consecutiveFailures + 1;
          const updated = db.upsertScheduledTask({
            ...existingSchedule,
            enabled,
            nextRunAt,
            // 走到这里已经确认坑就是本 run 的，所以直接让出去（旧代码的 `stillThisRun` 三元在这里恒真）。
            runningRunId: null,
            runtimeTaskId: null,
            lastRunAt: completedAt,
            lastStatus: info.status,
            lastResult: info.result,
            lastError: info.error,
            runCount,
            consecutiveFailures,
            updatedAt: completedAt,
          });
          pending = { botId: updated.botId, schedule: updated };
        }

        // 运行行的 `turns` / `cost`：`apply` 不接受这两列（§2.3 第 7 步）。窄 UPDATE，不 `SET status`——
        // 状态是 `apply` 的活。`deleteAfterRun` 已经把运行行删掉时这里 0 行，无害。
        if (info.turns !== undefined || info.cost !== undefined) {
          db.db
            .prepare(
              `UPDATE work_items SET turns = COALESCE(?, turns), cost = COALESCE(?, cost)
               WHERE id = ? AND kind = 'routine_run' AND status = ?`,
            )
            .run(info.turns ?? null, info.cost ?? null, info.runId, info.status);
        }
      }
    }
    db.db.exec('COMMIT');
  } catch (error) {
    try {
      db.db.exec('ROLLBACK');
    } catch {
      // The transaction is already gone; the original error is the one worth reporting.
    }
    throw error;
  }

  // 界面事件在 COMMIT 之后发：广播未提交的状态，订阅方读到的会是幻觉。
  if (pending) deps.publish?.(pending.botId, pending.schedule, pending.deletedId);

  // `retry`：什么都没写，也没有可以顺手做的事——把这一步原样交回调用方。
  if (retry) return { already, retry, deliver, deleted: false };

  if (info.workerConversationId) {
    try {
      await deps.archiveThread?.(info.workerConversationId, true);
    } catch (error) {
      log.warn(`archiving scheduled worker conversation ${info.workerConversationId} failed`, error);
    }
    try {
      deps.unsubscribe?.(info.workerConversationId);
    } catch (error) {
      log.warn(`unsubscribing scheduled worker conversation ${info.workerConversationId} failed`, error);
    }
  }

  deps.armTimer?.();

  return { already, retry, deliver, deleted };
}
