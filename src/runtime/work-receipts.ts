/**
 * 工单 / 分身 / 定时运行的回执：落在哪个会话、正文是什么、怎么交、交不到怎么重交或放弃（H4 / H4b）。
 *
 * 从 `platform.ts` 原样搬出（方法体一行不改，接收者从 `this.*` 换成 `this.deps.*`）。调用方只有
 * `work-runtime.ts`（送达账本、回执巡检、刷桶器的端口）；`Platform` 不直接碰这里。
 *
 * 回执 id 的三种前缀与幂等口径见 `work-ids.ts` 与 `delivery-ledger.ts` 的头注；本文件不定义新的 id。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Harness, SubmissionDraft } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import { describeSchedule } from '../domain/cron.js';
import { createLogger } from '../log.js';
import { conversationIdOf } from './ids.js';
import type { PluginServices } from './services.js';
import type { SchedulerService } from './scheduler.js';
import {
  receiptCopyWorkIdOf,
  reportExhaustedRequestId,
  reportRequestId,
  scheduledReportRequestId,
  SCHED_NOTIFY_PREFIX,
  SCHED_REPORT_PREFIX,
  subagentReportRequestId,
} from './work-ids.js';
import {
  exhaustReceiptsByRequestId,
  flushRowsByReceiptId,
  markReceiptExhausted,
  originConversationOfWork,
  registeredReceiptCopies,
  retryBaseOf,
  toReceiptRecord,
  waiveReceipts,
} from './delivery-ledger.js';
import { batchFlushAt } from './delivery-batch.js';
import {
  batchReceiptInput,
  singleReceiptInput,
  type BatchFlushRow,
  type BatchSubmitRequest,
  type BatchTextResult,
} from './delivery-batch-flush.js';
import { receiptCopyOf } from './work-delivery.js';
import { supersedeQueuedReceiptCopies } from './receipt-queue.js';
import { parentWorkOrderIsTerminal } from './parent-terminal.js';
import type { WorkDelivery } from './work-task.js';

// 日志仍记在 `platform` 名下：搬家不改任何一行日志的来源（排障时按老名字 grep 仍然命中）。
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

export interface WorkReceiptsDeps {
  readonly db: BotDb;
  readonly store: DomainStore;
  readonly scheduler: SchedulerService;
  /** `start()` 之后才有：取值函数。 */
  harness(): Harness;
  /** `start()` 之后才有：取值函数（分身父工单是否终态用它判）。 */
  services(): PluginServices;
  ensureDmThread(botId: string): Promise<Conversation>;
  subscribe(conversationId: string): unknown;
}

export class WorkReceipts {
  constructor(private readonly deps: WorkReceiptsDeps) {}

  /**
   * 一条回执落在哪个会话、用哪个 id：
   * - `routine_run`：`sched-report:<runId>` → 主人 DM；
   * - `assignment`：`report:<workId>[:round]` → `originConversationId`；
   * - `subagent`：`subagent-report:<workId>` → `parentConversationId`（父工单已终态则返回 `undefined` 由调用方 waive）。
   */
  async receiptTicketOf(
    delivery: WorkDelivery,
  ): Promise<{ requestId: string; conversationId: string } | undefined> {
    if (delivery.kind === 'routine_run') {
      if (delivery.runId === undefined) return undefined;
      const bot = this.deps.store.getBot(delivery.botId);
      if (!bot) return undefined;
      const dm = await this.deps.ensureDmThread(bot.id);
      return { requestId: scheduledReportRequestId(delivery.runId), conversationId: String(dm.id) };
    }
    if (delivery.kind === 'assignment') {
      const origin = delivery.originConversationId;
      if (!origin) return undefined;
      const parent = await this.deps.harness().conversation(conversationIdOf(origin), ctx);
      if (!parent) return undefined;
      const task = this.deps.db.getTask(delivery.workId);
      const round = task?.resumeRound ?? 0;
      return { requestId: reportRequestId(delivery.workId, round), conversationId: origin };
    }
    if (delivery.kind === 'subagent') {
      const origin = delivery.parentConversationId;
      if (!origin) return undefined;
      const parent = await this.deps.harness().conversation(conversationIdOf(origin), ctx);
      if (!parent) return undefined;
      if (parentWorkOrderIsTerminal(this.deps.services(), origin)) return undefined;
      return { requestId: subagentReportRequestId(delivery.workId), conversationId: origin };
    }
    return undefined;
  }

