/**
 * 定时任务的**网关**（S-h 之后只剩外观）：三个文件的分工与规格 §4 一致——
 * `routine-task.ts`（`app.routine` 的 `wait` / `check` 相位）、`routine-service.ts`（CRUD / ensure / 到点判定 /
 * 开跑 / 启动对账）、`routine-delivery.ts`（卡片 / 叫醒 / 静默判定 / 运行行收尾）。
 *
 * 这里只留：构造、`now` / `timeoutMinFor` / `publish`（三个文件都要用时钟和事件，集中放才不会各写一份）、
 * 公开方法的一行转发、以及投递那三个薄口。
 *
 * 网关的公开面在这些刀里没有变：`platform.ts` 里那组定时任务转发与既有测试的 import 都不用改。
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import {
  type Conversation,
  type Harness,
  type TaskId,
} from '@earendil-works/pi-durable';
import { DEFAULTS } from '../config.js';
import type { BotDb } from '../db.js';
import { resolveSettings } from '../domain/settings.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig, ModelRef, ScheduledTask, ScheduledTaskRun, ThinkingLevel } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { EventBus } from './events.js';
import type { ModelManager } from './models.js';
import type { RoutineCompletion } from './routines/outcome.js';
import { RoutineDelivery } from './routines/delivery.js';
import type { ScheduledRunDelivery } from './routines/delivery.js';
import { shouldDeliverRunResult } from './routines/delivery.js';
import { resolveRoutineExecutionModel } from './routines/model.js';
import { RoutineService, shortId } from './routines/service.js';
import type {
  AlarmAuditReport,
  CreateScheduledTaskInput,
  UpdateScheduledTaskPatch,
} from './routines/service.js';
import { settleRoutine, type RoutineSettleInput, type RoutineSettleResult } from './routines/settle.js';
import { RoutineTaskDefinition, type RoutineTask } from './routines/task.js';
import { scheduledRunClock } from './work-kind.js';
import { renderRoutineExecutionPrompt, type WorkTask } from './work-task.js';

export { scheduledRunClock };

// 投递半边在 S-h 第一刀搬去了 `routine-delivery.ts`（规格 §4 的第 1 步）。这三个名字是它的公开面，
// **在这里再导出**：`platform.ts` 与既有测试都还从 `scheduler.js` 取，签名与取值不变。
export { shouldDeliverRunResult } from './routines/delivery.js';
export type { ScheduledRunDelivery } from './routines/delivery.js';
// 计划与闹钟那一半（第二刀）搬去了 `routine-service.ts`；常量与 `app.routine` 的定义在 `routine-task.ts`（第三刀）。
// 下面这些都是它们的公开面，**在这里再导出**：`platform.ts`、`services.ts`、`routes/`、既有测试的 import 都不变。
export { RoutineService } from './routines/service.js';
export type {
  AlarmAuditItem,
  AlarmAuditReport,
  CreateScheduledTaskInput,
  RoutineServiceDeps,
  UpdateScheduledTaskPatch,
} from './routines/service.js';
export {
  MAX_CONCURRENT_SCHEDULED_RUNS,
  RESTART_CATCHUP_GRACE_MS,
  ROUTINE_GATE_RETRY_MS,
  ROUTINE_TASK_NAME,
  WATCH_CHECK_SLICE_MS,
} from './routines/task.js';
export type { RoutineCheckpoint, RoutineInput, RoutineTask, RoutineTaskDeps } from './routines/task.js';

const log = createLogger('scheduler');
const bgCtx = BACKGROUND_CONTEXT;

/** `timeoutMin` 的毫秒版，下限 1 分钟。 */
export function runTimeoutMs(timeoutMin: number): number {
  return Math.max(1, timeoutMin) * 60_000;
}

