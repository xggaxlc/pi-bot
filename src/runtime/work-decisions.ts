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
import type { TaskStatus, WorkDecision, WorkDecisionAnswer, WorkDecisionClosedReason } from '../domain/types.js';
import { createLogger } from '../log.js';
import { codePoints } from './collab-service.js';
import { conversationIdOf } from './ids.js';

// 日志仍记在 `platform` 名下：搬家不改任何一行日志的来源。
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

export interface WorkDecisionsDeps {
  readonly db: BotDb;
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
   * `superseded` is stored; the other three are read off the work's status at call time, so a card does not need
   * a write when its work ends. An answered card is never closed — the answer is the record (§4).
   */
  decisionClosedReason(row: WorkDecision): WorkDecisionClosedReason | undefined {
    if (row.superseded) return 'superseded';
    if (row.workId.startsWith('dm:')) return undefined;
    const status = this.workStatusOf(row.workId);
    // The work row is gone and nobody answered: treat it as stopped (nothing can be delivered any more).
    if (!status) return 'stopped';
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
    text?: string;
    now?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = input.now ?? Date.now();
    const row = this.deps.db.getWorkDecision(input.progressId);
    if (!row) return { status: 404, body: { error: '决定卡不存在' } };
    if (row.workId !== input.workId) return { status: 404, body: { error: '这张决定卡不属于这项工作' } };

    const optionId = (input.optionId ?? '').trim();
    const text = (input.text ?? '').trim();
    if (optionId && text) return { status: 400, body: { error: '选项和自由输入只能有一个' } };
    if (!optionId && !text) return { status: 400, body: { error: '要选择一项或写一句' } };
    if (text && codePoints(text) > 200) return { status: 400, body: { error: '自由输入最长 200 字' } };

    // The options live on the entry itself, so validating one means reading that entry (never a cached copy).
    const parentConversation = await this.deps.harness().conversation(conversationIdOf(row.parentConversationId), ctx);
    const entry = parentConversation ? await this.deps.entryOf(parentConversation, row.progressId) : undefined;
    const entryData = entry?.data as { options?: unknown } | undefined;
    const options = Array.isArray(entryData?.options)
      ? (entryData.options as Array<{ id?: unknown; label?: unknown }>)
      : [];
    const chosen = optionId ? options.find((option) => String(option.id ?? '') === optionId) : undefined;
    if (optionId && !chosen) return { status: 400, body: { error: '没有这个选项' } };

    if (row.answer) {
      const same = (row.answer.optionId ?? '') === optionId && (row.answer.text ?? '') === text;
      return same
        ? { status: 200, body: { answer: row.answer } }
        : { status: 409, body: { error: '已经回答过', answer: row.answer } };
    }
    const closed = this.decisionClosedReason(row);
    if (closed) return { status: 409, body: { error: '已关闭', closedReason: closed } };

    const answer: WorkDecisionAnswer = { ...(optionId ? { optionId } : {}), ...(text ? { text } : {}), at: now };
    const claimed = this.deps.db.answerWorkDecision(input.progressId, answer);
    if (!claimed) return { status: 404, body: { error: '决定卡不存在' } };
    if (claimed.status === 'other') return { status: 409, body: { error: '已经回答过', answer: claimed.answer } };

    const status = this.workStatusOf(row.workId);
    if (claimed.status === 'inserted' && (status === 'queued' || status === 'running')) {
      const content = optionId
        ? `用户选择了「${String(chosen?.label ?? optionId)}」。按这个继续，不要再问一遍。`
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
                ...(text ? { text } : {}),
                at: now,
              },
            },
          },
          ctx,
        );
      } catch (error) {
        // Nothing was delivered, so the card goes back to answerable. A retry reuses the same request id, so it
        // cannot deliver twice; sqlite and pi-durable are deliberately not in one transaction.
        log.warn(`decision ${input.progressId} could not be delivered`, error);
        try {
          this.deps.db.deleteWorkDecision(input.progressId);
        } catch (rollbackError) {
          log.warn(`decision ${input.progressId} could not be rolled back`, rollbackError);
        }
        return { status: 500, body: { error: '没送出' } };
      }
    }
    return { status: 200, body: { answer: claimed.answer } };
  }
}