  /**
   * 回执 id → 它落在哪个会话（巡检的 `record` 端口只拿得到 id）。
   *
   * 两种 id：定时卡片的 `sched-report:<runId>`（今天的那一条），与 H4b 的工单 / 分身回执（`report:` /
   * `subagent-report:` / `report-batch:`，可能带一次 `:re`）。后者的会话就是行上的**来源会话列**（工单的
   * `fromConversationId`、分身的 `parentConversationId`）。
   */
  async receiptConversationOf(requestId: string): Promise<string | undefined> {
    // 队列恢复重投的副本（#502）：id 里带的是这一行的 workId（`receipt-copy:<workId>:<token>`），会话从行上取。
    const copyWorkId = receiptCopyWorkIdOf(requestId);
    if (copyWorkId !== undefined) return originConversationOfWork(this.deps.db.db, copyWorkId);
    const base = retryBaseOf(requestId);
    if (base.startsWith(SCHED_REPORT_PREFIX)) {
      const run = this.deps.db.getScheduledTaskRun(base.slice(SCHED_REPORT_PREFIX.length));
      const bot = run ? this.deps.store.getBot(run.botId) : undefined;
      if (!bot) return undefined;
      return String((await this.deps.ensureDmThread(bot.id)).id);
    }
    const rows = flushRowsByReceiptId(this.deps.db.db, base);
    return rows.find((row) => row.originConversationId !== undefined)?.originConversationId;
  }

  /** 一条工单 / 分身回执的正文（标题句 + 正文，不含页脚）：刷桶器的 `textOf` 与重交共用。 */
  receiptCopyOfRow(row: BatchFlushRow): string {
    return receiptCopyOf({
      kind: row.kind,
      workId: row.workId,
      status: row.status as WorkDelivery['status'],
      title: row.title,
      result: row.result,
      error: row.error,
      // 行上只留了一个错误列（`tasks.error` 的那一份）：`provider_error` 的原文也从它拿。
      errorText: row.error,
      ...(row.failureReason === undefined ? {} : { failureReason: row.failureReason }),
      ...(row.turns === undefined ? {} : { turns: row.turns }),
    });
  }

  /**
   * 刷桶器的 `textOf`：能交给来源会话吗。
   *
   * 两个 `waive` 理由（不等于「这次失败」——那是永久放弃）：来源会话拿不到（`no-origin`），或分身的父工单
   * 已经终态（`parent-terminal`，今天 `deliverSubagent` 也是整段丢掉）。
   */
  async batchReceiptTextOf(row: BatchFlushRow): Promise<BatchTextResult> {
    const origin = row.originConversationId;
    if (origin === undefined || origin === '') return { action: 'waive', reason: 'no-origin' };
    const parent = await this.deps.harness().conversation(conversationIdOf(origin), ctx);
    if (!parent) return { action: 'waive', reason: 'no-origin' };
    if (row.kind === 'subagent' && parentWorkOrderIsTerminal(this.deps.services(), origin)) {
      return { action: 'waive', reason: 'parent-terminal' };
    }
    return { action: 'text', text: this.receiptCopyOfRow(row) };
  }

  /**
   * 一次回执交付（刷桶器与巡检重交共用）：长度 1 用原 id + 原形状，≥2 用 `report-batch:` 一个 input。
   *
   * 幂等不在这一层：id 是确定的（批的 `openedAt` 来自 `completed_at`），底座对同一个 id 交回第一条（D42）。
   */
  async submitWorkReceipt(request: BatchSubmitRequest): Promise<void> {
    const conversation = await this.deps.harness().conversation(conversationIdOf(request.originConversationId), ctx);
    if (!conversation) throw new Error(`回执交付：来源会话 ${request.originConversationId} 不在，发不了 ${request.requestId}`);
    const input =
      request.rows.length >= 2
        ? batchReceiptInput({
            rows: request.rows,
            texts: request.texts,
            requestId: request.requestId,
            flushAt: request.flushAt,
          })
        : singleReceiptInput({
            row: request.rows[0]!,
            text: request.texts[0] ?? '',
            requestId: request.requestId,
            now: request.now,
          });
    const submission = await conversation.submit(input as unknown as SubmissionDraft, ctx);
    // 回执真的写进去了（可能是排队，可能已经进转录）：队列里同一条回执的旧副本现在没有意义了。
    // 挂在这里而不是 `deliverSubagent`：`completed` / `timeout` 的分身走的是 `meta.receipt='required'` →
    // 刷桶器 → 本函数，`deliverTerminal` 那条路根本到不了（第一版就修死在那儿）。
    await this.supersedeQueuedCopies(request, submission?.id === undefined ? undefined : Number(submission.id));
  }