export interface SchedulerDeps {
  db: BotDb;
  store: DomainStore;
  events: EventBus;
  models?: ModelManager;
  customAcpPath?: string;
  harness: () => Harness;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  ensureHome: (botId: string) => string;
  subscribe: (conversationId: string) => () => void;
  unsubscribe?: (conversationId: string) => void;
  archiveThread: (conversationId: string, archived: boolean) => Promise<void>;
  refreshBeforeDispatch: (conversationId: string) => Promise<void>;
  liveFailure: (conversationId: string) => Promise<string | undefined>;
  createTaskWorkerConversation: (input: {
    botId: string;
    boardTaskId: string;
    title: string;
    depth: number;
    runtimeTaskId: TaskId;
    fresh?: boolean;
    model?: ModelRef;
    modelName?: string;
    thinkingLevel?: ThinkingLevel;
  }) => Promise<{ conversationId: string; created: boolean }>;
  abortConversation: (conversationId: string) => Promise<void>;
  /**
   * `app.work`（G4b-wire 起定时运行跑在它上面）。每次 `createTask` 现取：定义由 `Platform.start()` 建出来，
   * 构造 `SchedulerService` 时还不存在。
   */
  workTask: () => WorkTask;
  now?: () => number;
  minEveryMs?: number;
  isAcpBot?: (botId: string) => boolean;
  /** 完成 journal 的统一写入口（platform-wiring 注入 Platform.appendJournal）；缺省时 delivery 走 appendJournalLine。 */
  appendJournal?: (input: { botId: string; text: string; src: string }) => boolean;
  deliverAcpRoutineWake?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
  }) => Promise<void> | void;
  runAcpWatchCheck?: (input: {
    conversationId: string;
    botId: string;
    scheduleId: string;
    checkRunId: string;
    title: string;
    prompt: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<{
    status: 'completed' | 'failed' | 'timeout' | 'cancelled';
    text: string;
    error?: string;
    routineCompletion?: RoutineCompletion;
  }>;
}

export class SchedulerService {

  private running = false;
  /** 投递半边（卡片 / 叫醒 / 运行行收尾 / 静默判定）。 */
  private readonly delivery: RoutineDelivery;
  /** S-d：每只启用计划一只的闹钟（长期 `sleeping`）。 */
  readonly routineTask: RoutineTask;
  /** 到点判定 / 计划与闹钟那一半（`routine-service.ts`）。 */
  private readonly service: RoutineService;

  constructor(private readonly deps: SchedulerDeps) {
    // 依赖一律**晚绑定**：`SchedulerDeps` 是调用方手里的那个对象，测试会在构造之后把它上面的 `harness` 之类换掉
    // （`test/scheduler-alarm-health.test.ts` 的 `withBrokenHarness`）。快照一份引用就等于绕过那次替换，
    // 换来的失败是「故障被静默吞掉」——正是那些用例要钉的东西。
    // 同上：delivery 的回调必须指向「这个 scheduler」，不是构造时的一份复制。
    // oxlint-disable-next-line typescript/no-this-alias -- late-bound gateway keeps test stubs working
    const gateway = this;
    this.delivery = new RoutineDelivery({
      db: deps.db,
      store: deps.store,
      ensureDmThread: deps.ensureDmThread,
      subscribe: deps.subscribe,
      refreshBeforeDispatch: deps.refreshBeforeDispatch,
      deliverAcpRoutineWake: (input) => gateway.deps.deliverAcpRoutineWake?.(input),
      // 晚绑定同上：读的是调用方手里那个 deps 的当前值；缺省 undefined → delivery 走 appendJournalLine 原路。
      get appendJournal() {
        return gateway.deps.appendJournal;
      },
      now: () => this.now(),
      settleWorkRun: (info) => this.settleWorkRun(info),
    });
    this.service = new RoutineService({
      get db() {
        return gateway.deps.db;
      },
      get store() {
        return gateway.deps.store;
      },
      get models() {
        return gateway.deps.models;
      },
      get customAcpPath() {
        return gateway.deps.customAcpPath;
      },
      get ensureDmThread() {
        return gateway.deps.ensureDmThread;
      },
      get workTask() {
        return gateway.deps.workTask;
      },
      get minEveryMs() {
        return gateway.deps.minEveryMs;
      },
      harness: () => gateway.deps.harness(),
      // 晚一步建出来：`ensureRoutines()` 要的是**定义**，而定义在下一个语句里才有。
      routineTask: () => gateway.routineTask,
      settleWorkRun: (info) => gateway.settleWorkRun(info),
      notifyOwningBot: (info, ctx) => gateway.delivery.notifyOwningBot(info, ctx),
      deliverRunResult: (info, ctx) => gateway.delivery.deliverRunResult(info, ctx),
      now: () => gateway.now(),
      publish: (botId, schedule, deletedId) => gateway.publish(botId, schedule, deletedId),
      timeoutMinFor: (botId) => gateway.timeoutMinFor(botId),
    });
    this.routineTask = new RoutineTaskDefinition({
      get db() {
        return gateway.deps.db;
      },
      get store() {
        return gateway.deps.store;
      },
      get createTaskWorkerConversation() {
        return gateway.deps.createTaskWorkerConversation;
      },
      get liveFailure() {
        return gateway.deps.liveFailure;
      },
      get isAcpBot() {
        return gateway.deps.isAcpBot;
      },
      get abortConversation() {
        return gateway.deps.abortConversation;
      },
      get runAcpWatchCheck() {
        return gateway.deps.runAcpWatchCheck;
      },
      harness: () => gateway.deps.harness(),
      now: () => gateway.now(),
      publish: (botId, schedule, deletedId) => gateway.publish(botId, schedule, deletedId),
      timeoutMinFor: (botId) => gateway.timeoutMinFor(botId),
      shortId,
      shouldDeliverRunResult,
      launchRun: (schedule, trigger, nowMs, options) => gateway.service.launchRun(schedule, trigger, nowMs, options),
      writeRestartMiss: (schedule, now) => gateway.service.writeRestartMiss(schedule, now),
      recordOverlapSkip: (schedule, now) => gateway.service.recordOverlapSkip(schedule, now),
      specOf: (schedule) => gateway.service.specOf(schedule),
      deliverRunResult: (info, ctx) => gateway.delivery.deliverRunResult(info, ctx),
      renderRoutineExecutionPrompt,
      resolveExecutionModel: (schedule) => {
        const bot = gateway.deps.store.getBot(schedule.botId);
        if (!bot) return { ok: false, message: `所属 Bot「${schedule.botId}」不存在` };
        return resolveRoutineExecutionModel({
          bot,
          schedule,
          models: gateway.deps.models,
          customAcpPath: gateway.deps.customAcpPath,
        });
      },
    }).task;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private publish(botId: string, schedule?: ScheduledTask, deletedId?: string): void {
    this.deps.events.publish({
      type: 'schedule',
      data: { botId, ...(schedule ? { schedule } : {}), ...(deletedId ? { deletedId } : {}) },
    });
  }

  private timeoutMinFor(botId: string): number {
    const raw = Number(resolveSettings(botId).values['runtime.taskTimeoutMin']);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULTS.taskTimeoutMin;
  }

  /**
   * S-d：启动时**只认领**，不补跑。
   *
   * 第一件事是把每只启用的计划对上一只活着的 `app.routine`（`ensureRoutines`）；之后没有进程定时器了——叫醒完全靠
   * 那些 durable 任务的 `sleepUntil`。窗口期里没到期的计划因此不会被“第一次启动”的那一下额外跑一遍。
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.ensureRoutines().catch((error) => log.warn('ensuring routine tasks failed', error));
  }

  /**
   * Whether the wake loop is armed — `/health?deep=1` reports it (G-6).
   *
   * A **flag**, not "did something happen in the last N seconds": a running scheduler with nothing due has no
   * wake-up scheduled at all, and an idle-but-healthy scheduler must not read as `down`. Since S-d the clock is the
   * durable `app.routine` tasks, which survive the process; this flag only says "the service is meant to schedule".
   */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * 关掉这层“服务在调度”的标记。**不 abort 任何 `app.routine`**：那些任务就是要跨重启活下来的（S-d 的全部意义），
   * 下一次启动会把它们认领回来。
   */
  stop(): void {
    this.running = false;
  }

  // —— 认领 / 自检 / CRUD / 对账：实现都在 `routine-service.ts`，这里一行转发（公开面不变）——

  ensureRoutines(options: { force?: boolean } = {}): Promise<number> {
    return this.service.ensureRoutines(options);
  }

  pokeRoutines(): Promise<number> {
    return this.service.pokeRoutines();
  }

  auditAlarms(): Promise<AlarmAuditReport> {
    return this.service.auditAlarms();
  }

  alarmHealth(): AlarmAuditReport {
    return this.service.alarmHealth();
  }

  list(botId?: string): ScheduledTask[] {
    return this.service.list(botId);
  }

  get(id: string): ScheduledTask | undefined {
    return this.service.get(id);
  }

  listRuns(scheduleId: string, limit = 30): ScheduledTaskRun[] {
    return this.service.listRuns(scheduleId, limit);
  }

  getRun(runId: string): ScheduledTaskRun | undefined {
    return this.service.getRun(runId);
  }

  create(
    input: CreateScheduledTaskInput,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.service.create(input);
  }

  update(
    id: string,
    patch: UpdateScheduledTaskPatch,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.service.update(id, patch, actorBotId);
  }

  pause(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.service.pause(id, actorBotId);
  }

  resume(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.service.resume(id, actorBotId);
  }

  cancelCurrentRun(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask; message: string } | { ok: false; message: string }> {
    return this.service.cancelCurrentRun(id, actorBotId);
  }

  delete(id: string, actorBotId?: string): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
    return this.service.delete(id, actorBotId);
  }

  deleteForBot(botId: string): Promise<number> {
    return this.service.deleteForBot(botId);
  }

  triggerNow(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun } | { ok: false; message: string }> {
    return this.service.triggerNow(id, actorBotId);
  }

  reconcileScheduledTasks(): Promise<{ recoveredRuns: number; advancedSchedules: number }> {
    return this.service.reconcileScheduledTasks();
  }

  /**
   * 「让它跟进」：把一条**已经直投**的运行变成一次叫醒（S-a §2.2）。
   *
   * 幂等不在路由层：`requestId` 还是 `sched-notify:<runId>`，重试撞上已有提交不会再叫醒第二次，`woken_at`
   * 也只是把“已经叫过”这个事实写下来。卡片没写上（`notified_at` 为 null，包括静默的运行）就 409：此时没有
   * 任何东西可以让 Bot 跟进。
   */
  async followScheduledRun(
    scheduleId: string,
    runId: string,
  ): Promise<{ ok: true } | { ok: false; status: 404 | 409 | 500; message: string }> {
    const schedule = this.deps.db.getScheduledTask(scheduleId);
    if (!schedule) return { ok: false, status: 404, message: '定时任务不存在' };
    const run = this.deps.db.getScheduledTaskRun(runId);
    if (!run || run.scheduleId !== scheduleId) return { ok: false, status: 404, message: '运行记录不存在' };
    if (run.notifiedAt === null) return { ok: false, status: 409, message: '这次没有送到聊天，不能跟进' };
    if (run.wokenAt) return { ok: true };

    const woke = await this.delivery.submitWake(
      {
        scheduleId,
        runId,
        botId: schedule.botId,
        title: schedule.title,
        scheduleSummary: schedule.scheduleSummary,
        trigger: run.trigger,
        workerConversationId: run.workerConversationId ?? '',
        status: run.status,
        result: run.result,
        error: run.error,
      },
      bgCtx,
    );
    if (!woke) return { ok: false, status: 500, message: '没能让它跟进' };
    return { ok: true };
  }

  /**
   * 调度账的收尾，一个口。
   *
   * `settleRoutine` 自带 `BEGIN IMMEDIATE`，**调用方不能包事务**（嵌进去会报
   * `cannot start a transaction within a transaction`）：调用前这一段必须已经落盘（`apply` 或旧路径的
   * `upsertScheduledTaskRun`）。新路径（`app.work` 的 `report`）也从这里结，`Platform` 的
   * `delivery.routine` 适配器只转调这一句。
   */
  async settleWorkRun(info: RoutineSettleInput): Promise<RoutineSettleResult> {
    return settleRoutine(info, {
      db: this.deps.db,
      now: () => this.now(),
      publish: (botId, schedule, deletedId) => this.publish(botId, schedule, deletedId),
      archiveThread: this.deps.archiveThread,
      unsubscribe: this.deps.unsubscribe,
    });
  }

  /**
   * 通知这一半（静默判定 + 卡片 / 叫醒 + journal 一句）：实现在 `routine-delivery.ts`，这里一行转发。
   *
   * `Platform` 的 `delivery.routine` 适配器与 `test/routine-delivery.test.ts` 都调这一个名字，签名不变。
   */
  async deliverRunResult(info: ScheduledRunDelivery, ctx: Context = bgCtx): Promise<void> {
    await this.delivery.deliverRunResult(info, ctx);
  }
}
