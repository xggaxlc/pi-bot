/**
 * `app.routine`：每只启用计划一只的闹钟（S-d / D174）——`wait` 与 `check` 两个相位（S-f / D182）。
 *
 * 从 `scheduler.ts` 整块搬来（S-h 第三刀，规格 §4）。函数体逐字未改，只有清单里的机械替换：时钟 / 事件 / 超时 /
 * 开跑 / 对账 / 投递全部改走构造注入的 `this.deps.*`。
 *
 * **成环禁令**（规格 §4 写死）：本文件的 import 白名单只有 pi-durable 类型、db 行类型、以及叶子工具
 * （`../log.js`、`./ids.js`、`./assignment.js`、`../domain/cron.js`，以及 D220 的 `./routine-outcome.js`）；**不** import `routine-service.ts` /
 * `scheduler.ts` / `platform.ts`。`wait` 里要写 run 行、要开跑、要投递 —— 一律构造注入，和 C1-i 禁止服务回指
 * `platform.ts` 同一条规则。执行提示的渲染也是注入的：`work-task.ts` → `work-kind.ts` → `scheduler.ts` 那条链
 * 反过来会把本文件绕成环。
 *
 * 日志分类仍是 `scheduler`：搬移不改日志口径。
 */
import type { JsonValue } from '@earendil-works/chord/json';
import type { Context } from '@earendil-works/chord/context';
import {
  defineTask,
  type EntryRecord,
  type Harness,
  type SubmissionRecord,
  type Task,
  type TaskId,
} from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { computeNextRunAt, type ScheduleSpec } from '../domain/cron.js';
import type { DomainStore } from '../domain/store.js';
import type { ScheduledRunStatus, ScheduledTask, ScheduledTaskRun } from '../domain/types.js';
import { createLogger } from '../log.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { ScheduledRunDelivery } from './routine-delivery.js';
import { readFirstAssistantAnswer } from './session-probe.js';
import { readRoutineCompletion, type RoutineCompletion } from './routine-outcome.js';

const log = createLogger('scheduler');

/** `app.routine` 定义要的那些口：全部由网关注入，本文件不认识它们来自哪个模块。 */
export interface RoutineTaskDeps {
  db: BotDb;
  store: DomainStore;
  harness: () => Harness;
  now: () => number;
  publish: (botId: string, schedule?: ScheduledTask, deletedId?: string) => void;
  timeoutMinFor: (botId: string) => number;
  /** `sr…` 行 id（`launchRun` 与本文件的 `overlap` 行同一个式子）。 */
  shortId: (prefix: string) => string;
  /** 投递判定（`routine-outcome.ts` 的纯函数，D122 / D220）：注入是为了不把投递模块拖进本文件的 import 图。 */
  shouldDeliverRunResult: (status: ScheduledRunStatus, result: string, notify?: boolean) => boolean;
  /** 开一次主运行（`routine-service.ts` 的 `launchRun`）。 */
  launchRun: (
    schedule: ScheduledTask,
    trigger: 'scheduled' | 'manual',
    nowMs: number,
    options?: { slot?: number },
  ) => Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun } | { ok: false; message: string }>;
  /** 停机超过宽限的一档：记一行 `restart-miss` 并把 next 推到未来（`routine-service.ts` 的同名方法）。 */
  writeRestartMiss: (schedule: ScheduledTask, now: number) => boolean;
  /** 上一次还在跑：记一行 `overlap` 并把 next 推走（`routine-service.ts` 的同名方法）。 */
  recordOverlapSkip: (schedule: ScheduledTask, now: number) => void;
  /** 计划行 → `ScheduleSpec`（`routine-service.ts` 的 `specOf`）。 */
  specOf: (schedule: ScheduledTask) => ScheduleSpec;
  /** 投递半边（`RoutineDelivery.deliverRunResult`）。 */
  deliverRunResult: (info: ScheduledRunDelivery, ctx: Context) => Promise<void>;
  /** 执行提示渲染（`work-task.ts` 的 `renderRoutineExecutionPrompt`；理由见文件头）。 */
  renderRoutineExecutionPrompt: (
    input: { title: string; prompt: string; timezone: string; scheduleSummary: string; trigger: 'scheduled' | 'manual' },
    at: number,
  ) => string;
  createTaskWorkerConversation: (input: {
    botId: string;
    boardTaskId: string;
    title: string;
    depth: number;
    runtimeTaskId: TaskId;
  }) => Promise<{ conversationId: string; created: boolean }>;
  liveFailure: (conversationId: string) => Promise<string | undefined>;
  isAcpBot?: (botId: string) => boolean;
  abortConversation?: (conversationId: string) => Promise<void>;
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

