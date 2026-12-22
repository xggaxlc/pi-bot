import type { JsonValue } from '@earendil-works/chord/json';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Harness, SubmissionDraft } from '@earendil-works/pi-durable';
import type { SecretRequestRecord, SecretRequestView } from '../contracts/secrets.js';
import type { BotDb } from '../db.js';
import {
  SecretValidationError,
  assertSafeBotId,
  setBotSecretWithUndo,
  validateSecretName,
  validateSecretValue,
} from '../domain/secrets.js';
import type { DomainStore } from '../domain/store.js';
import { getEnvironment } from '../domain/environments.js';
import type { BotConfig, ThreadKind } from '../domain/types.js';
import { createLogger } from '../log.js';
import { isLocalEnvId } from './conversation-env.js';
import { isRoutineWorkerSession } from './session-kind.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from '../domain/conversation-id.js';

const log = createLogger('secrets');
const ctx: Context = BACKGROUND_CONTEXT;

export interface SecretRequestsDeps {
  readonly db: BotDb;
  readonly store: DomainStore;
  readonly events: EventBus;
  harness(): Harness;
  /** D259：主对话卡片 hold 期间，凭据回执要插到队列最前再放开 drain。 */
  withCardHoldDelivery?(conversationId: string, fn: () => Promise<void>): Promise<void>;
  submitPriorityInput?(conversation: Conversation, draft: SubmissionDraft): Promise<void>;
  /** ACP Bot 的凭据回执走 ACP 队列唤醒（带 deferredEntry，入队成功后再落转录，避免回滚污染幂等）。 */
  deliverAcpSecretAnswer?(input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    deferredEntry?: { kind: string; requestId?: string; data: JsonValue };
  }): void | Promise<void>;
}

function toView(row: SecretRequestRecord): SecretRequestView {
  return {
    id: row.id,
    keyName: row.keyName,
    label: row.label,
    reason: row.reason,
    status: row.status,
    createdAt: row.createdAt,
    ...(row.resolvedAt !== undefined ? { resolvedAt: row.resolvedAt } : {}),
  };
}

export class SecretRequests {
  constructor(private readonly deps: SecretRequestsDeps) {}

  secretRequestOf(id: string): SecretRequestView | undefined {
    const row = this.deps.db.getSecretRequest(id);
    return row ? toView(row) : undefined;
  }

  async requestSecret(input: {
    botId: string;
    conversationId: string;
    name: string;
    label: string;
    reason: string;
    envId: string;
    threadKind?: ThreadKind;
    taskId?: string;
    now?: number;
  }): Promise<{ ok: true; id: string; message: string } | { ok: false; error: string }> {
    const now = input.now ?? Date.now();
    // 远程机器上的目标（本机时为空）：只进卡片 data，不落 DB 列。
    let target: { envId?: string; envName?: string } = {};
    try {
      assertSafeBotId(input.botId);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!this.deps.store.getBot(input.botId)) {
      return { ok: false, error: `找不到 Bot「${input.botId}」` };
    }
    if (isRoutineWorkerSession(input)) {
      return {
        ok: false,
        error: '定时任务的一次执行不支持等待交互式凭据输入，请在 Bot 设置的凭据库中提前配置该凭据。',
      };
    }
    if (input.threadKind === 'task' || (typeof input.taskId === 'string' && input.taskId.trim().length > 0)) {
      return {
        ok: false,
        error: '分身或子任务执行会话不支持弹出凭据输入卡片，请在返回结果中说明缺少的环境变量名，或请用户在 Bot 设置的隔离凭据库中提前配置。',
      };
    }
    if (!isLocalEnvId(input.envId)) {
      // 已配置且启用的远程机器也可以弹卡：凭据经 SSH 进到那台机器上 `bash` 的进程环境（D278）。
      // 未知 / 停用的机器在弹卡前就拒掉，别让用户提交了才发现在没有目标。
      const cfg = getEnvironment(input.envId);
      if (!cfg) {
        return { ok: false, error: `未找到远程机器环境「${input.envId}」，请先在设置里添加或启用该机器。` };
      }
      if (cfg.enabled === false) {
        return { ok: false, error: `远程机器环境「${cfg.name || cfg.id}」已停用，无法接收凭据。` };
      }
      target = { envId: cfg.id, envName: cfg.name || cfg.id };
    }
    const keyCheck = validateSecretName(input.name);
    if (!keyCheck.ok) {
      return { ok: false, error: keyCheck.error };
    }

    const label = input.label.trim();
    const reason = input.reason.trim();
    if (!label) return { ok: false, error: 'label 不能为空，请写明凭据名称或用途标签' };
    if (!reason) return { ok: false, error: 'reason 不能为空，请说明需要该凭据的原因' };
    if (label.length > 120) return { ok: false, error: 'label 最长 120 个字符' };
    if (reason.length > 500) return { ok: false, error: 'reason 最长 500 个字符' };

    const cidKey = input.conversationId;
    const conversation = await this.deps.harness().conversation(conversationIdOf(cidKey), ctx);
    if (!conversation) {
      return { ok: false, error: '找不到当前对话，无法发送凭据输入卡片' };
    }

    const data: Record<string, JsonValue> = {
      keyName: keyCheck.name,
      label,
      reason,
      at: now,
      ...target,
    };
    const submission = await conversation.submit(
      { type: 'write', entry: { kind: 'app.secret-request', data } },
      ctx,
    );
    const settled = await submission.wait(ctx);
    const withEntry = settled as { entry?: unknown };
    const requestId =
      withEntry.entry === undefined || withEntry.entry === null ? String(submission.id) : String(withEntry.entry);

    this.deps.db.insertSecretRequest({
      id: requestId,
      botId: input.botId,
      conversationId: cidKey,
      keyName: keyCheck.name,
      label,
      reason,
      createdAt: now,
    });

    log.info(`secret request created bot=${input.botId} conversation=${cidKey} id=${requestId} key=${keyCheck.name}`);
    const targetText = target.envName ? `该对话的 bash（远程机器 ${target.envName}）` : '该对话的 bash（本机）';
    return {
      ok: true,
      id: requestId,
      message: `已向用户展示凭据输入卡片（变量名：${keyCheck.name}，请求编号：${requestId}）。用户提交后凭据会注入${targetText}，原文不可查看。卡片已直接向用户展示，不要再复述卡片内容或补充「已弹出卡片」之类的说明，请直接结束本轮等待用户通过卡片提交或拒绝；不要要求用户在聊天消息中发送明文密码或密钥。`,
    };
  }

