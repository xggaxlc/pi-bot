import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  KernelChannelService,
  KernelLifecycleService,
  ScopedPluginSecrets,
} from 'pi-bot/kernel';
import type {
  WebhookEndpointRecord,
  WebhookEndpointView,
  WebhookEventRecord,
  WebhookEventStatus,
  WebhookEventView,
} from '../shared/types.js';
import {
  botIdOfWebhookBatch,
  claimWebhookBatch,
  deleteWebhookEndpoint,
  deleteWebhooksForBot,
  getWebhookEndpoint,
  hasProcessingBatch,
  insertWebhookEndpoint,
  insertWebhookEvent,
  listBotsWithPendingWebhooks,
  listWebhookEndpoints,
  listWebhookEvents,
  markPendingWebhooksFailedForBot,
  markWebhookBatchFailed,
  markWebhookBatchProcessed,
  pruneOldWebhookEvents,
  requeueWebhookBatch,
  touchWebhookEndpointLastEvent,
  updateWebhookEndpoint,
  updateWebhookEndpointSecret,
  webhookSecretKey,
} from './db.js';
import { formatWebhookBatchPrompt, summarizeWebhookEvent } from './prompt.js';

export const WEBHOOKS_PLUGIN_ID = 'webhooks';
export const WEBHOOK_ENTRY_KIND = 'app.webhooks-message';
export const WEBHOOK_WAKE_SOURCE_KIND = 'webhooks:batch';
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
export const MAX_WEBHOOK_BATCH_SIZE = 10;
export const WEBHOOK_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const SAFE_WEBHOOK_HEADERS = [
  'x-webhook-id',
  'x-github-delivery',
  'x-github-event',
  'x-gitlab-event',
  'x-gitlab-event-uuid',
  'x-webhook-event',
  'idempotency-key',
  'content-type',
  'user-agent',
] as const;

type Conversation = NonNullable<
  Awaited<ReturnType<ReturnType<KernelLifecycleService['harness']>['conversation']>>
>;

export interface WebhookLogger {
  info(msg: string, ...args: unknown[]): void;
  warn(msg: string, ...args: unknown[]): void;
}

export interface WebhookBotLike {
  id: string;
  acpAgentId?: string;
}

export interface WebhookInboxServiceDeps {
  db: DatabaseSync;
  secrets: ScopedPluginSecrets;
  getBot: (botId: string) => WebhookBotLike | undefined;
  isEnabledForBot: (botId: string) => boolean;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  subscribe: (conversationId: string) => void;
  refreshBeforeDispatch: (conversationId: string) => Promise<void>;
  submitNativeInput: KernelChannelService['submitNativeInput'];
  inspectSubmission: KernelChannelService['inspectSubmission'];
  enqueuePersistedAcpWake: (
    input: Parameters<KernelChannelService['enqueuePersistedAcpWake']>[1],
  ) => Promise<void>;
  hasPersistedAcpWake: (sourceKind: string, sourceId: string) => boolean;
  log: WebhookLogger;
  now?: () => number;
}

export type WebhookIngestResult =
  | {
      status: 202;
      body: {
        ok: true;
        accepted: true;
        deduplicated: boolean;
        pong?: boolean;
        ignored?: boolean;
        eventId?: string;
        source: string;
        externalEventId?: string | null;
      };
    }
  | { status: 400 | 401 | 403 | 404 | 413; body: { error: string; code: string } };

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmacSha256Hex(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

function safeHexEqual(leftHex: string, rightHex: string): boolean {
  const a = Buffer.from(leftHex.toLowerCase(), 'utf8');
  const b = Buffer.from(rightHex.toLowerCase(), 'utf8');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function normalizeSource(raw: string | undefined): string {
  return (raw?.trim() || 'generic').toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 64) || 'generic';
}

function normalizeEvents(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase().replace(/[^a-z0-9._:*/-]/g, '').slice(0, 80);
    if (clean) out.add(clean);
  }
  return [...out];
}

function normalizeHeaderMap(headers: Headers | Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') out[key.toLowerCase()] = value;
  }
  return out;
}

function extractBearer(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim() || undefined;
}

function nonEmptyString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

export function webhookBatchRequestId(batchId: string): string {
  return `${WEBHOOKS_PLUGIN_ID}:batch:${batchId}`;
}