  /**
   * 清掉队列里同一条回执的其它副本（`receipt-queue.ts`）：每条 `workId` 只认自己的 `entry.data.taskId`。
   *
   * 一条批代表多行（≥2 的桶合成一个 input），所以按行逐个清；`keepSubmissionId` 是刚交出去的那一条，
   * 批形状的 input 上不一定带 `taskId`，传进去最多是「没有一条命中」，不会误留。
   *
   * 失败只记 `warn`：回执已经交出去了，清副本是收尾，不能反过来把一次成功的交付判成失败。
   */
  private async supersedeQueuedCopies(
    input: { readonly rows: readonly BatchFlushRow[]; readonly originConversationId?: string },
    keepSubmissionId?: number,
    /** 账本此刻记着的副本（**读取器**：清场在事务里现读，见 `receipt-queue.ts` 的顺序说明）。 */
    registeredCopies?: () => readonly string[],
  ): Promise<void> {
    const origin = input.originConversationId;
    if (origin === undefined || origin === '') return;
    for (const row of input.rows) {
      try {
        await supersedeQueuedReceiptCopies({
          harness: this.deps.harness(),
          conversationId: origin,
          workId: row.workId,
          ...(keepSubmissionId === undefined ? {} : { keepSubmissionId }),
          ...(registeredCopies === undefined ? {} : { registeredCopies }),
        });
      } catch (error) {
        log.warn(`clearing queued duplicates of the receipt for ${row.workId} failed`, error);
      }
    }
  }

  /** 底座里一条回执记录（刷桶器提交之后的确认用它）。 */
  async receiptRecordOf(requestId: string): Promise<ReturnType<typeof toReceiptRecord>> {
    const conversationId = await this.receiptConversationOf(requestId);
    if (conversationId === undefined || conversationId === '') return undefined;
    return this.submissionRecordOf(conversationId, requestId);
  }

  /** 底座的提交记录（不存在的 id → `undefined`，不抛）。 */
  async submissionRecordOf(
    conversationId: string,
    requestId: string,
  ): Promise<ReturnType<typeof toReceiptRecord>> {
    const record = await this.deps.harness().commit(
      async (tx) => await tx.submissionByRequest(conversationIdOf(conversationId), requestId),
      ctx,
    );
    return toReceiptRecord(record);
  }

  /**
   * 回执巡检的重交：定时卡片走今天的函数，工单 / 分身按 `receipt_id` 把**同一个** id 再交一次。
   *
   * 这个分支是本单最容易写错的一处：把一个 `report:` / `report-batch:` 的 id 送进 `resubmitRoutineReceipt`，
   * 日志会是每 60 秒一条「运行行 … 不在」，而父会话的批既不盖章也不补投（方案 §7）。
   */
  async resubmitReceipt(workId: string, requestId: string): Promise<void> {
    const base = retryBaseOf(requestId);
    if (base.startsWith(SCHED_REPORT_PREFIX) || base.startsWith(SCHED_NOTIFY_PREFIX)) {
      await this.resubmitRoutineReceipt(workId);
      return;
    }
    const rows = flushRowsByReceiptId(this.deps.db.db, base);
    if (rows.length === 0) {
      // 行都不在：这条 id 根本不属于工单 / 分身（部署不一致）。照旧抛，那不是「收不了口」而是要看人。
      throw new Error(`回执巡检：${requestId} 找不到对应的任务 / 分身行，重交不了`);
    }
    const origin = rows.find((row) => row.originConversationId !== undefined)?.originConversationId;
    const parent = origin === undefined ? undefined : await this.deps.harness().conversation(conversationIdOf(origin), ctx);
    if (origin === undefined || parent === undefined) {
      // 来源会话不在了（两种面：迁移遗留的空列，或批交出去之后来源会话被删）——这条回执**不可能**再送达。
      // 就地收口成 `exhausted` + 一条 display-only 的「没送到」，**不抛**：抛出去只会让巡检每分钟记一条同样的错，
      // 行还停在 `required`（既到不了 15 分钟那一档，也不留任何用户可见的痕迹，H4b 收尾）。
      await this.exhaustReceipt(workId, requestId, '送不出去（来源会话不在了）');
      return;
    }
    if (rows.length === 1 && rows[0]!.kind === 'subagent' && parentWorkOrderIsTerminal(this.deps.services(), origin)) {
      waiveReceipts(this.deps.db.db, [workId]);
      return;
    }
    // 形状按**整批**重算（不是按被捞起来的这一行）：底座里只有一条记录，交的形状必须和原来那个一样。
    await this.submitWorkReceipt({
      requestId,
      originConversationId: origin,
      rows,
      texts: rows.map((row) => this.receiptCopyOfRow(row)),
      flushAt: batchFlushAt(
        rows.map((row) => ({
          workId: row.workId,
          kind: row.kind,
          status: row.status,
          ...(row.failureReason === undefined ? {} : { failureReason: row.failureReason }),
          completedAt: row.completedAt,
        })),
      ),
      now: Date.now(),
    });
  }

