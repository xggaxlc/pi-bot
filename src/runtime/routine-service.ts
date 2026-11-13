/**
 * 定时任务的**计划与闹钟**半边：CRUD、`app.routine` 的认领（ensure）、闹钟自检、到点判定与开跑。
 *
 * 从 `scheduler.ts` 整块搬来（S-h 第二刀，规格 `docs/archive/refactor/03-spec-phase2-rest.md` §4）。函数体逐字未改，
 * 只有清单里的机械替换（清单由 `gen.py` 打印）：时钟 / 事件 / 超时改注入 `this.now()` → `this.deps.now()`、
 * 网关要调的三个方法（`launchRun` / `writeRestartMiss` / `recordOverlapSkip`）去掉 `private`、
 * `this.routineTask` → `this.deps.routineTask()`（定义由 `routine-task.ts` 建，取函数是为了绕开构造顺序）。
 *
 * **依赖方向**（规格 §4 写死的成环红线）：本文件可以 import `routine-task.ts`（要 `createTask` 的定义、常量与会话 key），
 * **反向不行**——`routine-task.ts` 要的 `launchRun` / `writeRestartMiss` / `recordOverlapSkip` / `specOf` 走构造注入。
 * 本文件不 import `scheduler.ts`，也不 import `platform.ts`；`RoutineDelivery` 只取类型与一个转调口。
 *
 * 日志分类仍是 `scheduler`：搬移不改日志口径。
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { randomBytes } from 'node:crypto';
import type { Conversation, Harness, TaskId } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import {
  computeNextRunAt,
  describeSchedule,
  normalizeScheduleSpec,
  type ScheduleDraft,
  type ScheduleSpec,
} from '../domain/cron.js';
import type { DomainStore } from '../domain/store.js';
import {
  scheduledDeliveryOf,
  type ScheduledContext,
  type ScheduledDelivery,
  type ScheduledTask,
  type ScheduledTaskRun,
} from '../domain/types.js';
import { createLogger } from '../log.js';
import { applyWorkStatus } from './work-status.js';
import type { RoutineSettleInput, RoutineSettleResult } from './routine-settle.js';
import {
  MAX_CONCURRENT_SCHEDULED_RUNS,
  RESTART_CATCHUP_GRACE_MS,
  ROUTINE_TASK_NAME,
  pickRoutine,
  type RoutineInput,
  type RoutineTask,
} from './routine-task.js';
import { UNKNOWN_REASON } from './turn-limit.js';
import type { WorkTask, WorkTaskInput } from './work-task.js';
import type { ScheduledRunDelivery } from './routine-delivery.js';

const log = createLogger('scheduler');
const bgCtx = BACKGROUND_CONTEXT;

/** 本文件对网关注入的那些口：时钟、事件、超时、以及两条「还没搬走」的转发。 */
export interface RoutineServiceDeps {
  db: BotDb;
  store: DomainStore;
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
  now: () => number;
  publish: (botId: string, schedule?: ScheduledTask, deletedId?: string) => void;
  timeoutMinFor: (botId: string) => number;
  minEveryMs?: number;
}

