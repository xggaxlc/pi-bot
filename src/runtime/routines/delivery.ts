/**
 * 定时运行的**投递**半边：卡片、叫醒、运行行收尾、静默判定。
 *
 * 从 `scheduler.ts` 整块搬来（S-h 第一刀）。函数体逐字未改，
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
import type { BotDb } from '../../db.js';
import type { DomainStore } from '../../domain/store.js';
import type { BotConfig, ScheduledDelivery, ScheduledRunStatus } from '../../domain/types.js';
import { createLogger } from '../../log.js';
import { appendJournalLine, firstSentence } from '../../memory/journal.js';
import { confirmReceipt, type ReceiptRecord } from '../delivery/confirm.js';
import { toReceiptRecord } from '../delivery/ledger.js';
import { waiveReceiptForWork } from '../delivery/receipt-outbox-store.js';
import type { RoutineSettleInput, RoutineSettleResult, RoutineSettleStatus } from './settle.js';
import {
  followUpInFlight,
  shouldDeliverRunResult,
  spawnedWorkIdsOf,
  type WakeSubmissionStatus,
} from './outcome.js';
import { RECEIPT_RETRY_SUFFIX, scheduledReportRequestId, scheduledWakeRequestId } from '../work-ids.js';
import { renderPrompt } from '../../prompts/render.js';
import { neutralizeIdentityPrefixes, sanitizeXmlAttr } from '../../security/external-content.js';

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
  deliverAcpRoutineWake?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
  }) => Promise<void> | void;
  /** 完成 journal 的统一写入口（platform-wiring 注入 Platform.appendJournal，顺带累计整合活动）；缺省走 appendJournalLine。 */
  appendJournal?: (input: { botId: string; text: string; src: string }) => boolean;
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
  /**
   * D220：`routine_complete` 的 `notify`。`undefined` = 这一轮没调收尾工具（按正文空不空判）；`false` = 明确不找人。
   * 失败 / 超时 / 取消不看它（一律投递）。
   */
  notify?: boolean;
  /** Outbox 重试 / 恢复时覆盖写卡的 `requestId`（D258），默认为 `scheduledReportRequestId(runId)`。 */
  reportRequestId?: string;
}

/** `deliver` 里哪两档会叫醒主对话（`card` 只写卡片）。 */
export function deliveryWakes(deliver: ScheduledDelivery): boolean {
  return deliver === 'wake' || deliver === 'if_needed';
}

/**
 * 投递判定（D122，D220 修订）在 `routine-outcome.ts`（叶子模块，`routine-task.ts` 也要用它）。这里再导出一次，
 * 旧调用点（`scheduler.ts` 的 re-export、`work-runtime.ts`）不必改 import。`[SILENT]` 已删除：没有别名。
 */
