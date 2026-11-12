/**
 * 定时运行的**投递**半边：卡片、叫醒、运行行收尾、静默判定。
 *
 * 从 `scheduler.ts` 整块搬来（S-h 第一刀，规格 `docs/archive/refactor/03-spec-phase2-rest.md` §4）。函数体逐字未改，
 * 只有三类机械替换（清单由 `sh-move-extract.mjs` 打印）：类改名 `SchedulerService.` → `RoutineDelivery.`、
 * 时钟改注入 `this.now()` → `this.deps.now()`、网关要调的三个方法去掉 `private`。
 *
 * **成环禁令**（规格 §4）：本文件不得 import `scheduler.ts` / `routine-service.ts`。反向依赖（调度账收尾）
 * 一律走 `RoutineDeliveryDeps.settleWorkRun` 注入。
 *
 * 日志分类仍是 `scheduler`：搬移不改日志口径，改名等于让按分类过滤的人以为定时不投递了。
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Conversation, SubmissionRecord } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { ScheduledDelivery, ScheduledRunStatus } from '../domain/types.js';
import { createLogger } from '../log.js';
import { appendJournalLine, firstSentence } from '../memory/journal.js';
import { confirmReceipt, type ReceiptRecord } from './delivery-confirm.js';
import { toReceiptRecord } from './delivery-ledger.js';
import type { RoutineSettleInput, RoutineSettleResult, RoutineSettleStatus } from './routine-settle.js';
import { scheduledReportRequestId, scheduledWakeRequestId } from './work-ids.js';

const log = createLogger('scheduler');
const bgCtx = BACKGROUND_CONTEXT;

export interface RoutineDeliveryDeps {
  db: BotDb;
  store: DomainStore;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  subscribe: (conversationId: string) => () => void;
  refreshBeforeDispatch: (conversationId: string) => Promise<void>;
  /** 调度账的收尾（`settleRoutine` + 计划表那几列 + 归档 + 叫醒计时器）。由网关注入，本文件不回指 scheduler。 */
  settleWorkRun: (info: RoutineSettleInput) => Promise<RoutineSettleResult>;
  now: () => number;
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

/** 卡片 / 叫醒 / 收尾。网关 `SchedulerService` 只留一行转发与构造函数。 */
export class RoutineDelivery {
  constructor(private readonly deps: RoutineDeliveryDeps) {}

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
  async notifyOwningBot(info: ScheduledRunDelivery, ctx: Context): Promise<void> {
    if (!this.deps.store.getBot(info.botId)) return;

    const schedule = this.deps.db.getScheduledTask(info.scheduleId);
    const deliver: ScheduledDelivery = schedule?.deliver ?? 'wake';
    const run = this.deps.db.getScheduledTaskRun(info.runId);
    // 计划触发 = 被认领的那个 `next_run_at`；手动 = 「立即运行」按下的时刻。UI 用 `runAt` 当标题里的时间。
    const runAt = run?.scheduledAt ?? run?.startedAt ?? this.deps.now();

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
      RoutineDelivery.bodyTextOf(info),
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
      const at = this.deps.now();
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
              text: RoutineDelivery.bodyTextOf(info),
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
  async submitWake(info: ScheduledRunDelivery, ctx: Context): Promise<boolean> {
    try {
      const dm = await this.dmFor(info.botId);
      if (!dm) return false;
      const at = this.deps.now();
      // 原 id 还活着时禁止 `:re`；原 id 已死才换 key，且只换一次。
      let requestId = scheduledWakeRequestId(info.runId);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const record = await RoutineDelivery.wakeRecord(dm, requestId, ctx);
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
              content: RoutineDelivery.wakePromptFor(info),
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
          const fresh = RoutineDelivery.toRecord(await submission.status(ctx));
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
    return RoutineDelivery.toRecord(record);
  }

  /** 底座记录 → 确认函数的入参（`continue` 不落 entry，当「没有记录」）。 */
  private static toRecord(record: SubmissionRecord | undefined): ReceiptRecord | undefined {
    return toReceiptRecord(record);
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
  async finalizeRun(
    info: ScheduledRunDelivery & { turns?: number; cost?: number },
    ctx: Context,
  ): Promise<void> {
    const completedAt = this.deps.now();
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
   * 调度账的收尾，一个口——**实现在网关**（`settleRoutine`，G4b-settle）。
   *
   * 这里只转发：`finalizeRun` 的正文因此逐字不动（§4：反向依赖一律构造注入）。`settleRoutine` 自带
   * `BEGIN IMMEDIATE`，调用方不能包事务，那条约束仍由网关那一侧负责。
   */
  async settleWorkRun(info: RoutineSettleInput): Promise<RoutineSettleResult> {
    return this.deps.settleWorkRun(info);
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
}
