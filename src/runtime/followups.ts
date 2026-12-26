import { randomBytes } from 'node:crypto';
import type { JsonValue } from '@earendil-works/chord/json';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineTask, type Conversation, type Harness, type Task, type TaskId } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { AppThread } from '../domain/docs.js';
import type { AcpBridgeSessionKind } from './acp-platform-bridge.js';
import { sessionKindOfTaskId } from './acp/direct-chat/shared.js';
import type { FollowUpEventPayload, FollowUpRecord, FollowUpStatus, FollowUpView } from '../contracts/followup.js';
import { createLogger } from '../log.js';
import { neutralizeIdentityPrefixes, sanitizeXmlAttr } from '../security/external-content.js';
import { renderPrompt } from '../prompts/render.js';
import { isUnknownConversation } from './delete-cascade.js';
import { errorMessage } from './errors.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { followUpWakeRequestId } from './work-ids.js';

const log = createLogger('followup');
const bgCtx = BACKGROUND_CONTEXT;

export const FOLLOWUP_TASK_NAME = 'app.followup';
export const MAX_PENDING_FOLLOWUPS_PER_CONVERSATION = 20;
export const MAX_FOLLOWUP_DELAY_SEC = 30 * 24 * 60 * 60;

export function toFollowUpView(row: FollowUpRecord): FollowUpView {
  return {
    id: row.id,
    botId: row.botId,
    conversationId: row.conversationId,
    reason: row.reason,
    fireAt: row.fireAt,
    status: row.status,
    createdAt: row.createdAt,
  };
}

export interface FollowUpTaskInput {
  followUpId: string;
}

export interface FollowUpTaskCheckpoint {
  phase: 'wait';
  fireAt: number;
}

export type FollowUpTask = Task<FollowUpTaskInput, FollowUpTaskCheckpoint, object, object>;

export interface FollowUpServiceDeps {
  db: BotDb;
  store: DomainStore;
  harness: () => Harness;
  conversationById: (conversationId: string) => Promise<Conversation | undefined>;
  subscribe: (conversationId: string) => () => void;
  refreshBeforeDispatch: (conversationId: string) => Promise<void>;
  onChanged?: (payload: FollowUpEventPayload) => void;
  now?: () => number;
  deliverAcpFollowUpWake?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    sessionKind: AcpBridgeSessionKind;
    deferredEntry?: { kind: string; requestId?: string; data: JsonValue };
  }) => void | Promise<void>;
}

function shortId(): string {
  return `fu_${randomBytes(4).toString('hex')}`;
}

function formatCreatedAt(ts: number): string {
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return new Date(ts).toISOString();
  }
}

/**
 * Lightweight one-shot session follow-up timer backed by `follow_ups` in `bot.db` and `app.followup`
 * durable tasks (`runtime.sleepUntil`), completely separate from user-facing `scheduled_tasks`.
 */
export class FollowUpService {
  readonly followUpTask: FollowUpTask;
  private readonly now: () => number;
  private readonly deliverInFlight = new Map<string, Promise<void>>();
  private reconcileQueue: Promise<unknown> = Promise.resolve();
  private stopping = false;

  constructor(private readonly deps: FollowUpServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.followUpTask = this.defineFollowUpTask();
  }

  notifyChanged(botId: string, conversationId: string): void {
    this.emitChanged(botId, conversationId);
  }

  private emitChanged(botId: string, conversationId: string): void {
    if (this.stopping || !this.deps.onChanged) return;
    const followUps = this.deps.db
      .listFollowUps({ conversationId, status: 'pending', limit: 50 })
      .map(toFollowUpView);
    this.deps.onChanged({ botId, conversationId, followUps });
  }