/** `app.routine` 的任务名。它是 S-d 之后唯一的定时时钟：每只启用的计划一只，长期睡着。 */
export const ROUTINE_TASK_NAME = 'app.routine';

/**
 * 满员（`MAX_CONCURRENT_SCHEDULED_RUNS`）时闹钟重看的间隔。
 *
 * 从前是进程定时器的最长切片，现在只是这只睡着的任务自己的下次醒来时间：到期的档位既不改 `next_run_at`、
 * 也不写 `skipped`，只是晚 30 秒再看一眼。
 */
export const ROUTINE_GATE_RETRY_MS = 30_000;

/** Recurring tasks overdue within 15 minutes catch up once on restart; older missed recurring slots skip ahead. */
export const RESTART_CATCHUP_GRACE_MS = 15 * 60_000;

/**
 * How many scheduled runs may execute at once, across every bot (S-b / D151).
 *
 * A due plan that finds the gate full is **not** written off: it keeps its `next_run_at` and is looked at again on the
 * next ≤30 s slice, so nothing is lost and nothing is silently marked skipped. A manual 「立即运行」 does not queue — it
 * is refused, because the person asking is right there and can be told.
 */
export const MAX_CONCURRENT_SCHEDULED_RUNS = 3;

/**
 * `watch` 的检查切片（S-f / D182）：提交完就返回，下一拍再看结算没有。
 *
 * 不在这里 `await` 整个模型轮：与 `app.work` 的 `await` 相位同一条口径（`ROUTINE_AWAIT_SLICE_MS`）。
 */
export const WATCH_CHECK_SLICE_MS = 3_000;

/**
 * 检查会话的线程 key（S-f / D182）。
 *
 * **两个前缀约束，改一个就出事**：
 * 1. 必须以 `sched:` 开头——`threads.ts` 按这个前缀选 `thread/routine` 提示词段、并给这只会话挂上 `routine_complete`
 *    （D220 的结构化收尾就在那里）。换成 `sched-check:<id>` 它就变成工单口吻、也没有收尾工具，检查永远“有内容”，
 *    于是每 N 分钟白开一次主运行。
 * 2. 必须**不等于** `sched:<scheduleId>`——`reuseRoutineConversation()`（S-e 的 `continue`）按 `taskId` 精确匹配找“上一轮那只
 *    长会话”，检查会话混进去就会把 `continue` 的长会话换成一只短会话（正是本项要避免的）。
 */
function watchCheckThreadId(scheduleId: string): string {
  return `sched:check:${scheduleId}`;
}

/**
 * 检查历史行的 id：由（计划, 槽位）确定性推出，重放/重启不会写第二行。
 *
 * 前缀用 `sr`与主运行行同形（UI / `sched-report:<runId>` 都把它当普通运行 id 用）。
 */
function watchCheckRunId(scheduleId: string, slot: number): string {
  return `sr_check_${scheduleId}_${slot}`;
}

/** `app.routine` 的输入：只有一个计划 id，其余全部从 `scheduled_tasks` 那一行读。 */
export interface RoutineInput {
  scheduleId: string;
  [key: string]: JsonValue;
}

/**
 * `app.routine` 的 checkpoint（S-d + S-f）。
 *
 * `wait`：`dueAt` = 这一刻在等的那个 `next_run_at`（**不是 `Date.now()`**）。它只用于自解释与"该不该重新认领"——
 * 每次醒来都重读计划行，所以盘上的 `next_run_at` 被改过也不会漏跑。
 *
 * `check`（S-f / D182，只有 `watch` 会进来）：到点先跑一次短会话检查。`slot` 是这一档的 `next_run_at`（检查认掉的
 * 那一档）；`checkRunId` 是历史行的 id（确定性的，重放不会写第二行）；`submitted` 挡住第二次提交。
 */
export type RoutineCheckpoint =
  | { phase: 'wait'; dueAt: number | null }
  | {
      phase: 'check';
      slot: number;
      dueAt: number | null;
      checkRunId: string;
      conversationId: string | null;
      submitted: boolean;
      startedAt: number;
      deadlineAt: number;
    };

export type RoutineTask = Task<RoutineInput, RoutineCheckpoint, object, object>;

/** `wait` 那一拍判完之后的下一步：终态、睡到某个时刻，或去做一次检查（`watch`）。 */
type RoutineDecision =
  | { action: 'terminal' }
  | { action: 'sleep'; until: number; dueAt: number }
  | { action: 'check'; slot: number; dueAt: number; botId: string };

