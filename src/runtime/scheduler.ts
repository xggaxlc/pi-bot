/**
 * 定时任务的**网关**（S-h 之后只剩外观）：三个文件的分工与规格 §4 一致——
 * `routine-task.ts`（`app.routine` 的 `wait` / `check` 相位）、`routine-service.ts`（CRUD / ensure / 到点判定 /
 * 开跑 / 启动对账）、`routine-delivery.ts`（卡片 / 叫醒 / 静默判定 / 运行行收尾）。
 *
 * 这里只留：构造、`now` / `timeoutMinFor` / `publish`（三个文件都要用时钟和事件，集中放才不会各写一份）、
 * 公开方法的一行转发、投递那三个薄口、以及**旧定义** `app.scheduled_run`（`defineRunTask`，只给在途任务收尾）。
 *
 * 网关的公开面在这些刀里没有变：`platform.ts` 里那组定时任务转发与既有测试的 import 都不用改。
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord';
import {
  defineTask,
  type Conversation,
  type EntryRecord,
  type Harness,
  type SettledSubmissionRecord,
  type Task,
  type TaskId,
} from '@earendil-works/pi-durable';
import { DEFAULTS } from '../config.js';
import type { BotDb } from '../db.js';
import { resolveSettings } from '../domain/settings.js';
import type { DomainStore } from '../domain/store.js';
import type { ScheduledRunStatus, ScheduledTask, ScheduledTaskRun } from '../domain/types.js';
import { createLogger } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from './ids.js';
import { lastAssistantText } from './session-probe.js';
import { RoutineDelivery } from './routine-delivery.js';
import type { ScheduledRunDelivery } from './routine-delivery.js';
import { shouldDeliverRunResult } from './routine-delivery.js';
import { RoutineService, shortId } from './routine-service.js';
import type {
  AlarmAuditReport,
  CreateScheduledTaskInput,
  UpdateScheduledTaskPatch,
} from './routine-service.js';
import { settleRoutine, type RoutineSettleInput, type RoutineSettleResult } from './routine-settle.js';
import { RoutineTaskDefinition, type RoutineTask } from './routine-task.js';
import { renderRoutineExecutionPrompt, type WorkTask } from './work-task.js';

// 投递半边在 S-h 第一刀搬去了 `routine-delivery.ts`（规格 §4 的第 1 步）。这三个名字是它的公开面，
// **在这里再导出**：`platform.ts` 与既有测试都还从 `scheduler.js` 取，签名与取值不变。
export { shouldDeliverRunResult } from './routine-delivery.js';
export type { ScheduledRunDelivery } from './routine-delivery.js';
// 计划与闹钟那一半（第二刀）搬去了 `routine-service.ts`；常量与 `app.routine` 的定义在 `routine-task.ts`（第三刀）。
// 下面这些都是它们的公开面，**在这里再导出**：`platform.ts`、`services.ts`、`routes/`、既有测试的 import 都不变。
export { RoutineService } from './routine-service.js';
export type {
  AlarmAuditItem,
  AlarmAuditReport,
  CreateScheduledTaskInput,
  RoutineServiceDeps,
  UpdateScheduledTaskPatch,
} from './routine-service.js';
export {
  MAX_CONCURRENT_SCHEDULED_RUNS,
  RESTART_CATCHUP_GRACE_MS,
  ROUTINE_GATE_RETRY_MS,
  ROUTINE_TASK_NAME,
  WATCH_CHECK_SLICE_MS,
} from './routine-task.js';
export type { RoutineCheckpoint, RoutineInput, RoutineTask, RoutineTaskDeps } from './routine-task.js';

const log = createLogger('scheduler');
const bgCtx = BACKGROUND_CONTEXT;

export interface ScheduledRunInput {
  scheduleId: string;
  runId: string;
  botId: string;
  title: string;
  prompt: string;
  scheduleSummary: string;
  timezone: string;
  trigger: 'scheduled' | 'manual';
  timeoutMin: number;
  [key: string]: JsonValue;
}

type ScheduledRunCheckpoint =
  | { phase: 'open' }
  | {
      phase: 'run';
      workerConversationId: string;
      /**
       * 这一次开始等待的时刻（S-c 落盘）。重启后按它算剩余，不再从 0 数。
       * **旧的 checkpoint 没有这两个字段**：发布前就开着的运行由 `scheduledRunClock()` 补写一次，之后不再加时。
       */
      startedAt?: number;
      /** `startedAt + timeoutMin * 60_000`。算剩余仍以 `startedAt` 为准，这一份只是让 checkpoint 自解释。 */
      deadlineAt?: number;
    }
  | {
      phase: 'report';
      workerConversationId: string;
      status: ScheduledRunStatus;
      result: string;
      error: string;
      turns?: number;
      cost?: number;
    };

