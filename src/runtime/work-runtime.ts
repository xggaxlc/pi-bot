/**
 * `app.work` 的运行时接线：任务定义的依赖表（`buildWorkTask()`）、H4 送达账本、回执巡检与启动清遗留回执的钟，
 * 以及终态交付入口（全部直接走账本立即投递，不再延迟合批）。
 *
 * 从 `platform.ts` 原样搬出（方法体一行不改，接收者从 `this.*` 换成 `this.deps.*`；回执的落点 / 正文 / 重交 /
 * 放弃在 `work-receipts.ts`）。`Platform` 只在 `start()` 里调一次 `buildWorkTask()`，在 `start()` / `stop()` 里
 * 起停巡检钟，并保留 `flushReceiptBatches` / `sweepReceiptsOnce` 两个同名转发（测试与运维钩子）。
 *
 * 依赖全部以函数字段注入、调用时才取：`harness` / `services` 要等 `start()` 才有；其余指回 `Platform` 的同名
 * 方法，所以测试对 `Platform` 方法的替换在这里照样生效。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Harness, TaskId } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import { createLogger } from '../log.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from './ids.js';
import type { LiveStateView } from './live-view.js';
import type { PluginServices } from './services.js';
import { shouldDeliverRunResult, type ScheduledRunDelivery, type SchedulerService } from './scheduler.js';
import { threadIndexRows } from './thread-index.js';
import type { UsagePost } from './usage-post.js';
import type { WorkService } from './work.js';
import { stampOpenColumns } from './work-status.js';
import {
  batchFlushCandidates,
  claimFirstDelivery,
  createDeliveryLedger,
  createReceiptRecordLookup,
  receiptForMerge,
  setNextReceiptCheck,
  stampDelivered,
  waiveReceipts,
  type DeliveryLedger,
} from './delivery-ledger.js';
import { createBatchFlusher, type BatchFlusher } from './delivery-batch-flush.js';
import { createReceiptSweep, nextReceiptCheckAt, type ReceiptSweep, type SweepOutcome } from './delivery-sweep.js';
import { patchWorkRuntimeMeta, setWorkItemProgress, type WorkRuntimeMetaPatch } from './work-items-mutate.js';
import { createWorkDeliveryPorts } from './work-delivery.js';
import { defineWorkTask, type WorkDelivery, type WorkDeliveryPorts, type WorkTask } from './work-task.js';
import { WorkReceipts } from './work-receipts.js';
import { ensureSubagentRunning } from './work-subagent.js';

// 日志仍记在 `platform` 名下：搬家不改任何一行日志的来源。
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

export interface WorkRuntimeDeps {
  readonly db: BotDb;
  readonly store: DomainStore;
  readonly events: EventBus;
  readonly scheduler: SchedulerService;
  readonly work: WorkService;
  readonly usagePost: UsagePost;
  /** `start()` 之后才有：取值函数。 */
  harness(): Harness;
  /** `start()` 里 `buildServices()` 之后才有：取值函数。 */
  services(): PluginServices;
  ensureDmThread(botId: string): Promise<Conversation>;
  subscribe(conversationId: string): unknown;
  createTaskWorkerConversation(input: {
    botId: string;
    boardTaskId: string;
    title: string;
    depth: number;
    runtimeTaskId: TaskId;
    model?: import('../domain/types.js').ModelRef;
    thinkingLevel?: import('../domain/types.js').ThinkingLevel;
  }): Promise<{ conversationId: string; created: boolean }>;
  reconfigureWorker?(input: {
    conversationId: string;
    model?: import('../domain/types.js').ModelRef;
    thinkingLevel?: import('../domain/types.js').ThinkingLevel;
  }): Promise<void>;
  archiveThread(conversationId: string, archived: boolean): Promise<void>;
  releaseApprovals(conversationId: string): void;
  liveState(conversationId: string): Promise<LiveStateView>;
  scheduleTaskMemoryDistill(taskId: string): Promise<void>;
  appendJournal(input: { botId: string; text: string; src: string; onceKey?: string }): boolean;
  /** R-07（D198）：一次工单状态变化，推侧栏 `activity`。 */
  noteWorkActivity(workId: string): void;
  /** 任意工作项（工单 / 分身 / 定时运行）状态经 CAS 落库变更时通知平台同步 Bot 状态。 */
  onWorkStatusChange?(workId: string): void;
  /**
   * `app.work` 的墙钟（定时任务执行的超时判定、各相位落的时间戳）。不给 = `Date.now()`。
   * 调用时才取，测试可以在跑到一半时把钟往前拨（`Platform` 的 `workClock`），不用真等一分钟。
   */
  now?(): number;
}

