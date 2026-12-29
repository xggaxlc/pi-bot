/**
 * 定时任务的**计划与闹钟**半边：CRUD、`app.routine` 的认领（ensure）、闹钟自检、到点判定与开跑。
 *
 * 从 `scheduler.ts` 整块搬来（S-h 第二刀），
 * 随后把闹钟认领/自检拆到 `routine-alarms.ts`、开跑/跳过/对账拆到 `routine-runs.ts`。
 *
 * **依赖方向**（规格 §4 写死的成环红线）：本文件不 import `scheduler.ts`，也不 import `platform.ts`。
 * 日志分类仍是 `scheduler`：搬移不改日志口径。
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Conversation, Harness, TaskId } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import {
  computeNextRunAt,
  normalizeScheduleSpec,
  type ScheduleDraft,
  type ScheduleSpec,
} from '../domain/cron.js';
import type { DomainStore } from '../domain/store.js';
import {
  scheduledDeliveryOf,
  type BotConfig,
  type ModelRef,
  type ScheduledContext,
  type ScheduledDelivery,
  type ScheduledTask,
  type ScheduledTaskRun,
  type ThinkingLevel,
} from '../domain/types.js';
import { createLogger } from '../log.js';
import { errorMessage } from './errors.js';
import type { ModelManager } from './models.js';
import { RoutineAlarms, type AlarmAuditItem, type AlarmAuditReport } from './routine-alarms.js';
import { resolveRoutineScheduleOverrides } from './routine-model.js';
import { RoutineRuns, shortId } from './routine-runs.js';
import type { RoutineSettleInput, RoutineSettleResult } from './routine-settle.js';
import { MAX_CONCURRENT_SCHEDULED_RUNS, type RoutineTask } from './routine-task.js';
import type { WorkTask } from './work-task.js';
import type { ScheduledRunDelivery } from './routine-delivery.js';

export type { AlarmAuditItem, AlarmAuditReport };
export { shortId };

const log = createLogger('scheduler');
const bgCtx = BACKGROUND_CONTEXT;

/** 本文件对网关注入的那些口：时钟、事件、超时、以及两条「还没搬走」的转发。 */
export interface RoutineServiceDeps {
  db: BotDb;
  store: DomainStore;
  models?: ModelManager;
  customAcpPath?: string;
  harness: () => Harness;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  /** `app.work`（G4b-wire 起定时运行跑在它上面）。每次 `createTask` 现取：定义由 `Platform.start()` 建出来。 */
  workTask: () => WorkTask;
  /** `app.routine` 的定义（`routine-task.ts` 建）。取函数而不是实例：`ensure` 要它，而它在网关里晚一步建出来。 */
  routineTask: () => RoutineTask;
  /** 调度账收尾（网关的 `settleWorkRun`，里面包着 `settleRoutine`）：开跑失败时用。 */
  settleWorkRun: (info: RoutineSettleInput) => Promise<RoutineSettleResult>;
  /** 失败投递（`RoutineDelivery.notifyOwningBot`）：启动对账收口用。 */
  notifyOwningBot: (info: ScheduledRunDelivery, ctx: Context) => Promise<void>;
  /** 经静默/防刷屏与 journal 的完整投递入口（不可用模型失败告警复用）。 */
  deliverRunResult?: (info: ScheduledRunDelivery, ctx: Context) => Promise<void>;
  now: () => number;
  publish: (botId: string, schedule?: ScheduledTask, deletedId?: string) => void;
  timeoutMinFor: (botId: string) => number;
  minEveryMs?: number;
}

export interface CreateScheduledTaskInput extends ScheduleDraft {
  botId: string;
  title: string;
  prompt: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  createdBy?: 'user' | 'bot';
  /**
   * 运行上下文（S-e / D181）。**只有创建能选**：不传 = `fresh`（每次新会话，也就是旧行为）；
   * 只有字面量 `'continue'` 才复用上一轮的 routine 会话。`update` / `resume` / HTTP PATCH 都不看这个字段。
   */
  context?: ScheduledContext;
  /** 送达方式（D220）。不传 / 不认识 = `if_needed`（新计划的缺省）。 */
  deliver?: ScheduledDelivery;
  /** 可选的模型覆写（`null` / 空串 / 缺省 = 跟随所属 Bot 当前模型）。 */
  model?: ModelRef | string | null;
  /** ACP 模型选定时的显示名。 */
  modelName?: string | null;
  /** 可选的思考等级覆写（`null` / 空串 / 缺省 = 跟随所属 Bot 当前思考等级）。 */
  thinkingLevel?: ThinkingLevel | string | null;
}

