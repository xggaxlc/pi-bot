/**
 * 决定卡（`report_to_user` / D148）的状态投影与回答投递：`workStatusOf` / `decisionClosedReason` /
 * `decisionOf` / `answerWorkDecision`。
 *
 * 从 `platform.ts` 原样搬出（方法体一行不改，接收者从 `this.*` 换成 `this.deps.*`）。`Platform.decisionOf` /
 * `Platform.answerWorkDecision` 是同名转发。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord';
import type { Conversation, EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { sameDecisionAnswer } from '../db/decisions.js';
import type { TaskStatus, WorkDecision, WorkDecisionAnswer, WorkDecisionClosedReason } from '../domain/types.js';
import { createLogger } from '../log.js';
import { codePoints } from './collab-service.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from './ids.js';

// 日志仍记在 `platform` 名下：搬家不改任何一行日志的来源。
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

export interface WorkDecisionsDeps {
  readonly db: BotDb;
  readonly events: EventBus;
  /** `start()` 之后才有：取值函数。 */
  harness(): Harness;
  entryOf(conversation: Conversation, entryId: string): Promise<EntryRecord | undefined>;
}

export class WorkDecisions {
  constructor(private readonly deps: WorkDecisionsDeps) {}

  /** The work's board status: a work order id or a private subagent id. `dm:<id>` has no row. */
  workStatusOf(workId: string): TaskStatus | undefined {
    if (!workId || workId.startsWith('dm:')) return undefined;
    return this.deps.db.getTask(workId)?.status ?? this.deps.db.getSubagent(workId)?.status;
  }

  /**
   * Why a decision card can no longer be answered (`undefined` = still answerable).
   *
   * `superseded` is stored; the other four are read off the work's status at call time, so a card does not need
   * a write when its work ends. An answered card is never closed — the answer is the record (§4).
   */
  decisionClosedReason(row: WorkDecision): WorkDecisionClosedReason | undefined {
    if (row.superseded) return 'superseded';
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
    now?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = input.now ?? Date.now();
    const row = this.deps.db.getWorkDecision(input.progressId);
    if (!row) return { status: 404, body: { error: '决定卡不存在' } };
    if (row.workId !== input.workId) return { status: 404, body: { error: '这张决定卡不属于这项工作' } };

    const optionId = (input.optionId ?? '').trim();
    const hasOptionIds = input.optionIds !== undefined;
    if (hasOptionIds && !Array.isArray(input.optionIds)) {
      return { status: 400, body: { error: 'optionIds 必须是数组' } };
    }
    const rawOptionIds = hasOptionIds
      ? input.optionIds!.map((item) => (typeof item === 'string' ? item.trim() : ''))
      : undefined;
    const text = (input.text ?? '').trim();

    const providedCount = (optionId ? 1 : 0) + (hasOptionIds ? 1 : 0) + (text ? 1 : 0);
    if (providedCount > 1) return { status: 400, body: { error: '选项和自由输入只能有一个' } };
    if (providedCount === 0) return { status: 400, body: { error: '要选择一项或写一句' } };
    if (text && codePoints(text) > 200) return { status: 400, body: { error: '自由输入最长 200 字' } };

    // The options live on the entry itself, so validating one means reading that entry (never a cached copy).
    const parentConversation = await this.deps.harness().conversation(conversationIdOf(row.parentConversationId), ctx);
    const entry = parentConversation ? await this.deps.entryOf(parentConversation, row.progressId) : undefined;
    const entryData = entry?.data as { options?: unknown; multiSelect?: unknown } | undefined;
    const isMultiSelect = entryData?.multiSelect === true;
    const options = Array.isArray(entryData?.options)
      ? (entryData.options as Array<{ id?: unknown; label?: unknown }>)
      : [];

    let chosen: { id?: unknown; label?: unknown } | undefined;
    let chosenOptions: Array<{ id?: unknown; label?: unknown } | undefined> = [];
    if (isMultiSelect) {
      if (optionId) {
        return { status: 400, body: { error: '这张决定卡需要通过 optionIds 多选或输入自由文本' } };
      }
      if (hasOptionIds) {
        if (rawOptionIds!.length === 0) {
          return { status: 400, body: { error: '请至少选择一个选项' } };
        }
        if (rawOptionIds!.some((id) => !id)) {
          return { status: 400, body: { error: '没有这个选项' } };
        }
        if (new Set(rawOptionIds).size !== rawOptionIds!.length) {
          return { status: 400, body: { error: '选项不能重复' } };
        }
        const optionById = new Map(options.map((option) => [String(option.id ?? ''), option]));
        chosenOptions = rawOptionIds!.map((id) => optionById.get(id));
        if (chosenOptions.some((option) => !option)) {
          return { status: 400, body: { error: '没有这个选项' } };
        }
      }
    } else {
      if (hasOptionIds) {
        return { status: 400, body: { error: '这张决定卡不支持多选' } };
      }
      chosen = optionId ? options.find((option) => String(option.id ?? '') === optionId) : undefined;
      if (optionId && !chosen) return { status: 400, body: { error: '没有这个选项' } };
    }

    const optionIds = isMultiSelect && hasOptionIds ? rawOptionIds : undefined;
    const candidateAnswer = {
      ...(optionId ? { optionId } : {}),
      ...(optionIds ? { optionIds } : {}),
      ...(text ? { text } : {}),
    };

    if (row.answer) {
      const same = sameDecisionAnswer(row.answer, candidateAnswer);
      return same
        ? { status: 200, body: { answer: row.answer } }
        : { status: 409, body: { error: '已经回答过', answer: row.answer } };
    }
    const closed = this.decisionClosedReason(row);
    if (closed) return { status: 409, body: { error: '已关闭', closedReason: closed } };

    const answer: WorkDecisionAnswer = { ...candidateAnswer, at: now };
    const claimed = this.deps.db.answerWorkDecision(input.progressId, answer);
    if (!claimed) return { status: 404, body: { error: '决定卡不存在' } };
    if (claimed.status === 'other') return { status: 409, body: { error: '已经回答过', answer: claimed.answer } };

    const isDm = row.workId.startsWith('dm:');
    const status = isDm ? undefined : this.workStatusOf(row.workId);
    const deliverable = isDm || status === 'queued' || status === 'running';
    if (claimed.status === 'inserted' && deliverable) {
      const content = optionId
        ? `用户选择了「${String(chosen?.label ?? optionId)}」。按这个继续，不要再问一遍。`
        : optionIds
          ? `用户选择了「${chosenOptions.map((item, idx) => String(item?.label ?? optionIds[idx])).join('」、「')}」。按这个继续，不要再问一遍。`
          : `用户写了「${text}」。按这个继续，不要再问一遍。`;
      try {
        const asker = await this.deps.harness().conversation(conversationIdOf(row.askerConversationId), ctx);
        if (!asker) throw new Error(`asker conversation ${row.askerConversationId} is gone`);
        await asker.submit(
          {
            type: 'input',
            requestId: `decision:${input.progressId}`,
            whenBusy: 'followUp',
            content,
            entry: {
              kind: 'app.work-answer',
              data: {
                progressId: input.progressId,
                workId: row.workId,
                ...(optionId ? { optionId } : {}),
                ...(optionIds ? { optionIds } : {}),
                ...(text ? { text } : {}),
                at: now,
              },
            },
          },
          ctx,
        );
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

    return { status: 200, body: { answer: claimed.answer } };
  }
}
