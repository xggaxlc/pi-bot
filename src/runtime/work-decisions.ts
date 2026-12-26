/**
 * 决定卡（`report_to_user` / D148）的状态投影与回答投递：`workStatusOf` / `decisionClosedReason` /
 * `decisionOf` / `answerWorkDecision` / `closeAnsweredByText`。
 *
 * 从 `platform.ts` 原样搬出（方法体一行不改，接收者从 `this.*` 换成 `this.deps.*`）。`Platform.decisionOf` /
 * `Platform.answerWorkDecision` 是同名转发。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation, EntryRecord, Harness, SubmissionDraft } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { sameDecisionAnswer } from '../db/decisions.js';
import type { ClosedByTextDecision } from '../db/decisions.js';
import type {
  BotConfig,
  TaskStatus,
  WorkDecision,
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
  WorkDecisionQuestionAnswer,
} from '../domain/types.js';
import type { ThreadDoc } from '../domain/docs.js';
import type { AcpBridgeSessionKind } from './acp-platform-bridge.js';
import { sessionKindOfTaskId } from './acp/direct-chat/shared.js';
import { createLogger } from '../log.js';
import { codePoints } from './collab-service.js';
import { SWARM_COORDINATOR_DECISION_WORK_PREFIX } from './collab-service/report.js';
import { parseSwarmIdFromDecisionWorkId } from './swarm/decision-counts.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from '../domain/conversation-id.js';

// 日志仍记在 `platform` 名下：搬家不改任何一行日志的来源。
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

export interface WorkDecisionsDeps {
  readonly db: BotDb;
  readonly events: EventBus;
  /** `start()` 之后才有：取值函数。 */
  harness(): Harness;
  entryOf(conversation: Conversation, entryId: string): Promise<EntryRecord | undefined>;
  /** D259：主对话卡片 hold 期间，答案要插到队列最前再放开 drain。 */
  withCardHoldDelivery?(conversationId: string, fn: () => Promise<void>): Promise<void>;
  submitPriorityInput?(conversation: Conversation, draft: SubmissionDraft): Promise<void>;
  /** 判定提问会话所属 Bot / 线程；ACP 会话不消费 durable input，需要显式唤醒入口。 */
  whoIs?(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }>;
  /** ACP direct 会话的决定卡答案：走 ACP 队列（仍带 `app.work-answer` 证据）唤醒工作会话。 */
  deliverAcpWorkAnswer?(input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    sessionKind: AcpBridgeSessionKind;
    deferredEntry: { kind: string; data: JsonValue };
  }): Promise<void> | void;
  /** Swarm 协作房间状态与决定卡回调（自动暂停卡 `workId = swarm:<swarmId>`，协调者决定卡 `workId = swcoord:<swarmId>`）。 */
  swarmStatusOf?(swarmId: string): TaskStatus | undefined;
  onSwarmDecision?(swarmId: string, answer: WorkDecisionAnswer): Promise<{ ok: boolean; error?: string } | void>;
  onSwarmDecisionChanged?(swarmId: string): void;
}

interface RawDecisionOption {
  id?: unknown;
  label?: unknown;
}

type ValidatedChoice =
  | {
      ok: true;
      choice: { optionId?: string; optionIds?: string[]; text?: string };
      deliveryLabel: string;
    }
  | { ok: false; error: string };

