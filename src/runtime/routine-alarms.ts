import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Conversation, Harness, TaskId } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { ScheduledTask } from '../domain/types.js';
import { createLogger } from '../log.js';
import {
  ROUTINE_TASK_NAME,
  pickRoutine,
  type RoutineInput,
  type RoutineTask,
} from './routine-task.js';

const log = createLogger('scheduler');
const bgCtx = BACKGROUND_CONTEXT;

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

export interface RoutineAlarmsDeps {
  db: BotDb;
  store: DomainStore;
  harness: () => Harness;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  routineTask: () => RoutineTask;
  now: () => number;
}

/** `app.routine` 闹钟的认领（ensure）、武装、对齐与自检（S-d / D175）。 */
export class RoutineAlarms {
  constructor(private readonly deps: RoutineAlarmsDeps) {}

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
  async armRoutine(schedule: ScheduledTask): Promise<{ error?: string }> {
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

  /**
   * 计划行改了之后把闹钟对齐（S-d）：停用 → abort 并清列；启用 → 确保一只、下次时间变了就换一只。
   *
   * 得换而不是等：睡着的那只只在自己的 `dueAt` 醒，`update()` 把下次时间改**更近**的话，原来那只要到旧的
   * `dueAt` 才会醒 —— 中间那几档就漏了。
   */
  syncRoutine(schedule: ScheduledTask): void {
    if (!schedule.enabled || schedule.nextRunAt === null) {
      if (schedule.routineTaskId) void this.abortRoutineTask(schedule.routineTaskId, schedule.id);
      return;
    }
    void this.ensureRoutines().catch((error) => log.warn('ensuring routine tasks failed', error));
  }

  /** abort 一只闹钟，并把缓存列里属于它的那个值清掉（不是它就不动，别把刚认领的那只抹了）。 */
  async abortRoutineTask(routineTaskId: string, scheduleId: string): Promise<void> {
    try {
      await this.deps.harness().abortTask(Number(routineTaskId) as TaskId, bgCtx);
    } catch (error) {
      log.warn(`aborting routine task ${routineTaskId} of schedule ${scheduleId} failed`, error);
    }
    const row = this.deps.db.getScheduledTask(scheduleId);
    if (row && row.routineTaskId === routineTaskId) this.deps.db.setRoutineTaskId(scheduleId, null);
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
}