export interface UpdateScheduledTaskPatch extends ScheduleDraft {
  title?: string;
  prompt?: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  /** 送达方式（D220）：传了合法值才改，不传 / 不认识就保持原值（已有计划不迁移）。 */
  deliver?: ScheduledDelivery;
  /** 可选的模型覆写（传 `null` 或空串清空并恢复跟随 Bot 默认；`undefined` 保持原值不重校验）。 */
  model?: ModelRef | string | null;
  /** ACP 模型选定时的显示名。 */
  modelName?: string | null;
  /** 可选的思考等级覆写（传 `null` 或空串清空并恢复跟随 Bot 默认；`undefined` 保持原值）。 */
  thinkingLevel?: ThinkingLevel | string | null;
  // 这里**没有** `context`，是有意的（S-e / D181）：创建之外的路子不许把现有计划翻成 `continue`。
  // 路由把请求体 cast 成这个类型，所以线上就算带着 `context` 也进不到 `update()` 的写口。
}

/** 计划与闹钟。网关 `SchedulerService` 只留一行转发与构造。 */
export class RoutineService {
  private readonly alarms: RoutineAlarms;
  private readonly runs: RoutineRuns;

  constructor(private readonly deps: RoutineServiceDeps) {
    // 依赖保留晚绑定：`SchedulerService` 传入带 getter 的 `deps` 对象，测试可能在构造后替换 `db` / `store` / `ensureDmThread`。
    this.alarms = new RoutineAlarms({
      get db() {
        return deps.db;
      },
      get store() {
        return deps.store;
      },
      harness: () => deps.harness(),
      get ensureDmThread() {
        return deps.ensureDmThread;
      },
      routineTask: () => deps.routineTask(),
      now: () => deps.now(),
    });
    this.runs = new RoutineRuns({
      get db() {
        return deps.db;
      },
      get store() {
        return deps.store;
      },
      get models() {
        return deps.models;
      },
      get customAcpPath() {
        return deps.customAcpPath;
      },
      harness: () => deps.harness(),
      get ensureDmThread() {
        return deps.ensureDmThread;
      },
      createWorkTask: async (conversationId, runInput) =>
        this.deps.harness().commit(async (tx) => {
          const id = await tx.createTask(this.deps.workTask(), runInput, {
            ownership: { kind: 'conversation' },
            conversationId,
            background: true,
          });
          return String(id);
        }, bgCtx),
      settleWorkRun: (info) => deps.settleWorkRun(info),
      notifyOwningBot: (info, ctx) => deps.notifyOwningBot(info, ctx),
      deliverRunResult: deps.deliverRunResult
        ? (info, ctx) => deps.deliverRunResult!(info, ctx)
        : undefined,
      now: () => deps.now(),
      publish: (botId, schedule, deletedId) => deps.publish(botId, schedule, deletedId),
      timeoutMinFor: (botId) => deps.timeoutMinFor(botId),
    });
  }

  ensureRoutines(options: { force?: boolean } = {}): Promise<number> {
    return this.alarms.ensureRoutines(options);
  }

  pokeRoutines(): Promise<number> {
    return this.alarms.pokeRoutines();
  }

  async auditAlarms(): Promise<AlarmAuditReport> {
    return this.alarms.auditAlarms();
  }

  alarmHealth(): AlarmAuditReport {
    return this.alarms.alarmHealth();
  }

  list(botId?: string): ScheduledTask[] {
    return this.deps.db.listScheduledTasks(botId ? { botId } : {});
  }

  get(id: string): ScheduledTask | undefined {
    return this.deps.db.getScheduledTask(id);
  }