function validateDecisionChoice(
  raw: { optionId?: unknown; optionIds?: unknown; text?: unknown },
  options: RawDecisionOption[],
  isMultiSelect: boolean,
  prefix = '',
): ValidatedChoice {
  const optionId = typeof raw.optionId === 'string' ? raw.optionId.trim() : '';
  const hasOptionIds = raw.optionIds !== undefined;
  if (hasOptionIds && !Array.isArray(raw.optionIds)) {
    return { ok: false, error: `${prefix}optionIds 必须是数组` };
  }
  const rawOptionIds = hasOptionIds
    ? (raw.optionIds as unknown[]).map((item) => (typeof item === 'string' ? item.trim() : ''))
    : undefined;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';

  const providedCount = (optionId ? 1 : 0) + (hasOptionIds ? 1 : 0) + (text ? 1 : 0);
  if (providedCount > 1) return { ok: false, error: `${prefix}选项和自由输入只能有一个` };
  if (providedCount === 0) return { ok: false, error: `${prefix}要选择一项或写一句` };
  if (text && codePoints(text) > 200) return { ok: false, error: `${prefix}自由输入最长 200 字` };

  let chosen: RawDecisionOption | undefined;
  let chosenOptions: Array<RawDecisionOption | undefined> = [];
  if (isMultiSelect) {
    if (optionId) {
      return { ok: false, error: `${prefix}这张决定卡需要通过 optionIds 多选或输入自由文本` };
    }
    if (hasOptionIds) {
      if (rawOptionIds!.length === 0) {
        return { ok: false, error: `${prefix}请至少选择一个选项` };
      }
      if (rawOptionIds!.some((id) => !id)) {
        return { ok: false, error: `${prefix}没有这个选项` };
      }
      if (new Set(rawOptionIds).size !== rawOptionIds!.length) {
        return { ok: false, error: `${prefix}选项不能重复` };
      }
      const optionById = new Map(options.map((option) => [String(option.id ?? ''), option]));
      chosenOptions = rawOptionIds!.map((id) => optionById.get(id));
      if (chosenOptions.some((option) => !option)) {
        return { ok: false, error: `${prefix}没有这个选项` };
      }
    }
  } else {
    if (hasOptionIds) {
      return { ok: false, error: `${prefix}不支持多选` };
    }
    chosen = optionId ? options.find((option) => String(option.id ?? '') === optionId) : undefined;
    if (optionId && !chosen) return { ok: false, error: `${prefix}没有这个选项` };
  }

  const optionIds = isMultiSelect && hasOptionIds ? rawOptionIds : undefined;
  const choice = {
    ...(optionId ? { optionId } : {}),
    ...(optionIds ? { optionIds } : {}),
    ...(text ? { text } : {}),
  };
  const deliveryLabel = optionId
    ? `选择了「${String(chosen?.label ?? optionId)}」`
    : optionIds
      ? `选择了「${chosenOptions.map((item, idx) => String(item?.label ?? optionIds[idx])).join('」、「')}」`
      : `写了「${text}」`;
  return { ok: true, choice, deliveryLabel };
}

export class WorkDecisions {
  constructor(private readonly deps: WorkDecisionsDeps) {}

  /** The work's board status: a work order id, a private subagent id, or a Swarm decision work id. `dm:<id>` has no row. */
  workStatusOf(workId: string): TaskStatus | undefined {
    if (!workId || workId.startsWith('dm:')) return undefined;
    if (workId.startsWith('swarm:')) return this.deps.swarmStatusOf?.(workId.slice('swarm:'.length));
    if (workId.startsWith(SWARM_COORDINATOR_DECISION_WORK_PREFIX)) {
      return this.deps.swarmStatusOf?.(workId.slice(SWARM_COORDINATOR_DECISION_WORK_PREFIX.length));
    }
    return this.deps.db.getTask(workId)?.status ?? this.deps.db.getSubagent(workId)?.status;
  }

  /**
   * Why a decision card can no longer be answered (`undefined` = still answerable).
   *
   * Two reasons are **stored** (`superseded` / `answered_by_text`, both need a write to know about) and win over
   * the computed ones; the rest are read off the work's status at call time, so a card does not need a write when
   * its work ends. An answered card is never closed — the answer is the record (§4).
   */
  decisionClosedReason(row: WorkDecision): WorkDecisionClosedReason | undefined {
    if (row.storedClosedReason) return row.storedClosedReason;
    if (row.workId.startsWith('dm:')) return undefined;
    const status = this.workStatusOf(row.workId);
    // The work row is gone and nobody answered: treat it as stopped (nothing can be delivered any more).
    if (!status) return 'stopped';
    if (status === 'completed') return 'completed';
    if (status === 'cancelled') return 'stopped';
    if (status === 'failed') return 'failed';
    if (status === 'timeout') return 'timeout';
    return undefined;
  }