/** `timeoutMin` 的毫秒版，下限 1 分钟——`run` 相位一直用这个式子。 */
export function runTimeoutMs(timeoutMin: number): number {
  return Math.max(1, timeoutMin) * 60_000;
}

/**
 * 一条 `app.scheduled_run` 还剩多少墙钟（S-c）——按**落盘的起始时刻**算，不再靠一个随进程消失的计时器。
 *
 * - `startedAt` 的来源，从可信到兜底：参数里的 `checkpoint.startedAt` → 库里这一行的 `startedAt`（`fallbackStartedAt`，
 *   本项发布之前就开着的运行靠它拿到**真实起始时刻**，而不是重启时刻）→ `now`（行也没了，只能重新满窗）。
 * - `stamped: true` = 这份 checkpoint 没有 `startedAt` / `deadlineAt`。调用方必须先把返回的 `startedAt` / `deadlineAt`
 *   commit 掉再进入等待，而且**只写这一次**：补写第二次就等于每次重启都续一轮，正是本项要修的 bug。
 * - `timeoutMs` 是硬上限：`deadlineAt` 比 `startedAt + timeoutMs` 还远（脏数据 / 手改过的库）时按后者算。
 * - 时钟回拨把 `startedAt` 留在未来时，已用时间按 0 算（`remainingMs` 封顶 `timeoutMs`），不会因为时钟倒退把墙钟拉长。
 * - 已经过点：`remainingMs === 0`，调用方直接按超时收尾——不补跑、不重新 `submit`。
 */
export function scheduledRunClock(
  checkpoint: { startedAt?: number; deadlineAt?: number },
  timeoutMs: number,
  now: number,
  fallbackStartedAt?: number,
): { startedAt: number; deadlineAt: number; remainingMs: number; stamped: boolean } {
  const hasStart = typeof checkpoint.startedAt === 'number' && Number.isFinite(checkpoint.startedAt);
  const fallback =
    typeof fallbackStartedAt === 'number' && Number.isFinite(fallbackStartedAt) && fallbackStartedAt > 0
      ? fallbackStartedAt
      : now;
  const startedAt = hasStart ? checkpoint.startedAt! : fallback;
  const ceiling = startedAt + timeoutMs;
  const hasDeadline = typeof checkpoint.deadlineAt === 'number' && Number.isFinite(checkpoint.deadlineAt);
  const deadlineAt = hasDeadline ? Math.min(checkpoint.deadlineAt!, ceiling) : ceiling;
  const remainingMs = Math.min(Math.max(deadlineAt - now, 0), timeoutMs);
  return { startedAt, deadlineAt, remainingMs, stamped: !hasStart || !hasDeadline };
}

export type ScheduledRunTask = Task<
  ScheduledRunInput,
  ScheduledRunCheckpoint,
  { status: ScheduledRunStatus },
  object
>;

