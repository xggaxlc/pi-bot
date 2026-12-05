/**
 * D259：主对话弹出决定卡 / 凭据卡 / 审批卡后，用 generation `afterRun` 子任务把会话保持为忙碌，
 * 先不 place `pi.inbox` 里已排队的 followUp；用户提交答案、拒绝凭据、处理审批，或发新消息把决定卡关掉
 * （D239）之后，再把这句回复插到队列最前并放开 drain。
 *
 * 保留弹卡时的 `control.terminate`（PR #429），只把「本轮结束 = 可以接走队列」这条副作用挡掉。
 * 分身会话不 hold（向上级挂决定卡本来就不 terminate）；同一 inbox 里的回执 / webhook 等系统 followUp 一并挡住。
 *
 * 1.8.0 起改为 `defineSignal`（`CardHoldWakeSignal`）+ `status: 'sleeping'` 精确唤醒，去掉 50ms `sleepUntil`
 * 与 2s `setTimeout` 空转轮询；TTL 到期由 `until` 由底座调度器唤醒兜底。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import {
  GenerationTask,
  defineSignal,
  defineTask,
  hook,
  hookTask,
  type Conversation,
  type Harness,
  type SubmissionDraft,
  type Task,
  type TaskId,
} from '@earendil-works/pi-durable';
import { num, obj } from '@earendil-works/pi-schema';
import type { BotDb } from '../db.js';
import { createLogger } from '../log.js';
import type { ConversationService } from './conversation-service.js';
import {
  isPriorityAnswerItem,
  queuedItemFingerprint,
  type QueuedInput,
} from './conversation-queue.js';
import { conversationKey } from '../domain/conversation-id.js';

const log = createLogger('card-hold');
const ctx: Context = BACKGROUND_CONTEXT;
const heldConversations = new AsyncLocalStorage<Set<string>>();

export const CARD_HOLD_TTL_MS = 15 * 60_000;
const DELIVERING_SAFETY_POLL_MS = 500;
/** 兜底唤醒间隔：事件走 CardHoldWakeSignal 毫秒级直达，此上限仅兜底带外直接改库的场景。 */
const CARD_HOLD_FALLBACK_POLL_MS = 2_000;

export const CARD_HOLD_TASK_NAME = 'app.card_hold';

/** Wakes a sleeping `app.card_hold` task immediately when cards are answered or released. */
export const CardHoldWakeSignal = defineSignal({
  name: 'app.card_hold.wake',
  version: 1,
  schema: obj({ at: num() }, { open: true }),
});

export interface CardHoldTaskInput {
  conversationId: string;
}

export interface CardHoldTaskCheckpoint {
  phase: 'wait';
  /** 弹卡时 inbox 里已有条目的指纹：后答只撤这些，不把已经提到队前的先答再撤一遍。 */
  background?: string[];
  /** 每次睡眠递增，确保每次等待使用未消费的新 signal key。 */
  seq?: number;
}

export type CardHoldTask = Task<CardHoldTaskInput, CardHoldTaskCheckpoint, object, object>;

export interface CardHoldDeps {
  db: BotDb;
  conversations: () => ConversationService;
  harness?: () => Harness | undefined;
  onWarning?: (conversationId: string, message: string) => Promise<void>;
  now?: () => number;
}

let installed: CardHoldService | undefined;

/** 给 `platform` alwaysOn 扩展挂上同一份 hook：已有会话不必重冻 agent 文档。 */
export function createCardHoldHook() {
  return hook(GenerationTask, {
    afterRun: async (_run, api) => installed?.afterRun(api.conversationId),
  });
}

class ConversationMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    const held = heldConversations.getStore();
    if (held?.has(conversationId)) return fn();
    const prev = this.tails.get(conversationId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(conversationId, current);
    try {
      await prev;
    } catch {
      // 上一段自己的错误由它的调用方处理。
    }
    const nextHeld = new Set(held);
    nextHeld.add(conversationId);
    try {
      return await heldConversations.run(nextHeld, fn);
    } finally {
      release();
      if (this.tails.get(conversationId) === current) this.tails.delete(conversationId);
    }
  }
}