  /**
   * 巡检的重交（H4）：拿运行行把 **同一条** 卡片 / 叫醒再交一次。
   *
   * 幂等不在这一层：`writeReportCard` / `submitWake` 的 requestId 是确定的（`sched-report:` / `sched-notify:`），
   * 底座对同一个 id 交回第一条（D42），所以重跑 `deliverRunResult` 不会多一张卡片、多一次叫醒。
   */
  async resubmitRoutineReceipt(workId: string): Promise<void> {
    const run = this.deps.db.getScheduledTaskRun(workId);
    if (!run) throw new Error(`回执巡检：运行行 ${workId} 不在，重交不了`);
    const schedule = this.deps.db.getScheduledTask(run.scheduleId);
    await this.deps.scheduler.deliverRunResult({
      scheduleId: run.scheduleId,
      runId: run.id,
      botId: run.botId,
      // 运行行上没有标题（`scheduled_tasks` 才是标题的家）；计划行已删也不影响正文。
      title: schedule?.title ?? run.scheduleId,
      scheduleSummary: schedule ? describeSchedule(schedule) : '',
      trigger: run.trigger,
      workerConversationId: run.workerConversationId ?? '',
      status: run.status,
      result: run.result,
      error: run.error,
      ...(run.notify === undefined ? {} : { notify: run.notify }),
    });
  }