export class WorkRuntime {
  private readonly receipts: WorkReceipts;
  /**
   * H4 的送达账本：`app.work` 的 `apply`（终态写 + `receipt` 键同一次写）与交付三件套的确认，
   * 以及回执巡检的库端口。`buildWorkTask()` 里建一次。
   */
  private ledger!: DeliveryLedger;
  /** 回执巡检（H3 的 `createReceiptSweep`）：`Platform.start()` 起、`stop()` 停。 */
  private receiptSweep!: ReceiptSweep;
  /** 刷桶器：D249 起正常路径不再入桶延迟，仅用于启动清理升级前遗留的未抢 id 行与 legacy 兼容钩子。 */
  private batchFlush!: BatchFlusher;

  constructor(private readonly deps: WorkRuntimeDeps) {
    this.receipts = new WorkReceipts({
      db: deps.db,
      store: deps.store,
      scheduler: deps.scheduler,
      harness: () => deps.harness(),
      services: () => deps.services(),
      ensureDmThread: (botId) => deps.ensureDmThread(botId),
      subscribe: (conversationId) => deps.subscribe(conversationId),
    });
  }

  /**
   * H4 回执巡检（30 秒首扫，其后 60 秒一次）。与 `scheduler.start()` 同一段：都是「启动之后才有的钟」。
   *
   * 若升级前仍有未抢 id 的旧合批遗留行（`receipt='required' AND receipt_id IS NULL`），启动时立即无等待清一遍。
   */
  startClocks(): void {
    this.receiptSweep.start();
    this.batchFlush.start();
    void this.batchFlush
      .scanOnce({ force: true })
      .catch((error) => log.warn('启动清理历史未投递回执失败', error));
  }

  stopClocks(): void {
    this.receiptSweep.stop();
    this.batchFlush.stop();
  }