  listRuns(scheduleId: string, limit = 30): ScheduledTaskRun[] {
    return this.deps.db.listScheduledTaskRuns({ scheduleId, limit });
  }

  getRun(runId: string): ScheduledTaskRun | undefined {
    return this.deps.db.getScheduledTaskRun(runId);
  }

  async create(
    input: CreateScheduledTaskInput,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    const bot = this.deps.store.getBot(input.botId);
    if (!bot) return { ok: false, message: `未知 Bot「${input.botId}」` };
    const title = input.title.trim();
    if (!title) return { ok: false, message: '定时任务标题不能为空' };
    const prompt = input.prompt.trim();
    if (!prompt) return { ok: false, message: '定时任务指令（prompt）不能为空' };

    const now = this.deps.now();
    let spec: ScheduleSpec;
    try {
      spec = normalizeScheduleSpec(input, { nowMs: now, minEveryMs: this.deps.minEveryMs });
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }

    const enabled = input.enabled !== false;
    const nextRunAt = enabled ? computeNextRunAt(spec, now) : null;
    const overrideRes = resolveRoutineScheduleOverrides({
      bot,
      models: this.deps.models,
      customAcpPath: this.deps.customAcpPath,
      patch: {
        model: input.model,
        modelName: input.modelName,
        thinkingLevel: input.thinkingLevel,
      },
    });
    if (overrideRes.ok === false) return { ok: false, message: overrideRes.message };

    const schedule = this.deps.db.upsertScheduledTask({
      id: shortId('st'),
      botId: bot.id,
      title: title.slice(0, 120),
      prompt,
      kind: spec.kind,
      cronExpr: spec.cronExpr,
      everyMs: spec.everyMs,
      atMs: spec.atMs,
      timezone: spec.timezone,
      enabled,
      deleteAfterRun: Boolean(input.deleteAfterRun),
      // D220：新计划缺省「有问题才通知」（`if_needed`）：没事主对话零消息，有事卡片 + 叫醒。已有的行**不迁移**，
      // 仍是 `card` / `wake`：升级不在用户背后改一只已经在跑的计划。
      deliver: scheduledDeliveryOf(input.deliver) ?? 'if_needed',
      // 只有创建能定上下文（S-e / D181）：不传 / 传别的 = `fresh`，只有字面量 `'continue'` 才复用 routine 会话。
      context: input.context === 'continue' ? 'continue' : 'fresh',
      model: overrideRes.model,
      modelName: overrideRes.modelName,
      thinkingLevel: overrideRes.thinkingLevel,
      runningRunId: null,
      runtimeTaskId: null,
      // 闹钟由 `start()` / `resume` 的 `ensureRoutines()` 建，`create()` 不在这里建（`createTask` 是异步的）。
      routineTaskId: null,
      nextRunAt,
      lastRunAt: null,
      lastStatus: null,
      lastResult: '',
      lastError: '',
      runCount: 0,
      consecutiveFailures: 0,
      createdBy: input.createdBy === 'bot' ? 'bot' : 'user',
      createdAt: now,
      updatedAt: now,
    });

    this.deps.publish(schedule.botId, schedule);
    if (!schedule.enabled || schedule.nextRunAt === null) return { ok: true, schedule };
    // 闹钟建不出来就别把这行留在「看起来启用着」：删掉它（与这次 create 没发生过一致），把原因说清楚。
    // 否则 `enabled=1` + `next_run_at` 在未来 + 没有活着的闹钟，中间每一档全漏。
    const armed = await this.alarms.armRoutine(schedule);
    if (armed.error === undefined) return { ok: true, schedule };
    this.deps.db.deleteScheduledTask(schedule.id);
    this.deps.publish(schedule.botId, undefined, schedule.id);
    return { ok: false, message: `定时任务「${schedule.title}」没能建起来：${armed.error}` };
  }

