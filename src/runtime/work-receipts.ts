/**
 * 工单 / 分身 / 定时运行回执的 Outbox 端口适配器（H4 / H4b / D258）。
 *
 * 状态判断与并发调度已集中到 `receipt-outbox.ts`（单写者），本模块只负责：
 * 1. 解析目标会话（`resolveTarget`：含分身父工单终态自动 `waive` 判定与定时运行主人 DM 解析）；
 * 2. 读取底座 `SubmissionRecord`（`readRecord`）；
 * 3. 按统一单条 / 批量模板提交回执（`submit`）；
 * 4. 在回执最终 `exhausted` 时写入唯一一条人类可读 `app.note`（`writeExhaustedNote`）。
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Conversation, Harness, SubmissionDraft } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { describeSchedule } from '../domain/cron.js';
import type { DomainStore } from '../domain/store.js';
import { createLogger } from '../log.js';
import type { ReceiptRecord } from './delivery-confirm.js';
import {
  type BatchFlushRow,
  batchReceiptInput,
  singleReceiptInput,
} from './delivery-batch-flush.js';
import { loadWorkRowsForReceipt, toReceiptRecord } from './delivery-ledger.js';
import { conversationIdOf } from './ids.js';
import { parentWorkOrderIsTerminal } from './parent-terminal.js';
import type { ReceiptOutboxPorts, ReceiptTarget, SubmitReceiptResult } from './receipt-outbox.js';
import type { ReceiptOutboxRow } from './receipt-outbox-store.js';
import type { SchedulerService } from './scheduler.js';
import type { PluginServices } from './services.js';
import { receiptCopyOf } from './work-delivery.js';
import { reportExhaustedRequestId } from './work-ids.js';

const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

export interface WorkReceiptsDeps {
  readonly db: BotDb;
  readonly store: DomainStore;
  readonly scheduler: SchedulerService;
  harness(): Harness;
  services(): PluginServices;
  ensureDmThread(botId: string): Promise<Conversation>;
  subscribe(conversationId: string): unknown;
}

export class WorkReceipts {
  constructor(private readonly deps: WorkReceiptsDeps) {}

  receiptCopyOfRow(row: BatchFlushRow): string {
    return receiptCopyOf({
      kind: row.kind,
      workId: row.workId,
      status: row.status === 'timeout' ? 'timeout' : row.status === 'failed' ? 'failed' : 'completed',
      title: row.title,
      result: row.result,
      error: row.error,
      ...(row.failureReason === undefined ? {} : { failureReason: row.failureReason }),
      ...(row.turns === undefined ? {} : { turns: row.turns }),
    });
  }

  /**
   * 一条回执的主人 DM：定时运行通知与「父会话不在」时的 `exhausted` note 兜底落点。
   */
  async receiptOwnerDm(ownerBotId: string | undefined): Promise<Conversation | undefined> {
    const bot = ownerBotId === undefined ? undefined : this.deps.store.getBot(ownerBotId);
    if (!bot) return undefined;
    const dm = await this.deps.ensureDmThread(bot.id);
    this.deps.subscribe(String(dm.id));
    return dm;
  }

  /** 读取底座里一条提交记录（不存在则 `undefined`，不抛）。 */
  async readRecord(conversationId: string, requestId: string): Promise<ReceiptRecord | undefined> {
    const record = await this.deps.harness().commit(
      async (tx) => await tx.submissionByRequest(conversationIdOf(conversationId), requestId),
      ctx,
    );
    return toReceiptRecord(record);
  }

  /** 为 `ReceiptOutbox` 提供完整的存储与投递端口。 */
  toOutboxPorts(options: {
    readonly now: () => number;
    readonly isConversationRecovering?: (conversationId: string) => boolean;
  }): ReceiptOutboxPorts {
    return {
      db: this.deps.db.db,
      now: options.now,
      isConversationRecovering: options.isConversationRecovering,
      resolveTarget: (row) => this.resolveTarget(row),
      readRecord: (conversationId, requestId) => this.readRecord(conversationId, requestId),
      submit: (target, requestId, row) => this.submit(target, requestId, row),
      writeExhaustedNote: (row, reason) => this.writeExhaustedNote(row, reason),
      // 启动对账只允许留一条在途提交（#512-2）：多出来的排队项在底座里当场撤回。
      withdrawSubmission: async (conversationId, submissionId) => {
        const result = await this.deps.harness().abortSubmission(submissionId as never, ctx, conversationIdOf(conversationId));
        // 读到 queued 后可能已落地；不能把「没撤成」提交为已清理，下次按最新 entry 对账。
        if (result !== 'aborted' && result !== 'not_found') throw new Error(`abortSubmission: ${result}`);
      },
    };
  }

  async resolveTarget(row: ReceiptOutboxRow): Promise<ReceiptTarget | undefined> {
    if (row.kind === 'routine_run') {
      const workId = row.workIds[0];
      if (!workId) return undefined;
      const run = this.deps.db.getScheduledTaskRun(workId);
      if (!run) return undefined;
      const dm = await this.receiptOwnerDm(run.botId);
      return dm ? { conversationId: String(dm.id) } : undefined;
    }

    const rows = loadWorkRowsForReceipt(this.deps.db.db, row.workIds);
    const origin = row.conversationId ?? rows.find((item) => item.originConversationId)?.originConversationId;
    if (!origin) return undefined;

    if (row.kind === 'subagent' && rows.length <= 1 && parentWorkOrderIsTerminal(this.deps.services(), origin)) {
      return { conversationId: origin, waive: true };
    }

    const parent = await this.deps.harness().conversation(conversationIdOf(origin), ctx);
    return parent ? { conversationId: origin } : undefined;
  }

  async submit(target: ReceiptTarget, requestId: string, row: ReceiptOutboxRow): Promise<SubmitReceiptResult> {
    if (row.kind === 'routine_run') {
      const workId = row.workIds[0];
      if (!workId) return { submissionId: null };
      const run = this.deps.db.getScheduledTaskRun(workId);
      if (!run) return { submissionId: null };
      const schedule = this.deps.db.getScheduledTask(run.scheduleId);
      await this.deps.scheduler.deliverRunResult({
        scheduleId: run.scheduleId,
        runId: run.id,
        botId: run.botId,
        title: schedule?.title ?? run.scheduleId,
        scheduleSummary: schedule ? describeSchedule(schedule) : '',
        trigger: run.trigger,
        workerConversationId: run.workerConversationId ?? '',
        status: run.status,
        result: run.result,
        error: run.error,
        reportRequestId: requestId,
        ...(run.notify === undefined ? {} : { notify: run.notify }),
      });
      const rec = await this.readRecord(target.conversationId, requestId);
      return { submissionId: rec?.submissionId ?? null, ...(rec === undefined ? {} : { record: rec }) };
    }

    const rows = loadWorkRowsForReceipt(this.deps.db.db, row.workIds);
    if (rows.length === 0) {
      return { submissionId: null };
    }
    const conversation = await this.deps.harness().conversation(conversationIdOf(target.conversationId), ctx);
    if (!conversation) {
      throw new Error(`回执交付：来源会话 ${target.conversationId} 不在，发不了 ${requestId}`);
    }
    const now = Date.now();
    const input =
      rows.length >= 2 || row.kind === 'batch'
        ? batchReceiptInput({
            rows,
            texts: rows.map((item) => this.receiptCopyOfRow(item)),
            requestId,
            flushAt: rows[0]?.completedAt ?? now,
          })
        : singleReceiptInput({
            row: rows[0]!,
            text: this.receiptCopyOfRow(rows[0]!),
            requestId,
            now,
          });
    const submission = await conversation.submit(input as unknown as SubmissionDraft, ctx);
    return {
      submissionId: submission?.id === undefined ? null : Number(submission.id),
    };
  }

  async writeExhaustedNote(row: ReceiptOutboxRow, reason: string): Promise<void> {
    if (row.kind === 'routine_run') {
      const workId = row.workIds[0];
      if (!workId) return;
      log.warn(`定时任务执行 ${workId} 的回执（${row.activeRequestId}）已标 exhausted（${reason}）`);
      const run = this.deps.db.getScheduledTaskRun(workId);
      if (!run) return;
      const dm = await this.receiptOwnerDm(run.botId);
      if (!dm) return;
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
      return;
    }

    const rows = loadWorkRowsForReceipt(this.deps.db.db, row.workIds);
    const workId = rows[0]?.workId ?? row.workIds[0];
    if (!workId) return;
    const origin = row.conversationId ?? rows.find((item) => item.originConversationId)?.originConversationId;
    const parent = origin === undefined ? undefined : await this.deps.harness().conversation(conversationIdOf(origin), ctx);
    const stray = parent === undefined || reason === 'target_missing';
    const conversation = parent ?? (await this.receiptOwnerDm(rows[0]?.ownerBotId));
    if (!conversation) return;
    const batch = rows.length >= 2 || row.kind === 'batch';
    const text = batch
      ? `本窗口 ${rows.length} 项回执没能送到（${rows.map((item) => `#${item.workId}`).join('、')}）${
          stray ? '：来源会话已不在' : ''
        }`
      : `任务 #${workId} 的回执没能送到${stray ? '：来源会话已不在' : ''}`;
    await conversation.submit(
      {
        type: 'write',
        requestId: batch ? reportExhaustedRequestId(row.id) : reportExhaustedRequestId(workId),
        entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } },
      },
      ctx,
    );
  }
}