  /**
   * `app.work`（C1-g G3 的定义）的依赖表。
   *
   * **G4b-wire 起五个 `createTask` 都指向它**：工单首轮 / 工单续跑 / 分身 / 定时运行（三处 `work.ts` +
   * `scheduler.ts`）。方案：[c1g-g4b-plan.md](../../docs/archive/refactor/c1g-g4b-plan.md) §1.5 的三张对照表、§2 的
   * settle 口。四个旧定义仍在注册表里，只服务在途旧任务（删定义不在 0.5.0）。
   *
   * 这张表里**没有一行是新逻辑**，全部是现有方法的转调：
   *
   * - `apply` / `stampOpenColumns`：G1 的 CAS 写口与 `open` 的四列落列（都不写事件）。
   * - `createWorker` / `ensureDm` / `abortWorker` / `transcript` / `liveFailure` / `runStartedAt` / `session` /
   *   `maxTurnsOf` / `driver`：`Platform` 与 `WorkService` 已有能力的直连。
   * - `delivery.*`：`work-delivery.ts` 的薄适配器（工单 / 分身沿用旧回执形状）+ 定时运行的 settle / 现有通知。
   *   三条口外面包了一层 H4 的送达账本（`createDeliveryLedger`）：形状不变，交付之后按 H1 确认一次。
   */
  buildWorkTask(): WorkTask {
    const shape = createWorkDeliveryPorts({
      db: this.deps.db,
      harness: () => this.deps.harness(),
      scheduleTaskMemoryDistill: (taskId) => this.deps.scheduleTaskMemoryDistill(taskId),
      appendJournal: (input) => this.deps.appendJournal(input),
      setProgress: (workId, progress, now) => this.noteWorkProgress(workId, progress, now),
      botNameOf: (botId) => this.deps.store.getBot(botId)?.name,
      routine: (work) => this.deliverRoutineWork(work),
    });
    const ledger = (this.ledger = createDeliveryLedger({
      db: this.deps.db.db,
      now: () => Date.now(),
      shape,
      // 工单 / 分身与 `routine_run` 共用 H4 账本：先落 `required` 并立即交付，再由账本确认与巡检兜底。
      receiptOf: (change, kind) => receiptForMerge(change, kind, shouldDeliverRunResult),
      ticketOf: (delivery) => this.receipts.receiptTicketOf(delivery),
      record: ({ conversationId, requestId }) => this.receipts.submissionRecordOf(conversationId, requestId),
      recordById: createReceiptRecordLookup({
        conversationFor: (requestId) => this.receipts.receiptConversationOf(requestId),
        submission: (conversationId, requestId) => this.receipts.submissionRecordOf(conversationId, requestId),
      }),
      resubmit: ({ workId, requestId }) => this.receipts.resubmitReceipt(workId, requestId),
      // 放弃是条件更新：把这一拍巡检看到的副本快照带进去（扫描期间登记了新副本就不许放弃，#506）。
      exhaust: ({ workId, requestId, expectedCopies }) =>
        this.receipts.exhaustReceipt(workId, requestId, undefined, expectedCopies),
      log: (message, error) => log.warn(message, error),
    }));
    // 交付三件套：完成即直投，不再等待合批窗口；外面包一层账本确认与巡检防丢。
    const delivery: WorkDeliveryPorts = {
      terminal: (work) => this.deliverTerminalWork(work, ledger),
      // G-7：取消也是这一轮的终态（`afterRun` 在 abort 时不跑），花费照记；游标保证不重复。
      cancel: async (work) => {
        await this.deps.usagePost(work.workerConversationId);
        await this.syncWorkerRuntimeMeta(work.workId, work.workerConversationId, {
          publish: work.kind === 'subagent',
        });
        await ledger.ports.cancel(work);
      },
      routine: (work) => ledger.ports.routine(work),
    };
    this.receiptSweep = createReceiptSweep({
      ...ledger.sweep,
      now: () => Date.now(),
      setTimer: (callback, delayMs) => {
        const timer = setTimeout(() => void callback(), delayMs);
        // “定时器不会被这一个人拖住服务退出”：与 `scheduler` 的 timer 同一条（进程退出时由 `stop()` 清）。
        timer.unref?.();
        return timer;
      },
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      log: (message, error) => log.warn(message, error),
    });
    this.batchFlush = createBatchFlusher({
      now: () => Date.now(),
      candidates: async () => batchFlushCandidates(this.deps.db.db),
      textOf: (row) => this.receipts.batchReceiptTextOf(row),
      claim: ({ workIds, requestId }) => claimFirstDelivery(this.deps.db.db, { workIds, requestId }),
      submit: (request) => this.receipts.submitWorkReceipt(request),
      record: (requestId) => this.receipts.receiptRecordOf(requestId),
      stamp: (workIds, at) => {
        for (const workId of workIds) stampDelivered(this.deps.db.db, workId, at);
      },
      nextCheck: (rows, now) => {
        for (const row of rows) {
          setNextReceiptCheck(this.deps.db.db, row.workId, nextReceiptCheckAt({ completedAt: row.completedAt, now }));
        }
      },
      waive: (workIds) => {
        waiveReceipts(this.deps.db.db, workIds);
      },
      setTimer: (callback, delayMs) => {
        const timer = setTimeout(() => void callback(), delayMs);
        timer.unref?.();
        return timer;
      },
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      log: (message, error) => log.warn(message, error),
      info: (message) => log.info(message),
    });
    return defineWorkTask({
      now: () => (this.deps.now ? this.deps.now() : Date.now()),
      apply: (change) => {
        const outcome = ledger.apply(change);
        // R-07（D198）：CAS 真的命中了才算一次状态变化（`queued→running` / 终态 / 续跑的 `failed→running`）。
        // D187 那条 `boardStarted` 只负责把行推给窗口，这条管的是「侧栏那一行可能要变」。
        if (outcome.applied) {
          this.deps.noteWorkActivity(change.workId);
          this.deps.onWorkStatusChange?.(change.workId);
        }
        return outcome;
      },
      stampOpenColumns: (columns) => stampOpenColumns(this.deps.db.db, columns),
      createWorker: async ({ botId, workId, kind, title, runtimeTaskId, model, thinkingLevel }) => {
        // 工单的 depth 从行上读（`assignment.ts` 的 `boardTask?.depth ?? 1`）；定时运行 / 分身的行不在
        // `getTask` 的 kind 里，拿不到就是 1（与 `subagent.ts` 的 `depth: 1`、`sched:` 的 `depth: 1` 同值）。
        // 定时运行沿用旧形状：`taskId` 是 `sched:<scheduleId>`（`app.work` 的 routine `open` 已把标题渲染成
        // `[定时] …`）——提示词按 `taskId` 前缀选 `thread/routine`（`threads.ts` 的 `startsWith('sched:')`），
        // 写成 runId 会渲染成工单口吻。
        const run = this.deps.db.getScheduledTaskRun(workId);
        if (kind === 'routine_run' && !run) {
          // 查不到运行行就只能按 `workId` 开会话：提示词会退成 thread/task（任务口吻），定时任务的规则全丢。
          // 正常路径不会走到这里（运行行先于 app.work 落库），走到了就是账本缺行，留一条 warn 给排查。
          log.warn(`定时任务执行 ${workId} 找不到运行行，执行会话按普通任务开（提示词不是定时任务口吻）`, { workId, botId });
        }
        // S-e（D181）：**只有显式 `context = 'continue'`** 才把上一轮的 routine 会话接下去。
        // `fresh` 走下面原样不动的那一行（新会话），所以两条路只有一个分叉、在同一个地方。
        const schedule = run ? this.deps.db.getScheduledTask(run.scheduleId) : undefined;
        if (schedule && schedule.context === 'continue') {
          const reused = await this.reuseRoutineConversation(schedule.id);
          if (reused !== undefined) return { conversationId: reused };
        }
        const created = await this.deps.createTaskWorkerConversation({
          botId,
          boardTaskId: run ? `sched:${run.scheduleId}` : workId,
          title,
          depth: this.deps.db.getTask(workId)?.depth ?? 1,
          runtimeTaskId,
          model,
          thinkingLevel,
        });
        return { conversationId: created.conversationId };
      },
      reconfigureWorker: this.deps.reconfigureWorker
        ? (input) => this.deps.reconfigureWorker!(input)
        : undefined,
      ensureDm: async (botId) => {
        const dm = await this.deps.ensureDmThread(botId);
        return { conversationId: String(dm.id) };
      },
      botNameOf: (botId) => this.deps.store.getBot(botId)?.name,
      abortWorker: async (conversationId, abortCtx) => {
        const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), abortCtx);
        if (!conversation) return;
        this.deps.releaseApprovals(conversationId);
        // 不跨 `background`：工单 / 分身的会话是这一轮任务自己的（§1.3）。
        await conversation.abort(abortCtx);
      },
      transcript: async (conversationId, query, entryCtx) => {
        const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), entryCtx);
        if (!conversation) return [];
        if (query.entryId !== undefined) {
          // 精确那一条：与 `defineRunTask` 的 `readExact` 同一个读法（`scheduler.ts` 的 `extractRunStats` 闭包）。
          const page = await conversation.entries(
            { minEntryId: query.entryId, maxEntryId: query.entryId },
            1,
            undefined,
            entryCtx,
          );
          return page.items;
        }
        if (query.range !== undefined) {
          // D220：这一次执行的那一段（input → 答案，含两端），读 `routine_complete` 的结构化结果。
          const page = await conversation.entries(
            { order: 'ascending', minEntryId: query.range.min, maxEntryId: query.range.max },
            500,
            undefined,
            entryCtx,
          );
          return page.items;
        }
        const page = await conversation.entries({ order: 'ascending' }, query.limit ?? 200, undefined, entryCtx);
        return page.items;
      },
      liveFailure: async (conversationId) => (await this.deps.liveState(conversationId)).failure,
      runStartedAt: (runId) => this.deps.db.getScheduledTaskRun(runId)?.startedAt,
      session: this.deps.services(),
      hasPendingApprovals: (conversationId) => this.deps.db.hasPendingApprovalsForConversation(conversationId),
      releaseApprovals: (conversationId) => this.deps.releaseApprovals(conversationId),
      maxTurnsOf: async (conversationId) => (await this.deps.liveState(conversationId)).maxTurns,
      boardStarted: (workId) => {
        // D187：`queued→running` 不写事件（账本 §2.2），所以由这里把它推给已连接的窗口——否则工单卡片的徽标
        // 一直停在派发那一刻的「排队中」，直到整页刷新（`/api/tasks` 早就已经是 running 了，只是没人问它）。
        const board = this.deps.db.getTask(workId);
        if (board) {
          this.deps.events.publish({ type: 'task', data: board });
          if (board.taskConversationId) {
            void this.syncWorkerRuntimeMeta(workId, board.taskConversationId, { publish: true });
          }
        }
      },
      ensureSubagentRunning: (runId, runtimeTaskId, subagentConversationId) => {
        if (ensureSubagentRunning(this.deps.db, runId, runtimeTaskId, subagentConversationId)) {
          const subagent = this.deps.db.getSubagent(runId);
          if (subagent) {
            this.deps.events.publish({ type: 'subagent', data: subagent });
            if (subagent.subagentConversationId) {
              void this.syncWorkerRuntimeMeta(runId, subagent.subagentConversationId, { publish: true });
            }
          }
        }
      },
      driver: (conversationId, workId, registered) => {
        // `message_task` 靠它把插话递进工单会话（分身不注册 driver，相位不会调到这里）。
        if (registered) this.deps.work.markTaskDriver(conversationId, workId);
        else this.deps.work.clearTaskDriver(conversationId, workId);
      },
      delivery,
    });
  }

  /**
   * 清掉尚未抢 `receipt_id` 的历史合批遗留行（`receipt='required' AND receipt_id IS NULL`）。
   *
   * D249 起正常路径完成即直投、不再等合批窗口，保留此钩子用于启动清理升级前遗留行与测试手动对账。
   */
  async flushReceiptBatches(options?: { readonly now?: number }): Promise<void> {
    await this.batchFlush.scanOnce(options?.now === undefined ? { force: true } : options);
  }

  /**
   * 现在就把回执巡检跑一次（与 `flushReceiptBatches` 对称：测试与「启动后立刻对账」用）。
   *
   * 收口逻辑挂在巡检的 `resubmit` / `exhaust` 两条口上，所以没有这个钩子就只能干等 30 秒首扫。
   * 重叠的那一次就地返回（`skipped`），与 timer 那一次是同一条路径。
   */
  async sweepReceiptsOnce(): Promise<SweepOutcome> {
    return this.receiptSweep.scanOnce();
  }

  /**
   * 兜底同步工单 / 分身工作会话的真实模型、思考等级与上下文用量（备用模型切换、最后一轮用量或未命中实时观察时）。
   */
  private async syncWorkerRuntimeMeta(
    workId: string,
    workerConversationId: string | undefined,
    options?: { readonly publish?: boolean },
  ): Promise<void> {
    if (!workerConversationId) return;
    try {
      const task = this.deps.db.getTask(workId);
      const subagent = task ? undefined : this.deps.db.getSubagent(workId);
      const existing = task ?? subagent;
      if (!existing) return;

      const live = await this.deps.liveState(workerConversationId);
      const patch: WorkRuntimeMetaPatch = {};
      if (
        live.model &&
        (live.model.provider !== existing.model?.provider || live.model.modelId !== existing.model?.modelId)
      ) {
        patch.model = live.model;
      }
      if (live.thinkingLevel && live.thinkingLevel !== existing.thinkingLevel) {
        patch.thinkingLevel = live.thinkingLevel;
      }
      if (
        typeof live.contextTokens === 'number' &&
        Number.isFinite(live.contextTokens) &&
        live.contextTokens >= 0
      ) {
        const roundedTokens = Math.round(live.contextTokens);
        if (roundedTokens !== existing.contextTokens) patch.contextTokens = roundedTokens;
      }
      if (
        typeof live.contextWindow === 'number' &&
        Number.isFinite(live.contextWindow) &&
        live.contextWindow > 0
      ) {
        const roundedWindow = Math.round(live.contextWindow);
        if (roundedWindow !== existing.contextWindow) patch.contextWindow = roundedWindow;
      }
      if (Object.keys(patch).length === 0) return;
      if (!patchWorkRuntimeMeta(this.deps.db.db, workId, patch, Date.now())) return;
      if (options?.publish === false) return;
      if (task) {
        const updated = this.deps.db.getTask(workId);
        if (updated) this.deps.events.publish({ type: 'task', data: updated });
      } else {
        const updated = this.deps.db.getSubagent(workId);
        if (updated) this.deps.events.publish({ type: 'subagent', data: updated });
      }
    } catch (error) {
      log.warn(`syncWorkerRuntimeMeta(${workId}) failed`, error);
    }
  }

  /**
   * `app.work` 的终态交付：先补记用量，再统一走账本立即投递。
   */
  private async deliverTerminalWork(delivery: WorkDelivery, ledger: DeliveryLedger): Promise<void> {
    // G-7 的工单 / 分身挂点：`afterRun` 只覆盖「正常答完」的一轮，失败 / 撞轮次上限 / 模型报错的那一轮靠这里补记
    // （否则会话不再跑，那段花费就永远不入账）。重放安全：游标是幂等键。
    await this.deps.usagePost(delivery.workerConversationId);
    // 终态投递紧接着会调 `setProgress` 发布 `task`/`subagent` 事件，这里静默落库即可避免重复广播。
    if (delivery.kind === 'assignment' || delivery.kind === 'subagent') {
      await this.syncWorkerRuntimeMeta(delivery.workId, delivery.workerConversationId, { publish: false });
    }
    await ledger.ports.terminal(delivery);
  }

  /** 只改 `progress` 的窄写（终态已经是 `apply` 写的，这里不能再 `upsertTask` 整行写一遍）。 */
  private noteWorkProgress(workId: string, progress: string, now: number): void {
    if (!setWorkItemProgress(this.deps.db.db, workId, progress, now)) return;
    const task = this.deps.db.getTask(workId);
    if (task) {
      this.deps.events.publish({ type: 'task', data: task });
      return;
    }
    const subagent = this.deps.db.getSubagent(workId);
    if (subagent) this.deps.events.publish({ type: 'subagent', data: subagent });
  }

  /**
   * 定时运行的交付（`delivery.routine`）：**先结算，再通知**。
   *
   * 两段都是 `SchedulerService` 的薄口，本方法不实现任何一样：
   * 1. `settleWorkRun(...)` → `settleRoutine`（计划表那几列 + 归档 + `armTimer`）。`apply` 已经在 `report`
   *    里把运行行写成终态，**这一段自带 `BEGIN IMMEDIATE`，不能包在任何事务里**——所以在 `report` 的
   *    `apply` 之后调，而不是嵌进它。`retry`（运行行还是 `running`）往上抛，让 harness 重走 `report`。
   * 2. `deliverRunResult(...)` → 静默判定 + `notifyOwningBot`（卡片 / 叫醒）+ journal 一句。
   */
  private async deliverRoutineWork(work: WorkDelivery): Promise<void> {
    // G-7 的定时运行挂点：completed / failed / cancelled 都经过这里（`afterRun` 不覆盖失败与中止）。
    await this.deps.usagePost(work.workerConversationId);
    const info: ScheduledRunDelivery = {
      scheduleId: work.scheduleId ?? '',
      runId: work.runId ?? work.workId,
      botId: work.botId,
      title: work.title,
      scheduleSummary: work.scheduleSummary ?? '',
      trigger: work.trigger ?? 'scheduled',
      workerConversationId: work.workerConversationId,
      status: work.status,
      result: work.result,
      error: work.error,
      ...(work.notify === undefined ? {} : { notify: work.notify }),
    };
    if (work.kind === 'routine_run' && work.status !== 'cancelled') {
      const settled = await this.deps.scheduler.settleWorkRun({
        scheduleId: info.scheduleId,
        runId: info.runId,
        status: work.status,
        trigger: info.trigger,
        result: info.result,
        error: info.error,
        turns: work.turns,
        workerConversationId: info.workerConversationId,
      });
      if (settled.retry) {
        // 坑还握着本 run、运行行却仍是 `running`：账一个数不动，让 harness 重走 `report`（§2.3 第 4 条）。
        throw new Error(`定时任务执行 ${info.runId} 的运行行还没到终态，结算推迟`);
      }
    } else if (work.kind === 'routine_run') {
      // 取消：清坑不 +1（取消不是「这一格跑完了」）。
      await this.deps.scheduler.settleWorkRun({
        scheduleId: info.scheduleId,
        runId: info.runId,
        status: 'cancelled',
        trigger: info.trigger,
        result: '',
        error: '',
        workerConversationId: info.workerConversationId,
        countRun: false,
      });
    }
    await this.deps.scheduler.deliverRunResult(info);
  }

  /**
   * S-e（D181）：`context = 'continue'` 的那一只 routine 会话——上一轮那个，接着用。
   *
   * **从哪找**：routine 会话的线程文档（`app.thread` 的 `taskId = 'sched:<scheduleId>'`；P-b 之后它的读模型是
   * `thread_index` 的一行）。它建出来的时候就写着自己是哪只计划的会话，所以不需要新表、也不需要在 DM 里留任何
   * 痕迹——`continue` 的会话 id 从来不以消息形式出现在主对话里。
   *
   * **为什么不用运行表**：`scheduled_task_runs` 每只计划只留最近 50 行（G-46 / D157）。停用一年再打开，最后一条
   * 指向那个会话的行早被裁掉了，于是 `continue` 悄悄退回 `fresh`——正是这项功能最不该有的失败模式。文档/索引
   * 没有裁剪路径（`hideLegacyTaskThreads()` 只清**没人指**的旧 task 行，而上一轮运行行一直指着它）。
   *
   * 三道兜底都是「重新开一个」，不静默复用坏指针：文档里没有 → `undefined`；文档有但会话已经不在 → `log.warn`
   * 一句再 `undefined`；会话是上一轮跑完归档掉的那一只 → 先取消归档（这一轮要用它）。
   *
   * 不走 `createTaskWorkerConversation({ fresh })`：那个 `fresh` 说的是「同一个 owner 任务要不要新开一只」，
   * 而 `continue` 跨的是**不同的** run 任务（每一轮一个 `app.work`，ownership 不可改）。
   */
  private async reuseRoutineConversation(scheduleId: string): Promise<string | undefined> {
    const [row] = threadIndexRows(this.deps.db.db, { kind: 'task', taskId: `sched:${scheduleId}` });
    if (!row) return undefined;
    const conversation = await this.deps.harness().conversation(conversationIdOf(row.conversationId), ctx);
    if (!conversation) {
      log.warn(`routine conversation ${row.conversationId} of schedule ${scheduleId} is gone; opening a new one`);
      return undefined;
    }
    if (row.archived) await this.deps.archiveThread(row.conversationId, false);
    return row.conversationId;
  }
}
