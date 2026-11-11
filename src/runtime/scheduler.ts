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
import type { ScheduledDelivery, ScheduledRunStatus, ScheduledTask, ScheduledTaskRun } from '../domain/types.js';
import { createLogger } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import { appendJournalLine, firstSentence } from '../memory/journal.js';
import { lastAssistantText } from './assignment.js';
import { confirmReceipt, type ReceiptRecord } from './delivery-confirm.js';
import { toReceiptRecord } from './delivery-ledger.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from './ids.js';
import { settleRoutine, type RoutineSettleInput, type RoutineSettleResult, type RoutineSettleStatus } from './routine-settle.js';
import { scheduledReportRequestId, scheduledWakeRequestId } from './work-ids.js';
import { applyWorkStatus } from './work-status.js';
import { UNKNOWN_REASON } from './turn-limit.js';
import type { WorkTask, WorkTaskInput } from './work-task.js';

const log = createLogger('scheduler');
const bgCtx = BACKGROUND_CONTEXT;

function shortId(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

/** Maximum wake timer slice so system sleep/wake or clock drift never stalls due tasks for hours. */
const MAX_TIMER_SLICE_MS = 30_000;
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

/**
 * Everything one delivery to the owning Bot needs (S-a / D151) — the same shape for the automatic path
 * (`finalizeRun`, `reconcileScheduledTasks`) and for 手动「让它跟进」.
 */
export interface ScheduledRunDelivery {
  scheduleId: string;
  runId: string;
  botId: string;
  title: string;
  scheduleSummary: string;
  trigger: 'scheduled' | 'manual';
  workerConversationId: string;
  status: ScheduledRunStatus;
  result: string;
  error: string;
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

export interface CreateScheduledTaskInput extends ScheduleDraft {
  botId: string;
  title: string;
  prompt: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  createdBy?: 'user' | 'bot';
}

export interface UpdateScheduledTaskPatch extends ScheduleDraft {
  title?: string;
  prompt?: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
}

/**
 * The explicit "nothing to report" marker a scheduled run may emit as its whole answer (C3/D122).
 *
 * Before this existed, the only way for a run to say "nothing happened" was to *write something* — a model can't
 * produce an empty reply through the chat interface, so it wrote 「（无内容——按约定静默）」, the platform took that
 * as the result and posted it as the notification. The marker gives silence a first-class spelling; the wording is
 * in `executionPrompt` so the model knows it is allowed to say nothing at all.
 */
export const SILENT_MARKER = '[SILENT]';

/**
 * Does this run's result deserve a message in the owning bot's DM? (C3/D122)
 *
 * - **Failures always report**: a timeout or a crash is exactly what a schedule exists to surface.
 * - **Empty/blank result on success = silent**: nothing worth waking the bot for, no entry, no wake-up round. The run
 *   record still lands in the schedule's history (`status`, `result: ''`), so the execution is auditable.
 * - **`[SILENT]` as the whole answer = silent**, case-insensitively: the documented marker, tolerated in lower case
 *   because models do not reliably preserve it.
 *
 * Anything else is delivered verbatim — including a short "all good" line, which the user asked for by writing a
 * prompt that wants it.
 */
export function shouldDeliverRunResult(status: ScheduledRunStatus, result: string): boolean {
  if (status !== 'completed') return true;
  const text = (result ?? '').trim();
  if (text.length === 0) return false;
  return text.toUpperCase() !== SILENT_MARKER;
}

function statusLabel(status: ScheduledRunStatus): string {
  switch (status) {
    case 'completed':
      return '已完成';
    case 'timeout':
      return '执行超时';
    case 'cancelled':
      return '已取消';
    case 'running':
      return '执行中';
    case 'failed':
    default:
      return '执行失败';
  }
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
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private ticking = false;
  private retickRequested = false;
  readonly runTask: ScheduledRunTask;

  constructor(private readonly deps: SchedulerDeps) {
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

  /** Start dynamic wake loop after harness resume and startup reconciliation. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.armTimer();
    void this.tick();
  }

  /**
   * Whether the wake loop is armed — `/health?deep=1` reports it (G-6).
   *
   * A **flag**, not "did something happen in the last N seconds": a scheduler with nothing due does not tick, and
   * an idle-but-healthy scheduler must not read as `down`.
   */
  isRunning(): boolean {
    return this.running;
  }

  /** Disarm wake timer cleanly on shutdown. */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  armTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.running) return;
    const earliest = this.deps.db.earliestNextRunAt();
    if (earliest === null) return;
    let delay = Math.min(Math.max(0, earliest - this.now()), MAX_TIMER_SLICE_MS);
    // 满员时到期计划「留下次切片再试」：此时 `next_run_at` 留在过去，若照常算 0 就会变成 0 ms 空转。
    // 抬到一个切片的最小间隔即可 —— 那条计划一点没丢，只是要等有空位。
    if (this.deps.db.countRunningScheduledTasks() >= MAX_CONCURRENT_SCHEDULED_RUNS) {
      delay = Math.max(delay, MAX_TIMER_SLICE_MS);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delay);
    this.timer.unref?.();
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

  create(
    input: CreateScheduledTaskInput,
  ): { ok: true; schedule: ScheduledTask } | { ok: false; message: string } {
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
      runningRunId: null,
      runtimeTaskId: null,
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
    this.armTimer();
    return { ok: true, schedule };
  }

  update(
    id: string,
    patch: UpdateScheduledTaskPatch,
    actorBotId?: string,
  ): { ok: true; schedule: ScheduledTask } | { ok: false; message: string } {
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

    const updated = this.deps.db.upsertScheduledTask({
      ...existing,
      title: title.slice(0, 120),
      prompt,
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
    this.armTimer();
    return { ok: true, schedule: updated };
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
    this.armTimer();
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
    this.deps.db.deleteScheduledTask(id);
    this.publish(existing.botId, undefined, id);
    this.armTimer();
    return { ok: true, message: `已删除定时任务「${existing.title}」（#${id}）。` };
  }

  async deleteForBot(botId: string): Promise<number> {
    const tasks = this.deps.db.listScheduledTasks({ botId });
    for (const item of tasks) {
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
    this.armTimer();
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

    const launched = await this.launchRun(existing, 'manual', this.now());
    if (launched.ok === false) return launched;
    this.armTimer();
    return launched;
  }

  /** Execute due scheduled tasks; serialized so concurrent wakeups never launch overlapping runs of the same job. */
  async tick(): Promise<number> {
    if (!this.running) return 0;
    if (this.ticking) {
      this.retickRequested = true;
      return 0;
    }
    this.ticking = true;
    let launchedCount = 0;
    try {
      do {
        this.retickRequested = false;
        const now = this.now();

        // 1) 上一次还在跑（S-b / D151）。`listDueScheduledTasks` 挡掉 `running_run_id` 非空的行，所以这些到期
        //    槽位必须单独查；每个计划只处理当前这一个 `next_run_at`，落一行 `skipped` 后把 next 推走。
        for (const schedule of this.deps.db.listOverlappingScheduledTasks(now)) {
          if (!this.running) break;
          this.recordOverlapSkip(schedule, now);
        }

        // 2) 到期计划。满员时**不启动、不写行、不改 next_run_at**：下一个 ≤30 秒的切片再看一眼（列表按
        //    `next_run_at ASC` 排，最早到期的在前面，不会被后来的插队饿死）。
        const due = this.deps.db.listDueScheduledTasks(now);
        for (const schedule of due) {
          if (!this.running) break;
          if (this.deps.db.countRunningScheduledTasks() >= MAX_CONCURRENT_SCHEDULED_RUNS) break;
          // Re-read fresh row in case a manual run or pause landed concurrently.
          const fresh = this.deps.db.getScheduledTask(schedule.id);
          if (!fresh || !fresh.enabled || fresh.runningRunId) continue;

          if (!this.deps.store.getBot(fresh.botId)) {
            const disabled = this.deps.db.upsertScheduledTask({
              ...fresh,
              enabled: false,
              nextRunAt: null,
              lastError: `所属 Bot「${fresh.botId}」已被删除，自动停用`,
              updatedAt: now,
            });
            this.publish(disabled.botId, disabled);
            continue;
          }

          const res = await this.launchRun(fresh, 'scheduled', now);
          if (res.ok) launchedCount += 1;
        }
      } while (this.retickRequested && this.running);
    } catch (error) {
      log.warn('scheduler tick failed', error);
    } finally {
      this.ticking = false;
      this.armTimer();
    }
    return launchedCount;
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
  ): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun } | { ok: false; message: string }> {
    const spec = this.specOf(schedule);
    const scheduleSummary = describeSchedule(spec);
    const runId = shortId('sr');
    // 幂等键就是槽位（S-b / D151）：计划触发认领它自己的 `next_run_at`，手动触发没有槽位（写 NULL，不进唯一索引）。
    const scheduledAt = trigger === 'scheduled' ? schedule.nextRunAt : null;

    // Advance `nextRunAt` immediately when triggered by schedule so offline gaps coalesce into a single run.
    let nextRunAt = schedule.nextRunAt;
    let enabled = schedule.enabled;
    if (trigger === 'scheduled') {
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
            await this.notifyOwningBot({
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

        if (
          schedule.enabled &&
          schedule.kind !== 'at' &&
          schedule.nextRunAt !== null &&
          now - schedule.nextRunAt > RESTART_CATCHUP_GRACE_MS
        ) {
          // 停机超过 15 分钟：不补跑，但**留下历史**——不然「错过了」和「按时跑了但没结果」在运行记录里长得一模一样。
          // 库里每个计划只有一个 `next_run_at`，所以只针对这一档记一行，不为中间的空档各写一行（D151）。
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
          advancedSchedules += 1;
        }
      }
    } catch (error) {
      log.warn('reconciling scheduled tasks failed', error);
    }
    return { recoveredRuns, advancedSchedules };
  }

  /**
   * Deliver a finished run into the owning Bot's main DM: **one visible card, then (only for `wake`) one wake-up input**
   * (S-a / D151).
   *
   * Order is fixed and it matters:
   *   1. `type: 'write'` + `requestId: sched-report:<runId>` — a display-only `app.scheduled-report` entry. It lands in
   *      the transcript immediately, even while the DM is mid-turn, and `notified_at` is stamped only after it settled.
   *      If this fails: `notified_at` stays null, the reason is logged, and **no wake-up is sent** — waking a Bot for a
   *      card that does not exist is how a notification becomes a phantom.
   *   2. `deliver === 'wake'` only: `type: 'input'` with today's `promptForBot` **verbatim** (`whenBusy: 'followUp'`,
   *      `requestId: sched-notify:<runId>`). Its entry is the same kind with `data.wake: true` and nothing else —
   *      `toThreadEntry` drops it, so the transcript still shows exactly one card and never the internal prompt.
   *      Success stamps `woken_at`; failure only logs, leaving the card in place.
   */
  private async notifyOwningBot(info: ScheduledRunDelivery, ctx: Context): Promise<void> {
    if (!this.deps.store.getBot(info.botId)) return;

    const schedule = this.deps.db.getScheduledTask(info.scheduleId);
    const deliver: ScheduledDelivery = schedule?.deliver ?? 'wake';
    const run = this.deps.db.getScheduledTaskRun(info.runId);
    // 计划触发 = 被认领的那个 `next_run_at`；手动 = 「立即运行」按下的时刻。UI 用 `runAt` 当标题里的时间。
    const runAt = run?.scheduledAt ?? run?.startedAt ?? this.now();

    const cardWritten = await this.writeReportCard(info, { deliver, runAt }, ctx);
    if (!cardWritten) return;

    if (deliver === 'wake') await this.submitWake(info, ctx);
  }

  /**
   * 卡片正文。成功用 `result`；失败用 `error`，有部分输出就接上——这句话是 D122 定下的，不要改。
   * 没有 fallback 散文：空正文就是「没什么可报」，编一句「（未返回正文）」恰好是把静默变成消息的那个 bug。
   */
  private static bodyTextOf(info: ScheduledRunDelivery): string {
    return info.status === 'completed'
      ? info.result
      : info.error
        ? `${info.error}${info.result ? `\n\n部分输出：\n${info.result}` : ''}`
        : '（执行未成功）';
  }

  /** 叫醒用的内部提示词：与 S-a 之前**逐字相同**（T-d 的搬家表里没有这一段，本篇不改不搬）。 */
  private static wakePromptFor(info: ScheduledRunDelivery): string {
    const label = statusLabel(info.status);
    return [
      `[定时任务${label}] 「${info.title}」（#${info.scheduleId} · ${info.scheduleSummary}）`,
      `触发方式：${info.trigger === 'manual' ? '手动立即触发' : '计划自动触发'}`,
      `执行状态：${label}`,
      ``,
      `执行结果：`,
      SchedulerService.bodyTextOf(info),
      ``,
      `（这是你自己的定时任务在独立后台会话中的执行通知。请基于上述结果向用户简要汇报结论或跟进必要动作；无需再次执行本次任务。）`,
    ].join('\n');
  }

  /** Ensure the DM, subscribe to it and refresh before dispatch — shared by both delivery steps. */
  private async dmFor(botId: string): Promise<Conversation | undefined> {
    const bot = this.deps.store.getBot(botId);
    if (!bot) return undefined;
    const dm = await this.deps.ensureDmThread(bot.id);
    const dmId = String(dm.id);
    this.deps.subscribe(dmId);
    await this.deps.refreshBeforeDispatch(dmId);
    return dm;
  }

  /** 第 1 步：写可见卡片（display-only write）。返回 `true` = 卡片已经落进转录且 `notified_at` 已补上。 */
  private async writeReportCard(
    info: ScheduledRunDelivery,
    extra: { deliver: ScheduledDelivery; runAt: number },
    ctx: Context,
  ): Promise<boolean> {
    try {
      const dm = await this.dmFor(info.botId);
      if (!dm) return false;
      const at = this.now();
      const submission = await dm.submit(
        {
          type: 'write',
          requestId: scheduledReportRequestId(info.runId),
          entry: {
            kind: 'app.scheduled-report',
            data: {
              scheduleId: info.scheduleId,
              runId: info.runId,
              title: info.title,
              scheduleSummary: info.scheduleSummary,
              status: info.status,
              trigger: info.trigger,
              workerConversationId: info.workerConversationId,
              text: SchedulerService.bodyTextOf(info),
              error: info.error,
              at,
              deliver: extra.deliver,
              runAt: extra.runAt,
            },
          },
        },
        ctx,
      );
      const settled = await submission.wait(ctx);
      if (settled.status !== 'done') {
        log.warn(`scheduled run ${info.runId}: report card was not placed (${settled.status})`);
        return false;
      }
      // 重放撞上同一个 `requestId`：pi-durable 不会插第二条，这把还是 null 的 `notified_at` 补上。
      // 两列同时间（H4）：`notified_at` 与 `delivered_at` 在 `work_items` 上是**同一列**（`readRoutineRun` 的
      // `notifiedAt ← delivered_at`），这一次写就是两列同值——卡片那一刻的 `at` 也是巡检看到的送达时刻。
      const run = this.deps.db.getScheduledTaskRun(info.runId);
      if (run && run.notifiedAt === null) {
        this.deps.db.upsertScheduledTaskRun({ ...run, notifiedAt: at });
      }
      return true;
    } catch (error) {
      log.warn(`failed to write the scheduled report card for bot ${info.botId} (run ${info.runId})`, error);
      return false;
    }
  }

  /**
   * 第 2 步（仅 `wake`，或手动「让它跟进」）：发叫醒 input。
   *
   * **`woken_at` 只在确认之后写**（H4 / 账本 §3.1）：`submit()` 返回 ≠ 父会话里有这条 entry——排队中的 input
   * 点一次停止就撜了，先写时间戳就是「列上已叫醒、队列里已被撜掉」。判「进没进转录」一律走 H1 的
   * `confirmReceipt`：`stamp` 才盖章、`observe` 只观察、原 id 死过一次才换一次 `:re`（D42）。
   *
   * 返回 `true` = 这条叫醒已经进转录**或**还在底座里排着（两者都不该让调用方报错）；`false` = 它死了、
   * 或者换了 `:re` 也死了（`followScheduledRun` 据此回 500）。
   */
  private async submitWake(info: ScheduledRunDelivery, ctx: Context): Promise<boolean> {
    try {
      const dm = await this.dmFor(info.botId);
      if (!dm) return false;
      const at = this.now();
      // 原 id 还活着时禁止 `:re`；原 id 已死才换 key，且只换一次。
      let requestId = scheduledWakeRequestId(info.runId);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const record = await SchedulerService.wakeRecord(dm, requestId, ctx);
        const verdict = confirmReceipt({ requestId, record, now: at });
        if (verdict.action === 'stamp') {
          this.stampWoken(info.runId, at);
          return true;
        }
        // 还在排队：不提交、也不盖章（停止还会把它撜掉）。
        if (verdict.action === 'observe') return true;
        if (verdict.action === 'submit') {
          const submission = await dm.submit(
            {
              type: 'input',
              content: SchedulerService.wakePromptFor(info),
              whenBusy: 'followUp',
              requestId: verdict.requestId,
              entry: {
                kind: 'app.scheduled-report',
                // 只有这四项：提示词不进 `data`，否则回滚后的旧前端会把内部提示词画成用户气泡。
                data: { wake: true, scheduleId: info.scheduleId, runId: info.runId, at },
              },
            },
            ctx,
          );
          // 再看一眼记录，不看 `submit()` 的返回值：刚交出去的那条多半还在 `queued`。
          const fresh = SchedulerService.toRecord(await submission.status(ctx));
          const after = confirmReceipt({ requestId: verdict.requestId, record: fresh, now: at });
          if (after.action === 'stamp') {
            this.stampWoken(info.runId, at);
            return true;
          }
          return after.action !== 'exhausted';
        }
        if (verdict.action === 'retry') {
          requestId = verdict.requestId;
          continue;
        }
        return false;
      }
      return false;
    } catch (error) {
      log.warn(`failed to wake bot ${info.botId} for scheduled run ${info.runId}`, error);
      return false;
    }
  }

  /** `woken_at` 的窄写：已经有了就不再改（重放不把更晚的时刻盖上去）。 */
  private stampWoken(runId: string, at: number): void {
    const run = this.deps.db.getScheduledTaskRun(runId);
    if (run && !run.wokenAt) this.deps.db.upsertScheduledTaskRun({ ...run, wokenAt: at });
  }

  /**
   * 一条叫醒提交的记录（H1 的确认函数吃它）。**不存在的 id 返回 `undefined`**：没有记录是一个正常答案，不是异常。
   */
  private static async wakeRecord(
    dm: Conversation,
    requestId: string,
    ctx: Context,
  ): Promise<ReceiptRecord | undefined> {
    const record = await dm.commit(async (tx) => tx.submissionByRequest(dm.id, requestId), ctx);
    return SchedulerService.toRecord(record);
  }

  /** 底座记录 → 确认函数的入参（`continue` 不落 entry，当「没有记录」）。 */
  private static toRecord(record: SubmissionRecord | undefined): ReceiptRecord | undefined {
    return toReceiptRecord(record);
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

    const woke = await this.submitWake(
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
   * 一轮定时运行的收尾：**调度账 + 归档 + `armTimer()` 都在 `settleRoutine` 里**（G4b-settle）。
   *
   * 这里只剩三件：
   *
   * 1. 在途旧任务的**运行行**收尾——`defineRunTask` 的 `report` / `open` 仍走这条旧路径，`status` 由这一次
   *    `upsertScheduledTaskRun` 写（§2.3：新路径的 status 是 `apply` 的活，settle 不 `SET status`）。
   * 2. `settleRoutine(...)`（计划表那几列、`deleteAfterRun`、归档、`armTimer()`）。
   * 3. 通知：`shouldDeliverRunResult` 为真才 `notifyOwningBot`，紧接着 journal 一句（H4 换的是这一层）。
   */
  private async finalizeRun(
    info: ScheduledRunDelivery & { turns?: number; cost?: number },
    ctx: Context,
  ): Promise<void> {
    const completedAt = this.now();
    const existingRun = this.deps.db.getScheduledTaskRun(info.runId);
    if (existingRun) {
      this.deps.db.upsertScheduledTaskRun({
        ...existingRun,
        workerConversationId: info.workerConversationId || existingRun.workerConversationId,
        status: info.status,
        completedAt: existingRun.completedAt ?? completedAt,
        turns: info.turns ?? existingRun.turns,
        cost: info.cost ?? existingRun.cost,
        result: info.result,
        error: info.error,
      });
    }

    await this.settleWorkRun({
      scheduleId: info.scheduleId,
      runId: info.runId,
      // 两个调用点（`report` 相位、`open` 里所属 Bot 不存在）只会传 completed / failed / timeout。
      status: info.status as RoutineSettleStatus,
      trigger: info.trigger,
      result: info.result,
      error: info.error,
      turns: info.turns,
      cost: info.cost,
      workerConversationId: info.workerConversationId,
    });

    await this.deliverRunResult(info, ctx);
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
      armTimer: () => this.armTimer(),
    });
  }

  /**
   * 通知这一半：静默判定 + `notifyOwningBot`（卡片 / 叫醒）+ journal 一句。
   *
   * 旧路径里这是 `finalizeRun` 的尾巴，新路径里 `Platform` 的 `delivery.routine` 适配器转调同一个方法：
   * 两边一根句子都不各写一份。H4 换的是 `writeReportCard` / `submitWake` 的内部，这一层不动。
   */
  async deliverRunResult(info: ScheduledRunDelivery, ctx: Context = bgCtx): Promise<void> {
    // Notification to the owning Bot's main DM thread — **unless the run asked to stay silent** (C3/D122). The run
    // record is written either way, and `notifiedAt` stays null because nothing was notified: that is the truth
    // of this run, not a gap to paper over.
    if (shouldDeliverRunResult(info.status, info.result)) {
      await this.notifyOwningBot(info, ctx);
      // M-d: the run's result is on its way to the bot, so the day's journal gets the one-line version of it.
      appendJournalLine({
        botId: info.botId,
        text: `定时任务「${info.title}」${statusLabel(info.status)}：${firstSentence(info.result)}`,
        src: `routine/${info.runId}`,
      });
    } else {
      log.info(`scheduled run ${info.runId} finished with nothing to report (empty result); nothing delivered to the bot dm`);
    }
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
            await this.finalizeRun(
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
          await this.finalizeRun(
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
        this.armTimer();
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      },
    });
  }
}
