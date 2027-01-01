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
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { LiveStateView } from './live-view.js';
import type { RoutineCompletion } from './routines/outcome.js';
import type { PluginServices } from './services.js';
import { shouldDeliverRunResult, type ScheduledRunDelivery, type SchedulerService } from './scheduler.js';
import { threadIndexRows } from '../db/thread-index.js';
import type { UsagePost } from './usage-post.js';
import type { WorkService } from './work.js';
import { stampOpenColumns } from './work-status.js';
import {
  createDeliveryLedger,
  receiptForMerge,
  type DeliveryLedger,
} from './delivery/ledger.js';
import { createReceiptSweep, type ReceiptSweep, type SweepOutcome } from './delivery/sweep.js';
import {
  createReceiptOutbox,
  type LegacyReconcileReport,
  type ReceiptOutbox,
} from './delivery/receipt-outbox.js';
import {
  clearReceiptWithdrawn,
  getReceipt,
  getReceiptForWork,
  markReceiptWithdrawn,
  receiptIdForWorkItem,
} from './delivery/receipt-outbox-store.js';
import { patchWorkRuntimeMeta, setWorkItemProgress, type WorkRuntimeMetaPatch } from './work-items-mutate.js';
import { createWorkDeliveryPorts, deliverTerminalSides, type WorkDeliveryWiring } from './work-delivery.js';
import { defineWorkTask, type WorkDelivery, type WorkDeliveryPorts, type WorkTask } from './work-task.js';
import { WorkReceipts } from './work-receipts.js';
import { ensureSubagentRunning } from './work-subagent.js';

function readPositiveMsEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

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
    modelName?: string;
    thinkingLevel?: import('../domain/types.js').ThinkingLevel;
  }): Promise<{ conversationId: string; created: boolean }>;
  reconfigureWorker?(input: {
    conversationId: string;
    model?: import('../domain/types.js').ModelRef;
    modelName?: string;
    clearModel?: boolean;
    thinkingLevel?: import('../domain/types.js').ThinkingLevel;
    clearThinkingLevel?: boolean;
    inheritBotThinking?: boolean;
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
  /** 会话正在执行 abort → 队列恢复窗口内：巡检应跳过该会话的回执，避免与 `recoverWithdrawn` 竞态（D258）。 */
  isConversationRecovering?(conversationId: string): boolean;
  /**
   * `app.work` 的墙钟（定时任务执行的超时判定、各相位落的时间戳）。不给 = `Date.now()`。
   * 调用时才取，测试可以在跑到一半时把钟往前拨（`Platform` 的 `workClock`），不用真等一分钟。
   */
  /** 注入的墙钟。默认 `Date.now()`；测试给假时钟，不真等。 */
  now?(): number;
  abortAcpConversation?(conversationId: string): Promise<void>;
  isAcpBot?(botId: string): boolean;
  runAcpAssignment?(input: {
    conversationId: string;
    botId: string;
    workId: string;
    fromBotId: string;
    spec: string;
    title: string;
    timeoutMs: number;
    startedAt: number;
    resume?: boolean;
    signal?: AbortSignal;
  }): Promise<{ status: 'completed' | 'failed' | 'timeout' | 'cancelled'; text: string; error?: string }>;
  runAcpSubagent?(input: {
    conversationId: string;
    botId: string;
    workId: string;
    spec: string;
    title: string;
    timeoutMs: number;
    startedAt: number;
    signal?: AbortSignal;
  }): Promise<{ status: 'completed' | 'failed' | 'timeout' | 'cancelled'; text: string; error?: string }>;
  runAcpRoutine?(input: {
    conversationId: string;
    botId: string;
    workId: string;
    scheduleId: string;
    runId: string;
    title: string;
    prompt: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<{
    status: 'completed' | 'failed' | 'timeout' | 'cancelled';
    text: string;
    error?: string;
    routineCompletion?: RoutineCompletion;
  }>;
  deliverAcpReceipt?(input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    fromBotId?: string;
  }): Promise<void> | void;
}

export class WorkRuntime {
  private readonly receipts: WorkReceipts;
  /**
   * H4 / D258 的送达账本：`app.work` 的 `apply`（终态写 + Outbox 原子入队）。
   */
  private ledger!: DeliveryLedger;
  /** 单写者回执 Outbox 执行器（`receipt-outbox.ts`）：接管初始派送、Stop 恢复、后台巡检与清仓。 */
  private outbox!: ReceiptOutbox;
  /** 回执巡检定时器（`createReceiptSweep`）：`Platform.start()` 起、`stop()` 停。 */
  private receiptSweep!: ReceiptSweep;
  private deliveryWiring!: WorkDeliveryWiring;
  private deliveryShape!: WorkDeliveryPorts;

  constructor(private readonly deps: WorkRuntimeDeps) {
    this.receipts = new WorkReceipts({
      db: deps.db,
      store: deps.store,
      scheduler: deps.scheduler,
      harness: () => deps.harness(),
      services: () => deps.services(),
      ensureDmThread: (botId) => deps.ensureDmThread(botId),
      subscribe: (conversationId) => deps.subscribe(conversationId),
      ...(deps.deliverAcpReceipt ? { deliverAcpReceipt: deps.deliverAcpReceipt } : {}),
    });
  }

  /**
   * H4 / D258 回执巡检（默认 30 秒首扫，其后 60 秒一次），并在启动时立即清扫尚未投递的历史/未决 `pending` 回执。
   */
  startClocks(): void {
    this.receiptSweep.start();
    void this.outbox
      .flushPendingOnce()
      .catch((error) => log.warn('启动清理历史未投递回执失败', error));
  }

  stopClocks(): void {
    this.receiptSweep.stop();
  }

  /** Stop 撤回恢复入口（D258）：由 `ConversationQueue.requeueWithdrawn` / `interruptQueueItem` 调用。 */
  async recoverWithdrawnReceipt(requestId: string): Promise<'handled' | 'not_receipt'> {
    return this.outbox.recoverWithdrawn(requestId);
  }

  /**
   * 撤回意图（#512-1）：`ConversationQueue` 在 abort **之前**调用，把「这条排队回执即将被撤回」写进账本。
   * 走的是 store 直连（不是 Outbox），因为它必须早于 abort 落盘、且绝不能等回执锁。
   */
  markWithdrawnReceipt(requestId: string): void {
    markReceiptWithdrawn(this.deps.db.db, requestId, this.deps.now?.() ?? Date.now());
  }

  /** abort 之后把没成真的撤回意图撤掉（那条排队项活下来了）。 */
  clearWithdrawnReceipt(requestId: string): void {
    clearReceiptWithdrawn(this.deps.db.db, requestId, this.deps.now?.() ?? Date.now());
  }

  /** 启动一次性对账：检查升级遗留 `legacy_copies_json` 里的旧副本与 24h 内 `exhausted` 迟到落地（D258）。 */
  async reconcileLegacyReceipts(): Promise<LegacyReconcileReport> {
    return this.outbox.reconcileLegacyReceipts();
  }

  buildWorkTask(): WorkTask {
    const wiring: WorkDeliveryWiring = (this.deliveryWiring = {
      db: this.deps.db,
      harness: () => this.deps.harness(),
      scheduleTaskMemoryDistill: (taskId) => this.deps.scheduleTaskMemoryDistill(taskId),
      appendJournal: (input) => this.deps.appendJournal(input),
      setProgress: (workId, progress, now) => this.noteWorkProgress(workId, progress, now),
      botNameOf: (botId) => this.deps.store.getBot(botId)?.name,
      routine: (work) => this.deliverRoutineWork(work),
    });
    const shape = (this.deliveryShape = createWorkDeliveryPorts(wiring));
    const ledger = (this.ledger = createDeliveryLedger({
      db: this.deps.db.db,
      receiptOf: (change, kind) => receiptForMerge(change, kind, shouldDeliverRunResult),
    }));
    const outbox = (this.outbox = createReceiptOutbox(
      this.receipts.toOutboxPorts({
        now: () => this.deps.now?.() ?? Date.now(),
        isConversationRecovering: (conversationId) => this.deps.isConversationRecovering?.(conversationId) ?? false,
      }),
    ));
    const delivery: WorkDeliveryPorts = {
      terminal: (work) => this.deliverTerminalWork(work),
      // G-7：取消也是这一轮的终态（`afterRun` 在 abort 时不跑），用量照记；游标保证不重复。
      cancel: async (work) => {
        await this.deps.usagePost(work.workerConversationId);
        await this.syncWorkerRuntimeMeta(work.workId, work.workerConversationId, {
          publish: work.kind === 'subagent',
        });
        await shape.cancel(work);
      },
      routine: (work) => shape.routine(work),
    };
    this.receiptSweep = createReceiptSweep({
      scanOnce: () => outbox.sweepDueOnce(),
      setTimer: (callback, delayMs) => {
        const timer = setTimeout(() => void callback(), delayMs);
        timer.unref?.();
        return timer;
      },
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      firstDelayMs: readPositiveMsEnv('PI_RECEIPT_SWEEP_FIRST_DELAY_MS'),
      intervalMs: readPositiveMsEnv('PI_RECEIPT_SWEEP_INTERVAL_MS'),
      log: (message, error) => log.warn(message, error),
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
      createWorker: async ({
        botId,
        workId,
        kind,
        title,
        runtimeTaskId,
        model,
        modelName,
        clearModel,
        thinkingLevel,
        clearThinkingLevel,
        inheritBotThinking,
      }) => {
        // 工单的 depth 从行上读（`assignment.ts` 的 `boardTask?.depth ?? 1`）；定时运行 / 分身的行不在
        // `getTask` 的 kind 里，拿不到就是 1（与 `subagent.ts` 的 `depth: 1`、`sched:` 的 `depth: 1` 同值）。
        // 定时运行沿用旧形状：`taskId` 是 `sched:<scheduleId>`（`app.work` 的 routine `open` 已把标题渲染成
        // `[定时] …`）——提示词按 `taskId` 前缀选 `thread/routine`（`session-kind.ts` 的 `isRoutineWorkerSession`），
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
          if (reused !== undefined) {
            if (
              model !== undefined ||
              clearModel ||
              thinkingLevel !== undefined ||
              clearThinkingLevel ||
              inheritBotThinking
            ) {
              await this.deps.reconfigureWorker?.({
                conversationId: reused,
                ...(model !== undefined ? { model } : {}),
                ...(model !== undefined && modelName ? { modelName } : {}),
                ...(clearModel ? { clearModel: true } : {}),
                ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
                ...(clearThinkingLevel ? { clearThinkingLevel: true } : {}),
                ...(inheritBotThinking ? { inheritBotThinking: true } : {}),
              });
            }
            return { conversationId: reused };
          }
        }
        const created = await this.deps.createTaskWorkerConversation({
          botId,
          boardTaskId: run ? `sched:${run.scheduleId}` : workId,
          title,
          depth: this.deps.db.getTask(workId)?.depth ?? 1,
          runtimeTaskId,
          model,
          modelName,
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
        await this.deps.abortAcpConversation?.(conversationId);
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
      ...(this.deps.isAcpBot ? { isAcpBot: this.deps.isAcpBot } : {}),
      ...(this.deps.runAcpAssignment ? { runAcpAssignment: this.deps.runAcpAssignment } : {}),
      ...(this.deps.runAcpSubagent ? { runAcpSubagent: this.deps.runAcpSubagent } : {}),
      ...(this.deps.runAcpRoutine ? { runAcpRoutine: this.deps.runAcpRoutine } : {}),
      delivery,
    });
  }

  /**
   * 立即强制扫一遍所有 `pending` 回执（测试与「启动/手工强制清仓」用；D258 收口到 Outbox `flushPendingOnce`）。
   */
  async flushReceiptBatches(_options?: { readonly now?: number }): Promise<void> {
    await this.outbox.flushPendingOnce();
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

      const targetBotId = task ? task.toBotId : subagent?.botId;
      const isAcp = Boolean(targetBotId && this.deps.isAcpBot?.(targetBotId));
      const live = await this.deps.liveState(workerConversationId);
      const patch: WorkRuntimeMetaPatch = {};
      if (
        !isAcp &&
        live.model &&
        (live.model.provider !== existing.model?.provider || live.model.modelId !== existing.model?.modelId)
      ) {
        patch.model = live.model;
      }
      if (!isAcp && live.thinkingLevel && live.thinkingLevel !== existing.thinkingLevel) {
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
   * `app.work` 的终态交付：先补记用量，再统一走单写者 Outbox 立即投递（未入队种类直接走 `deliveryShape`）。
   *
   * 查回执**只按当前轮次**（`receiptIdForWorkItem` 拼 id，工单带 `resume_round`）：泛查「这个工作项的任何一条
   * 回执」会摸到**上一轮**已经 `delivered` 的 `report:<id>`，把它交给 `reconcile` 只会拿到 `noop`，于是这一轮
   * （如续跑后撞 `turn_limit`，那种原因不入队）的回执被静默吞掉（PR #543 评审 P0-1）。
   */
  private async deliverTerminalWork(delivery: WorkDelivery): Promise<void> {
    await this.deps.usagePost(delivery.workerConversationId);
    if (delivery.kind === 'assignment' || delivery.kind === 'subagent') {
      await this.syncWorkerRuntimeMeta(delivery.workId, delivery.workerConversationId, { publish: false });
    }
    // `resumeRound` 只在工单的回执 id 里（`report:<id>:<round>`）；分身的 id 不带轮次。读行上的值而不是
    // `delivery`：同一轮次的 `deliverAssignment` 也这么算，两边的 round 必须一致。
    const resumeRound = this.deps.db.getTask(delivery.workId)?.resumeRound ?? 0;
    const receiptId = receiptIdForWorkItem({ workId: delivery.workId, kind: delivery.kind, resumeRound });
    const receipt = receiptId === undefined ? undefined : getReceipt(this.deps.db.db, receiptId);
    if (receipt === undefined) {
      await this.deliveryShape.terminal(delivery);
      return;
    }
    await this.outbox.reconcile(receipt.id, 'initial');
    await deliverTerminalSides(this.deliveryWiring, delivery);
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
   * 定时运行的交付（`delivery.routine`）：**先结算，再通知**，并在 Outbox 互斥锁内防并发重投。
   */
  private async deliverRoutineWork(work: WorkDelivery): Promise<void> {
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
        throw new Error(`定时任务执行 ${info.runId} 的运行行还没到终态，结算推迟`);
      }
    } else if (work.kind === 'routine_run') {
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
    const receipt = getReceiptForWork(this.deps.db.db, info.runId);
    if (receipt !== undefined) {
      await this.outbox.withReceiptLock(receipt.id, () => this.deps.scheduler.deliverRunResult(info));
      const fresh = getReceiptForWork(this.deps.db.db, info.runId);
      if (fresh?.status === 'pending') {
        const dm = await this.receipts.receiptOwnerDm(work.botId);
        if (dm) {
          await this.outbox.confirmRoutineDelivery(fresh.id, String(dm.id));
        }
      }
      return;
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