export function shortId(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

/** 把抛出来的东西写成一句人话（给 `resume` / `create` 的回执用，不能再吞成 ok）。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 一只「启用着、下次时间在未来、却没有活着的闹钟」的计划。`/health` 只放最小集合：没有路径、没有栈。
 */
export interface AlarmAuditItem {
  id: string;
  botId: string;
  title: string;
  /** 它本该被叫醒的时刻（`next_run_at`）。 */
  nextRunAt: number;
}

/**
 * 一轮闹钟自检的结果。`unknown` 与 `items` 空**不是一回事**：前者是「这一轮读不到，判不了」，后者才是「确实没有」。
 */
export interface AlarmAuditReport {
  /** 这一轮的时钟；`null` = 进程刚起来、第一轮还没跑过。 */
  checkedAt: number | null;
  /** 分母：`enabled=1` 且 `next_run_at` 非空的计划数。 */
  total: number;
  /** 这些计划没有活着的闹钟：它们接下来的每一档都不会有人叫醒。 */
  items: AlarmAuditItem[];
  /** 这一轮判不了的数量（`inspect()` 读不到 / 抛错）。**不是** 0：不知道不等于没有。 */
  unknown: number;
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
}

export interface UpdateScheduledTaskPatch extends ScheduleDraft {
  title?: string;
  prompt?: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  /** 送达方式（D220）：传了合法值才改，不传 / 不认识就保持原值（已有计划不迁移）。 */
  deliver?: ScheduledDelivery;
  // 这里**没有** `context`，是有意的（S-e / D181）：创建之外的路子不许把现有计划翻成 `continue`。
  // 路由把请求体 cast 成这个类型，所以线上就算带着 `context` 也进不到 `update()` 的写口。
}

/** 计划与闹钟。网关 `SchedulerService` 只留一行转发与构造。 */
export class RoutineService {
  constructor(private readonly deps: RoutineServiceDeps) {}

  /** `ensureRoutines()` 的进程内串行锁：并发 `create` / `resume` 不能各建一只闹钟。 */
  private ensureQueue: Promise<unknown> = Promise.resolve();

  /** 上一轮闹钟自检的结果（`/health` 只读它：请求路径上不 await harness、不开库）。 */
  private alarmAudit: AlarmAuditReport = { checkedAt: null, total: 0, items: [], unknown: 0 };

  /**
   * `doEnsureRoutines()` 压成 `log.warn` 的单只计划失败（一只建不出来不能拖别的计划下水）。
   *
   * `resume()` / `create()` 必须把这只计划的失败**说出来**：留在 `log` 里，调用方照样会拿到 `ok`，于是
   * 「已启用 + 下次时间在未来 + 没有闹钟」这种永久静默漏跑就又回来了。
   */
  private readonly ensureFailures = new Map<string, string>();

  /**
   * 认领 / 对账（S-d）：每只启用的计划恰好一只 `app.routine`。
   *
   * 真值是 `inspect()` 里活着的任务，**不是** `routine_task_id` 那一列：「任务已建、列没写上」时崩溃，下次照样认领
   * 得到，不会双触发；列只是缓存，让 `pause` / `delete` 找得到该 abort 哪一只。同一计划两只活任务：留 id 较小的，
   * 其余在进入下一次 `wait` 之前 abort。
   *
   * `force` 把每只都换成新的：`update()` 把下次时间改**更近**的时候，睡着的那只不会提前醒，只能换一只。
   *
   * 进程内串行（`ensureQueue`）：并发的 `create` / `resume` 不能各建一只。
   */
  ensureRoutines(options: { force?: boolean } = {}): Promise<number> {
    const run = this.ensureQueue.then(() => this.doEnsureRoutines(options.force === true));
    this.ensureQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * 让每只闹钟立刻重新判定一次（丢掉当前那只、按计划行重建）。测试与排障用；不在启动路径上。
   *
   * 存在的理由：睡着的那只只会在自己的 `dueAt` 醒，一个把 `next_run_at` 拨到过去的测试（或人工改库）没有一个
   * 合法的“现在就醒”接口；换成新的那只的第一拍就是一次判定。
   */
  pokeRoutines(): Promise<number> {
    return this.ensureRoutines({ force: true });
  }

  /**
   * 认这一次，并**核实这只计划真的有一只活着的闹钟**。`resume()` / `create()` 等它。
   *
   * 不能只 await `ensureRoutines()`：`doEnsureRoutines()` 为了不把别的计划拖下水，把单只计划的失败压成
   * 一行 `log.warn`——只 await 的话，`resume()` 照样返回 `ok`，而那一行 `enabled=1` + `next_run_at` 在未来 +
   * 没有活着的闹钟，中间每一档全漏，只有下次进程启动才认领回来。
   *
   * 返回空对象 = 闹钟在；`error` = 原因（直接拼进 `resume` / `create` 的回执，别写成「未知错误」）。
   */
  private async armRoutine(schedule: ScheduledTask): Promise<{ error?: string }> {
    try {
      await this.ensureRoutines();
    } catch (error) {
      return { error: messageOf(error) };
    }
    const failure = this.ensureFailures.get(schedule.id);
    if (failure) return { error: failure };
    const row = this.deps.db.getScheduledTask(schedule.id);
    if (!row?.routineTaskId) return { error: '没有建出闹钟（harness 没给回任务 id）' };
    return {};
  }

  /**
   * 闹钟自检（S-d 收尾，D175 的补完）：每只 `enabled=1` 且 `next_run_at` 非空的计划，本该有一只活着的 `app.routine`。
   *
   * 判据刻意**只**看 `routine_task_id` 为空的那批：有缓存列的行不拿 `inspect()` 再核一遍——每档跑完那一列会被
   * 换成新的一只，拿它当判据会周期性误报。缓存列为空、`inspect()` 里又找不到活着的任务，才是真的没人叫醒。
   *
   * `inspect()` 读不到（harness 正在关 / 库锁）**不能**算「没有」：那样是把故障变成误报。读不到就把这批计进
   * `unknown`、`items` 留空——与 S-d 那条「读不到就当不知道相位」同一口径。
   */
  async auditAlarms(): Promise<AlarmAuditReport> {
    const schedules = this.deps.db
      .listScheduledTasks({ enabledOnly: true })
      .filter((schedule) => schedule.nextRunAt !== null);
    const unverified = schedules.filter((schedule) => !schedule.routineTaskId);
    let live: Map<string, { id: string; dueAt: number | null }[]> | null = null;
    try {
      live = await this.liveRoutineTasks();
    } catch (error) {
      log.warn('auditing routine alarms failed (this round says nothing about the alarms)', error);
      live = null;
    }
    const items: AlarmAuditItem[] = [];
    let unknown = 0;
    if (live === null) {
      unknown = unverified.length;
    } else {
      for (const schedule of unverified) {
        if ((live.get(schedule.id) ?? []).length > 0) continue;
        items.push({
          id: schedule.id,
          botId: schedule.botId,
          title: schedule.title,
          nextRunAt: schedule.nextRunAt!,
        });
      }
    }
    const report: AlarmAuditReport = { checkedAt: this.deps.now(), total: schedules.length, items, unknown };
    this.alarmAudit = report;
    if (items.length > 0) {
      log.warn(
        `${items.length} enabled schedule(s) have no live ${ROUTINE_TASK_NAME}: ` +
          items.map((item) => `${item.id}@${item.nextRunAt}`).join(', '),
      );
    }
    return report;
  }

  /**
   * 上一轮自检的结果。`/health` 每轮只读这里：请求路径上不 await harness、不开库。
   *
   * 谁刷它：`src/runtime/alarm-audit.ts` 的巡检循环（`server.ts` 起的那个 `unref()` 定时器）、以及测试。
   * 刷新**不放进 scheduler.ts 自己**：D175 之后这里一个进程定时器都没有（`test/routine-durable.test.ts` 的 E 用例）。
   */
  alarmHealth(): AlarmAuditReport {
    return this.alarmAudit;
  }

  private async doEnsureRoutines(force: boolean): Promise<number> {
    const schedules = this.deps.db
      .listScheduledTasks({ enabledOnly: true })
      .filter((schedule) => schedule.nextRunAt !== null);
    if (schedules.length === 0) return 0;
    // 上一轮的失败不留在这一轮里：`armRoutine()` 只信本轮写下的原因。
    for (const schedule of schedules) this.ensureFailures.delete(schedule.id);
    const live = await this.liveRoutineTasks();
    let rearmed = 0;
    for (const schedule of schedules) {
      const found = live.get(schedule.id) ?? [];
      const keep = force ? undefined : pickRoutine(found, schedule.nextRunAt!);
      for (const task of found) {
        if (keep && task.id === keep.id) continue;
        await this.abortRoutineTask(task.id, schedule.id);
      }
      if (keep) {
        this.deps.db.setRoutineTaskId(schedule.id, keep.id);
        continue;
      }
      try {
        await this.createRoutineTask(schedule);
        rearmed += 1;
      } catch (error) {
        // 建不出来不能把别的计划拖下水：这一只下一轮（或下一次启动）再试，日志里看得到原因。
        // 同一条原因也记下来——`resume()` / `create()` 靠它把失败说给调用方（不能只留在日志里）。
        this.ensureFailures.set(schedule.id, messageOf(error));
        log.warn(`creating the routine task of schedule ${schedule.id} failed`, error);
      }
    }
    return rearmed;
  }

  /** 活着的 `app.routine`，按计划分组，id 升序（= 创建顺序）。 */
  private async liveRoutineTasks(): Promise<Map<string, { id: string; dueAt: number | null }[]>> {
    const grouped = new Map<string, { id: string; dueAt: number | null }[]>();
    const inspection = await this.deps.harness().inspect(bgCtx);
    for (const item of inspection.tasks) {
      const record = item.record;
      if (record.kind !== ROUTINE_TASK_NAME) continue;
      const scheduleId = (record.input as { scheduleId?: unknown } | undefined)?.scheduleId;
      if (typeof scheduleId !== 'string' || !scheduleId) continue;
      const checkpoint = (record.state as { checkpoint?: { dueAt?: unknown } }).checkpoint;
      const dueAt = typeof checkpoint?.dueAt === 'number' && Number.isFinite(checkpoint.dueAt) ? checkpoint.dueAt : null;
      const list = grouped.get(scheduleId) ?? [];
      list.push({ id: String(record.id), dueAt });
      grouped.set(scheduleId, list);
    }
    for (const list of grouped.values()) list.sort((left, right) => Number(left.id) - Number(right.id));
    return grouped;
  }

  /** 建一只闹钟，owner 是该 Bot 的 DM、`background: true`（不挡对话、不被「全部停止」的会话 abort 牵连）。 */
  private async createRoutineTask(schedule: ScheduledTask): Promise<string> {
    if (!this.deps.store.getBot(schedule.botId)) {
      throw new Error(`所属 Bot「${schedule.botId}」不存在`);
    }
    const dm = await this.deps.ensureDmThread(schedule.botId);
    const id = await this.deps.harness().commit(async (tx) => {
      const created = await tx.createTask(
        this.deps.routineTask(),
        { scheduleId: schedule.id } as RoutineInput,
        { ownership: { kind: 'conversation' }, conversationId: dm.id, background: true },
      );
      return String(created);
    }, bgCtx);
    this.deps.db.setRoutineTaskId(schedule.id, id);
    return id;
  }

  /** abort 一只闹钟，并把缓存列里属于它的那个值清掉（不是它就不动，别把刚认领的那只抹了）。 */
  private async abortRoutineTask(routineTaskId: string, scheduleId: string): Promise<void> {
    try {
      await this.deps.harness().abortTask(Number(routineTaskId) as TaskId, bgCtx);
    } catch (error) {
      log.warn(`aborting routine task ${routineTaskId} of schedule ${scheduleId} failed`, error);
    }
    const row = this.deps.db.getScheduledTask(scheduleId);
    if (row && row.routineTaskId === routineTaskId) this.deps.db.setRoutineTaskId(scheduleId, null);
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
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }

    const enabled = input.enabled !== false;
    const nextRunAt = enabled ? computeNextRunAt(spec, now) : null;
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
    const armed = await this.armRoutine(schedule);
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
      this.syncRoutine(updated);
      return { ok: true, schedule: updated };
    }
    // **等**这次 `ensureRoutines()`（不是 `void`）：`pause()` 已经把闹钟 abort 了，这次 ensure 万一抛错
    // （DM 建不出、harness 正在关、库锁），返回 `ok` 就等于「已启用、其实没人叫醒」。
    const armed = await this.armRoutine(updated);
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

  /**
   * 计划行改了之后把闹钟对齐（S-d）：停用 → abort 并清列；启用 → 确保一只、下次时间变了就换一只。
   *
   * 得换而不是等：睡着的那只只在自己的 `dueAt` 醒，`update()` 把下次时间改**更近**的话，原来那只要到旧的
   * `dueAt` 才会醒 —— 中间那几档就漏了。
   */
  private syncRoutine(schedule: ScheduledTask): void {
    if (!schedule.enabled || schedule.nextRunAt === null) {
      if (schedule.routineTaskId) void this.abortRoutineTask(schedule.routineTaskId, schedule.id);
      return;
    }
    void this.ensureRoutines().catch((error) => log.warn('ensuring routine tasks failed', error));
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
    if (existing.routineTaskId) await this.abortRoutineTask(existing.routineTaskId, id);
    this.deps.db.deleteScheduledTask(id);
    this.deps.publish(existing.botId, undefined, id);
    return { ok: true, message: `已删除定时任务「${existing.title}」（#${id}）。` };
  }

  async deleteForBot(botId: string): Promise<number> {
    const tasks = this.deps.db.listScheduledTasks({ botId });
    for (const item of tasks) {
      if (item.routineTaskId) await this.abortRoutineTask(item.routineTaskId, item.id);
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
    if (!this.deps.store.getBot(existing.botId)) {
      return { ok: false, message: `所属 Bot「${existing.botId}」不存在` };
    }

    // 手动「立即运行」不碰正在睡的闹钟（S-d）：它那一档由 `running_run_id` 与唯一索引挡住重叠，
    // 下一次醒来会发现「上一次还在跑」而记一行 `overlap`。
    const launched = await this.launchRun(existing, 'manual', this.deps.now());
    if (launched.ok === false) return launched;
    return launched;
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
    options: { slot?: number } = {},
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
    };

    // 插 `running` 行 + 推进 `next_run_at` + 拿 `running_run_id` 是一步（BEGIN IMMEDIATE）。撞上同一槽位 = 这个
    // 时间点已经有人认领了：**不再 createTask**，也不再写第二行。
    const claim = this.deps.db.claimScheduledRunSlot({ run, nextRunAt, enabled, now: nowMs });
    if (claim.claimed === false) {
      return { ok: false, message: `定时任务「${schedule.title}」的这个时间点已经认领过了，这次没有启动` };
    }
    const activeRun = claim.run;
    const lockedSchedule = claim.schedule;
    this.deps.publish(lockedSchedule.botId, lockedSchedule);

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
      };
      const runtimeTaskId = await this.deps.harness().commit(async (tx) => {
        const id = await tx.createTask(this.deps.workTask(), runInput, {
          ownership: { kind: 'conversation' },
          conversationId: dm.id,
          background: true,
        });
        return String(id);
      }, bgCtx);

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
          const errText = '进程重启或异常退出导致本次定时运行中断';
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