/**
 * 同一计划的一堆闹钟里留哪一只：`dueAt` 与当前 `next_run_at` 一致的那只（`found` 已按 id 升序，所以取 id 最小的）；
 * `dueAt === null` 的也算合格——它刚建出来、还没判定过，第一拍就会读到当前这一行。
 */
export function pickRoutine(
  found: readonly { id: string; dueAt: number | null }[],
  slot: number,
): { id: string; dueAt: number | null } | undefined {
  return found.find((task) => task.dueAt === null || task.dueAt === slot);
}

/** 闹钟的定义。网关构造它、取 `.task`，其它文件不认识这个类。 */
export class RoutineTaskDefinition {
  readonly task: RoutineTask;

  constructor(private readonly deps: RoutineTaskDeps) {
    this.task = this.defineRoutineTask();
  }

  /** 到点判定的进程内串行锁：**防御性冗余**（当前没有用例能证伪它），见 `serializeDueDecision()`。 */
  private dueQueue: Promise<unknown> = Promise.resolve();

  /**
   * 到点判定串行（S-d）：`MAX_CONCURRENT_SCHEDULED_RUNS` 是进程级闸门，四只闹钟同时醒时不该各自数到 0 就去抢。
   * 旧 `tick` 的串行是天然的（一个循环）；换引擎时显式补了这条队列。
   *
   * **现状：防御性冗余，无用例可证伪。** 闸门的判据是「数一数（`countRunningScheduledTasks()`）→ 认领
   * （`claimScheduledRunSlot()`）」，这两步之间**没有任何 `await`**（都是同步的库调用 + 纯计算），所以同一事件循环里
   * 第二次判定根本插不进来：把这里的队列去掉（`return work()`），`test/scheduler-concurrency.test.ts` 仍全绿，真进程
   * 演练（4 只计划同一瞬间自然到点、每次模型 6s）有锁无锁都只起 3 个。注意 pi-durable **不**替我们串行相位
   * （`#start()` 不 await，跨任务的相位可以并发），顶住的是上面那个「窗口里没有 await」。
   *
   * 保留它只为将来：一旦有人在这个窗口里加了 `await`（或判定搬到多线程 / 多进程），这条队列就是唯一的保障。
   * 那时才该补一条能红的用例；在那之前别以为它被用例钉着。工作只是几次库访问 + `createTask`，不含睡眠。
   *
   * S-f 之后 `watch` 的闸门是同一个口径（`inFlightOthersOf()` → 同步推 `next_run_at` = 认领），但**检查任务真正建出来**
   * 在锁外的 `check` 相位：那一段本来就不由这条队列兼，不要把 watch 的名额寄在这里。名额落在那里的
   * 「占位前再数一次」上（G-61：数 + 占同一个同步段，跨 `await` 的部分不再参与判定）。
   */
  private serializeDueDecision<T>(work: () => Promise<T>): Promise<T> {
    const run = this.dueQueue.then(work, work);
    this.dueQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private defineRoutineTask(): RoutineTask {
    return defineTask<RoutineInput, RoutineCheckpoint, object, object>({
      name: ROUTINE_TASK_NAME,
      version: 1,
      initial: () => ({ phase: 'wait', dueAt: null }),
      phases: {
        wait: async (task, runtime, ctx) => {
          const scheduleId = task.input.scheduleId;
          const taskId = String(runtime.taskId);
          // 崩溃在「任务已建、列没写上」：自己是这只计划的闹钟，列空着就补写（不覆盖别人先写的）。
          this.deps.db.setRoutineTaskId(scheduleId, taskId, { claimOnly: true });

          const finish = async (): Promise<void> => {
            await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: {} } }), ctx);
          };

          // 四类判定在**进程内串行**里判完（这条队列当前是防御性的：窗口里没有 `await`，本来就插不进别人，
          // 详见 `serializeDueDecision()`）。锁里不放任何 `sleepUntil`：一睡就卡住别人。
          const decision = await this.serializeDueDecision(async (): Promise<RoutineDecision> => {
            const schedule = this.deps.db.getScheduledTask(scheduleId);
            const now = this.deps.now();
            // 计划删了 / 停了 / 没有下一次：这只闹钟到头，不另建。
            if (!schedule || !schedule.enabled || schedule.nextRunAt === null) return { action: 'terminal' };
            // 还没到点（含「醒来偏早」与「下次时间被改到更远」）：睡到盘上这一行的 `next_run_at`，不是 `Date.now()`。
            if (schedule.nextRunAt > now) return { action: 'sleep', until: schedule.nextRunAt, dueAt: schedule.nextRunAt };

            const slot = schedule.nextRunAt;
            // S-f（D182）：`watch` 到点是一个**检查点**，不是一次运行。三件事的顺序有意如此：
            // 1) 停摆超过宽限（restart-miss）与别的 kind 同一条口径，不补一次检查；
            // 2) 满员就等——**检查也占一个名额**，否则四只 watch 能同时把四个模型拉起来；
            // 3) 主运行还在跑**不**阻止检查（它照跑，只是有内容也不再开主运行）。
            if (schedule.kind === 'watch') {
              if (now - slot > RESTART_CATCHUP_GRACE_MS) {
                this.deps.writeRestartMiss(schedule, now);
              } else if (!this.deps.store.getBot(schedule.botId)) {
                this.disableMissingBot(schedule, now);
              } else if (this.inFlightOthersOf(schedule) >= MAX_CONCURRENT_SCHEDULED_RUNS) {
                // 不写 `skipped`、不改 `next_run_at`，留到 30 秒后再看（与其它 kind 同一道闸门）。
                return { action: 'sleep', until: now + ROUTINE_GATE_RETRY_MS, dueAt: slot };
              } else {
                // 检查点：**先认掉这一档再去做检查**。不推 `next_run_at` 的话，检查一结束就醒来，同一个槽位无限重跑
                // （实测每 ~70ms 一次模型请求，就是本项最贵的那个 bug）。`dueAt` 写成推进后的值：`ensureRoutines()` 靠它
                // 认出「这只任务就是当前这只闹钟」，写成旧槽位会让它在检查期间再建一只。
                const advanced = this.deps.db.upsertScheduledTask({
                  ...schedule,
                  nextRunAt: computeNextRunAt(this.deps.specOf(schedule), now, { lastRunAt: now }),
                  updatedAt: now,
                });
                this.deps.publish(advanced.botId, advanced);
                return { action: 'check', slot, dueAt: advanced.nextRunAt ?? slot, botId: schedule.botId };
              }
            } else if (schedule.runningRunId) {
              // 上一次还在跑（S-b）：同一档记一行 `skipped` / `overlap`，再把 next 推走。
              this.deps.recordOverlapSkip(schedule, now);
            } else if (this.deps.db.countRunningScheduledTasks() >= MAX_CONCURRENT_SCHEDULED_RUNS) {
              // 满员：**不写 `skipped`、不改 `next_run_at`**，留到 30 秒后再看。`dueAt` 保持这一档。
              return { action: 'sleep', until: now + ROUTINE_GATE_RETRY_MS, dueAt: slot };
            } else if (schedule.kind !== 'at' && now - slot > RESTART_CATCHUP_GRACE_MS) {
              // 停摆超过宽限：一行 `restart-miss`，把 next 拨到未来，不补跑。
              this.deps.writeRestartMiss(schedule, now);
            } else if (!this.deps.store.getBot(schedule.botId)) {
              // 所属 Bot 被删了：自动停用（与旧 `tick` 同一个行为，不建子任务）。
              this.disableMissingBot(schedule, now);
            } else {
              const launched = await this.deps.launchRun(schedule, 'scheduled', now);
              if (launched.ok === false) {
                // 这一档已经被人认领（手动触发 / 崩溃重放）：不再 `createTask`，睡到下一档。
                log.info(`routine ${taskId}: slot ${slot} of ${scheduleId} was already claimed`);
              }
            }

            const fresh = this.deps.db.getScheduledTask(scheduleId);
            if (!fresh || !fresh.enabled || fresh.nextRunAt === null) return { action: 'terminal' };
            return { action: 'sleep', until: fresh.nextRunAt, dueAt: fresh.nextRunAt };
          });

          if (decision.action === 'terminal') {
            await finish();
            return;
          }
          if (decision.action === 'check') {
            // 进 `check` 相位：把这一档的时间戳、历史行 id 与墙钟先落盘，重启时接着做同一个检查。
            const startedAt = this.deps.now();
            await runtime.commit(
              () => ({
                status: 'running' as const,
                checkpoint: {
                  phase: 'check' as const,
                  slot: decision.slot,
                  dueAt: decision.dueAt,
                  checkRunId: watchCheckRunId(scheduleId, decision.slot),
                  conversationId: null,
                  submitted: false,
                  startedAt,
                  deadlineAt: startedAt + this.deps.timeoutMinFor(decision.botId) * 60_000,
                },
              }),
              ctx,
            );
            return;
          }
          await runtime.sleepUntil(decision.until, { phase: 'wait', dueAt: decision.dueAt }, ctx);
        },

        /**
         * `watch` 的检查（S-f / D182）：**同一个模型、同一条 prompt、另开一个短会话**跑一轮。
         *
         * 整段和 `app.work` 的 `await` 相位同一个形状：提交一次→睡一片→下一拍看结算没有。不在这里 `await` 整个
         * 模型轮（相位里不能睡死），也不把结果写进 `continue` 那只长会话。
         *
         * 结束的三种去向：
         * - `routine_complete({ notify: false })`，或没调收尾工具且正文为空 → 回 `wait`，**不创建主运行**
         *   （这一档历史里只多一行检查，`summary` 记在那一行）；
         * - `notify: true`，或没调收尾工具但有正文，且主运行不在跑 → 创建主运行（会话是独立的，不是这只短会话）；
         * - 抛错 / 超时 → **现有失败投递**，不当作静默。
         */
        check: async (task, runtime, ctx) => {
          const scheduleId = task.input.scheduleId;
          const cp = task.state.checkpoint;
          if (cp.phase !== 'check') return;

          // 回 `wait`：这一档已经认掉了，睡到盘上的 `next_run_at`。计划没了/停了就终态。
          const backToWait = async (): Promise<void> => {
            const fresh = this.deps.db.getScheduledTask(scheduleId);
            if (!fresh || !fresh.enabled || fresh.nextRunAt === null) {
              await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: {} } }), ctx);
              return;
            }
            await runtime.sleepUntil(fresh.nextRunAt, { phase: 'wait', dueAt: fresh.nextRunAt }, ctx);
          };

          const schedule = this.deps.db.getScheduledTask(scheduleId);
          if (!schedule || !schedule.enabled || schedule.nextRunAt === null) {
            this.releaseCheckSlot(scheduleId, cp.checkRunId);
            await backToWait();
            return;
          }
          // 名额在 `wait` 判过了，这里把它占住：检查也占一个（`countRunningScheduledTasks` 两列一起数）。
          //
          // G-61：`wait` 那道判定（`inFlightOthersOf()`）与这一行占位之间隔着 `wait` → `check` 的 `runtime.commit()`，
          // 四只 `watch` 同时自然到点时，四只判定都能在这次 `await` 之前数到 0 —— 于是四个模型一起被拉起来。
          // 所以占位之前**在同一个同步段里再数一次**：数（`countRunningScheduledTasks()`）与占（`setCheckRunId()`）
          // 之间没有 `await`，单线程里插不进别的判定，占住的人最多 3 个。满了就**不抢**：不写 `skipped`、不动
          // `next_run_at`，留在 `check` 相位睡 30 秒再看一眼（与 `wait` 里那道闸门同一口径，这一档的检查不丢）。
          if (schedule.checkRunId !== cp.checkRunId) {
            const others = this.inFlightOthersOf(schedule);
            if (others >= MAX_CONCURRENT_SCHEDULED_RUNS) {
              log.info(
                `routine ${String(runtime.taskId)}: watch check ${cp.checkRunId} of ${scheduleId} waits for a free ` +
                  `slot (${others} in flight)`,
              );
              await runtime.sleepUntil(this.deps.now() + ROUTINE_GATE_RETRY_MS, cp, ctx);
              return;
            }
            this.deps.db.setCheckRunId(scheduleId, cp.checkRunId);
          }

          if (this.deps.now() >= cp.deadlineAt) {
            await this.settleWatchCheck(
              schedule,
              cp,
              { status: 'failed', result: '', error: `检查超时（${this.deps.timeoutMinFor(schedule.botId)} 分钟内没跑完）` },
              ctx,
            );
            await backToWait();
            return;
          }

          const isAcpWatch = Boolean(this.deps.isAcpBot?.(schedule.botId) && this.deps.runAcpWatchCheck);
          const conversationId = cp.conversationId;
          if (isAcpWatch) {
            if (conversationId !== null && cp.submitted) {
              await this.settleWatchCheck(
                schedule,
                cp,
                { status: 'failed', result: '', error: '检查执行因服务重启中断' },
                ctx,
              );
              await backToWait();
              return;
            }
            let opened = conversationId;
            if (opened === null) {
              const created = await this.deps.createTaskWorkerConversation({
                botId: schedule.botId,
                boardTaskId: watchCheckThreadId(schedule.id),
                title: `[检查] ${schedule.title}`,
                depth: 1,
                runtimeTaskId: runtime.taskId,
              });
              opened = created.conversationId;
            }
            const worker = await runtime.conversation(conversationIdOf(opened), ctx);
            if (!worker) {
              await this.settleWatchCheck(
                schedule,
                { ...cp, conversationId: opened },
                { status: 'failed', result: '', error: `检查会话 ${opened} 不存在` },
                ctx,
              );
              await backToWait();
              return;
            }
            const prompt = this.deps.renderRoutineExecutionPrompt(
              {
                title: schedule.title,
                prompt: schedule.prompt,
                timezone: schedule.timezone,
                scheduleSummary: schedule.scheduleSummary,
                trigger: 'scheduled',
              },
              this.deps.now(),
            );
            await worker.submit(
              {
                type: 'write',
                requestId: `sched-check:${cp.checkRunId}`,
                entry: { kind: 'app.chat', data: { author: 'system', text: prompt, at: this.deps.now() } },
              },
              ctx,
            );
            const nextCp: Extract<RoutineCheckpoint, { phase: 'check' }> = {
              ...cp,
              conversationId: opened,
              submitted: true,
            };
            await runtime.commit(() => ({ status: 'running' as const, checkpoint: nextCp }), ctx);

            const outcome = await this.deps.runAcpWatchCheck!({
              conversationId: opened,
              botId: schedule.botId,
              scheduleId: schedule.id,
              checkRunId: cp.checkRunId,
              title: schedule.title,
              prompt,
              timeoutMs: Math.max(1000, cp.deadlineAt - this.deps.now()),
              signal: ctx.abortSignal,
            });
            if (ctx.abortSignal?.aborted || outcome.status === 'cancelled') {
              return;
            }
            if (outcome.status === 'timeout') {
              await this.settleWatchCheck(
                schedule,
                nextCp,
                { status: 'failed', result: '', error: `检查超时（${this.deps.timeoutMinFor(schedule.botId)} 分钟内没跑完）` },
                ctx,
              );
              await backToWait();
              return;
            }
            if (outcome.status === 'failed') {
              await this.settleWatchCheck(
                schedule,
                nextCp,
                { status: 'failed', result: '', error: outcome.error || '检查执行失败' },
                ctx,
              );
              await backToWait();
              return;
            }
            const completion = outcome.routineCompletion;
            const result = completion ? completion.summary : outcome.text;
            await this.settleWatchCheck(
              schedule,
              nextCp,
              { status: 'completed', result, error: '', ...(completion ? { notify: completion.notify } : {}) },
              ctx,
            );
            await backToWait();
            return;
          }

          if (conversationId !== null && cp.submitted) {
            let record: SubmissionRecord | undefined;
            await runtime.commit(async (tx) => {
              record = await tx.submissionByRequest(conversationIdOf(conversationId), `sched-check:${cp.checkRunId}`);
              return undefined;
            }, ctx);
            if (record === undefined) {
              await this.settleWatchCheck(schedule, cp, { status: 'failed', result: '', error: `检查会话 ${conversationId} 里找不到这次检查的记录` }, ctx);
              await backToWait();
              return;
            }
            if (record.status === 'done' || record.status === 'unanswered') {
              const failure = await this.deps.liveFailure(conversationId);
              const ok = record.status === 'done' && !failure;
              // D220：这次检查（input → 答案）里调过 `routine_complete` 就以它为准，不读正文。
              const completion =
                ok && record.type === 'input' && record.status === 'done'
                  ? await this.readCheckCompletion(conversationId, record.entry, record.answer, ctx)
                  : undefined;
              const result = completion
                ? completion.summary
                : ok
                  ? await this.readCheckAnswer(conversationId, record.status === 'done' ? record.answer : undefined, ctx)
                  : '';
              await this.settleWatchCheck(
                schedule,
                cp,
                ok
                  ? { status: 'completed', result, error: '', ...(completion ? { notify: completion.notify } : {}) }
                  : {
                      status: 'failed',
                      result: '',
                      error:
                        record.status === 'unanswered'
                          ? `检查未完成：${String(record.reason)}${failure ? `（${failure}）` : ''}`
                          : failure || '检查执行失败',
                    },
                ctx,
              );
              await backToWait();
              return;
            }
            // 还在排队 / 正在跑。
            await runtime.sleepUntil(this.deps.now() + WATCH_CHECK_SLICE_MS, cp, ctx);
            return;
          }

          // 建短会话 + 提交。会话是 `kind='task'`：`listThreads()` 只列 dm，所以它永远不进侧栏。
          let opened = conversationId;
          if (opened === null) {
            const created = await this.deps.createTaskWorkerConversation({
              botId: schedule.botId,
              boardTaskId: watchCheckThreadId(schedule.id),
              title: `[检查] ${schedule.title}`,
              depth: 1,
              runtimeTaskId: runtime.taskId,
            });
            opened = created.conversationId;
          }
          const worker = await runtime.conversation(conversationIdOf(opened), ctx);
          if (!worker) {
            await this.settleWatchCheck(
              schedule,
              { ...cp, conversationId: opened },
              { status: 'failed', result: '', error: `检查会话 ${opened} 不存在` },
              ctx,
            );
            await backToWait();
            return;
          }
          if (!cp.submitted) {
            const prompt = this.deps.renderRoutineExecutionPrompt(
              {
                title: schedule.title,
                prompt: schedule.prompt,
                timezone: schedule.timezone,
                scheduleSummary: schedule.scheduleSummary,
                trigger: 'scheduled',
              },
              this.deps.now(),
            );
            await worker.submit(
              {
                type: 'input',
                content: prompt,
                whenBusy: 'followUp',
                requestId: `sched-check:${cp.checkRunId}`,
                entry: { kind: 'app.chat', data: { author: 'system', text: prompt, at: this.deps.now() } },
              },
              ctx,
            );
            // 提交标记与 `conversationId` 一起落盘：重放看到 `submitted` 就不再交第二次。
            await runtime.commit(() => ({ status: 'running' as const, checkpoint: { ...cp, conversationId: opened, submitted: true } }), ctx);
            return;
          }
          await runtime.sleepUntil(this.deps.now() + WATCH_CHECK_SLICE_MS, { ...cp, conversationId: opened }, ctx);
        },
      },

      abort: async (task, runtime, ctx) => {
        // 列里如果不是自己（已经换上另一只）就别乱清：那只才是当前的闹钟。
        const row = this.deps.db.getScheduledTask(task.input.scheduleId);
        if (row && row.routineTaskId === String(runtime.taskId)) {
          this.deps.db.setRoutineTaskId(task.input.scheduleId, null);
        }
        // 检查还在飞时被 abort（pause / delete）：名额也得放，否则这只计划停用之后还占着一个并发位。
        const cp = task.state.checkpoint;
        if (cp.phase === 'check') {
          if (cp.conversationId) {
            await this.deps.abortConversation?.(cp.conversationId).catch(() => {});
          }
          this.releaseCheckSlot(task.input.scheduleId, cp.checkRunId);
        }
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      },
    });
  }

  /**
   * 这只计划之外还有几个名额被占着（S-f / D182）。
   *
   * `countRunningScheduledTasks()` 把 `running_run_id` 与 `check_run_id` 一起数，所以一只已经在跑主运行的 `watch`
   * 会把自己也数进去——“主运行还在跑时检查照跑”要求扣除自己，否则自已的主运行能把自己的检查堵死。
   */
  private inFlightOthersOf(schedule: ScheduledTask): number {
    const self = schedule.runningRunId !== null || (schedule.checkRunId ?? null) !== null;
    return Math.max(0, this.deps.db.countRunningScheduledTasks() - (self ? 1 : 0));
  }

  /** 放掉检查占的那个名额（只放自己的：列里已经换成别人就不动）。 */
  private releaseCheckSlot(scheduleId: string, checkRunId: string): void {
    const row = this.deps.db.getScheduledTask(scheduleId);
    if (row && (row.checkRunId ?? null) === checkRunId) this.deps.db.setCheckRunId(scheduleId, null);
  }

  /** 所属 Bot 被删了：自动停用（旧 `tick` / `wait` 同一个行为，不建子任务）。 */
  private disableMissingBot(schedule: ScheduledTask, now: number): void {
    const disabled = this.deps.db.upsertScheduledTask({
      ...schedule,
      enabled: false,
      nextRunAt: null,
      lastError: `所属 Bot「${schedule.botId}」已被删除，自动停用`,
      updatedAt: now,
    });
    this.deps.publish(disabled.botId, disabled);
  }

  /** 这次检查的结构化收尾（D220）：只读这条 input 到它的答案之间。 */
  private async readCheckCompletion(
    conversationId: string,
    inputEntry: EntryRecord['id'],
    answer: EntryRecord['id'],
    ctx: Context,
  ): Promise<RoutineCompletion | undefined> {
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return undefined;
    const page = await conversation.entries(
      { order: 'ascending', minEntryId: inputEntry, maxEntryId: answer },
      500,
      undefined,
      ctx,
    );
    return readRoutineCompletion(page.items);
  }

  /** 检查的答案正文：先读结算记录指向的那一条，读不到再按相位找第一条带助手文本的（与 `readAnswer` 同一个读法）。 */
  private async readCheckAnswer(
    conversationId: string,
    answerId: EntryRecord['id'] | undefined,
    ctx: Context,
  ): Promise<string> {
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return '';
    return readFirstAssistantAnswer(
      async (id) => (await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, ctx)).items,
      async (limit) => (await conversation.entries({ order: 'ascending' }, limit, undefined, ctx)).items,
      answerId,
    );
  }

  /**
   * 一次检查的收尾（S-f / D182）：写检查行 → 放名额 → （失败就投递 / 有内容就开主运行）。
   *
   * **判定不新写一套**：`shouldDeliverRunResult`（D220）——`notify: false` 或「没调收尾工具且正文为空」不开主运行；
   * `notify: true` 或「没调收尾工具但有正文」开主运行。不解析句子，`[SILENT]` 也只是普通正文。
   */
  private async settleWatchCheck(
    schedule: ScheduledTask,
    cp: Extract<RoutineCheckpoint, { phase: 'check' }>,
    outcome: { status: 'completed' | 'failed'; result: string; error: string; notify?: boolean },
    ctx: Context,
  ): Promise<void> {
    const now = this.deps.now();
    // 检查行：`scheduledAt: null`。槽位留给主运行——同一个 `(schedule_id, scheduled_at)` 不能两行，
    // 否则“检查说有内容”之后主运行永远认领不到这一档。确定性 id 让重放只是 UPDATE 同一行。
    this.deps.db.upsertScheduledTaskRun({
      id: cp.checkRunId,
      scheduleId: schedule.id,
      botId: schedule.botId,
      trigger: 'scheduled',
      status: outcome.status,
      workerConversationId: cp.conversationId,
      runtimeTaskId: null,
      startedAt: cp.startedAt,
      completedAt: now,
      result: outcome.result,
      error: outcome.error,
      notifiedAt: null,
      scheduledAt: null,
    });
    // 先放名额：下面要开的主运行需要有位子。
    this.releaseCheckSlot(schedule.id, cp.checkRunId);

    if (outcome.status !== 'completed') {
      // 检查抛错 / 超时：走**现有失败投递**（卡片 + 可能叫醒），不当作静默。
      await this.deps.deliverRunResult(
        {
          scheduleId: schedule.id,
          runId: cp.checkRunId,
          botId: schedule.botId,
          title: schedule.title,
          scheduleSummary: schedule.scheduleSummary,
          trigger: 'scheduled',
          workerConversationId: cp.conversationId ?? '',
          status: 'failed',
          result: '',
          error: outcome.error,
        },
        ctx,
      );
      log.info(`watch check ${cp.checkRunId} of ${schedule.id} failed: ${outcome.error}`);
      return;
    }

    // D220：`notify` 记在检查行上（`upsertScheduledTaskRun` 永不改 `meta`，走窄写口）。
    if (outcome.notify !== undefined) this.deps.db.setScheduledRunNotify(cp.checkRunId, outcome.notify);

    // `notify: false` / 没调收尾工具且正文为空 = 不找人：回到等待，**不创建主运行**。`summary` 照样记在检查行上。
    if (!this.deps.shouldDeliverRunResult('completed', outcome.result, outcome.notify)) {
      this.deps.db.upsertScheduledTaskRun({
        id: cp.checkRunId,
        scheduleId: schedule.id,
        botId: schedule.botId,
        trigger: 'scheduled',
        status: 'completed',
        workerConversationId: cp.conversationId,
        runtimeTaskId: null,
        startedAt: cp.startedAt,
        completedAt: now,
        result: outcome.result,
        error: '',
        notifiedAt: null,
        scheduledAt: null,
      });
      log.info(`watch check ${cp.checkRunId} of ${schedule.id} found nothing`);
      return;
    }

    const fresh = this.deps.db.getScheduledTask(schedule.id);
    if (!fresh || !fresh.enabled) return;
    if (fresh.runningRunId) {
      // 主运行还在跑（S-f 第 3 条）：检查照跑了，但**不再开主运行**，记一行 `skipped`（沿用 `overlap` 口径）。
      const recorded = this.deps.db.insertScheduledTaskRunIfSlotFree({
        id: this.deps.shortId('sr'),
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
        scheduledAt: cp.slot,
        skipReason: 'overlap',
      });
      if (recorded) log.info(`watch check ${cp.checkRunId} of ${schedule.id}: slot ${cp.slot} skipped (main run still running)`);
      return;
    }
    const launched = await this.deps.launchRun(fresh, 'scheduled', now, { slot: cp.slot });
    if (launched.ok === false) {
      log.info(`watch check ${cp.checkRunId} of ${schedule.id}: slot ${cp.slot} already claimed (${launched.message})`);
    }
  }
}