  /**
   * 放弃一条回执（§2.3 的 `exhausted`）：写 `receipt=exhausted`，再投一条 display-only 的「没送到」note。
   *
   * 只写一次：note 用 H1 的 `report-exhausted:<workId>`，重放撞同一个 id 不会多一条；此后巡检不再捞它。
   *
   * H4b：工单 / 分身的批共用**一个** `receipt_id`，所以同 id 的行一起放弃、note 只写**一条**（按行各写一条会把
   * 一轮模型叫醒拆回去，方案 §3.2）。批的 note id 用 `report-exhausted:` 加批 id（先剥 `:re`，避免 `:re:re`）。
   *
   * 两条以上的入口共用它：巡检到 15 分钟（`why` 缺省）与**来源会话拿不到**（`resubmitReceipt` 当场收口，
   * `why` 写清原因）。后者父会话不在，note 改投主人 dm（见下面 `parent ?? receiptOwnerDm`）。
   */
  async exhaustReceipt(
    workId: string,
    requestId: string,
    why = '15 分钟内没有落地',
    expectedCopies?: readonly string[],
  ): Promise<void> {
    const base = retryBaseOf(requestId);
    if (base.startsWith(SCHED_REPORT_PREFIX) || base.startsWith(SCHED_NOTIFY_PREFIX)) {
      await this.exhaustRoutineReceipt(workId, requestId);
      return;
    }
    const rows = flushRowsByReceiptId(this.deps.db.db, base);
    // 放弃是一次**基于最新状态的条件更新**（#506）：`expectedCopies` 是这一拍巡检看到的副本快照。扫描期间「停止 →
    // 重新入队」登记了新副本（`meta.receipt_copies`）就说明这一行还能送达 —— 一个字都不写，下一拍按最新的账本重判。
    // 反过来（这一刀先落定、副本随后才登记）不会丢回执：`addReceiptCopy` 对 `exhausted` 的行照记，副本落地之后
    // 巡检按 `rollback` 把它改回送达态。
    const workIds = exhaustReceiptsByRequestId(this.deps.db.db, base, expectedCopies);
    if (workIds.length === 0) {
      log.info(`任务 / 分身的回执（${requestId}）${why}，但账本在扫描期间变了（副本已登记 / 已送达），这一拍不放弃`);
      return;
    }
    log.warn(`任务 / 分身的回执（${requestId}）${why}，已标 exhausted（${workIds.length} 行）`);
    const origin = rows.find((row) => row.originConversationId !== undefined)?.originConversationId;
    // 放弃 = 这条回执再没有任何交付路径。账本看得见的副本到不了这里：只要还有一条在排队，`planReceiptStep` 就只写
    // `next_check_at` 等它（#502）。所以这一刀针对的是账本**看不见**的副本——老版本 `requeueWithdrawn()` 重投出来、
    // `meta.receipt_copies` 里没有记的匿名那条：它会在父会话下一个边界上跑一整轮，让「没能送到」与回执正文同时
    // 在界面上，而且父 Bot 要多跑一轮。与 note 在同一个写者里：`exhausted` 一落定，这条回执的每一条副本都不许
    // 再落定，这条回执的每一条副本都不许再落地。
    //
    // 条件更新赢了之后**不再拍快照**：清场自己去账本现读（#508）。扫描期间「停止 → 重新入队」登记进来的那一条
    // 已经可送达，必须留在队列里——它是这条回执还能送达的唯一路径。清场同时会用 substrate 里的**实际队列 id**
    // 认副本（副本 id 里的 token 是被撤那一条的 id，不是重投出来那条的队列 id）。
    await this.supersedeQueuedCopies(
      { rows, ...(origin === undefined ? {} : { originConversationId: origin }) },
      undefined,
      () => registeredReceiptCopies(this.deps.db.db, base),
    );
    const parent = origin === undefined ? undefined : await this.deps.harness().conversation(conversationIdOf(origin), ctx);
    // 父会话拿不到（空列，或那个会话已经不在了）：note 改投这条回执主人的 dm。方案 §2.3 的「不投 owner DM」说的是
    // 父会话还收得到的时候；父会话不在时主人 dm 是「有一条回执没送到」还看得见的唯一地方（`exhaustRoutineReceipt`
    // 的定时 note 也是投 dm）。不这样兜底，这条收口就只剩日志。
    const stray = parent === undefined;
    const conversation = parent ?? (await this.receiptOwnerDm(rows[0]?.ownerBotId));
    if (!conversation) return;
    const batch = rows.length >= 2;
    const text = batch
      ? `本窗口 ${rows.length} 项回执没能送到（${rows.map((row) => `#${row.workId}`).join('、')}）${
          stray ? '：来源会话已不在' : ''
        }`
      : `任务 #${workId} 的回执没能送到${stray ? '：来源会话已不在' : ''}`;
    await conversation.submit(
      {
        type: 'write',
        requestId: batch ? reportExhaustedRequestId(base) : reportExhaustedRequestId(workId),
        entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } },
      },
      ctx,
    );
  }

  /**
   * 一条回执的主人 dm：父会话拿不到时「没送到」note 的兜底落点。
   *
   * 不加表、不加列：note 仍是一条 `app.note`（display-only），落在一个本来就存在的会话里。`subscribe` 与
   * `exhaustRoutineReceipt` 同一条——dm 可能是这一下才建出来的，不订阅就看不到之后的变化。
   */
  async receiptOwnerDm(ownerBotId: string | undefined): Promise<Conversation | undefined> {
    const bot = ownerBotId === undefined ? undefined : this.deps.store.getBot(ownerBotId);
    if (!bot) return undefined;
    const dm = await this.deps.ensureDmThread(bot.id);
    this.deps.subscribe(String(dm.id));
    return dm;
  }

  /** 定时运行的那一条（H4 的旧实现，一行不改；只换了个名字）。 */
  async exhaustRoutineReceipt(workId: string, requestId: string): Promise<void> {
    markReceiptExhausted(this.deps.db.db, workId);
    log.warn(`定时任务执行 ${workId} 的回执（${requestId}）15 分钟内没有落地，已标 exhausted`);
    const run = this.deps.db.getScheduledTaskRun(workId);
    if (!run) return;
    const bot = this.deps.store.getBot(run.botId);
    if (!bot) return;
    const dm = await this.deps.ensureDmThread(bot.id);
    this.deps.subscribe(String(dm.id));
    await dm.submit(
      {
        type: 'write',
        requestId: reportExhaustedRequestId(workId),
        entry: {
          kind: 'app.note',
          data: {
            text: `定时任务「${this.deps.db.getScheduledTask(run.scheduleId)?.title ?? run.scheduleId}」的完成通知没能送到`,
            level: 'warn',
            at: Date.now(),
          },
        },
      },
      ctx,
    );
  }
}