export class CardHoldService {
  readonly task: CardHoldTask;
  /** afterRun 已决定 hold、或子任务仍在跑的会话。 */
  private readonly activeHolds = new Set<string>();
  /** 正在运行的 `app.card_hold` taskId，按会话索引以便收到答复后直接发 Signal。 */
  private readonly holdTaskIds = new Map<string, TaskId>();
  /** 正在投递答案 / 关卡，禁止 hold 任务因 hasPending 变为 false 而提前结束。 */
  private readonly delivering = new Map<string, number>();
  /** 本轮 withDelivery 开始时已确定需要 promote（重启后内存 set 为空时也要走撤队重交）。 */
  private readonly deliveryPromote = new Map<string, number>();
  /** 弹卡时已在 inbox 里的条目指纹。 */
  private readonly background = new Map<string, Set<string>>();
  private readonly mutex = new ConversationMutex();

  constructor(private readonly deps: CardHoldDeps, options: { bindHook?: boolean } = {}) {
    this.task = this.defineHoldTask();
    if (options.bindHook !== false) CardHoldService.install(this);
  }

  private static install(service: CardHoldService): void {
    installed = service;
  }

  async afterRun(conversationIdRaw: Parameters<typeof conversationKey>[0]) {
    const conversationId = conversationKey(conversationIdRaw);
    if (!this.shouldHold(conversationId)) return undefined;
    this.activeHolds.add(conversationId);
    await this.rememberBackground(conversationId);
    return { tasks: [hookTask(this.task, { conversationId })] };
  }

  /** 主对话上还有未处理的决定卡、凭据卡或审批卡。 */
  hasPendingInteractive(conversationId: string, after = -1): boolean {
    if (!conversationId) return false;
    return (
      this.deps.db.hasOpenDmDecisionOnConversation(conversationId, after) ||
      this.deps.db.hasPendingSecretRequestOnConversation(conversationId, after) ||
      this.deps.db.hasPendingApprovalsForConversation(conversationId, after)
    );
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  private pendingAfterRelease(conversationId: string): boolean {
    return this.hasPendingInteractive(conversationId, this.deps.db.cardHoldReleasedAt(conversationId));
  }

  shouldHold(conversationId: string): boolean {
    return this.deps.db.isDmThread(conversationId) && this.hasPendingInteractive(
      conversationId, Math.max(this.deps.db.cardHoldReleasedAt(conversationId), this.now() - CARD_HOLD_TTL_MS),
    );
  }

  isHolding(conversationId: string): boolean {
    return this.activeHolds.has(conversationId);
  }

  /**
   * 答案要不要走 promote：不能只看内存 set。
   * 以持久化放行水线和卡片创建时间判断；已经放行的旧卡后答不再插队。
   */
  shouldPromote(conversationId: string): boolean {
    return (
      this.shouldHold(conversationId) ||
      (this.deliveryPromote.get(conversationId) ?? 0) > 0
    );
  }

  /**
   * 在「写卡状态 + 投递回复」期间禁止 hold 任务因 pending 消失而提前结束，避免旧队列在答案入队前被接走。
   * 同一会话的关卡 / 撤队重交串行执行。不能在投递或失败回滚仍在进行时放开 drain。
   */
  async withDelivery<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(conversationId, async () => {
      const needsPromote = this.shouldPromote(conversationId);
      this.beginDeliver(conversationId, needsPromote);
      let shouldWake = false;
      try {
        if (needsPromote) await this.rememberBackground(conversationId);
        const result = await fn();
        if (!this.pendingAfterRelease(conversationId)) {
          this.clearHoldState(conversationId);
          shouldWake = true;
        }
        return result;
      } finally {
        this.endDeliver(conversationId, needsPromote);
        if (shouldWake) await this.wakeHoldTask(conversationId);
      }
    });
  }

  /**
   * 把卡片答案 / 凭据回执 / 审批恢复作为优先 input 投进提问会话。
   * 若该会话需要 promote（含重启后内存 set 已空但卡还在 / 本轮 delivery 已记下），先撤掉旧队列，提交这条，再按原序放回。
   */
  async submitPriorityInput(conversation: Conversation, draft: SubmissionDraft): Promise<void> {
    const conversationId = conversationKey(conversation.id);
    await this.mutex.run(conversationId, async () => {
      if (!this.shouldPromote(conversationId)) {
        await conversation.submit(draft, ctx);
        return;
      }
      await this.rememberBackground(conversationId);
      let submitted = false;
      try {
        await this.deps.conversations().promoteThenSubmit(
          conversationId,
          async () => {
            await conversation.submit(draft, ctx);
            submitted = true;
          },
          { shouldWithdraw: (item) => this.isHeldBackground(conversationId, item) },
        );
      } catch (error) {
        await this.releaseWithWarning(conversationId, '卡片回复投递或队列排序失败，已恢复处理队列。审批和凭据仍以卡片状态为准。', error);
        // 已提交的回执不能再被调用方当作未投递而回滚授权或凭据状态。
        if (!submitted) throw error;
      }
    });
  }

