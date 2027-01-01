/**
 * 工单 / 分身 / 定时运行回执的 Outbox 端口适配器（H4 / H4b / D258）。
 *
 * 状态判断与并发调度已集中到 `receipt-outbox.ts`（单写者），本模块只负责：
 * 1. 解析目标会话（`resolveTarget`：含分身父工单终态自动 `waive` 判定与定时运行主人 DM 解析）；
 * 2. 读取底座 `SubmissionRecord`（`readRecord`）；
 * 3. 按统一单条 / 批量模板提交回执（`submit`）；
 * 4. 在回执最终 `exhausted` 时写入唯一一条人类可读 `app.note`（`writeExhaustedNote`）。
 */
import type { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Conversation, EntryRecord, Harness, SubmissionDraft } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { describeSchedule } from '../domain/cron.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import { isUnknownConversation } from './delete-cascade.js';
import type { ReceiptRecord } from './delivery/confirm.js';
import {
  type BatchFlushRow,
  batchReceiptInput,
  formatCrossResetContext,
  singleReceiptInput,
} from './delivery/batch-flush.js';
import { getTailDmTopic } from './dm-topics-index.js';
import { loadWorkRowsForReceipt, toReceiptRecord } from './delivery/ledger.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { parentWorkOrderIsTerminal } from './parent-terminal.js';
import type { ReceiptOutboxPorts, ReceiptTarget, SubmitReceiptResult } from './delivery/receipt-outbox.js';
import type { ReceiptOutboxRow } from './delivery/receipt-outbox-store.js';
import type { SchedulerService } from './scheduler.js';
import type { PluginServices } from './services.js';
import { receiptCopyOf } from './work-delivery.js';
import { reportExhaustedRequestId } from './work-ids.js';

const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

function recordMentionsWorkId(record: EntryRecord, workId: string): boolean {
  const data = record.data as { taskId?: unknown; workId?: unknown } | undefined;
  if (
    (record.kind === 'app.task-card' || record.kind === 'app.bot-message') &&
    data?.taskId === workId
  ) {
    return true;
  }
  if (record.kind === 'app.work-progress' && data?.workId === workId) {
    return true;
  }
  if (record.kind === 'pi.tool-result' && record.model) {
    return JSON.stringify(record.model).includes(workId);
  }
  return false;
}

/**
 * 判断哪些待投递的 `workId` 是在当前 `pi.reset` 话题之前派发的：
 * - 从最新往回扫最多 200 条记录：若遇到 `pi.reset`，此前未在本话题出现过的 `workId` 均为跨话题；
 * - 若未遇到 `pi.reset` 且已扫到会话起点，说明从未重置，返回空集合；
 * - 若当前话题超过 200 条未触底，借助 `dm_topics` 尾段 `startedAt` 比对 `row.createdAt`。
 */
export async function detectCrossResetWorkIds(
  conversation: Conversation,
  rows: readonly BatchFlushRow[],
  db?: DatabaseSync,
): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  let chunk: Awaited<ReturnType<Conversation['entries']>>;
  try {
    chunk = await conversation.entries({ order: 'descending' }, 200, undefined, ctx);
  } catch (error) {
    if (isUnknownConversation(error)) return new Set();
    throw error;
  }
  const seenInCurrentTopic = new Set<string>();
  let hitReset = false;
  for (const record of chunk.items) {
    if (record.kind === 'pi.reset') {
      hitReset = true;
      break;
    }
    for (const row of rows) {
      if (!seenInCurrentTopic.has(row.workId) && recordMentionsWorkId(record, row.workId)) {
        seenInCurrentTopic.add(row.workId);
      }
    }
  }
  if (hitReset) {
    return new Set(rows.filter((row) => !seenInCurrentTopic.has(row.workId)).map((row) => row.workId));
  }
  if (!chunk.next) {
    return new Set();
  }
  if (db) {
    const tail = getTailDmTopic(db, String(conversation.id));
    if (tail && tail.topicIndex > 1 && tail.startedAt !== null) {
      return new Set(
        rows
          .filter(
            (row) =>
              !seenInCurrentTopic.has(row.workId) &&
              typeof row.createdAt === 'number' &&
              row.createdAt > 0 &&
              row.createdAt < tail.startedAt!,
          )
          .map((row) => row.workId),
      );
    }
  }
  return new Set();
}