export function toWebhookEndpointView(record: WebhookEndpointRecord): WebhookEndpointView {
  return {
    id: record.id,
    botId: record.botId,
    name: record.name,
    source: record.source,
    events: [...record.events],
    secretPrefix: record.secretPrefix,
    enabled: record.enabled,
    url: `/api/webhooks/p/${WEBHOOKS_PLUGIN_ID}/in/${record.id}`,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastEventAt: record.lastEventAt,
  };
}

export function toWebhookEventView(record: WebhookEventRecord): WebhookEventView {
  return {
    id: record.id,
    botId: record.botId,
    endpointId: record.endpointId,
    source: record.source,
    externalEventId: record.externalEventId,
    eventType: record.eventType,
    summary: record.summary,
    status: record.status,
    batchId: record.batchId,
    attempts: record.attempts,
    createdAt: record.createdAt,
    processedAt: record.processedAt,
    error: record.error,
  };
}

function generateSecret(): string {
  return `whsec_${randomBytes(24).toString('hex')}`;
}

function resolveSecret(custom: string | undefined): string {
  const secret = custom?.trim() ? custom.trim() : generateSecret();
  if (secret.length < 16) {
    throw new Error('Webhook 密钥长度至少需要 16 个字符');
  }
  return secret;
}

export class WebhookInboxService {
  private readonly deps: WebhookInboxServiceDeps;
  private readonly now: () => number;
  private readonly activeDrains = new Map<string, Promise<void>>();
  private readonly dirtyBots = new Set<string>();
  private stopping = false;
  private disposed = false;

