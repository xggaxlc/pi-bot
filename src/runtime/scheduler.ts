import { randomBytes } from 'node:crypto';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord';
import {
  defineTask,
  type Conversation,
  type EntryRecord,
  type Harness,
  type SettledSubmissionRecord,
  type SubmissionRecord,
  type Task,
  type TaskId,
} from '@earendil-works/pi-durable';
import { DEFAULTS } from '../config.js';
import type { BotDb } from '../db.js';
import {
  computeNextRunAt,
  describeSchedule,
  normalizeScheduleSpec,
  type ScheduleDraft,
  type ScheduleSpec,
} from '../domain/cron.js';
import { resolveSettings } from '../domain/settings.js';
import type { DomainStore } from '../domain/store.js';
import type { ScheduledContext, ScheduledRunStatus, ScheduledTask, ScheduledTaskRun } from '../domain/types.js';
import { createLogger } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import { lastAssistantText } from './assignment.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from './ids.js';
import { RoutineDelivery } from './routine-delivery.js';
import type { ScheduledRunDelivery } from './routine-delivery.js';
import { shouldDeliverRunResult } from './routine-delivery.js';
import { settleRoutine, type RoutineSettleInput, type RoutineSettleResult } from './routine-settle.js';
import { applyWorkStatus } from './work-status.js';
import { UNKNOWN_REASON } from './turn-limit.js';
import { renderRoutineExecutionPrompt, type WorkTask, type WorkTaskInput } from './work-task.js';

// 投递半边在 S-h 第一刀搬去了 `routine-delivery.ts`（规格 §4 的第 1 步）。这三个名字是它的公开面，
// **在这里再导出**：`platform.ts` 与既有测试都还从 `scheduler.js` 取，签名与取值不变。
export { SILENT_MARKER, shouldDeliverRunResult } from './routine-delivery.js';
export type { ScheduledRunDelivery } from './routine-delivery.js';

const log = createLogger('scheduler');
const bgCtx = BACKGROUND_CONTEXT;