  async submitSecretRequest(input: {
    id: string;
    value?: string;
    decline?: boolean;
    now?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = input.now ?? Date.now();
    const row = this.deps.db.getSecretRequest(input.id);
    if (!row) {
      return { status: 404, body: { error: '凭据请求不存在' } };
    }
    if (row.status !== 'pending') {
      return { status: 409, body: { error: '该凭据请求已处理', request: toView(row) } };
    }
    const bot = this.deps.store.getBot(row.botId);
    if (!bot) {
      return { status: 404, body: { error: '对应的 Bot 不存在' } };
    }

    const keyCheck = validateSecretName(row.keyName);
    if (!keyCheck.ok) {
      return { status: 400, body: { error: keyCheck.error } };
    }

    const decline = input.decline === true;
    if (!decline) {
      try {
        validateSecretValue(input.value ?? '');
      } catch (error) {
        return {
          status: 400,
          body: { error: error instanceof Error ? error.message : '凭据内容不合法' },
        };
      }
    }

    const conversation = await this.deps.harness().conversation(conversationIdOf(row.conversationId), ctx);
    if (!conversation) {
      return { status: 404, body: { error: '对应的对话不存在，无法投递凭据回执' } };
    }

    const nextStatus = decline ? 'declined' : 'provided';
    const finish = async (): Promise<{ status: number; body: Record<string, unknown> }> => {
    const isAcpBot = Boolean(bot.acpAgentId?.trim());
    const useAcpWake = isAcpBot && Boolean(this.deps.deliverAcpSecretAnswer);
    const noticeText = decline
      ? `用户已拒绝提供凭据 ${keyCheck.name}。请尊重用户决定，不要继续向用户索取该凭据。`
      : isAcpBot
        ? `用户已安全提供凭据 ${keyCheck.name}（已保存至隔离凭据库，可通过平台工具 secret_bash 直接以 $${keyCheck.name} 引用，原文不可查看）。`
        : `用户已安全提供凭据 ${keyCheck.name}（已保存至隔离凭据库，可在该对话的 bash 中直接通过 $${keyCheck.name} 引用（跟随会话执行环境），原文不可查看）。`;

    const requestId = `secret-req:${input.id}`;
    const entryData = {
      requestId: input.id,
      keyName: keyCheck.name,
      status: nextStatus,
      at: now,
    };

    let alreadyInTranscript = false;
    if (useAcpWake && typeof conversation.commit === 'function') {
      const existing = await conversation.commit(async (tx) => tx.submissionByRequest(conversation.id, requestId), ctx);
      if (existing?.entry !== undefined) {
        this.deps.db.deleteAcpPendingWakeBySource('secret_answer', input.id);
        alreadyInTranscript = true;
      }
    }

    const current = this.deps.db.getSecretRequest(input.id);
    if (!current) {
      return { status: 404, body: { error: '凭据请求不存在' } };
    }
    if (current.status !== 'pending') {
      return { status: 409, body: { error: '该凭据请求已处理', request: toView(current) } };
    }

    // Write vault synchronously immediately before committing secret_requests + acp_pending_wakes in one
    // SQLite transaction (no await between them): a crash after DB commit always has both secret and wake row.
    let undoVault: (() => void) | undefined;
    if (!decline) {
      try {
        const applied = setBotSecretWithUndo({
          botId: row.botId,
          name: keyCheck.name,
          value: input.value!,
          label: row.label,
          now,
        });
        undoVault = applied.undo;
      } catch (error) {
        if (error instanceof SecretValidationError) {
          return { status: 400, body: { error: error.message } };
        }
        log.error(`failed to persist secret for request ${input.id}`, error);
        return { status: 500, body: { error: '保存凭据失败' } };
      }
    }

    const pendingWake =
      useAcpWake && !alreadyInTranscript
        ? {
            botId: row.botId,
            conversationId: row.conversationId,
            requestId,
            sourceKind: 'secret_answer' as const,
            sourceId: input.id,
            sessionKind: 'dm' as const,
            modelPrompt: noticeText,
            displayText: noticeText,
            entryKind: 'app.secret-answer',
            entryDataJson: JSON.stringify(entryData),
            createdAt: now,
          }
        : undefined;

    let claimed: ReturnType<BotDb['resolveSecretRequest']>;
    try {
      claimed = this.deps.db.resolveSecretRequest(input.id, nextStatus, now, pendingWake);
    } catch (error) {
      if (undoVault) {
        try {
          undoVault();
        } catch (vaultRollbackErr) {
          log.warn(`secret request ${input.id} vault rollback after resolve error failed`, vaultRollbackErr);
        }
      }
      log.error(`failed to resolve secret request ${input.id}`, error);
      return { status: 500, body: { error: '保存凭据失败' } };
    }
    if (claimed.kind !== 'resolved') {
      if (undoVault) {
        try {
          undoVault();
        } catch (vaultRollbackErr) {
          log.warn(`secret request ${input.id} vault rollback after conflict failed`, vaultRollbackErr);
        }
      }
      if (claimed.kind === 'not_found') {
        return { status: 404, body: { error: '凭据请求不存在' } };
      }
      return { status: 409, body: { error: '该凭据请求已处理', request: toView(claimed.record) } };
    }

    const deliver = async (): Promise<void> => {
      if (useAcpWake) {
        if (alreadyInTranscript) return;
        await this.deps.deliverAcpSecretAnswer!({
          conversation,
          conversationId: row.conversationId,
          bot,
          modelPrompt: noticeText,
          displayText: noticeText,
          deferredEntry: {
            kind: 'app.secret-answer',
            requestId,
            data: entryData,
          },
        });
        return;
      }
      const draft = {
        type: 'input' as const,
        requestId,
        whenBusy: 'followUp' as const,
        content: noticeText,
        entry: {
          kind: 'app.secret-answer',
          data: entryData,
        },
      };
      if (this.deps.submitPriorityInput) await this.deps.submitPriorityInput(conversation, draft);
      else await conversation.submit(draft, ctx);
    };
    try {
      await deliver();
    } catch (error) {
      log.warn(`secret request ${input.id} notification failed`, error);
      if (undoVault) {
        try {
          undoVault();
        } catch (vaultRollbackErr) {
          log.warn(`secret request ${input.id} vault rollback after submit error failed`, vaultRollbackErr);
        }
      }
      try {
        this.deps.db.revertSecretRequestPending(input.id);
      } catch (rollbackError) {
        log.warn(`secret request ${input.id} rollback after submit error failed`, rollbackError);
      }
      return { status: 500, body: { error: '通知对话失败，请稍后重试' } };
    }

    this.deps.events.publish({
      type: 'secret_request_resolved',
      data: {
        id: input.id,
        botId: row.botId,
        conversationId: row.conversationId,
        keyName: keyCheck.name,
        status: nextStatus,
        resolvedAt: now,
      },
    });

    log.info(`secret request resolved id=${input.id} bot=${row.botId} key=${keyCheck.name} status=${nextStatus}`);
    return { status: 200, body: { request: toView(claimed.record) } };
    };

    if (this.deps.withCardHoldDelivery) {
      let result: { status: number; body: Record<string, unknown> } | undefined;
      await this.deps.withCardHoldDelivery(row.conversationId, async () => {
        result = await finish();
      });
      return result ?? { status: 500, body: { error: '通知对话失败，请稍后重试' } };
    }
    return finish();
  }
}