export interface SchedulerDeps {
  db: BotDb;
  store: DomainStore;
  events: EventBus;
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
  }) => Promise<{ conversationId: string; created: boolean }>;
  abortConversation: (conversationId: string) => Promise<void>;
  /**
   * `app.work`（G4b-wire 起定时运行跑在它上面）。每次 `createTask` 现取：定义由 `Platform.start()` 建出来，
   * 构造 `SchedulerService` 时还不存在。旧定义 `runTask` 仍注册着，只服务在途的 `app.scheduled_run`。
   */
  workTask: () => WorkTask;
  now?: () => number;
  minEveryMs?: number;
}

async function extractRunStatsAndAnswer(
  settled: SettledSubmissionRecord | undefined,
  readExact: ((entryId: EntryRecord['id']) => Promise<readonly EntryRecord[]>) | undefined,
  listAll: (() => Promise<readonly EntryRecord[]>) | undefined,
): Promise<{ answer: string; turns?: number; cost?: number }> {
  let answer = '';
  if (settled?.status === 'done' && settled.answer !== undefined && readExact) {
    const exactItems = await readExact(settled.answer);
    answer = lastAssistantText(exactItems[0]?.model ?? []);
  }

  let turns = 0;
  let cost = 0;
  let hasCost = false;
  if (listAll) {
    const records = await listAll();
    for (const record of records) {
      for (const msg of record.model ?? []) {
        if (msg.role !== 'assistant') continue;
        turns += 1;
        const usage = (msg as { usage?: { cost?: { total?: unknown } } }).usage;
        const total = usage?.cost?.total;
        if (typeof total === 'number' && Number.isFinite(total)) {
          cost += total;
          hasCost = true;
        }
      }
      if (!answer.trim()) {
        const candidate = lastAssistantText(record.model ?? []);
        if (candidate.trim()) answer = candidate;
      }
    }
  }

  return {
    answer: answer.trim(),
    turns: turns > 0 ? turns : undefined,
    cost: hasCost ? cost : undefined,
  };
}

export class SchedulerService {

  private running = false;
  /** 投递半边（卡片 / 叫醒 / 运行行收尾 / 静默判定）。构造在前，`runTask` 的相位会用到它。 */
  private readonly delivery: RoutineDelivery;
  readonly runTask: ScheduledRunTask;
  /** S-d：每只启用计划一只的闹钟（长期 `sleeping`）。 */
  readonly routineTask: RoutineTask;
  /** 到点判定 / 计划与闹钟那一半（`routine-service.ts`）。 */
  private readonly service: RoutineService;