function shortId(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

/** 把抛出来的东西写成一句人话（给 `resume` / `create` 的回执用，不能再吞成 ok）。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
 * 1. 必须以 `sched:` 开头——`threads.ts` 按这个前缀选 `thread/routine` 提示词段，而“整段只写 `[SILENT]`”的静默约定就在那段里。
 *    换成 `sched-check:<id>` 它就变成工单口吻，检查永远“有内容”，于是每 N 分钟白开一次主运行。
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
type RoutineCheckpoint =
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
function pickRoutine(
  found: readonly { id: string; dueAt: number | null }[],
  slot: number,
): { id: string; dueAt: number | null } | undefined {
  return found.find((task) => task.dueAt === null || task.dueAt === slot);
}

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
}

export interface UpdateScheduledTaskPatch extends ScheduleDraft {
  title?: string;
  prompt?: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  // 这里**没有** `context`，是有意的（S-e / D181）：创建之外的路子不许把现有计划翻成 `continue`。
  // 路由把请求体 cast 成这个类型，所以线上就算带着 `context` 也进不到 `update()` 的写口。
}

async function extractRunStatsAndAnswer(
  settled: SettledSubmissionRecord | undefined,
  readExact: ((entryId: EntryRecord['id']) => Promise<readonly EntryRecord[]>) | undefined,
  listAll: (() => Promise<readonly EntryRecord[]>) | undefined,
): Promise<{ answer: string; turns?: number; cost?: number }> {
  let answer = '';
  if (settled?.status === 'done' && readExact) {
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
  /** `ensureRoutines()` 的进程内串行锁：并发 `create` / `resume` 不能各建一只闹钟。 */
  private ensureQueue: Promise<unknown> = Promise.resolve();
  /** 到点判定的进程内串行锁：**防御性冗余**（当前没有用例能证伪它），见 `serializeDueDecision()`。 */
  private dueQueue: Promise<unknown> = Promise.resolve();
  /** 投递半边（卡片 / 叫醒 / 运行行收尾 / 静默判定）。构造在前，`runTask` 的相位会用到它。 */
  private readonly delivery: RoutineDelivery;
  readonly runTask: ScheduledRunTask;
  /** S-d：每只启用计划一只的闹钟（长期 `sleeping`）。 */
  readonly routineTask: RoutineTask;
  /** 上一轮闹钟自检的结果（`/health` 只读它：请求路径上不 await harness、不开库）。 */
  private alarmAudit: AlarmAuditReport = { checkedAt: null, total: 0, items: [], unknown: 0 };
  /**
   * `doEnsureRoutines()` 压成 `log.warn` 的单只计划失败（一只建不出来不能拖别的计划下水）。
   *
   * `resume()` / `create()` 必须把这只计划的失败**说出来**：留在 `log` 里，调用方照样会拿到 `ok`，于是
   * 「已启用 + 下次时间在未来 + 没有闹钟」这种永久静默漏跑就又回来了。
   */
  private readonly ensureFailures = new Map<string, string>();

  constructor(private readonly deps: SchedulerDeps) {
    this.delivery = new RoutineDelivery({
      db: deps.db,
      store: deps.store,
      ensureDmThread: deps.ensureDmThread,
      subscribe: deps.subscribe,
      refreshBeforeDispatch: deps.refreshBeforeDispatch,
      now: () => this.now(),
      settleWorkRun: (info) => this.settleWorkRun(info),
    });
    this.runTask = this.defineRunTask();
    this.routineTask = this.defineRoutineTask();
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
    const report: AlarmAuditReport = { checkedAt: this.now(), total: schedules.length, items, unknown };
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
   * 在锁外的 `check` 相位：那一段本来就不由这条队列兼，不要把 watch 的名额寄在这里。
   */
  private serializeDueDecision<T>(work: () => Promise<T>): Promise<T> {
    const run = this.dueQueue.then(work, work);
    this.dueQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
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
        this.routineTask,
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

    const now = this.now();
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
      // New plans deliver a card and nothing else (S-a / D151 / C3-1). Existing rows keep the `'wake'` default, so an
      // upgrade never changes what an already-running schedule does behind the user's back.
      deliver: 'card',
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

    this.publish(schedule.botId, schedule);
    if (!schedule.enabled || schedule.nextRunAt === null) return { ok: true, schedule };
    // 闹钟建不出来就别把这行留在「看起来启用着」：删掉它（与这次 create 没发生过一致），把原因说清楚。
    // 否则 `enabled=1` + `next_run_at` 在未来 + 没有活着的闹钟，中间每一档全漏。
    const armed = await this.armRoutine(schedule);
    if (armed.error === undefined) return { ok: true, schedule };
    this.deps.db.deleteScheduledTask(schedule.id);
    this.publish(schedule.botId, undefined, schedule.id);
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

    const now = this.now();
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
    const updated = this.deps.db.upsertScheduledTask({
      ...existing,
      title: title.slice(0, 120),
      prompt,
      context,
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

    this.publish(updated.botId, updated);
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
    this.publish(restored.botId, restored);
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

    const now = this.now();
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
    this.publish(updated.botId, updated);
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
    this.publish(existing.botId, undefined, id);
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
      this.publish(botId, undefined, item.id);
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
    const launched = await this.launchRun(existing, 'manual', this.now());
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
  private writeRestartMiss(schedule: ScheduledTask, now: number): boolean {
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
    this.publish(updated.botId, updated);
    return true;
  }

  private specOf(schedule: ScheduledTask): ScheduleSpec {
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
  private recordOverlapSkip(schedule: ScheduledTask, now: number): void {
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
    this.publish(updated.botId, updated);
  }

  private async launchRun(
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
    this.publish(lockedSchedule.botId, lockedSchedule);

    try {
      const dm = await this.deps.ensureDmThread(schedule.botId);
      const timeoutMin = this.timeoutMinFor(schedule.botId);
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
        updatedAt: this.now(),
      });
      this.publish(activeSchedule.botId, activeSchedule);
      return { ok: true, schedule: activeSchedule, run: activeRun };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedAt = this.now();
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
      await this.settleWorkRun({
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
      const now = this.now();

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
          this.publish(updated.botId, updated);
          recoveredRuns += 1;

          if (run && run.notifiedAt === null) {
            await this.delivery.notifyOwningBot({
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

  /**
   * `app.routine` v1（S-d）：**只有 `wait` 一个相位**。
   *
   * 每只启用的计划一只，owner = 该 Bot 的 DM，`background: true`（不挡对话、不被会话 abort 與级联带走）。
   * 每夭─醒就重读计划行、把四类判定在那一次调用里判完、然后重新睡到下一档。
   *
   * 不设 `launch` / `settle` 相位：那两个相位在「建了子任务、还没睡下」时崩溃，重启会再走一遍。
   */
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
    this.publish(disabled.botId, disabled);
  }

  /** 检查的答案正文：先读结算记录指向的那一条，读不到再按相位找第一条带助手文本的（与 `readAnswer` 同一个读法）。 */
  private async readCheckAnswer(
    conversationId: string,
    answerId: EntryRecord['id'] | undefined,
    ctx: Context,
  ): Promise<string> {
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return '';
    if (answerId !== undefined) {
      const page = await conversation.entries({ minEntryId: answerId, maxEntryId: answerId }, 1, undefined, ctx);
      const exact = lastAssistantText(page.items[0]?.model ?? []);
      if (exact.trim()) return exact.trim();
    }
    const all = await conversation.entries({ order: 'ascending' }, 200, undefined, ctx);
    for (const record of all.items) {
      const candidate = lastAssistantText(record.model ?? []);
      if (candidate.trim()) return candidate.trim();
    }
    return '';
  }

  /**
   * 一次检查的收尾（S-f / D182）：写检查行 → 放名额 → （失败就投递 / 有内容就开主运行）。
   *
   * **静默判定不新写一套**：`shouldDeliverRunResult` 的“整段就是 `[SILENT]`”就在这里生效（混着正文的那一行不算）。
   */
  private async settleWatchCheck(
    schedule: ScheduledTask,
    cp: Extract<RoutineCheckpoint, { phase: 'check' }>,
    outcome: { status: 'completed' | 'failed'; result: string; error: string },
    ctx: Context,
  ): Promise<void> {
    const now = this.now();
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
      await this.deliverRunResult(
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

    // 整段 `[SILENT]` / 空 = 静默：回到等待，**不创建主运行**。历史行也不写 `[SILENT]`（它不是结果）。
    if (!shouldDeliverRunResult('completed', outcome.result)) {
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
        result: '',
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
        scheduledAt: cp.slot,
        skipReason: 'overlap',
      });
      if (recorded) log.info(`watch check ${cp.checkRunId} of ${schedule.id}: slot ${cp.slot} skipped (main run still running)`);
      return;
    }
    const launched = await this.launchRun(fresh, 'scheduled', now, { slot: cp.slot });
    if (launched.ok === false) {
      log.info(`watch check ${cp.checkRunId} of ${schedule.id}: slot ${cp.slot} already claimed (${launched.message})`);
    }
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
            const now = this.now();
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
                this.writeRestartMiss(schedule, now);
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
                  nextRunAt: computeNextRunAt(this.specOf(schedule), now, { lastRunAt: now }),
                  updatedAt: now,
                });
                this.publish(advanced.botId, advanced);
                return { action: 'check', slot, dueAt: advanced.nextRunAt ?? slot, botId: schedule.botId };
              }
            } else if (schedule.runningRunId) {
              // 上一次还在跑（S-b）：同一档记一行 `skipped` / `overlap`，再把 next 推走。
              this.recordOverlapSkip(schedule, now);
            } else if (this.deps.db.countRunningScheduledTasks() >= MAX_CONCURRENT_SCHEDULED_RUNS) {
              // 满员：**不写 `skipped`、不改 `next_run_at`**，留到 30 秒后再看。`dueAt` 保持这一档。
              return { action: 'sleep', until: now + ROUTINE_GATE_RETRY_MS, dueAt: slot };
            } else if (schedule.kind !== 'at' && now - slot > RESTART_CATCHUP_GRACE_MS) {
              // 停摆超过宽限：一行 `restart-miss`，把 next 拨到未来，不补跑。
              this.writeRestartMiss(schedule, now);
            } else if (!this.deps.store.getBot(schedule.botId)) {
              // 所属 Bot 被删了：自动停用（与旧 `tick` 同一个行为，不建子任务）。
              this.disableMissingBot(schedule, now);
            } else {
              const launched = await this.launchRun(schedule, 'scheduled', now);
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
            const startedAt = this.now();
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
                  deadlineAt: startedAt + this.timeoutMinFor(decision.botId) * 60_000,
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
         * - 空或整段 `[SILENT]` → 回 `wait`，**不创建主运行**（这一档历史里只多一行检查）；
         * - 有内容且主运行不在跑 → 创建主运行（会话是独立的，不是这只短会话）；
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
          if (schedule.checkRunId !== cp.checkRunId) this.deps.db.setCheckRunId(scheduleId, cp.checkRunId);

          if (this.now() >= cp.deadlineAt) {
            await this.settleWatchCheck(
              schedule,
              cp,
              { status: 'failed', result: '', error: `检查超时（${this.timeoutMinFor(schedule.botId)} 分钟内没跑完）` },
              ctx,
            );
            await backToWait();
            return;
          }

          const conversationId = cp.conversationId;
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
              const result = ok
                ? await this.readCheckAnswer(conversationId, record.status === 'done' ? record.answer : undefined, ctx)
                : '';
              await this.settleWatchCheck(
                schedule,
                cp,
                ok
                  ? { status: 'completed', result, error: '' }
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
            await runtime.sleepUntil(this.now() + WATCH_CHECK_SLICE_MS, cp, ctx);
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
            const prompt = renderRoutineExecutionPrompt(
              {
                title: schedule.title,
                prompt: schedule.prompt,
                timezone: schedule.timezone,
                scheduleSummary: schedule.scheduleSummary,
                trigger: 'scheduled',
              },
              this.now(),
            );
            await worker.submit(
              {
                type: 'input',
                content: prompt,
                whenBusy: 'followUp',
                requestId: `sched-check:${cp.checkRunId}`,
                entry: { kind: 'app.chat', data: { author: 'system', text: prompt, at: this.now() } },
              },
              ctx,
            );
            // 提交标记与 `conversationId` 一起落盘：重放看到 `submitted` 就不再交第二次。
            await runtime.commit(() => ({ status: 'running' as const, checkpoint: { ...cp, conversationId: opened, submitted: true } }), ctx);
            return;
          }
          await runtime.sleepUntil(this.now() + WATCH_CHECK_SLICE_MS, { ...cp, conversationId: opened }, ctx);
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
        if (cp.phase === 'check') this.releaseCheckSlot(task.input.scheduleId, cp.checkRunId);
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      },
    });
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