  /** Projection for `toThreadEntry` (`LiveViewDeps.decisionOf`): a decision card's answer / closed state. */
  decisionOf(progressId: string): { answeredWith?: WorkDecisionAnswer; closedReason?: WorkDecisionClosedReason } | undefined {
    const row = this.deps.db.getWorkDecision(progressId);
    if (!row) return undefined;
    if (row.answer) return { answeredWith: row.answer };
    const closed = this.decisionClosedReason(row);
    return closed ? { closedReason: closed } : undefined;
  }

  /**
   * `POST /api/bots/:id/messages`（用户自己发的那条消息，D239）：把这个**会话**里还 open 的决定卡一律标成
   * 「已经用文字回复了」。
   *
   * 只由用户消息路径触发 —— 系统注入、审批恢复、定时任务、别的 Bot 发来的消息都不走那里。关掉之后逐张广播
   * `decision_resolved`（不带 `answer`，带 `closedReason`），多端立刻把该会话的卡片画成「已关闭 · 你已用文字回复」（输入框上方的悬浮提示条已按产品决策移除）。回答还是靠点卡，
   * 这里只改关闭原因，不伪造答案。
   */
  closeAnsweredByText(parentConversationId: string): number {
    let closed: ClosedByTextDecision[];
    try {
      closed = this.deps.db.closeOpenDecisionsAnsweredByText(parentConversationId);
    } catch (error) {
      // 关不掉只是界面上多留一条「待你选择」；用户的消息已经写出去了，不能为这个把发送判成失败。
      log.warn(`用户消息到达 ${parentConversationId} 后关闭决定卡失败`, error);
      return 0;
    }
    const changedSwarms = new Set<string>();
    for (const row of closed) {
      this.deps.events.publish({
        type: 'decision_resolved',
        data: {
          conversationId: parentConversationId,
          workId: row.workId,
          progressId: row.progressId,
          closedReason: 'answered_by_text',
        },
      });
      const swarmId = parseSwarmIdFromDecisionWorkId(row.workId);
      if (swarmId) changedSwarms.add(swarmId);
    }
    for (const swarmId of changedSwarms) {
      this.deps.onSwarmDecisionChanged?.(swarmId);
    }
    if (closed.length > 0) {
      log.info(`关闭 ${closed.length} 张决定卡：用户直接发了文字消息`);
    }
    return closed.length;
  }

