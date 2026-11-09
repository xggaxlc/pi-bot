import { randomBytes } from 'node:crypto';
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
import {
  computeNextRunAt,
  describeSchedule,
  normalizeScheduleSpec,
  type ScheduleDraft,
  type ScheduleSpec,
} from '../domain/cron.js';
import { resolveSettings } from '../domain/settings.js';
import type { DomainStore } from '../domain/store.js';
import type { ScheduledRunStatus, ScheduledTask, ScheduledTaskRun } from '../domain/types.js';
import { createLogger } from '../log.js';
import { lastAssistantText } from './assignment.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from './ids.js';

const log = createLogger('scheduler');
const bgCtx = BACKGROUND_CONTEXT;

function shortId(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

/** Maximum wake timer slice so system sleep/wake or clock drift never stalls due tasks for hours. */
const MAX_TIMER_SLICE_MS = 30_000;
/** Recurring tasks overdue within 15 minutes catch up once on restart; older missed recurring slots skip ahead. */
export const RESTART_CATCHUP_GRACE_MS = 15 * 60_000;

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
  | { phase: 'run'; workerConversationId: string }
  | {
      phase: 'report';
      workerConversationId: string;
      status: ScheduledRunStatus;
      result: string;
      error: string;
      turns?: number;
      cost?: number;
    };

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
    const delay = Math.min(Math.max(0, earliest - this.now()), MAX_TIMER_SLICE_MS);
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
        const due = this.deps.db.listDueScheduledTasks(now);
        for (const schedule of due) {
          if (!this.running) break;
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

  private async launchRun(
    schedule: ScheduledTask,
    trigger: 'scheduled' | 'manual',
    nowMs: number,
  ): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun } | { ok: false; message: string }> {
    const spec: ScheduleSpec = {
      kind: schedule.kind,
      cronExpr: schedule.cronExpr,
      everyMs: schedule.everyMs,
      atMs: schedule.atMs,
      timezone: schedule.timezone,
    };
    const scheduleSummary = describeSchedule(spec);
    const runId = shortId('sr');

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

    const run = this.deps.db.upsertScheduledTaskRun({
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
    });

    const lockedSchedule = this.deps.db.upsertScheduledTask({
      ...schedule,
      enabled,
      nextRunAt,
      runningRunId: runId,
      runtimeTaskId: null,
      lastStatus: 'running',
      updatedAt: nowMs,
    });
    this.publish(lockedSchedule.botId, lockedSchedule);

    try {
      const dm = await this.deps.ensureDmThread(schedule.botId);
      const timeoutMin = this.timeoutMinFor(schedule.botId);
      const runInput: ScheduledRunInput = {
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
        const id = await tx.createTask(this.runTask, runInput, {
          ownership: { kind: 'conversation' },
          conversationId: dm.id,
          background: true,
        });
        return String(id);
      }, bgCtx);

      const activeRun = this.deps.db.upsertScheduledTaskRun({ ...run, runtimeTaskId });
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
      this.deps.db.upsertScheduledTaskRun({
        ...run,
        status: 'failed',
        error: message,
        completedAt: failedAt,
      });
      const failedSchedule = this.deps.db.upsertScheduledTask({
        ...lockedSchedule,
        runningRunId: null,
        runtimeTaskId: null,
        lastRunAt: failedAt,
        lastStatus: 'failed',
        lastError: message,
        runCount: schedule.runCount + 1,
        consecutiveFailures: schedule.consecutiveFailures + 1,
        updatedAt: failedAt,
      });
      this.publish(failedSchedule.botId, failedSchedule);
      return { ok: false, message: `启动定时任务失败：${message}` };
    }
  }

  /**
   * Startup reconciliation:
   *   1. Any schedule/run marked `running` whose `runtimeTaskId` is no longer live in `pi-durable` is closed as
   *      `failed` AND delivers its completion/failure notice to the owning Bot's DM if not yet notified.
   *   2. Recurring tasks (`cron` / `every`) whose `nextRunAt` is older than `RESTART_CATCHUP_GRACE_MS` advance to
   *      the next future slot so waking a machine after hours of downtime does not fire stale recurring jobs.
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
          const spec: ScheduleSpec = {
            kind: schedule.kind,
            cronExpr: schedule.cronExpr,
            everyMs: schedule.everyMs,
            atMs: schedule.atMs,
            timezone: schedule.timezone,
          };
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
          const spec: ScheduleSpec = {
            kind: schedule.kind,
            cronExpr: schedule.cronExpr,
            everyMs: schedule.everyMs,
            atMs: schedule.atMs,
            timezone: schedule.timezone,
          };
          const nextRunAt = computeNextRunAt(spec, now, { lastRunAt: schedule.lastRunAt });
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
   * Deliver the mandatory completion notification to the owning Bot's main DM conversation (`ensureDmThread`).
   * Uses `type: 'input'` + `whenBusy: 'followUp'` + deterministic `requestId` so:
   *   1. The Bot wakes up reliably (D41: `write` does NOT wake a Bot) without interrupting an active user turn;
   *   2. Crash replays deduplicate on `requestId` (`sched-notify:<runId>`);
   *   3. The chat transcript renders a structured `app.scheduled-report` card rather than a fake user bubble.
   */
  private async notifyOwningBot(
    info: {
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
    },
    ctx: Context,
  ): Promise<void> {
    const bot = this.deps.store.getBot(info.botId);
    if (!bot) return;

    try {
      const dm = await this.deps.ensureDmThread(bot.id);
      const dmId = String(dm.id);
      this.deps.subscribe(dmId);
      await this.deps.refreshBeforeDispatch(dmId);

      const label = statusLabel(info.status);
      // No fallback prose: an empty body means "nothing to report", and inventing 「（未返回正文）」 was exactly what
      // turned a silent run into a message (C3/D122). `finalizeRun` does not call us at all in that case; this stays
      // honest for any future caller.
      const bodyText = info.status === 'completed'
        ? info.result
        : (info.error ? `${info.error}${info.result ? `\n\n部分输出：\n${info.result}` : ''}` : '（执行未成功）');

      const promptForBot = [
        `[定时任务${label}] 「${info.title}」（#${info.scheduleId} · ${info.scheduleSummary}）`,
        `触发方式：${info.trigger === 'manual' ? '手动立即触发' : '计划自动触发'}`,
        `执行状态：${label}`,
        ``,
        `执行结果：`,
        bodyText,
        ``,
        `（这是你自己的定时任务在独立后台会话中的执行通知。请基于上述结果向用户简要汇报结论或跟进必要动作；无需再次执行本次任务。）`,
      ].join('\n');

      const notifiedAt = this.now();
      await dm.submit(
        {
          type: 'input',
          content: promptForBot,
          whenBusy: 'followUp',
          requestId: `sched-notify:${info.runId}`,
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
              text: bodyText,
              error: info.error,
              at: notifiedAt,
            },
          },
        },
        ctx,
      );

      const run = this.deps.db.getScheduledTaskRun(info.runId);
      if (run) {
        this.deps.db.upsertScheduledTaskRun({ ...run, notifiedAt });
      }
    } catch (error) {
      log.warn(`failed to notify bot ${info.botId} for scheduled run ${info.runId}`, error);
    }
  }

  private async finalizeRun(
    info: {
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
      turns?: number;
      cost?: number;
    },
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

    const existingSchedule = this.deps.db.getScheduledTask(info.scheduleId);
    if (existingSchedule) {
      if (existingSchedule.deleteAfterRun && info.status === 'completed' && existingSchedule.kind === 'at') {
        this.deps.db.deleteScheduledTask(existingSchedule.id);
        this.publish(existingSchedule.botId, undefined, existingSchedule.id);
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
        if (existingSchedule.kind === 'at' && info.trigger === 'scheduled') {
          enabled = false;
          nextRunAt = null;
        } else if (enabled && (nextRunAt === null || nextRunAt <= completedAt)) {
          nextRunAt = computeNextRunAt(spec, completedAt, { lastRunAt: completedAt });
          if (nextRunAt === null) enabled = false;
        }

        const stillThisRun = existingSchedule.runningRunId === info.runId;
        const updated = this.deps.db.upsertScheduledTask({
          ...existingSchedule,
          enabled,
          nextRunAt,
          runningRunId: stillThisRun ? null : existingSchedule.runningRunId,
          runtimeTaskId: stillThisRun ? null : existingSchedule.runtimeTaskId,
          lastRunAt: completedAt,
          lastStatus: info.status,
          lastResult: info.result,
          lastError: info.error,
          runCount: existingSchedule.runCount + 1,
          consecutiveFailures: info.status === 'completed' ? 0 : existingSchedule.consecutiveFailures + 1,
          updatedAt: completedAt,
        });
        this.publish(updated.botId, updated);
      }
    }

    // Notification to the owning Bot's main DM thread — **unless the run asked to stay silent** (C3/D122). The run
    // record above is written either way, and `notifiedAt` stays null because nothing was notified: that is the truth
    // of this run, not a gap to paper over.
    if (shouldDeliverRunResult(info.status, info.result)) {
      await this.notifyOwningBot(info, ctx);
    } else {
      log.info(`scheduled run ${info.runId} finished with nothing to report (empty result); nothing delivered to the bot dm`);
    }

    if (info.workerConversationId) {
      try {
        await this.deps.archiveThread(info.workerConversationId, true);
      } catch (error) {
        log.warn(`archiving scheduled worker conversation ${info.workerConversationId} failed`, error);
      }
      try {
        this.deps.unsubscribe?.(info.workerConversationId);
      } catch (error) {
        log.warn(`unsubscribing scheduled worker conversation ${info.workerConversationId} failed`, error);
      }
    }

    this.armTimer();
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

          const triggerLabel =
            task.input.trigger === 'manual' ? '手动立即触发' : `计划自动触发（${task.input.scheduleSummary}）`;
          let formattedNow = new Date(this.now()).toISOString();
          try {
            formattedNow = new Date(this.now()).toLocaleString('zh-CN', {
              timeZone: task.input.timezone,
              hour12: false,
            });
          } catch {
            // keep ISO fallback
          }

          const executionPrompt = [
            `【定时任务触发】`,
            `任务名称：${task.input.title}`,
            `触发方式：${triggerLabel}`,
            `当前时间：${formattedNow}（${task.input.timezone}）`,
            ``,
            `任务内容：`,
            task.input.prompt,
            ``,
            `请独立完成上述任务。`,
            ``,
            `关于结果如何汇报（重要）：`,
            `- 一切正常、没有需要人处理的事：**不要输出任何内容**，直接结束本轮。空回复就是“静默”，平台不会向你的主对话投递任何消息。`,
            `- 一定要显式声明本次无需汇报：整条回复只写 \`[SILENT]\`（不要写字、不要写解释）。`,
            `- 有结论、有异常、有需要用户知道的变化：写清楚完整摘要，它会自动通知到你的主对话。`,
            `- 不要写“（无内容）”“（无异常，按约定静默）”这类占位文字——需要说话时就说清楚，不需要就空着。`,
          ].join('\n');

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

          const timeoutMs = Math.max(1, task.input.timeoutMin) * 60_000;
          let settled: SettledSubmissionRecord | undefined;
          const timedOut = await new Promise<boolean>((resolve) => {
            const disarm = runtime.setTimer(() => resolve(true), timeoutMs);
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