  constructor(private readonly deps: SchedulerDeps) {
    // 依赖一律**晚绑定**：`SchedulerDeps` 是调用方手里的那个对象，测试会在构造之后把它上面的 `harness` 之类换掉
    // （`test/scheduler-alarm-health.test.ts` 的 `withBrokenHarness`）。快照一份引用就等于绕过那次替换，
    // 换来的失败是「故障被静默吞掉」——正是那些用例要钉的东西。
    // 同上：delivery 的回调必须指向「这个 scheduler」，不是构造时的一份复制。
    // oxlint-disable-next-line typescript/no-this-alias
    const gateway = this;
    this.delivery = new RoutineDelivery({
      db: deps.db,
      store: deps.store,
      ensureDmThread: deps.ensureDmThread,
      subscribe: deps.subscribe,
      refreshBeforeDispatch: deps.refreshBeforeDispatch,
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
    }).task;
    this.runTask = this.defineRunTask();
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

  private defineRunTask(): ScheduledRunTask {
    return defineTask<ScheduledRunInput, ScheduledRunCheckpoint, { status: ScheduledRunStatus }, object>({
      name: 'app.scheduled_run',
      version: 1,
      initial: () => ({ phase: 'open' }),
      phases: {
        open: async (task, runtime, ctx) => {
          const bot = this.deps.store.getBot(task.input.botId);
          if (!bot) {
            await this.delivery.finalizeRun(
              {
                scheduleId: task.input.scheduleId,
                runId: task.input.runId,
                botId: task.input.botId,
                title: task.input.title,
                scheduleSummary: task.input.scheduleSummary,
                trigger: task.input.trigger,
                workerConversationId: '',
                status: 'failed',
                result: '',
                error: `所属 Bot「${task.input.botId}」不存在`,
              },
              ctx,
            );
            await runtime.commit(
              () => ({ status: 'terminal', outcome: { status: 'completed', result: { status: 'failed' as ScheduledRunStatus } } }),
              ctx,
            );
            return;
          }

          this.deps.ensureHome(bot.id);
          const { conversationId } = await this.deps.createTaskWorkerConversation({
            botId: bot.id,
            boardTaskId: `sched:${task.input.scheduleId}`,
            title: `[定时] ${task.input.title}`,
            depth: 1,
            runtimeTaskId: runtime.taskId,
          });
          this.deps.subscribe(conversationId);

          const existingRun = this.deps.db.getScheduledTaskRun(task.input.runId);
          if (existingRun) {
            this.deps.db.upsertScheduledTaskRun({
              ...existingRun,
              workerConversationId: conversationId,
              runtimeTaskId: String(runtime.taskId),
            });
          }
          const sched = this.deps.db.getScheduledTask(task.input.scheduleId);
          if (sched) this.publish(sched.botId, sched);

          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: { phase: 'run', workerConversationId: conversationId },
            }),
            ctx,
          );
        },

        run: async (task, runtime, ctx) => {
          const workerCid = task.state.checkpoint.workerConversationId;
          const worker = await runtime.conversation(conversationIdOf(workerCid), ctx);
          if (!worker) {
            await runtime.commit(
              () => ({
                status: 'running',
                checkpoint: {
                  phase: 'report',
                  workerConversationId: workerCid,
                  status: 'failed',
                  result: '',
                  error: `定时任务工作会话 ${workerCid} 不存在`,
                },
              }),
              ctx,
            );
            return;
          }

          // S-c：起始时刻与 deadline 落盘。重启后这里读回的是**真实起始时刻**，不是这次进程启动的时刻。
          // 旧 checkpoint 没有时间戳：拿 run 行（`launchRun` 写的 `startedAt`）当兜底起点，再退到 `now`。
          const timeoutMs = runTimeoutMs(task.input.timeoutMin);
          const runRow = this.deps.db.getScheduledTaskRun(task.input.runId);
          const clock = scheduledRunClock(task.state.checkpoint, timeoutMs, this.now(), runRow?.startedAt);
          /** 到点超时的收尾：abort 执行会话，checkpoint 进 `report` 并带 `status=timeout`。S-c 前后逐字一致。 */
          const timeoutRun = async (): Promise<void> => {
            await this.deps.abortConversation(workerCid);
            await runtime.commit(
              () => ({
                status: 'running',
                checkpoint: {
                  phase: 'report',
                  workerConversationId: workerCid,
                  status: 'timeout' as ScheduledRunStatus,
                  result: '',
                  error: `超过单任务墙钟上限（${task.input.timeoutMin} 分钟）`,
                },
              }),
              ctx,
            );
          };

          // 停摆（或上一轮重启）已经跨过 deadline：不补跑、不重新 submit，直接按超时收尾。
          // 这里不补写起点：checkpoint 马上就要换成 `report`，多写一次没有意义。
          if (clock.remainingMs <= 0) {
            await timeoutRun();
            return;
          }

          if (clock.stamped) {
            await runtime.commit(
              () => ({
                status: 'running',
                checkpoint: {
                  phase: 'run',
                  workerConversationId: workerCid,
                  startedAt: clock.startedAt,
                  deadlineAt: clock.deadlineAt,
                },
              }),
              ctx,
            );
          }

          const triggerLabel =
            task.input.trigger === 'manual'
              ? renderPrompt('events/routine-trigger-manual')
              : renderPrompt('events/routine-trigger-scheduled', { routine: { schedule: task.input.scheduleSummary } });
          let formattedNow = new Date(this.now()).toISOString();
          try {
            formattedNow = new Date(this.now()).toLocaleString('zh-CN', {
              timeZone: task.input.timezone,
              hour12: false,
            });
          } catch {
            // keep ISO fallback
          }

          // 整段执行提示在 md 里（§1.3 #31）：任务正文是 `{{routine.prompt}}`，渲染器不二次扫描。
          const executionPrompt = renderPrompt('events/routine', {
            routine: {
              title: task.input.title,
              trigger: triggerLabel,
              now: formattedNow,
              timezone: task.input.timezone,
              prompt: task.input.prompt,
            },
          });

          const submission = await worker.submit(
            {
              type: 'input',
              content: executionPrompt,
              whenBusy: 'followUp',
              requestId: `sched-exec:${task.input.runId}`,
              entry: {
                kind: 'app.chat',
                data: {
                  author: 'system',
                  text: executionPrompt,
                  at: this.now(),
                },
              },
            },
            ctx,
          );

          let settled: SettledSubmissionRecord | undefined;
          const timedOut = await new Promise<boolean>((resolve) => {
            const disarm = runtime.setTimer(() => resolve(true), clock.remainingMs);
            submission
              .wait(ctx)
              .then((record) => {
                settled = record;
                disarm();
                resolve(false);
              })
              .catch(() => {
                disarm();
                resolve(false);
              });
          });

          if (timedOut) {
            await timeoutRun();
            return;
          }

          const workerConversation = await this.deps.harness().conversation(conversationIdOf(workerCid), ctx);
          const extracted = await extractRunStatsAndAnswer(
            settled,
            workerConversation
              ? async (entryId) => (await workerConversation.entries({ minEntryId: entryId, maxEntryId: entryId }, 1, undefined, ctx)).items
              : undefined,
            workerConversation
              ? async () => (await workerConversation.entries({ order: 'ascending' }, 200, undefined, ctx)).items
              : undefined,
          );
          const failure = await this.deps.liveFailure(workerCid);

          const ok = settled?.status === 'done' && !failure;
          const status: ScheduledRunStatus = ok ? 'completed' : 'failed';
          const error = ok
            ? ''
            : settled && 'reason' in settled && settled.reason
              ? `运行未完成：${String(settled.reason)}${failure ? `（${failure}）` : ''}`
              : failure || '定时任务执行失败';

          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: {
                phase: 'report',
                workerConversationId: workerCid,
                status,
                result: extracted.answer,
                error,
                turns: extracted.turns,
                cost: extracted.cost,
              },
            }),
            ctx,
          );
        },

        report: async (task, runtime, ctx) => {
          const cp = task.state.checkpoint;
          await this.delivery.finalizeRun(
            {
              scheduleId: task.input.scheduleId,
              runId: task.input.runId,
              botId: task.input.botId,
              title: task.input.title,
              scheduleSummary: task.input.scheduleSummary,
              trigger: task.input.trigger,
              workerConversationId: cp.workerConversationId,
              status: cp.status,
              result: cp.result,
              error: cp.error,
              turns: cp.turns,
              cost: cp.cost,
            },
            ctx,
          );
          await runtime.commit(
            () => ({
              status: 'terminal',
              outcome: { status: 'completed', result: { status: cp.status } },
            }),
            ctx,
          );
        },
      },

      abort: async (task, runtime, ctx) => {
        const now = this.now();
        const existingRun = this.deps.db.getScheduledTaskRun(task.input.runId);
        if (existingRun && existingRun.status === 'running') {
          this.deps.db.upsertScheduledTaskRun({
            ...existingRun,
            status: 'cancelled',
            error: existingRun.error || '定时任务已中止',
            completedAt: now,
          });
        }
        const sched = this.deps.db.getScheduledTask(task.input.scheduleId);
        if (sched && sched.runningRunId === task.input.runId) {
          const updated = this.deps.db.upsertScheduledTask({
            ...sched,
            runningRunId: null,
            runtimeTaskId: null,
            lastRunAt: now,
            lastStatus: 'cancelled',
            lastError: '定时任务已中止',
            updatedAt: now,
          });
          this.publish(updated.botId, updated);
        }
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      },
    });
  }
}