  /**
   * `POST /api/work/:id/decisions/:progressId` (D148): record the user's answer and, while the work is still live,
   * deliver it into the asking conversation as one structured input.
   *
   * Both the first write and an identical replay return 200; a different answer on an already answered card is
   * 409 with the stored one. The answer never becomes a bubble in the parent timeline — the card itself changes.
   */
  async answerWorkDecision(input: {
    workId: string;
    progressId: string;
    optionId?: string;
    optionIds?: string[];
    text?: string;
    answers?: WorkDecisionQuestionAnswer[];
    now?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = input.now ?? Date.now();
    const row = this.deps.db.getWorkDecision(input.progressId);
    if (!row) return { status: 404, body: { error: '决定卡不存在' } };
    if (row.workId !== input.workId) return { status: 404, body: { error: '这张决定卡不属于这项工作' } };

    // The options/questions live on the entry itself, so validating means reading that entry (never a cached copy).
    const parentConversation = await this.deps.harness().conversation(conversationIdOf(row.parentConversationId), ctx);
    const entry = parentConversation ? await this.deps.entryOf(parentConversation, row.progressId) : undefined;
    const entryData = entry?.data as { options?: unknown; multiSelect?: unknown; questions?: unknown } | undefined;
    const questions = Array.isArray(entryData?.questions)
      ? (entryData.questions as Array<{ id?: unknown; prompt?: unknown; options?: unknown; multiSelect?: unknown }>)
          .filter((q) => q && typeof q.id === 'string' && typeof q.prompt === 'string')
      : [];

    let candidateAnswer: Omit<WorkDecisionAnswer, 'at'>;
    let deliveryContent: string;

    if (questions.length > 0) {
      const hasSingleFields =
        Boolean((input.optionId ?? '').trim()) ||
        input.optionIds !== undefined ||
        Boolean((input.text ?? '').trim());
      if (hasSingleFields) {
        return { status: 400, body: { error: '多题决定卡请提交 answers' } };
      }
      if (!Array.isArray(input.answers) || input.answers.length === 0) {
        return { status: 400, body: { error: '请回答所有问题后再提交' } };
      }
      const questionIds = new Set(questions.map((q) => String(q.id)));
      const byQuestionId = new Map<string, WorkDecisionQuestionAnswer>();
      for (const item of input.answers) {
        const qid = typeof item?.questionId === 'string' ? item.questionId.trim() : '';
        if (!qid) return { status: 400, body: { error: 'answers 中的 questionId 不能为空' } };
        if (!questionIds.has(qid)) return { status: 400, body: { error: `未知的问题 ${qid}` } };
        if (byQuestionId.has(qid)) return { status: 400, body: { error: `问题 ${qid} 的回答重复了` } };
        byQuestionId.set(qid, item);
      }
      if (byQuestionId.size !== questions.length) {
        return { status: 400, body: { error: '请完成所有问题后再提交' } };
      }
      const canonicalAnswers: WorkDecisionQuestionAnswer[] = [];
      const deliveryLines: string[] = [];
      for (const [index, q] of questions.entries()) {
        const qid = String(q.id);
        const prompt = String(q.prompt);
        const qOptions = Array.isArray(q.options) ? (q.options as RawDecisionOption[]) : [];
        const qMultiSelect = q.multiSelect === true;
        const checked = validateDecisionChoice(byQuestionId.get(qid)!, qOptions, qMultiSelect, `问题 ${qid}：`);
        if (!checked.ok) return { status: 400, body: { error: checked.error } };
        canonicalAnswers.push({ questionId: qid, ...checked.choice });
        deliveryLines.push(`${index + 1}. ${prompt}：${checked.deliveryLabel}`);
      }
      candidateAnswer = { answers: canonicalAnswers };
      deliveryContent = `用户完成了选择：\n${deliveryLines.join('\n')}\n按这些选择继续，不要再问一遍。`;
    } else {
      if (input.answers !== undefined) {
        return { status: 400, body: { error: '单题决定卡不支持提交 answers' } };
      }
      const isMultiSelect = entryData?.multiSelect === true;
      const options = Array.isArray(entryData?.options) ? (entryData.options as RawDecisionOption[]) : [];
      const checked = validateDecisionChoice(input, options, isMultiSelect);
      if (!checked.ok) return { status: 400, body: { error: checked.error } };
      candidateAnswer = checked.choice;
      deliveryContent = `用户${checked.deliveryLabel}。按这个继续，不要再问一遍。`;
    }

    if (row.answer) {
      const same = sameDecisionAnswer(row.answer, candidateAnswer);
      return same
        ? { status: 200, body: { answer: row.answer } }
        : { status: 409, body: { error: '已经回答过', answer: row.answer } };
    }
    const closed = this.decisionClosedReason(row);
    if (closed) return { status: 409, body: { error: '已关闭', closedReason: closed } };

    const answer: WorkDecisionAnswer = { ...candidateAnswer, at: now };
    const isDm = row.workId.startsWith('dm:');
    // 只有自动暂停卡（`swarm:`）走 onSwarmDecision；协调者决定卡（`swcoord:`）走通用 app.work-answer 投递回工作会话。
    const isSwarm = row.workId.startsWith('swarm:');
    const status = isDm ? undefined : this.workStatusOf(row.workId);
    const deliverable = isDm || status === 'queued' || status === 'running';

    const commitAndDeliver = async (): Promise<{ status: number; body: Record<string, unknown> }> => {
      const claimed = this.deps.db.answerWorkDecision(input.progressId, answer);
      if (!claimed) return { status: 404, body: { error: '决定卡不存在' } };
      if (claimed.status === 'other') return { status: 409, body: { error: '已经回答过', answer: claimed.answer } };

      if (claimed.status === 'inserted' && deliverable) {
        if (isSwarm && this.deps.onSwarmDecision) {
          try {
            const swarmRes = await this.deps.onSwarmDecision(row.workId.slice('swarm:'.length), claimed.answer ?? answer);
            if (swarmRes && swarmRes.ok === false) {
              try {
                this.deps.db.clearWorkDecisionAnswer(input.progressId);
              } catch (rollbackError) {
                log.warn(`decision ${input.progressId} could not be rolled back`, rollbackError);
              }
              return { status: 409, body: { error: swarmRes.error || '操作未生效' } };
            }
          } catch (error) {
            log.warn(`swarm decision ${input.progressId} handler failed`, error);
            try {
              this.deps.db.clearWorkDecisionAnswer(input.progressId);
            } catch (rollbackError) {
              log.warn(`decision ${input.progressId} could not be rolled back`, rollbackError);
            }
            return { status: 500, body: { error: '没送出' } };
          }
        } else try {
          const asker = await this.deps.harness().conversation(conversationIdOf(row.askerConversationId), ctx);
          if (!asker) throw new Error(`asker conversation ${row.askerConversationId} is gone`);
          const entryData = {
            progressId: input.progressId,
            workId: row.workId,
            ...candidateAnswer,
            at: now,
          } as unknown as JsonValue;
          const askerInfo =
            this.deps.whoIs && this.deps.deliverAcpWorkAnswer
              ? await this.deps.whoIs(row.askerConversationId)
              : undefined;
          if (askerInfo && askerInfo.bot.acpAgentId?.trim() && this.deps.deliverAcpWorkAnswer) {
            await this.deps.deliverAcpWorkAnswer({
              conversation: asker,
              conversationId: row.askerConversationId,
              bot: askerInfo.bot,
              modelPrompt: deliveryContent,
              displayText: deliveryContent,
              sessionKind: sessionKindOfTaskId(askerInfo.thread?.taskId ?? ''),
              deferredEntry: { kind: 'app.work-answer', data: entryData },
            });
          } else {
            const draft = {
              type: 'input' as const,
              requestId: `decision:${input.progressId}`,
              whenBusy: 'followUp' as const,
              content: deliveryContent,
              entry: {
                kind: 'app.work-answer',
                data: entryData,
              },
            };
            if (this.deps.submitPriorityInput) await this.deps.submitPriorityInput(asker, draft);
            else await asker.submit(draft, ctx);
          }
        } catch (error) {
          // Nothing was delivered, so reset the answer columns and keep the card row for retries. A retry reuses
          // the same request id, so it cannot deliver twice; sqlite and pi-durable are deliberately not in one tx.
          log.warn(`decision ${input.progressId} could not be delivered`, error);
          try {
            this.deps.db.clearWorkDecisionAnswer(input.progressId);
          } catch (rollbackError) {
            log.warn(`decision ${input.progressId} could not be rolled back`, rollbackError);
          }
          return { status: 500, body: { error: '没送出' } };
        }
      }

      if (claimed.status === 'inserted') {
        this.deps.events.publish({
          type: 'decision_resolved',
          data: {
            conversationId: row.parentConversationId,
            workId: row.workId,
            progressId: input.progressId,
            answer: claimed.answer ?? answer,
          },
        });
      }
      if (claimed.status === 'inserted') {
        const swarmId = parseSwarmIdFromDecisionWorkId(row.workId);
        if (swarmId) this.deps.onSwarmDecisionChanged?.(swarmId);
      }

      return { status: 200, body: { answer: claimed.answer } };
    };

    if (this.deps.withCardHoldDelivery) {
      let result: { status: number; body: Record<string, unknown> } = { status: 500, body: { error: '没送出' } };
      await this.deps.withCardHoldDelivery(row.askerConversationId, async () => {
        result = await commitAndDeliver();
      });
      return result;
    }
    return commitAndDeliver();
  }
}