  private defineFollowUpTask(): FollowUpTask {
    return defineTask<FollowUpTaskInput, FollowUpTaskCheckpoint, object, object>({
      name: FOLLOWUP_TASK_NAME,
      version: 1,
      initial: () => ({ phase: 'wait', fireAt: 0 }),
      phases: {
        wait: async (task, runtime, ctx) => {
          if (this.stopping) return;
          const followUpId = task.input.followUpId;
          this.deps.db.setFollowUpRuntimeTaskId(followUpId, String(runtime.taskId), { claimOnly: true });

          const row = this.deps.db.getFollowUp(followUpId);
          if (!row || row.status !== 'pending' || this.deps.db.hasAcpPendingWake('followup', row.id)) {
            await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: {} } }), ctx);
            return;
          }

          if (!this.deps.store.getBot(row.botId)) {
            if (this.deps.db.markFollowUpCancelled(row.id, this.now())) {
              this.emitChanged(row.botId, row.conversationId);
            }
            await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: {} } }), ctx);
            return;
          }

          const now = this.now();
          if (row.fireAt > now) {
            await runtime.sleepUntil(row.fireAt, { phase: 'wait', fireAt: row.fireAt }, ctx);
            return;
          }

          await this.deliverAndSettle(row.id);
          await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: {} } }), ctx);
        },
      },
      abort: async (task, runtime, ctx) => {
        const row = this.deps.db.getFollowUp(task.input.followUpId);
        if (row && row.status === 'pending' && row.runtimeTaskId === String(runtime.taskId) && !this.deps.db.hasAcpPendingWake('followup', row.id)) {
          if (this.deps.db.markFollowUpCancelled(row.id, this.now())) {
            this.emitChanged(row.botId, row.conversationId);
          }
        }
        await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      },
    });
  }

  async scheduleFollowUp(input: {
    botId: string;
    conversationId: string;
    reason: string;
    delaySec?: number;
    atIso?: string;
  }): Promise<{ ok: true; followUp: FollowUpRecord } | { ok: false; message: string }> {
    const reason = input.reason.trim();
    if (!reason) {
      return { ok: false, message: '请填写简短的跟进原因（reason）。' };
    }
    if (reason.length > 500) {
      return {
        ok: false,
        message: `跟进原因过长：当前 ${reason.length} 字符，上限 500 字符（超出 ${reason.length - 500} 字符）。请精简至 500 字符以内后重试（建议保留核心动作与目标，去掉长 hash 或大段重复说明）。`,
      };
    }

    const hasDelay = input.delaySec !== undefined;
    const hasAt = input.atIso !== undefined && input.atIso.trim() !== '';
    if (hasDelay === hasAt) {
      return { ok: false, message: '请在 delaySec 与 atIso 中二选一传入。' };
    }

    const now = this.now();
    let fireAt: number;
    if (hasDelay) {
      const delaySec = Number(input.delaySec);
      if (!Number.isFinite(delaySec) || delaySec <= 0 || delaySec > MAX_FOLLOWUP_DELAY_SEC) {
        return {
          ok: false,
          message: `delaySec 必须是 0 到 ${MAX_FOLLOWUP_DELAY_SEC} 之间的正数（秒）。`,
        };
      }
      fireAt = Math.round(now + delaySec * 1000);
    } else {
      const parsed = Date.parse(input.atIso!.trim());
      if (!Number.isFinite(parsed)) {
        return { ok: false, message: 'atIso 不是合法的 ISO 时间字符串。' };
      }
      if (parsed < now - 60_000) {
        return { ok: false, message: 'atIso 已过期超过 1 分钟，请指定未来时间或使用 delaySec。' };
      }
      if (parsed - now > MAX_FOLLOWUP_DELAY_SEC * 1000) {
        return { ok: false, message: 'atIso 距今超过 30 天，请缩短延时范围。' };
      }
      fireAt = Math.max(now, Math.round(parsed));
    }

    const existingPending = this.deps.db.listFollowUps({
      conversationId: input.conversationId,
      status: 'pending',
      limit: MAX_PENDING_FOLLOWUPS_PER_CONVERSATION + 1,
    });
    if (existingPending.length >= MAX_PENDING_FOLLOWUPS_PER_CONVERSATION) {
      return {
        ok: false,
        message: `当前对话已有 ${MAX_PENDING_FOLLOWUPS_PER_CONVERSATION} 个待触发跟进提醒，请先取消不需要的条目。`,
      };
    }

    const id = shortId();
    const created = this.deps.db.insertFollowUp({
      id,
      botId: input.botId,
      conversationId: input.conversationId,
      reason,
      fireAt,
      createdAt: now,
    });

    try {
      const taskId = await this.createFollowUpTask(created);
      this.deps.db.setFollowUpRuntimeTaskId(created.id, taskId);
      const fresh = this.deps.db.getFollowUp(created.id) ?? { ...created, runtimeTaskId: taskId };
      this.emitChanged(fresh.botId, fresh.conversationId);
      return { ok: true, followUp: fresh };
    } catch (error) {
      if (this.deps.db.markFollowUpFailed(created.id, errorMessage(error), this.now())) {
        this.emitChanged(created.botId, created.conversationId);
      }
      return { ok: false, message: `创建跟进提醒失败：${errorMessage(error)}` };
    }
  }

  async cancelFollowUp(input: {
    id: string;
    conversationId: string;
  }): Promise<
    | { ok: true; followUp: FollowUpRecord }
    | { ok: false; code?: 'invalid_id' | 'not_found' | 'not_pending'; message: string }
  > {
    const id = input.id.trim();
    if (!id) return { ok: false, code: 'invalid_id', message: '请传入要取消的跟进提醒 id。' };
    const existing = this.deps.db.getFollowUp(id);
    if (!existing || existing.conversationId !== input.conversationId) {
      return { ok: false, code: 'not_found', message: `当前对话未找到跟进提醒 ${id}。` };
    }
    if (existing.status !== 'pending') {
      return {
        ok: false,
        code: 'not_pending',
        message: `跟进提醒 ${id} 当前状态为「${existing.status}」，无法取消。`,
      };
    }
    const changed = this.deps.db.markFollowUpCancelled(id, this.now());
    this.deps.db.deleteAcpPendingWakeBySource('followup', id);
    if (existing.runtimeTaskId) {
      await this.abortTaskSafe(existing.runtimeTaskId, id);
    }
    if (changed) {
      this.emitChanged(existing.botId, existing.conversationId);
    }
    const fresh = this.deps.db.getFollowUp(id) ?? { ...existing, status: 'cancelled' as const };
    return { ok: true, followUp: fresh };
  }

  listFollowUps(input: { conversationId: string; status?: FollowUpStatus }): FollowUpRecord[] {
    return this.deps.db.listFollowUps({
      conversationId: input.conversationId,
      status: input.status,
      limit: 50,
    });
  }

  async cancelForConversation(conversationId: string): Promise<number> {
    const cancelled = this.deps.db.cancelPendingFollowUpsForConversation(conversationId, this.now());
    for (const row of cancelled) {
      this.deps.db.deleteAcpPendingWakeBySource('followup', row.id);
      if (row.runtimeTaskId) {
        await this.abortTaskSafe(row.runtimeTaskId, row.id);
      }
    }
    if (cancelled.length > 0) {
      this.emitChanged(cancelled[0]!.botId, conversationId);
    }
    return cancelled.length;
  }

  /** Reconciles durable `app.followup` tasks against `follow_ups` on boot. */
  reconcileFollowUps(): Promise<number> {
    const run = this.reconcileQueue.then(() => this.doReconcileFollowUps());
    this.reconcileQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  stop(): void {
    this.stopping = true;
  }

  private listAllPendingFollowUps(): FollowUpRecord[] {
    const pageSize = 500;
    const pending: FollowUpRecord[] = [];
    const seenIds = new Set<string>();
    for (let offset = 0; ; offset += pageSize) {
      const batch = this.deps.db.listFollowUps({ status: 'pending', limit: pageSize, offset });
      let added = 0;
      for (const row of batch) {
        if (!seenIds.has(row.id)) {
          seenIds.add(row.id);
          pending.push(row);
          added += 1;
        }
      }
      if (batch.length < pageSize || added === 0) break;
    }
    return pending;
  }

  private async doReconcileFollowUps(): Promise<number> {
    const pending = this.listAllPendingFollowUps();
    const liveByFollowUp = new Map<string, string[]>();
    try {
      const inspection = await this.deps.harness().inspect(bgCtx);
      for (const item of inspection.tasks) {
        const record = item.record;
        if (record.kind !== FOLLOWUP_TASK_NAME) continue;
        const followUpId = (record.input as { followUpId?: unknown } | undefined)?.followUpId;
        if (typeof followUpId !== 'string' || !followUpId) continue;
        const list = liveByFollowUp.get(followUpId) ?? [];
        list.push(String(record.id));
        liveByFollowUp.set(followUpId, list);
      }
    } catch (error) {
      log.warn('inspecting live follow-up tasks on boot failed', error);
      return 0;
    }

    for (const list of liveByFollowUp.values()) {
      list.sort((a, b) => Number(a) - Number(b));
    }

    const pendingIds = new Set(pending.map((row) => row.id));
    let repaired = 0;

    // Abort orphan live tasks whose DB row is already terminal or missing.
    // Re-check by ID before aborting so a row outside the initial batch or created concurrently is never falsely cancelled (#468).
    for (const [followUpId, taskIds] of liveByFollowUp.entries()) {
      if (pendingIds.has(followUpId)) continue;
      const current = this.deps.db.getFollowUp(followUpId);
      if (current?.status === 'pending') {
        pending.push(current);
        pendingIds.add(current.id);
        continue;
      }
      for (const taskId of taskIds) {
        await this.abortTaskSafe(taskId, followUpId);
      }
    }

    for (const row of pending) {
      const liveIds = liveByFollowUp.get(row.id) ?? [];
      if (!this.deps.store.getBot(row.botId)) {
        if (this.deps.db.markFollowUpCancelled(row.id, this.now())) {
          this.emitChanged(row.botId, row.conversationId);
        }
        for (const taskId of liveIds) await this.abortTaskSafe(taskId, row.id);
        continue;
      }

      if (this.deps.db.hasAcpPendingWake('followup', row.id)) {
        this.deps.db.setFollowUpRuntimeTaskId(row.id, null);
        for (const taskId of liveIds) await this.abortTaskSafe(taskId, row.id);
        continue;
      }

      if (liveIds.length > 0) {
        const keepId = liveIds[0]!;
        this.deps.db.setFollowUpRuntimeTaskId(row.id, keepId, { claimOnly: true });
        for (const extraId of liveIds.slice(1)) {
          await this.abortTaskSafe(extraId, row.id);
        }
        continue;
      }

      // No live task: check conversation still exists, then either deliver/re-arm.
      let conv: Conversation | undefined;
      try {
        conv = await this.deps.conversationById(row.conversationId);
      } catch (error) {
        if (isUnknownConversation(error)) conv = undefined;
        else throw error;
      }
      if (!conv) {
        if (this.deps.db.markFollowUpCancelled(row.id, this.now())) {
          this.emitChanged(row.botId, row.conversationId);
        }
        continue;
      }

      try {
        const taskId = await this.createFollowUpTask(row);
        this.deps.db.setFollowUpRuntimeTaskId(row.id, taskId);
        repaired += 1;
      } catch (error) {
        log.warn(`re-arming follow-up ${row.id} failed`, error);
      }
    }

    return repaired;
  }

  /** Serialized per follow-up id; idempotent across crash recovery via deterministic requestId. */
  async deliverAndSettle(followUpId: string): Promise<void> {
    const existing = this.deliverInFlight.get(followUpId);
    if (existing) return await existing;

    const job = this.doDeliverAndSettle(followUpId).finally(() => {
      if (this.deliverInFlight.get(followUpId) === job) {
        this.deliverInFlight.delete(followUpId);
      }
    });
    this.deliverInFlight.set(followUpId, job);
    return await job;
  }

  private async doDeliverAndSettle(followUpId: string): Promise<void> {
    const row = this.deps.db.getFollowUp(followUpId);
    if (!row || row.status !== 'pending') return;

    const now = this.now();
    if (!this.deps.store.getBot(row.botId)) {
      if (this.deps.db.markFollowUpCancelled(row.id, now)) {
        this.emitChanged(row.botId, row.conversationId);
      }
      return;
    }

    let conversation: Conversation | undefined;
    try {
      conversation = await this.deps.conversationById(row.conversationId);
    } catch (error) {
      if (isUnknownConversation(error)) {
        if (this.deps.db.markFollowUpCancelled(row.id, now)) {
          this.emitChanged(row.botId, row.conversationId);
        }
        return;
      }
      if (this.deps.db.markFollowUpFailed(row.id, errorMessage(error), now)) {
        this.emitChanged(row.botId, row.conversationId);
      }
      return;
    }
    if (!conversation) {
      if (this.deps.db.markFollowUpCancelled(row.id, now)) {
        this.emitChanged(row.botId, row.conversationId);
      }
      return;
    }

    try {
      this.deps.subscribe(row.conversationId);
      await this.deps.refreshBeforeDispatch(row.conversationId);

      // Re-check status right before submitting in case cancel raced with refresh.
      const fresh = this.deps.db.getFollowUp(row.id);
      if (!fresh || fresh.status !== 'pending') return;

      const content = renderPrompt('events/followup-wake', {
        followup: {
          id: fresh.id,
          reason: neutralizeIdentityPrefixes(fresh.reason),
          createdAtText: sanitizeXmlAttr(formatCreatedAt(fresh.createdAt)),
        },
      });

      const requestId = followUpWakeRequestId(fresh.id);
      const summary = `跟进提醒：${fresh.reason}`;
      const entryData = {
        followUpId: fresh.id,
        reason: fresh.reason,
        summary,
        wake: true,
        at: this.now(),
      };
      const bot = this.deps.store.getBot(fresh.botId);
      if (bot?.acpAgentId?.trim() && this.deps.deliverAcpFollowUpWake) {
        const existing =
          typeof conversation.commit === 'function'
            ? await conversation.commit(async (tx) => tx.submissionByRequest(conversation.id, requestId), bgCtx)
            : undefined;
        if (existing?.entry !== undefined) {
          this.deps.db.deleteAcpPendingWakeBySource('followup', fresh.id);
        } else {
          const threadDoc = await this.deps.harness().snapshot(AppThread, conversationIdOf(row.conversationId), bgCtx);
          if (!threadDoc) {
            throw new Error(`follow-up thread snapshot missing for ${row.conversationId}`);
          }
          const sessionKind =
            threadDoc.kind === 'task' ? sessionKindOfTaskId(threadDoc.taskId ?? '') : 'dm';
          await this.deps.deliverAcpFollowUpWake({
            conversation,
            conversationId: row.conversationId,
            bot,
            modelPrompt: content,
            displayText: summary,
            sessionKind,
            deferredEntry: {
              kind: 'app.followup-wake',
              requestId,
              data: entryData,
            },
          });
        }
      } else {
        await conversation.submit(
          {
            type: 'input',
            whenBusy: 'followUp',
            requestId,
            content,
            entry: {
              kind: 'app.followup-wake',
              data: entryData,
            },
          },
          bgCtx,
        );
      }

      if (this.deps.db.hasAcpPendingWake('followup', fresh.id)) return;
      if (this.deps.db.markFollowUpFired(fresh.id, this.now())) {
        this.emitChanged(fresh.botId, fresh.conversationId);
      }
    } catch (error) {
      const settledAt = this.now();
      if (isUnknownConversation(error)) {
        if (this.deps.db.markFollowUpCancelled(row.id, settledAt)) {
          this.emitChanged(row.botId, row.conversationId);
        }
        return;
      }
      log.warn(`delivering follow-up ${row.id} to conversation ${row.conversationId} failed`, error);
      if (this.deps.db.markFollowUpFailed(row.id, errorMessage(error), settledAt)) {
        this.emitChanged(row.botId, row.conversationId);
      }
    }
  }

  private async createFollowUpTask(row: FollowUpRecord): Promise<string> {
    const id = await this.deps.harness().commit(async (tx) => {
      const created = await tx.createTask(
        this.followUpTask,
        { followUpId: row.id } as FollowUpTaskInput,
        {
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(row.conversationId),
          background: true,
        },
      );
      return String(created);
    }, bgCtx);
    return id;
  }

  private async abortTaskSafe(runtimeTaskId: string, followUpId: string): Promise<void> {
    const numericId = Number(runtimeTaskId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) return;
    try {
      await this.deps.harness().abortTask(numericId as TaskId, bgCtx);
    } catch (error) {
      log.warn(`aborting follow-up task ${runtimeTaskId} (${followUpId}) failed`, error);
    }
  }
}