/**
 * `work_items.status` 的终态（回执只对终态行有意义）。
 *
 * 不在里面的一律不交回执：`queued` / `running` 是「这一轮还没完」，`skipped` / `decision` / `blocked` 是进展
 * 而不是终态（它们的行本身也不会进 Outbox）。
 */
const WORK_TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'timeout', 'cancelled']);

export interface WorkReceiptsDeps {
  readonly db: BotDb;
  readonly store: DomainStore;
  readonly scheduler: SchedulerService;
  harness(): Harness;
  services(): PluginServices;
  ensureDmThread(botId: string): Promise<Conversation>;
  subscribe(conversationId: string): unknown;
  deliverAcpReceipt?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    fromBotId?: string;
  }) => Promise<void> | void;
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

    // 行已经不是终态：这一轮的回执作废（PR #543 评审 P0-2）。
    // `submit` 按**当前**行拼正文（`receiptCopyOfRow`），而 `running` 会被拼成 `completed` —— 一条假的
    // 「[任务 #<id> 完成]」。这发生在「上一轮的回执还 `pending`，用户已经点了重试 / 继续」的那个窗口里：
    // D263 之后 `provider_error` 也能从 `failed` 回到 `running`，而升级前（以及本 PR 之前的）库里可能已经
    // 留下了一条 `pending` 的 `report:<id>`。那一轮的结果已经从卡片上看过了，这一轮会自己交回执，所以
    // 在这里关窗（`waive`）比发一条错形状的「完成」更安全。
    if (rows.some((item) => !WORK_TERMINAL_STATUSES.has(item.status))) {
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
    const crossResetIds = await detectCrossResetWorkIds(conversation, rows, this.deps.db.db);
    const crossResetByWorkId = new Map<string, string>();
    for (const item of rows) {
      if (crossResetIds.has(item.workId)) {
        crossResetByWorkId.set(item.workId, formatCrossResetContext(item.spec, item.title));
      }
    }
    const input =
      rows.length >= 2 || row.kind === 'batch'
        ? batchReceiptInput({
            rows,
            texts: rows.map((item) => this.receiptCopyOfRow(item)),
            requestId,
            flushAt: rows[0]?.completedAt ?? now,
            ...(crossResetByWorkId.size > 0 ? { crossResetByWorkId } : {}),
          })
        : singleReceiptInput({
            row: rows[0]!,
            text: this.receiptCopyOfRow(rows[0]!),
            requestId,
            now,
            ...(crossResetByWorkId.has(rows[0]!.workId)
              ? { crossResetContext: crossResetByWorkId.get(rows[0]!.workId) }
              : {}),
          });
    const ownerBotId = rows[0]?.ownerBotId;
    const ownerBot = ownerBotId ? this.deps.store.getBot(ownerBotId) : undefined;
    if (ownerBot?.acpAgentId?.trim()) {
      const existing = await this.readRecord(target.conversationId, requestId);
      const submission = await conversation.submit(
        {
          type: 'write',
          requestId,
          entry: input.entry,
        } as unknown as SubmissionDraft,
        ctx,
      );
      if (!existing?.entry) {
        await this.deps.deliverAcpReceipt?.({
          conversation,
          conversationId: target.conversationId,
          bot: ownerBot,
          modelPrompt: input.content,
          displayText: String(input.entry.data.text ?? ''),
          fromBotId: typeof input.entry.data.from === 'string' ? input.entry.data.from : undefined,
        });
      }
      return {
        submissionId: submission?.id === undefined ? null : Number(submission.id),
      };
    }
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