  constructor(deps: WebhookInboxServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  start(): void {
    if (this.disposed) return;
    this.stopping = false;
    const bots = listBotsWithPendingWebhooks(
      this.deps.db,
      (batchId) => this.deps.hasPersistedAcpWake(WEBHOOK_WAKE_SOURCE_KIND, batchId),
    );
    for (const botId of bots) {
      this.triggerDrain(botId);
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.disposed = true;
    const pending = [...this.activeDrains.values()];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  createEndpoint(input: {
    botId: string;
    name: string;
    source?: string;
    events?: unknown;
    secret?: string;
  }): { endpoint: WebhookEndpointView; secret: string } {
    const name = input.name.trim() || 'Webhook';
    const source = normalizeSource(input.source);
    const events = normalizeEvents(input.events);
    const secret = resolveSecret(input.secret);

    const id = `wh_${randomBytes(12).toString('hex')}`;
    const now = this.now();
    this.deps.secrets.set(webhookSecretKey(id), secret, `Webhook: ${name}`.slice(0, 64));

    let record: WebhookEndpointRecord;
    try {
      record = insertWebhookEndpoint(this.deps.db, {
        id,
        botId: input.botId,
        name,
        source,
        events,
        secretHash: sha256Hex(secret),
        secretPrefix: secret.slice(0, 10),
        createdAt: now,
      });
    } catch (error) {
      try {
        this.deps.secrets.delete(webhookSecretKey(id));
      } catch {
        // ignore rollback cleanup failure
      }
      throw error;
    }

    return { endpoint: toWebhookEndpointView(record), secret };
  }

  listEndpoints(botId: string): WebhookEndpointView[] {
    return listWebhookEndpoints(this.deps.db, botId).map(toWebhookEndpointView);
  }

  updateEndpoint(
    botId: string,
    endpointId: string,
    patch: { name?: string; source?: string; events?: unknown; enabled?: boolean },
  ): WebhookEndpointView | undefined {
    const existing = getWebhookEndpoint(this.deps.db, endpointId);
    if (!existing || existing.botId !== botId) return undefined;
    const nextPatch: { name?: string; source?: string; events?: string[]; enabled?: boolean; updatedAt: number } = {
      updatedAt: this.now(),
    };
    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (trimmed) nextPatch.name = trimmed;
    }
    if (patch.source !== undefined) {
      nextPatch.source = normalizeSource(patch.source);
    }
    if (patch.events !== undefined) {
      nextPatch.events = normalizeEvents(patch.events);
    }
    if (patch.enabled !== undefined) {
      nextPatch.enabled = patch.enabled;
    }
    const updated = updateWebhookEndpoint(this.deps.db, endpointId, nextPatch);
    return updated ? toWebhookEndpointView(updated) : undefined;
  }

  rotateSecret(
    botId: string,
    endpointId: string,
    customSecret?: string,
  ): { endpoint: WebhookEndpointView; secret: string } | undefined {
    const existing = getWebhookEndpoint(this.deps.db, endpointId);
    if (!existing || existing.botId !== botId) return undefined;
    const secret = resolveSecret(customSecret);
    const updated = updateWebhookEndpointSecret(this.deps.db, endpointId, {
      secretHash: sha256Hex(secret),
      secretPrefix: secret.slice(0, 10),
      updatedAt: this.now(),
    });
    if (!updated) return undefined;
    this.deps.secrets.set(webhookSecretKey(endpointId), secret, `Webhook: ${existing.name}`.slice(0, 64));
    return { endpoint: toWebhookEndpointView(updated), secret };
  }

  deleteEndpoint(botId: string, endpointId: string): boolean {
    const existing = getWebhookEndpoint(this.deps.db, endpointId);
    if (!existing || existing.botId !== botId) return false;
    const deleted = deleteWebhookEndpoint(this.deps.db, endpointId);
    if (deleted) {
      try {
        this.deps.secrets.delete(webhookSecretKey(endpointId));
      } catch (error) {
        this.deps.log.warn(`failed to delete webhook secret for ${endpointId}:`, error);
      }
    }
    return deleted;
  }

  listEvents(botId: string, options: { status?: WebhookEventStatus; limit?: number } = {}): WebhookEventView[] {
    return listWebhookEvents(this.deps.db, botId, options).map(toWebhookEventView);
  }

  forgetBot(botId: string): void {
    const endpoints = listWebhookEndpoints(this.deps.db, botId);
    for (const ep of endpoints) {
      try {
        this.deps.secrets.delete(webhookSecretKey(ep.id));
      } catch (error) {
        this.deps.log.warn(`failed to delete webhook secret for bot ${botId} endpoint ${ep.id}:`, error);
      }
    }
    deleteWebhooksForBot(this.deps.db, botId);
  }

  prune(nowMs = this.now()): number {
    return pruneOldWebhookEvents(this.deps.db, nowMs - WEBHOOK_RETENTION_DAYS * DAY_MS);
  }

  // Wake source callbacks invoked by KernelChannelService / acp-pending-wakes
  isBatchActionable(batchId: string): boolean {
    return hasProcessingBatch(this.deps.db, batchId);
  }

  completeBatch(batchId: string, at: number): boolean {
    const changed = markWebhookBatchProcessed(this.deps.db, batchId, at) > 0;
    if (changed) this.drainNextAfter(batchId);
    return changed;
  }

  settleBatch(batchId: string, disposition: 'cancel' | 'fail', at: number): boolean {
    const reason = disposition === 'cancel' ? '唤醒已取消' : 'ACP 唤醒投递失败';
    const changed = markWebhookBatchFailed(this.deps.db, batchId, reason, at) > 0;
    if (changed) this.drainNextAfter(batchId);
    return changed;
  }

  /**
   * ACP 批次在途时 `drainBotLoop` 会停下，期间到达的事件留在 `pending`；批次收口后必须接着取，否则要等下一个事件或重启。
   * 收口回调跑在 `bot.db` 的事务里，此时唤醒行也还没删，所以推迟到事务结束后再取。
   */
  private drainNextAfter(batchId: string): void {
    const botId = botIdOfWebhookBatch(this.deps.db, batchId);
    if (botId) queueMicrotask(() => this.triggerDrain(botId));
  }

  switchBatchToNative(batchId: string): void {
    const botId = botIdOfWebhookBatch(this.deps.db, batchId);
    const changed = requeueWebhookBatch(this.deps.db, batchId);
    if (changed > 0 && botId) {
      this.triggerDrain(botId);
    }
  }

  ingestWebhook(input: {
    endpointId: string;
    rawBody: string;
    headers: Headers | Record<string, string | undefined>;
  }): WebhookIngestResult {
    const endpoint = getWebhookEndpoint(this.deps.db, input.endpointId);
    if (!endpoint) {
      return { status: 404, body: { error: 'Webhook 端点不存在', code: 'webhook_not_found' } };
    }
    if (!endpoint.enabled) {
      return { status: 403, body: { error: 'Webhook 端点已停用', code: 'webhook_disabled' } };
    }
    if (!this.deps.isEnabledForBot(endpoint.botId)) {
      return { status: 403, body: { error: '该 Bot 未启用 Webhook 插件', code: 'webhook_plugin_disabled' } };
    }

    const headers = normalizeHeaderMap(input.headers);
    const authCheck = this.verifyAuth(endpoint, input.rawBody, headers);
    if (!authCheck.ok) {
      return { status: 401, body: { error: authCheck.message, code: 'webhook_unauthorized' } };
    }

    let parsed: unknown;
    try {
      parsed = input.rawBody.trim() ? JSON.parse(input.rawBody) : {};
    } catch {
      return { status: 400, body: { error: 'Webhook 请求体必须是合法 JSON', code: 'invalid_json' } };
    }

    const payloadObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;

    const externalEventId =
      nonEmptyString(headers['x-webhook-id'], 200) ??
      nonEmptyString(headers['x-github-delivery'], 200) ??
      nonEmptyString(headers['x-gitlab-event-uuid'], 200) ??
      nonEmptyString(headers['idempotency-key'], 200) ??
      nonEmptyString(payloadObj?.eventId, 200) ??
      nonEmptyString(payloadObj?.id, 200) ??
      null;

    const eventType =
      nonEmptyString(headers['x-github-event'], 120) ??
      nonEmptyString(headers['x-gitlab-event'], 120) ??
      nonEmptyString(headers['x-webhook-event'], 120) ??
      nonEmptyString(payloadObj?.type, 120) ??
      nonEmptyString(payloadObj?.event, 120) ??
      '';

    const now = this.now();
    touchWebhookEndpointLastEvent(this.deps.db, endpoint.id, now);

    // GitHub ping check: acknowledge without waking LLM
    if (endpoint.source === 'github' && eventType.toLowerCase() === 'ping') {
      return {
        status: 202,
        body: {
          ok: true,
          accepted: true,
          deduplicated: false,
          pong: true,
          source: endpoint.source,
          externalEventId,
        },
      };
    }

    // Optional event-type allowlist
    if (endpoint.events.length > 0 && !endpoint.events.includes(eventType.toLowerCase())) {
      return {
        status: 202,
        body: {
          ok: true,
          accepted: true,
          deduplicated: false,
          ignored: true,
          source: endpoint.source,
          externalEventId,
        },
      };
    }

    const safeHeaders: Record<string, string> = {};
    for (const key of SAFE_WEBHOOK_HEADERS) {
      if (headers[key]) safeHeaders[key] = headers[key].slice(0, 500);
    }

    const summary = summarizeWebhookEvent(endpoint.source, eventType, payloadObj);
    const inserted = insertWebhookEvent(this.deps.db, {
      id: `whev_${randomBytes(6).toString('hex')}`,
      botId: endpoint.botId,
      endpointId: endpoint.id,
      source: endpoint.source,
      externalEventId,
      eventType,
      summary,
      headersJson: JSON.stringify(safeHeaders),
      payloadJson: JSON.stringify(parsed),
      createdAt: now,
    });

    if (!inserted.inserted) {
      return {
        status: 202,
        body: {
          ok: true,
          accepted: true,
          deduplicated: true,
          source: endpoint.source,
          externalEventId,
        },
      };
    }

    this.triggerDrain(endpoint.botId);

    return {
      status: 202,
      body: {
        ok: true,
        accepted: true,
        deduplicated: false,
        eventId: inserted.event.id,
        source: endpoint.source,
        externalEventId,
      },
    };
  }

  private verifyAuth(
    endpoint: WebhookEndpointRecord,
    rawBody: string,
    headers: Record<string, string>,
  ): { ok: true } | { ok: false; message: string } {
    const signatureHeader = headers['x-webhook-signature'] || headers['x-hub-signature-256'];
    if (signatureHeader) {
      const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
      if (!match) {
        return { ok: false, message: 'Webhook 签名格式无效（需要 sha256=<hex>）' };
      }
      const signingSecret = this.deps.secrets.get(webhookSecretKey(endpoint.id));
      if (!signingSecret) {
        return { ok: false, message: 'Webhook HMAC 密钥不可用' };
      }
      const expected = hmacSha256Hex(signingSecret, rawBody);
      if (!safeHexEqual(match[1]!, expected)) {
        return { ok: false, message: 'Webhook HMAC 签名校验失败' };
      }
      return { ok: true };
    }

    const token =
      extractBearer(headers['authorization']) ||
      headers['x-webhook-token']?.trim() ||
      headers['x-gitlab-token']?.trim();
    if (token) {
      if (!safeHexEqual(sha256Hex(token), endpoint.secretHash)) {
        return { ok: false, message: 'Webhook 令牌无效' };
      }
      return { ok: true };
    }

    return { ok: false, message: '缺少 Webhook 鉴权头（X-Webhook-Signature / X-Hub-Signature-256 / Authorization: Bearer / X-Webhook-Token）' };
  }

  triggerDrain(botId: string): void {
    if (this.stopping || this.disposed) return;
    this.dirtyBots.add(botId);
    if (this.activeDrains.has(botId)) return;

    const job = this.drainBotLoop(botId).finally(() => {
      this.activeDrains.delete(botId);
      if (!this.stopping && !this.disposed && this.dirtyBots.has(botId)) {
        this.triggerDrain(botId);
      }
    });
    this.activeDrains.set(botId, job);
  }

  async drainBotNow(botId: string): Promise<void> {
    this.triggerDrain(botId);
    const active = this.activeDrains.get(botId);
    if (active) await active;
  }

  private async drainBotLoop(botId: string): Promise<void> {
    while (!this.stopping && !this.disposed) {
      this.dirtyBots.delete(botId);

      if (!this.deps.getBot(botId)) {
        markPendingWebhooksFailedForBot(this.deps.db, botId, '所属 Bot 不存在', this.now());
        break;
      }
      // Keep events queued for bots outside the plugin scope (e.g. migrated ones); the next event or start picks them up.
      if (!this.deps.isEnabledForBot(botId)) break;

      let batch: { batchId: string; events: WebhookEventRecord[] } | undefined;
      try {
        batch = claimWebhookBatch(this.deps.db, botId, `whbatch_${randomBytes(6).toString('hex')}`, MAX_WEBHOOK_BATCH_SIZE);
      } catch (error) {
        if (this.stopping || this.disposed) break;
        throw error;
      }
      if (!batch) break;
      if (this.deps.hasPersistedAcpWake(WEBHOOK_WAKE_SOURCE_KIND, batch.batchId)) {
        break;
      }

      try {
        await this.deliverBatch(botId, batch.batchId, batch.events);
        if (this.stopping || this.disposed) break;
        if (this.deps.hasPersistedAcpWake(WEBHOOK_WAKE_SOURCE_KIND, batch.batchId)) {
          break;
        }
        markWebhookBatchProcessed(this.deps.db, batch.batchId, this.now());
      } catch (error) {
        if (this.stopping || this.disposed) break;
        const message = error instanceof Error ? error.message : String(error);
        this.deps.log.warn(`delivering webhook batch ${batch.batchId} to bot ${botId} failed: ${message}`);
        markWebhookBatchFailed(this.deps.db, batch.batchId, message, this.now());
      }
    }
  }

  private async deliverBatch(botId: string, batchId: string, events: WebhookEventRecord[]): Promise<void> {
    const dm = await this.deps.ensureDmThread(botId);
    if (this.stopping || this.disposed) return;
    const dmId = String(dm.id);
    this.deps.subscribe(dmId);
    await this.deps.refreshBeforeDispatch(dmId);
    if (this.stopping || this.disposed) return;

    const { content, displaySummary, uniqueSources } = formatWebhookBatchPrompt(events);
    const requestId = webhookBatchRequestId(batchId);
    const entryData = {
      batchId,
      count: events.length,
      sources: uniqueSources,
      summary: displaySummary,
      at: this.now(),
      // 标记为一轮的起点：ACP 会话按它重新计算每轮可发文件数。
      wake: true,
    };

    const bot = this.deps.getBot(botId);
    if (bot?.acpAgentId?.trim()) {
      const existing = await this.deps.inspectSubmission(dmId, requestId);
      if (existing?.rec?.entry !== undefined) {
        markWebhookBatchProcessed(this.deps.db, batchId, this.now());
        return;
      }
      await this.deps.enqueuePersistedAcpWake({
        conversation: dm,
        conversationId: dmId,
        bot: bot as Parameters<KernelChannelService['enqueuePersistedAcpWake']>[1]['bot'],
        sourceKind: WEBHOOK_WAKE_SOURCE_KIND,
        sourceId: batchId,
        modelPrompt: content,
        displayText: displaySummary,
        deferredEntry: {
          kind: WEBHOOK_ENTRY_KIND,
          requestId,
          data: entryData,
        },
        sessionKind: 'dm',
      });
      return;
    }

    await this.deps.submitNativeInput(
      {
        conversation: dm,
        conversationId: dmId,
        requestId,
        content,
        whenBusy: 'followUp',
        entry: {
          kind: WEBHOOK_ENTRY_KIND,
          data: entryData,
        },
      },
      WEBHOOKS_PLUGIN_ID,
    );
  }
}
