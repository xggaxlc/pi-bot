/**
 * D259：主对话弹出决定卡 / 凭据卡 / 审批卡后，用 generation `afterRun` 子任务把会话保持为忙碌，
 * 先不 place `pi.inbox` 里已排队的 followUp；用户提交答案、拒绝凭据、处理审批，或发新消息把决定卡关掉
 * （D239）之后，再把这句回复插到队列最前并放开 drain。
 *
 * 保留弹卡时的 `control.terminate`（PR #429），只把「本轮结束 = 可以接走队列」这条副作用挡掉。
 * 分身会话不 hold（向上级挂决定卡本来就不 terminate）；同一 inbox 里的回执 / webhook 等系统 followUp 一并挡住。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import {
  GenerationTask,
  defineTask,
  hook,
  runEndTask,
  type Conversation, type SubmissionDraft,
  type Task,
} from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { createLogger } from '../log.js';
import type { ConversationService } from './conversation-service.js';
import { conversationKey } from './ids.js';

const log = createLogger('card-hold');
const ctx: Context = BACKGROUND_CONTEXT;

/** afterRun 子任务轮询等待用户的间隔：事件会立刻唤醒，这个只是崩溃恢复和丢事件时的兜底。 */
const HOLD_POLL_MS = 2_000;

export const CARD_HOLD_TASK_NAME = 'app.card_hold';

export interface CardHoldTaskInput {
  conversationId: string;
}

export interface CardHoldTaskCheckpoint {
  phase: 'wait';
}

export type CardHoldTask = Task<CardHoldTaskInput, CardHoldTaskCheckpoint, object, object>;

export interface CardHoldDeps {
  db: BotDb;
  conversations: () => ConversationService;
}

let installed: CardHoldService | undefined;

/** 给 `platform` alwaysOn 扩展挂上同一份 hook：已有会话不必重冻 agent 文档。 */
export function createCardHoldHook() {
  return hook(GenerationTask, {
    afterRun: async (_run, api) => installed?.afterRun(api.conversationId),
  });
}

export class CardHoldService {
  readonly task: CardHoldTask;
  /** afterRun 已决定 hold、或子任务仍在跑的会话。 */
  private readonly activeHolds = new Set<string>();
  /** 正在投递答案 / 关卡，禁止 hold 任务因 hasPending 变为 false 而提前结束。 */
  private readonly delivering = new Map<string, number>();
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(private readonly deps: CardHoldDeps) {
    this.task = this.defineHoldTask();
    CardHoldService.install(this);
  }

  private static install(service: CardHoldService): void {
    installed = service;
  }

  async afterRun(conversationIdRaw: Parameters<typeof conversationKey>[0]) {
    const conversationId = conversationKey(conversationIdRaw);
    if (!this.shouldHold(conversationId)) return undefined;
    this.activeHolds.add(conversationId);
    return { tasks: [runEndTask(this.task, { conversationId })] };
  }

  /** 主对话上还有未处理的决定卡、凭据卡或审批卡。 */
  hasPendingInteractive(conversationId: string): boolean {
    if (!conversationId) return false;
    return (
      this.deps.db.hasOpenDmDecisionOnConversation(conversationId) ||
      this.deps.db.hasPendingSecretRequestOnConversation(conversationId) ||
      this.deps.db.hasPendingApprovalsForConversation(conversationId)
    );
  }

  shouldHold(conversationId: string): boolean {
    return this.deps.db.isDmThread(conversationId) && this.hasPendingInteractive(conversationId);
  }

  isHolding(conversationId: string): boolean {
    return this.activeHolds.has(conversationId);
  }

  /**
   * 在「写卡状态 + 投递回复」期间禁止 hold 任务因 pending 消失而提前结束，避免旧队列在答案入队前被接走。
   */
  async withDelivery<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    this.beginDeliver(conversationId);
    try {
      const result = await fn();
      if (!this.hasPendingInteractive(conversationId)) this.release(conversationId);
      return result;
    } finally {
      this.endDeliver(conversationId);
    }
  }

  /**
   * 把卡片答案 / 凭据回执 / 审批恢复作为优先 input 投进提问会话。
   * 若该会话正被 hold，先撤掉已排队的 followUp，提交这条，再按原序放回，最后由 `withDelivery` 放开 hold。
   */
  async submitPriorityInput(conversation: Conversation, draft: SubmissionDraft): Promise<void> {
    const conversationId = conversationKey(conversation.id);
    if (this.isHolding(conversationId)) {
      await this.deps.conversations().promoteThenSubmit(conversationId, async () => {
        await conversation.submit(draft, ctx);
      });
      return;
    }
    await conversation.submit(draft, ctx);
  }

  /**
   * D239：用户新消息已经入队并关掉了决定卡。若没有其余待处理卡，把这句新消息提到队列最前，再放开 hold。
   */
  async afterUserMessage(conversationId: string, submissionId: string): Promise<void> {
    if (!this.isHolding(conversationId)) return;
    if (this.hasPendingInteractive(conversationId)) return;
    try {
      await this.deps.conversations().promoteExistingSubmission(conversationId, submissionId);
    } catch (error) {
      log.warn(`promoting user message ${submissionId} in ${conversationId} failed`, error);
    }
  }

  release(conversationId: string): void {
    const waiters = this.waiters.get(conversationId);
    this.waiters.delete(conversationId);
    if (waiters) {
      for (const wake of waiters) wake();
    }
  }

  private beginDeliver(conversationId: string): void {
    this.delivering.set(conversationId, (this.delivering.get(conversationId) ?? 0) + 1);
  }

  private endDeliver(conversationId: string): void {
    const next = (this.delivering.get(conversationId) ?? 0) - 1;
    if (next <= 0) this.delivering.delete(conversationId);
    else this.delivering.set(conversationId, next);
  }

  private canAutoComplete(conversationId: string): boolean {
    return !this.hasPendingInteractive(conversationId) && (this.delivering.get(conversationId) ?? 0) === 0;
  }

  private waitForRelease(conversationId: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve(false);
      }, timeoutMs);
      const wake = (): void => {
        cleanup();
        resolve(true);
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        const set = this.waiters.get(conversationId);
        if (!set) return;
        set.delete(wake);
        if (set.size === 0) this.waiters.delete(conversationId);
      };
      const set = this.waiters.get(conversationId) ?? new Set<() => void>();
      set.add(wake);
      this.waiters.set(conversationId, set);
    });
  }

  private defineHoldTask(): CardHoldTask {
    return defineTask<CardHoldTaskInput, CardHoldTaskCheckpoint, object, object>({
      name: CARD_HOLD_TASK_NAME,
      version: 1,
      initial: () => ({ phase: 'wait' }),
      phases: {
        wait: async (task, runtime, context) => {
          const conversationId = task.input.conversationId;
          this.activeHolds.add(conversationId);
          if (this.canAutoComplete(conversationId)) {
            this.activeHolds.delete(conversationId);
            await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: {} } }), context);
            return;
          }
          const released = await this.waitForRelease(conversationId, HOLD_POLL_MS);
          if (released || this.canAutoComplete(conversationId)) {
            this.activeHolds.delete(conversationId);
            await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: {} } }), context);
            return;
          }
          await runtime.sleepUntil(Date.now() + 50, { phase: 'wait' }, context);
        },
      },
      abort: async (_task, runtime, context) => {
        const conversationId = _task.input.conversationId;
        this.activeHolds.delete(conversationId);
        this.release(conversationId);
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context);
      },
    });
  }
}