  /**
   * 用户新消息已经提交且 D239 已关卡：提到旧队列之前，放开 secret/approval 等待（不更改其状态）。
   */
  async afterUserMessage(conversationId: string, submissionId: string): Promise<void> {
    await this.mutex.run(conversationId, async () => {
      if (!this.shouldPromote(conversationId)) return;
      if (this.deps.db.hasOpenDmDecisionOnConversation(conversationId, this.deps.db.cardHoldReleasedAt(conversationId))) return;
      try {
        await this.rememberBackground(conversationId);
        await this.deps.conversations().promoteExistingSubmission(conversationId, submissionId, {
          shouldWithdraw: (item) => this.isHeldBackground(conversationId, item),
        });
        this.deps.db.markCardHoldReleased(conversationId, this.now());
      } catch (error) {
        await this.releaseWithWarning(conversationId, '消息已发送，但队列优先排序失败，已恢复处理队列。', error);
      }
    });
  }

  release(conversationId: string): void {
    this.clearHoldState(conversationId);
    void this.wakeHoldTask(conversationId);
  }

  private clearHoldState(conversationId: string): void {
    this.background.delete(conversationId);
  }

  private async wakeHoldTask(conversationId: string): Promise<void> {
    const harness = this.deps.harness?.();
    if (!harness || typeof harness.signal !== 'function') return;
    let taskId = this.holdTaskIds.get(conversationId);
    if (taskId === undefined && typeof harness.inspect === 'function') {
      const inspection = await harness.inspect(ctx).catch(() => undefined);
      const match = inspection?.tasks.find(
        (t) =>
          t.record.kind === CARD_HOLD_TASK_NAME &&
          conversationKey(t.record.conversationId) === conversationId &&
          t.record.state.status !== 'terminal',
      );
      if (match) {
        taskId = match.record.id;
        this.holdTaskIds.set(conversationId, taskId);
      }
    }
    if (taskId === undefined || typeof harness.getTask !== 'function') return;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const record = await harness.getTask(taskId, ctx).catch(() => undefined);
      if (!record || record.state.status === 'terminal' || record.abortRequested) {
        this.holdTaskIds.delete(conversationId);
        return;
      }
      const seq = (record.state.checkpoint as CardHoldTaskCheckpoint | undefined)?.seq ?? 0;
      const result = await harness
        .signal(taskId, CardHoldWakeSignal, String(seq), { at: this.now() }, ctx)
        .catch(() => undefined);
      if (result === 'delivered') return;
      if (result === 'closed' || result === 'not_found') {
        this.holdTaskIds.delete(conversationId);
        return;
      }
    }
  }

  private beginDeliver(conversationId: string, needsPromote: boolean): void {
    this.delivering.set(conversationId, (this.delivering.get(conversationId) ?? 0) + 1);
    if (needsPromote) this.deliveryPromote.set(conversationId, (this.deliveryPromote.get(conversationId) ?? 0) + 1);
  }

  private endDeliver(conversationId: string, needsPromote: boolean): void {
    const next = (this.delivering.get(conversationId) ?? 0) - 1;
    if (next <= 0) this.delivering.delete(conversationId);
    else this.delivering.set(conversationId, next);
    if (needsPromote) {
      const left = (this.deliveryPromote.get(conversationId) ?? 0) - 1;
      if (left <= 0) this.deliveryPromote.delete(conversationId);
      else this.deliveryPromote.set(conversationId, left);
    }
  }

  async releaseWithWarning(conversationId: string, message: string, error?: unknown): Promise<void> {
    log.warn(`card hold ${conversationId}: ${message}`, error);
    try {
      this.deps.db.markCardHoldReleased(conversationId, this.now());
    } catch (releaseError) {
      log.warn(`recording card hold release for ${conversationId} failed`, releaseError);
    }
    this.clearHoldState(conversationId);
    await this.wakeHoldTask(conversationId);
    try {
      await this.deps.onWarning?.(conversationId, message);
    } catch (noticeError) {
      log.warn(`publishing card hold warning for ${conversationId} failed`, noticeError);
    }
  }

  private async canAutoComplete(conversationId: string): Promise<boolean> {
    if ((this.delivering.get(conversationId) ?? 0) > 0) return false;
    if (!this.pendingAfterRelease(conversationId)) return true;
    if (this.shouldHold(conversationId)) return false;
    await this.releaseWithWarning(conversationId, '等待答复超时，已恢复处理队列。未处理的卡片仍可答复；超时不代表授权。');
    return true;
  }

  private async rememberBackground(conversationId: string): Promise<void> {
    if (this.background.has(conversationId)) return;
    try {
      const queued = await this.deps.conversations().snapshotQueuedInputs(conversationId);
      this.background.set(conversationId, new Set(queued.map(queuedItemFingerprint)));
    } catch (error) {
      log.warn(`snapshot inbox for ${conversationId} failed`, error);
    }
  }

  private adoptBackground(conversationId: string, fingerprints: string[] | undefined): void {
    if (this.background.has(conversationId)) return;
    if (fingerprints && fingerprints.length > 0) this.background.set(conversationId, new Set(fingerprints));
  }

  private isHeldBackground(conversationId: string, item: QueuedInput): boolean {
    const set = this.background.get(conversationId);
    if (!set) return !isPriorityAnswerItem(item);
    return set.has(queuedItemFingerprint(item));
  }

  private nextSleepUntil(conversationId: string, runtimeNow: number): number {
    if ((this.delivering.get(conversationId) ?? 0) > 0) {
      return runtimeNow + DELIVERING_SAFETY_POLL_MS;
    }
    const releasedAt = this.deps.db.cardHoldReleasedAt(conversationId);
    const floor = Math.max(releasedAt, this.now() - CARD_HOLD_TTL_MS);
    const earliestAt = this.deps.db.earliestPendingInteractiveAt?.(conversationId, floor);
    const ttlDeadline =
      earliestAt !== undefined
        ? Math.max(runtimeNow + 50, earliestAt + CARD_HOLD_TTL_MS)
        : runtimeNow + CARD_HOLD_TTL_MS;
    return Math.min(ttlDeadline, runtimeNow + CARD_HOLD_FALLBACK_POLL_MS);
  }

  private holdCheckpoint(
    conversationId: string,
    base: CardHoldTaskCheckpoint | undefined,
    seq: number,
  ): CardHoldTaskCheckpoint {
    const background = [...(this.background.get(conversationId) ?? base?.background ?? [])];
    return {
      phase: 'wait',
      ...(background.length > 0 ? { background } : {}),
      ...(seq > 0 ? { seq } : {}),
    };
  }

  private defineHoldTask(): CardHoldTask {
    return defineTask<CardHoldTaskInput, CardHoldTaskCheckpoint, object, object>({
      name: CARD_HOLD_TASK_NAME,
      version: 1,
      initial: () => ({ phase: 'wait' }),
      phases: {
        wait: async (task, runtime, context) => {
          const conversationId = task.input.conversationId;
          if (runtime.taskId !== undefined) this.holdTaskIds.set(conversationId, runtime.taskId);
          this.activeHolds.add(conversationId);
          this.adoptBackground(conversationId, task.state.checkpoint.background);
          if (!this.background.has(conversationId)) await this.rememberBackground(conversationId);
          if (await this.canAutoComplete(conversationId)) {
            this.activeHolds.delete(conversationId);
            this.holdTaskIds.delete(conversationId);
            this.background.delete(conversationId);
            await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: {} } }), context);
            return;
          }

          const baseSeq = task.state.checkpoint.seq ?? 0;
          const wake = (task.state as { wake?: { reason?: string } }).wake;
          let nextSeq = wake?.reason === 'signal' || wake?.reason === 'expired' ? baseSeq + 1 : baseSeq;
          if (typeof runtime.readSignal === 'function') {
            while (true) {
              const sigState = await runtime.readSignal(CardHoldWakeSignal, String(nextSeq), context);
              if (sigState === undefined) break;
              if (sigState.kind === 'value' && wake === undefined) break;
              nextSeq += 1;
            }
          }

          const runtimeNow = typeof runtime.now === 'function' ? runtime.now() : this.now();
          const until = this.nextSleepUntil(conversationId, runtimeNow);
          const checkpoint = this.holdCheckpoint(conversationId, task.state.checkpoint, nextSeq);
          await runtime.commit(
            () => ({
              status: 'sleeping',
              until,
              signals: [CardHoldWakeSignal.key(String(nextSeq))],
              checkpoint,
            }),
            context,
          );
        },
      },
      abort: async (_task, runtime, context) => {
        const conversationId = _task.input.conversationId;
        this.activeHolds.delete(conversationId);
        this.holdTaskIds.delete(conversationId);
        this.clearHoldState(conversationId);
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context);
      },
    });
  }
}