export { shouldDeliverRunResult } from './outcome.js';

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
   *   2. `deliver === 'wake'` / `'if_needed'` (D220): `type: 'input'` with the wake prompt (`whenBusy: 'followUp'`,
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

    if (deliveryWakes(deliver)) await this.submitWake(info, ctx);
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

  /**
   * 叫醒用的内部提示词（D220 起在 `prompts/events/routine-wake.md`，取消了 S-a「逐字不改」的约束）。
   *
   * 告诉主对话这是定时任务送来的结果（D227：巡检类只检查没修、执行类做完了能做的）：在主对话或后台任务里接手，**不要**把长活塞回定时任务的 worker
   * （那会让下一次触发叠在这一次上，D220 的动机）。
   */
  private static wakePromptFor(info: ScheduledRunDelivery): string {
    const label = statusLabel(info.status);
    return renderPrompt('events/routine-wake', {
      routine: {
        label,
        title: sanitizeXmlAttr(info.title),
        scheduleId: info.scheduleId,
        schedule: sanitizeXmlAttr(info.scheduleSummary),
        trigger: info.trigger === 'manual' ? '手动立即触发' : '计划自动触发',
        // D233：定时任务的结果正文来自 worker（可能转述了网页 / 工具输出），伪造的身份前缀中和掉。
        body: neutralizeIdentityPrefixes(RoutineDelivery.bodyTextOf(info)),
      },
    });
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
          requestId: info.reportRequestId ?? scheduledReportRequestId(info.runId),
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
      const bot = this.deps.store.getBot(info.botId);
      if (bot?.acpAgentId?.trim()) {
        const requestId = scheduledWakeRequestId(info.runId);
        const existing = await RoutineDelivery.wakeRecord(dm, requestId, ctx);
        if (existing?.entry !== undefined) {
          this.stampWoken(info.runId, at);
          return true;
        }
        this.markWakeRequested(info.runId, at);
        const submission = await dm.submit(
          {
            type: 'write',
            requestId,
            entry: {
              kind: 'app.scheduled-report',
              data: { wake: true, scheduleId: info.scheduleId, runId: info.runId, at },
            },
          },
          ctx,
        );
        const settled = await submission.wait(ctx);
        if (settled.status !== 'done') return false;
        await this.deps.deliverAcpRoutineWake?.({
          conversation: dm,
          conversationId: String(dm.id),
          bot,
          modelPrompt: RoutineDelivery.wakePromptFor(info),
          displayText: RoutineDelivery.bodyTextOf(info),
        });
        this.stampWoken(info.runId, at);
        return true;
      }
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
          // D220：先在运行行上记「叫醒发出去过」（`meta.wake_requested_at`）。排队中的叫醒还没有 `woken_at`，
          // 下一次巡检判「上一次跟进是否还在进行」时靠这个标记找到它。
          this.markWakeRequested(info.runId, at);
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

  /** `meta.wake_requested_at` 的窄写（D220）：只写第一次，重放与 `:re` 不改。 */
  private markWakeRequested(runId: string, at: number): void {
    this.deps.db.db
      .prepare(
        `UPDATE work_items SET meta = json_set(COALESCE(meta, '{}'), '$.wake_requested_at', ?)
          WHERE id = ? AND kind = 'routine_run' AND json_extract(meta, '$.wake_requested_at') IS NULL`,
      )
      .run(at, runId);
  }

  /**
   * `meta.followup_suppressed_by`（D220）：这一轮该投递，但上一次跟进还在进行，所以没发卡片、没叫醒。
   *
   * 同一次写把送达账本的 `receipt` 从 `required` 改成 `waived`（H4 §2.3「不必再送」的理由之一）：否则巡检
   * （`receipt='required' AND delivered_at IS NULL`）会在 30 秒后把这张被有意压下的卡片补发出去。
   */
  private markFollowUpSuppressed(runId: string, previousRunId: string, reason: string): void {
    const db = this.deps.db.db;
    db.prepare(
      `UPDATE work_items
          SET meta = json_set(COALESCE(meta, '{}'), '$.followup_suppressed_by', ?, '$.followup_suppressed_reason', ?)
        WHERE id = ? AND kind = 'routine_run'`,
    ).run(previousRunId, reason, runId);
    waiveReceiptForWork(db, runId, this.deps.now());
  }

  /**
   * 同一计划上一次叫醒的跟进还在不在进行（D220 第 4 条）。返回那一次的 run id 与原因；不在进行 → `undefined`。
   *
   * 找「上一次叫醒」只看运行行上的 `meta.wake_requested_at`（本文件 `submitWake` 写的），再按 requestId
   * （`sched-notify:<runId>` 与它唯一的 `:re`）读 DM 里那条 input 的状态：
   * - `queued` / `placed`：主对话还没跑完这一轮；
   * - `done`：读这一轮（叫醒 input 到答案之间）的转录，`assign_task` / `spawn_subagent` 派出去的活还有没终态的
   *   也算在进行。
   *
   * 主对话在和用户聊别的**不算**：判据只看那条叫醒 input 自己和它那一轮派出的活。读不到（DM 不在、底座抛错）
   * 按「不在进行」处理——宁可多发一张卡，也不吞掉巡检结果。
   */
  async previousFollowUpInFlight(
    info: Pick<ScheduledRunDelivery, 'scheduleId' | 'runId' | 'botId'>,
    ctx: Context,
  ): Promise<{ runId: string; reason: string } | undefined> {
    const prior = this.deps.db.db
      .prepare(
        `SELECT id FROM work_items
          WHERE kind = 'routine_run' AND schedule_id = ? AND id <> ?
            AND json_extract(meta, '$.wake_requested_at') IS NOT NULL
          ORDER BY json_extract(meta, '$.wake_requested_at') DESC, started_at DESC, id DESC
          LIMIT 1`,
      )
      .get(info.scheduleId, info.runId) as { id?: unknown } | undefined;
    if (!prior || typeof prior.id !== 'string') return undefined;
    const priorRunId = prior.id;
    try {
      if (!this.deps.store.getBot(info.botId)) return undefined;
      const dm = await this.deps.ensureDmThread(info.botId);
      const base = scheduledWakeRequestId(priorRunId);
      const records: SubmissionRecord[] = [];
      for (const requestId of [base, `${base}${RECEIPT_RETRY_SUFFIX}`]) {
        const record = await dm.commit(async (tx) => tx.submissionByRequest(dm.id, requestId), ctx);
        if (record !== undefined && record.type === 'input') records.push(record);
      }
      const wake: WakeSubmissionStatus[] = records.map((record) => record.status as WakeSubmissionStatus);
      const spawned: string[] = [];
      for (const record of records) {
        if (record.status !== 'done') continue;
        const page = await dm.entries({ minEntryId: record.entry, maxEntryId: record.answer }, 500, undefined, ctx);
        spawned.push(...spawnedWorkIdsOf(page.items));
      }
      const spawnedStatuses = spawned.length === 0 ? [] : this.workStatuses(spawned);
      const reason = followUpInFlight({ wake, spawnedStatuses });
      return reason === undefined ? undefined : { runId: priorRunId, reason };
    } catch (error) {
      log.warn(`scheduled run ${info.runId}: could not check the previous follow-up (${priorRunId})`, error);
      return undefined;
    }
  }

  /** 一组 `work_items` 的状态（工单 / 分身的 id 就是行 id）。 */
  private workStatuses(ids: readonly string[]): string[] {
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.deps.db.db
      .prepare(`SELECT status FROM work_items WHERE id IN (${placeholders})`)
      .all(...ids) as { status?: unknown }[];
    return rows.map((row) => String(row.status ?? ''));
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
    // Notification to the owning Bot's main DM thread — **unless the run has nothing for the user** (D122 / D220):
    // `notify: false` from `routine_complete`, or an empty answer without it. The run record is written either way,
    // and `notifiedAt` stays null because nothing was notified: that is the truth of this run, not a gap to paper over.
    if (!shouldDeliverRunResult(info.status, info.result, info.notify)) {
      log.info(
        `scheduled run ${info.runId} finished with nothing for the user (${info.notify === false ? 'notify=false' : 'empty result'}); ` +
          'nothing delivered to the bot dm',
      );
      return;
    }
    // D220 第 4 条：同一计划上一次叫醒的跟进（修复）还在进行，这一次巡检只记执行记录：不发卡片、不再叫醒。
    // 只拦计划触发；手动「立即运行」是人就在跟前要的结果，照常投递。
    if (info.trigger === 'scheduled') {
      const busy = await this.previousFollowUpInFlight(info, ctx);
      if (busy) {
        this.markFollowUpSuppressed(info.runId, busy.runId, busy.reason);
        log.info(
          `scheduled run ${info.runId}: previous follow-up of ${busy.runId} still in progress (${busy.reason}); ` +
            'no card, no wake',
        );
        return;
      }
    }
    await this.notifyOwningBot(info, ctx);
    // M-d: the run's result is on its way to the bot, so the day's journal gets the one-line version of it.
    // 注入了 appendJournal 就走 Platform.appendJournal 那条原语路径（bump 整合活动 + 入队判定）；
    // 测试构造缺省时仍走原来的 appendJournalLine。
    const journalInput = {
      botId: info.botId,
      text: `定时任务「${info.title}」${statusLabel(info.status)}：${firstSentence(info.result)}`,
      src: `routine/${info.runId}`,
    };
    if (this.deps.appendJournal) this.deps.appendJournal(journalInput);
    else appendJournalLine(journalInput);
  }
}