  async update(
    id: string,
    patch: UpdateScheduledTaskPatch,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    const existing = this.deps.db.getScheduledTask(id);
    if (!existing) return { ok: false, message: `定时任务 #${id} 不存在` };
    if (actorBotId && existing.botId !== actorBotId) {
      return { ok: false, message: `定时任务 #${id} 不属于当前 Bot` };
    }

    const title = patch.title !== undefined ? patch.title.trim() : existing.title;
    if (!title) return { ok: false, message: '定时任务标题不能为空' };
    const prompt = patch.prompt !== undefined ? patch.prompt.trim() : existing.prompt;
    if (!prompt) return { ok: false, message: '定时任务指令（prompt）不能为空' };

    const now = this.deps.now();
    const scheduleChanged =
      patch.kind !== undefined ||
      patch.cronExpr !== undefined ||
      patch.every !== undefined ||
      patch.everyMs !== undefined ||
      patch.at !== undefined ||
      patch.atMs !== undefined ||
      patch.timezone !== undefined;

    let spec: ScheduleSpec = {
      kind: existing.kind,
      cronExpr: existing.cronExpr,
      everyMs: existing.everyMs,
      atMs: existing.atMs,
      timezone: existing.timezone,
    };

    if (scheduleChanged) {
      const targetKind = (patch.kind ?? existing.kind) as string;
      try {
        spec = normalizeScheduleSpec(
          {
            kind: targetKind,
            cronExpr: patch.cronExpr !== undefined ? patch.cronExpr : targetKind === 'cron' ? existing.cronExpr : undefined,
            every: patch.every,
            everyMs: patch.everyMs !== undefined ? patch.everyMs : targetKind === 'every' ? existing.everyMs : undefined,
            at: patch.at,
            atMs: patch.atMs !== undefined ? patch.atMs : targetKind === 'at' ? existing.atMs : undefined,
            timezone: patch.timezone ?? existing.timezone,
          },
          { nowMs: now, minEveryMs: this.deps.minEveryMs },
        );
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    }

    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;
    const deleteAfterRun = patch.deleteAfterRun !== undefined ? Boolean(patch.deleteAfterRun) : existing.deleteAfterRun;

    let nextRunAt = existing.nextRunAt;
    if (!enabled) {
      nextRunAt = null;
    } else if (scheduleChanged || !existing.enabled || nextRunAt === null) {
      nextRunAt = computeNextRunAt(spec, now);
      if (nextRunAt === null) {
        return {
          ok: false,
          message:
            spec.kind === 'at'
              ? '单次定时任务的时间已过，请提供新的未来触发时间后再启用'
              : '无法计算下次执行时间，请检查调度配置',
        };
      }
    }

    let nextModel = existing.model;
    let nextModelName = existing.modelName;
    let nextThinking = existing.thinkingLevel;
    if (patch.model !== undefined || patch.thinkingLevel !== undefined) {
      const ownerBot = this.deps.store.getBot(existing.botId);
      if (!ownerBot) return { ok: false, message: `未知 Bot「${existing.botId}」` };
      const overrideRes = resolveRoutineScheduleOverrides({
        bot: ownerBot,
        models: this.deps.models,
        customAcpPath: this.deps.customAcpPath,
        existing: {
          model: existing.model,
          modelName: existing.modelName,
          thinkingLevel: existing.thinkingLevel,
        },
        patch: {
          model: patch.model,
          modelName: patch.modelName,
          thinkingLevel: patch.thinkingLevel,
        },
      });
      if (overrideRes.ok === false) return { ok: false, message: overrideRes.message };
      nextModel = overrideRes.model;
      nextModelName = overrideRes.modelName;
      nextThinking = overrideRes.thinkingLevel;
    }

    // S-e（D181）：**创建之外的路径不许把现有计划翻成 `continue`**。`update` / `resume`（= `update(id, {enabled:true})`）
    // / `PATCH /api/schedules/:id` / `routine_update` 的 update 全部走到这一行，所以守卫只要一行：
    // `context` 只从盘上那一行来，`patch` 上带着什么值都不读。
    // **正控**：把它改成 `((patch as { context?: ScheduledContext }).context ?? existing.context)`，
    // `test/schedule-context.test.ts` 的「update / resume 改不动 context」那条用例必须挂（实测：actual 'continue'）。
    const context = existing.context;
    // D220：送达方式可以改（创建 / 编辑都能选三档）；不传或不认识的值保持原样。
    const deliver = scheduledDeliveryOf(patch.deliver) ?? existing.deliver;
    const updated = this.deps.db.upsertScheduledTask({
      ...existing,
      title: title.slice(0, 120),
      prompt,
      context,
      deliver,
      model: nextModel,
      modelName: nextModelName,
      thinkingLevel: nextThinking,
      kind: spec.kind,
      cronExpr: spec.cronExpr,
      everyMs: spec.everyMs,
      atMs: spec.atMs,
      timezone: spec.timezone,
      enabled,
      deleteAfterRun,
      nextRunAt,
      updatedAt: now,
    });

    this.deps.publish(updated.botId, updated);
    if (!updated.enabled || updated.nextRunAt === null) {
      // 停用 / 下次时间清空：abort 语义与 S-d 一致（fire-and-forget，与 `pause()` 同一条路）。
      this.alarms.syncRoutine(updated);
      return { ok: true, schedule: updated };
    }
    // **等**这次 `ensureRoutines()`（不是 `void`）：`pause()` 已经把闹钟 abort 了，这次 ensure 万一抛错
    // （DM 建不出、harness 正在关、库锁），返回 `ok` 就等于「已启用、其实没人叫醒」。
    const armed = await this.alarms.armRoutine(updated);
    if (armed.error === undefined) return { ok: true, schedule: updated };
    // 闹钟没建起来就别留「启用 + 下次时间在未来 + 没闹钟」的半截行：恢复成改之前的启用状态与下次时间，
    // `routine_task_id` 保留 ensure 留下的值（它可能刚把旧的那只 abort 了，别把旧指针写回去）。
    const current = this.deps.db.getScheduledTask(id) ?? updated;
    const restored = this.deps.db.upsertScheduledTask({
      ...current,
      enabled: existing.enabled,
      nextRunAt: existing.nextRunAt,
      updatedAt: now,
    });
    this.deps.publish(restored.botId, restored);
    return { ok: false, message: `定时任务「${restored.title}」没能启用：${armed.error}` };
  }

  async pause(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.update(id, { enabled: false }, actorBotId);
  }

  async resume(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    // 与 UI 的「启用」同一条路（`PATCH /api/schedules/:id` → `update`），所以失败口径只有一份：
    // `update()` 等到闹钟真的在才返回 `ok`，否则把行恢复原状并回失败。
    return this.update(id, { enabled: true }, actorBotId);
  }

  async cancelCurrentRun(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask; message: string } | { ok: false; message: string }> {
    const existing = this.deps.db.getScheduledTask(id);
    if (!existing) return { ok: false, message: `定时任务 #${id} 不存在` };
    if (actorBotId && existing.botId !== actorBotId) {
      return { ok: false, message: `定时任务 #${id} 不属于当前 Bot` };
    }
    if (!existing.runningRunId) {
      return { ok: false, message: `定时任务「${existing.title}」当前没有正在执行的实例` };
    }

    const runId = existing.runningRunId;
    const runtimeTaskId = existing.runtimeTaskId;
    if (runtimeTaskId) {
      try {
        await this.deps.harness().abortTask(Number(runtimeTaskId) as TaskId, bgCtx);
      } catch (error) {
        log.warn(`aborting scheduled runtime task ${runtimeTaskId} failed`, error);
      }
    }

    const now = this.deps.now();
    const run = this.deps.db.getScheduledTaskRun(runId);
    if (run && run.status === 'running') {
      this.deps.db.upsertScheduledTaskRun({
        ...run,
        status: 'cancelled',
        error: '已手动中止本次运行',
        completedAt: now,
      });
    }
    const updated = this.deps.db.upsertScheduledTask({
      ...existing,
      runningRunId: null,
      runtimeTaskId: null,
      lastRunAt: now,
      lastStatus: 'cancelled',
      lastError: '已手动中止本次运行',
      updatedAt: now,
    });
    this.deps.publish(updated.botId, updated);
    return { ok: true, schedule: updated, message: `已中止定时任务「${updated.title}」的当前运行实例。` };
  }

  async delete(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
    const existing = this.deps.db.getScheduledTask(id);
    if (!existing) return { ok: false, message: `定时任务 #${id} 不存在` };
    if (actorBotId && existing.botId !== actorBotId) {
      return { ok: false, message: `定时任务 #${id} 不属于当前 Bot` };
    }
    if (existing.runtimeTaskId) {
      try {
        await this.deps.harness().abortTask(Number(existing.runtimeTaskId) as TaskId, bgCtx);
      } catch (error) {
        log.warn(`aborting runtime task ${existing.runtimeTaskId} on schedule delete failed`, error);
      }
    }
    // 闹钟（`app.routine`）跟着计划一起走：不 abort 的话它还会在下一次 `next_run_at` 醒一次（然后发现计划没了）。
    if (existing.routineTaskId) await this.alarms.abortRoutineTask(existing.routineTaskId, id);
    this.deps.db.deleteScheduledTask(id);
    this.deps.publish(existing.botId, undefined, id);
    return { ok: true, message: `已删除定时任务「${existing.title}」（#${id}）。` };
  }

  async deleteForBot(botId: string): Promise<number> {
    const tasks = this.deps.db.listScheduledTasks({ botId });
    for (const item of tasks) {
      if (item.routineTaskId) await this.alarms.abortRoutineTask(item.routineTaskId, item.id);
      if (item.runtimeTaskId) {
        try {
          await this.deps.harness().abortTask(Number(item.runtimeTaskId) as TaskId, bgCtx);
        } catch (error) {
          log.warn(`aborting runtime task ${item.runtimeTaskId} on bot delete failed`, error);
        }
      }
    }
    const removed = this.deps.db.deleteScheduledTasksByBot(botId);
    for (const item of tasks) {
      this.deps.publish(botId, undefined, item.id);
    }
    return removed;
  }

  /** Manually trigger one immediate execution regardless of whether the schedule is currently paused. */
  async triggerNow(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun } | { ok: false; message: string }> {
    const existing = this.deps.db.getScheduledTask(id);
    if (!existing) return { ok: false, message: `定时任务 #${id} 不存在` };
    if (actorBotId && existing.botId !== actorBotId) {
      return { ok: false, message: `定时任务 #${id} 不属于当前 Bot` };
    }
    if (existing.runningRunId) {
      return { ok: false, message: `定时任务「${existing.title}」正在执行中，请等待当前运行完成或先停止` };
    }
    // 全局并发闸门（D151）：手动触发不排队，直接告知。本计划自己还在跑的那句话在上面，不要换成这句。
    if (this.deps.db.countRunningScheduledTasks() >= MAX_CONCURRENT_SCHEDULED_RUNS) {
      return {
        ok: false,
        message: `当前已有 ${MAX_CONCURRENT_SCHEDULED_RUNS} 个定时任务在跑，这次没有启动。`,
      };
    }
    const bot = this.deps.store.getBot(existing.botId);
    if (!bot) {
      return { ok: false, message: `所属 Bot「${existing.botId}」不存在` };
    }

    // 手动「立即运行」不碰正在睡的闹钟（S-d）：它那一档由 `running_run_id` 与唯一索引挡住重叠，
    // 下一次醒来会发现「上一次还在跑」而记一行 `overlap`。
    const launched = await this.launchRun(existing, 'manual', this.deps.now(), { bot });
    if (launched.ok === false) return launched;
    return launched;
  }

  writeRestartMiss(schedule: ScheduledTask, now: number): boolean {
    return this.runs.writeRestartMiss(schedule, now);
  }

  specOf(schedule: ScheduledTask): ScheduleSpec {
    return this.runs.specOf(schedule);
  }

  recordOverlapSkip(schedule: ScheduledTask, now: number): void {
    this.runs.recordOverlapSkip(schedule, now);
  }

  async launchRun(
    schedule: ScheduledTask,
    trigger: 'scheduled' | 'manual',
    nowMs: number,
    options: { slot?: number; bot?: BotConfig } = {},
  ): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun } | { ok: false; message: string }> {
    return this.runs.launchRun(schedule, trigger, nowMs, options);
  }

  async reconcileScheduledTasks(): Promise<{ recoveredRuns: number; advancedSchedules: number }> {
    return this.runs.reconcileScheduledTasks();
  }
}
