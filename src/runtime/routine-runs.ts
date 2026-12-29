import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { randomBytes } from 'node:crypto';
import type { Conversation, ConversationId, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { computeNextRunAt, describeSchedule, type ScheduleSpec } from '../domain/cron.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig, ScheduledTask, ScheduledTaskRun } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { ModelManager } from './models.js';
import { resolveRoutineExecutionModel } from './routine-model.js';
import { applyWorkStatus } from './work-status.js';
import type { RoutineSettleInput, RoutineSettleResult } from './routine-settle.js';
import { RESTART_CATCHUP_GRACE_MS } from './routine-task.js';
import { UNKNOWN_REASON } from './turn-limit.js';
import type { WorkTaskInput } from './work-task.js';
import type { ScheduledRunDelivery } from './routine-delivery.js';

const log = createLogger('scheduler');
const bgCtx = BACKGROUND_CONTEXT;

export function shortId(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

export interface RoutineRunsDeps {
  db: BotDb;
  store?: DomainStore;
  models?: ModelManager;
  customAcpPath?: string;
  harness: () => Harness;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  createWorkTask: (conversationId: ConversationId, runInput: WorkTaskInput) => Promise<string>;
  settleWorkRun: (info: RoutineSettleInput) => Promise<RoutineSettleResult>;
  notifyOwningBot: (info: ScheduledRunDelivery, ctx: Context) => Promise<void>;
  deliverRunResult?: (info: ScheduledRunDelivery, ctx: Context) => Promise<void>;
  now: () => number;
  publish: (botId: string, schedule?: ScheduledTask, deletedId?: string) => void;
  timeoutMinFor: (botId: string) => number;
}

/** 定时运行的开跑（`launchRun`）、跳过记账（`restart-miss` / `overlap`）与启动对账。 */
export class RoutineRuns {
  constructor(private readonly deps: RoutineRunsDeps) {}

  specOf(schedule: ScheduledTask): ScheduleSpec {
    return {
      kind: schedule.kind,
      cronExpr: schedule.cronExpr,
      everyMs: schedule.everyMs,
      atMs: schedule.atMs,
      timezone: schedule.timezone,
    };
  }

  /**
   * 停机超过宽限（cron / every）：不补跑，但**留下历史**——不然「错付了」和「按时跑了但没结果」在运行记录里
   * 长得一模一样。库里每个计划只有一个 `next_run_at`，所以只针对这一档记一行，不为中间的空档各写一行（D151）。
   *
   * 两个调用口：启动对账（`reconcileScheduledTasks`）与 `app.routine` 的 `wait` 醒来（机器睡了几小时、进程一直在）。
   * 两道都幂等：槽位唯一索引挡住第二行，`next_run_at` 已在未来就什么都不做。返回是否真的推了一档。
   */
  writeRestartMiss(schedule: ScheduledTask, now: number): boolean {
    if (
      !schedule.enabled ||
      schedule.kind === 'at' ||
      schedule.nextRunAt === null ||
      now - schedule.nextRunAt <= RESTART_CATCHUP_GRACE_MS
    ) {
      return false;
    }
    const missedAt = schedule.nextRunAt;
    const recorded = this.deps.db.insertScheduledTaskRunIfSlotFree({
      id: shortId('sr'),
      scheduleId: schedule.id,
      botId: schedule.botId,
      trigger: 'scheduled',
      status: 'skipped',
      workerConversationId: null,
      runtimeTaskId: null,
      startedAt: now,
      completedAt: now,
      result: '',
      error: '',
      notifiedAt: null,
      scheduledAt: missedAt,
      skipReason: 'restart-miss',
    });
    if (recorded) {
      log.info(`scheduled task ${schedule.id}: slot ${missedAt} skipped (missed while the process was down)`);
    }
    const nextRunAt = computeNextRunAt(this.specOf(schedule), now, { lastRunAt: schedule.lastRunAt });
    const updated = this.deps.db.upsertScheduledTask({
      ...schedule,
      nextRunAt,
      updatedAt: now,
    });
    this.deps.publish(updated.botId, updated);
    return true;
  }

  /**
   * The previous run of this plan is still going, and its next slot already came due (S-b / D151).
   *
   * The slot is **recorded**, not just logged: a plan that silently loses every other tick looks like it ran on time.
   * Only the current `next_run_at` is recorded — the slots in between were never stored anywhere, so inventing one row
   * per missed interval would be fabrication. Nothing that belongs to the running run is touched: `running_run_id`,
   * `last_status`, `run_count`, `consecutive_failures` all stay exactly as they were.
   */
  recordOverlapSkip(schedule: ScheduledTask, now: number): void {
    const scheduledAt = schedule.nextRunAt;
    if (scheduledAt === null) return;

    const nextRunAt =
      schedule.kind === 'at' ? null : computeNextRunAt(this.specOf(schedule), now, { lastRunAt: now });
    const enabled = schedule.kind === 'at' ? false : schedule.enabled;

    // 上次崩在「插入了 run、还没推进 next」：这个 `scheduled_at` 就是正在跑的那一行，不另写 skipped。
    const runningRun = schedule.runningRunId ? this.deps.db.getScheduledTaskRun(schedule.runningRunId) : undefined;
    const alreadyClaimed = runningRun?.scheduledAt === scheduledAt;
    if (!alreadyClaimed) {
      const inserted = this.deps.db.insertScheduledTaskRunIfSlotFree({
        id: shortId('sr'),
        scheduleId: schedule.id,
        botId: schedule.botId,
        trigger: 'scheduled',
        status: 'skipped',
        workerConversationId: null,
        runtimeTaskId: null,
        startedAt: now,
        completedAt: now,
        result: '',
        error: '',
        notifiedAt: null,
        scheduledAt,
        skipReason: 'overlap',
      });
      if (inserted) {
        log.info(`scheduled task ${schedule.id}: slot ${scheduledAt} skipped (previous run still running)`);
      }
    }

    const updated = this.deps.db.upsertScheduledTask({ ...schedule, enabled, nextRunAt, updatedAt: now });
    this.deps.publish(updated.botId, updated);
  }

  async launchRun(
    schedule: ScheduledTask,
    trigger: 'scheduled' | 'manual',
    nowMs: number,
    options: { slot?: number; bot?: BotConfig } = {},
  ): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun } | { ok: false; message: string }> {
    const spec = this.specOf(schedule);
    const scheduleSummary = describeSchedule(spec);
    const runId = shortId('sr');
    // 幂等键就是槽位（S-b / D151）：计划触发认领它自己的 `next_run_at`，手动触发没有槽位（写 NULL，不进唯一索引）。
    // S-f（D182）：`options.slot` = 检查替主运行保留的那一档——槽位用那个值（唯一索引仍然只能让一个主运行成立），
    // 但 `next_run_at` **不再推**：检查开始时已经替这一档推过了，再推一次会把钟往后拨。
    const followUpSlot = trigger === 'scheduled' ? options.slot : undefined;
    const scheduledAt = trigger === 'scheduled' ? (followUpSlot ?? schedule.nextRunAt) : null;

    // Advance `nextRunAt` immediately when triggered by schedule so offline gaps coalesce into a single run.
    let nextRunAt = schedule.nextRunAt;
    let enabled = schedule.enabled;
    if (trigger === 'scheduled' && followUpSlot === undefined) {
      if (schedule.kind === 'at') {
        nextRunAt = null;
        enabled = false;
      } else {
        nextRunAt = computeNextRunAt(spec, nowMs, { lastRunAt: nowMs });
      }
    }

    const ownerBot = options.bot ?? this.deps.store?.getBot(schedule.botId);
    const resolvedModel = ownerBot
      ? resolveRoutineExecutionModel({
          bot: ownerBot,
          schedule,
          models: this.deps.models,
          customAcpPath: this.deps.customAcpPath,
        })
      : undefined;

    const metaModel = resolvedModel?.ok ? resolvedModel.model : schedule.model;
    const metaModelName = resolvedModel?.ok ? resolvedModel.modelName : schedule.modelName;
    const metaThinking = resolvedModel?.ok ? resolvedModel.thinkingLevel : schedule.thinkingLevel;

    const run: ScheduledTaskRun = {
      id: runId,
      scheduleId: schedule.id,
      botId: schedule.botId,
      trigger,
      status: 'running',
      workerConversationId: null,
      runtimeTaskId: null,
      startedAt: nowMs,
      completedAt: null,
      result: '',
      error: '',
      notifiedAt: null,
      scheduledAt,
      ...(metaModel ? { model: metaModel } : {}),
      ...(metaModel && metaModelName ? { modelName: metaModelName } : {}),
      ...(metaThinking !== undefined ? { thinkingLevel: metaThinking } : {}),
    };

    // 插 `running` 行 + 推进 `next_run_at` + 拿 `running_run_id` 是一步（BEGIN IMMEDIATE）。撞上同一槽位 = 这个
    // 时间点已经有人认领了：**不再 createTask**，也不再写第二行。
    const claim = this.deps.db.claimScheduledRunSlot({ run, nextRunAt, enabled, now: nowMs });
    if (claim.claimed === false) {
      return { ok: false, message: `定时任务「${schedule.title}」的这个时间点已经认领过了，这次没有启动` };
    }
    const lockedSchedule = claim.schedule;
    this.deps.publish(lockedSchedule.botId, lockedSchedule);

    if (resolvedModel && !resolvedModel.ok) {
      applyWorkStatus(this.deps.db.db, {
        workId: runId,
        from: 'running',
        to: 'failed',
        now: nowMs,
        error: resolvedModel.message,
        failureReason: UNKNOWN_REASON,
      });
      await this.deps.settleWorkRun({
        scheduleId: schedule.id,
        runId,
        status: 'failed',
        trigger,
        result: '',
        error: resolvedModel.message,
      });
      await (this.deps.deliverRunResult ?? this.deps.notifyOwningBot)(
        {
          scheduleId: schedule.id,
          runId,
          botId: schedule.botId,
          title: schedule.title,
          scheduleSummary,
          trigger,
          workerConversationId: '',
          status: 'failed',
          result: '',
          error: resolvedModel.message,
        },
        bgCtx,
      );
      return { ok: false, message: resolvedModel.message };
    }

    try {
      const dm = await this.deps.ensureDmThread(schedule.botId);
      const timeoutMin = this.deps.timeoutMinFor(schedule.botId);
      // G4b-wire：定时运行从 `app.scheduled_run` 换到 `app.work` 的 `routine_run`（`open → await → report`）。
      // `workId` 与 `runId` 是同一个值（行 id 就是 `sr…`）：终态写口按它 CAS。
      const runInput: WorkTaskInput = {
        workId: runId,
        kind: 'routine_run',
        scheduleId: schedule.id,
        runId,
        botId: schedule.botId,
        title: schedule.title,
        prompt: schedule.prompt,
        scheduleSummary,
        timezone: schedule.timezone,
        trigger,
        timeoutMin,
        ...(resolvedModel?.ok && resolvedModel.sessionModel ? { model: resolvedModel.sessionModel } : {}),
        ...(resolvedModel?.ok && resolvedModel.sessionModel && resolvedModel.sessionModelName
          ? { modelName: resolvedModel.sessionModelName }
          : {}),
        ...(resolvedModel?.ok && resolvedModel.clearSessionModel ? { clearModel: true } : {}),
        ...(resolvedModel?.ok && resolvedModel.sessionThinkingLevel !== undefined
          ? { thinkingLevel: resolvedModel.sessionThinkingLevel }
          : {}),
        ...(resolvedModel?.ok && resolvedModel.clearSessionThinkingLevel ? { clearThinkingLevel: true } : {}),
        ...(resolvedModel?.ok && resolvedModel.inheritBotThinking ? { inheritBotThinking: true } : {}),
      };
      const runtimeTaskId = await this.deps.createWorkTask(dm.id, runInput);

      const activeRun = this.deps.db.upsertScheduledTaskRun({ ...claim.run, runtimeTaskId });
      const activeSchedule = this.deps.db.upsertScheduledTask({
        ...lockedSchedule,
        runtimeTaskId,
        updatedAt: this.deps.now(),
      });
      this.deps.publish(activeSchedule.botId, activeSchedule);
      return { ok: true, schedule: activeSchedule, run: activeRun };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedAt = this.deps.now();
      // 任务没建成：运行行按终态写口落 `failed`，再把调度账交给 `settleRoutine`（它自带事务，这里不在事务里）。
      // 保留旧代码的两件事：`run_count` +1、`running_run_id` 让出来；两件都由 settle 做，不再手写计划表。
      applyWorkStatus(this.deps.db.db, {
        workId: runId,
        from: 'running',
        to: 'failed',
        now: failedAt,
        error: message,
        failureReason: UNKNOWN_REASON,
      });
      await this.deps.settleWorkRun({
        scheduleId: schedule.id,
        runId,
        status: 'failed',
        trigger,
        result: '',
        error: message,
      });
      return { ok: false, message: `启动定时任务失败：${message}` };
    }
  }

  /**
   * Startup reconciliation:
   *   1. Any schedule/run marked `running` whose `runtimeTaskId` is no longer live in `pi-durable` is closed as
   *      `failed` AND delivers its completion/failure notice to the owning Bot's DM if not yet notified.
   *   2. Recurring tasks (`cron` / `every`) whose `nextRunAt` is older than `RESTART_CATCHUP_GRACE_MS` are recorded as
   *      one `skipped` / `restart-miss` row and then advanced to the next future slot, so waking a machine after
   *      hours of downtime neither fires stale recurring jobs nor hides the fact that one was missed.
   *
   * 先把「跑了一半被重启打断」收口（第 1 步），再看过期（第 2 步）：同一个计划不会既算中断又算错过。
   * 两遍 `reconcile` 是幂等的——槽位唯一索引挡住第二行，`next_run_at` 已在未来就什么都不做。
   */
  async reconcileScheduledTasks(): Promise<{ recoveredRuns: number; advancedSchedules: number }> {
    let recoveredRuns = 0;
    let advancedSchedules = 0;
    try {
      const inspection = await this.deps.harness().inspect(bgCtx);
      const liveIds = new Set(inspection.tasks.map((task) => String(task.record.id)));
      const now = this.deps.now();

      for (const schedule of this.deps.db.listScheduledTasks()) {
        if (schedule.runningRunId) {
          if (schedule.runtimeTaskId && liveIds.has(schedule.runtimeTaskId)) {
            continue;
          }
          const run = this.deps.db.getScheduledTaskRun(schedule.runningRunId);
          const errText = '进程重启或异常退出，这次定时任务的执行中断了';
          if (run) {
            this.deps.db.upsertScheduledTaskRun({
              ...run,
              status: 'failed',
              error: run.error || errText,
              completedAt: run.completedAt ?? now,
            });
          }
          const spec: ScheduleSpec = this.specOf(schedule);
          const nextRunAt =
            schedule.enabled && schedule.kind !== 'at'
              ? computeNextRunAt(spec, now, { lastRunAt: now })
              : null;
          const updated = this.deps.db.upsertScheduledTask({
            ...schedule,
            enabled: schedule.kind === 'at' ? false : schedule.enabled,
            nextRunAt,
            runningRunId: null,
            runtimeTaskId: null,
            lastRunAt: now,
            lastStatus: 'failed',
            lastError: errText,
            runCount: schedule.runCount + 1,
            consecutiveFailures: schedule.consecutiveFailures + 1,
            updatedAt: now,
          });
          this.deps.publish(updated.botId, updated);
          recoveredRuns += 1;

          if (run && run.notifiedAt === null) {
            await this.deps.notifyOwningBot({
              scheduleId: schedule.id,
              runId: run.id,
              botId: schedule.botId,
              title: schedule.title,
              scheduleSummary: schedule.scheduleSummary,
              trigger: run.trigger,
              workerConversationId: run.workerConversationId ?? '',
              status: 'failed',
              result: run.result,
              error: errText,
            }, bgCtx);
          }
          continue;
        }

        if (this.writeRestartMiss(schedule, now)) advancedSchedules += 1;
      }
    } catch (error) {
      log.warn('reconciling scheduled tasks failed', error);
    }
    return { recoveredRuns, advancedSchedules };
  }
}
