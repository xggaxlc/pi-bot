import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { JsonValue } from '@earendil-works/chord/json';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Conversation } from '@earendil-works/pi-durable';
import { PATHS } from '../config.js';
import type { BotDb } from '../db.js';
import type {
  WebhookEndpointRecord,
  WebhookEndpointView,
  WebhookEventRecord,
  WebhookEventStatus,
  WebhookEventView,
} from '../contracts/webhooks.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import { neutralizeIdentityPrefixes, sanitizeXmlAttr, wrapExternal } from '../security/external-content.js';
import { renderPrompt } from '../prompts/render.js';
import { errorMessage } from './errors.js';
import { webhookBatchRequestId } from './work-ids.js';

const log = createLogger('webhooks');
const bgCtx = BACKGROUND_CONTEXT;

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
export const MAX_WEBHOOK_BATCH_SIZE = 10;
const MAX_PAYLOAD_TEXT_CHARS = 16_000;

const SAFE_WEBHOOK_HEADERS = [
  'x-webhook-id',
  'x-github-delivery',
  'x-github-event',
  'x-webhook-event',
  'idempotency-key',
  'content-type',
  'user-agent',
] as const;

export interface WebhookInboxDeps {
  db: BotDb;
  store: DomainStore;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  subscribe: (conversationId: string) => () => void;
  refreshBeforeDispatch: (conversationId: string) => Promise<void>;
  now?: () => number;
  secretsFile?: string;
  deliverAcpWebhookBatch?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    deferredEntry?: { kind: string; requestId?: string; data: JsonValue };
  }) => void | Promise<void>;
}

export type WebhookIngestResult =
  | { status: 202; body: { ok: true; accepted: true; deduplicated: boolean; eventId?: string; source: string; externalEventId?: string | null } }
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

function shortId(prefix: string): string {
  return `${prefix}_${randomBytes(5).toString('hex')}`;
}

function webhookSecretsPath(override?: string): string {
  return override ?? path.join(PATHS.data, 'webhook-secrets.json');
}

function readWebhookSecrets(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.length > 0) out[k] = v;
    }
    return out;
  } catch (error) {
    log.warn(`reading webhook secrets file ${filePath} failed`, error);
    return {};
  }
}

function writeWebhookSecrets(filePath: string, secrets: Record<string, string>): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(secrets, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on platforms that reject chmod
  }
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

function sanitizeInlineLabel(value: string): string {
  return neutralizeIdentityPrefixes(value.replace(/[\r\n\t]+/g, ' ').trim());
}

function formatPayloadForModel(payloadJson: string): string {
  let pretty = payloadJson;
  try {
    pretty = JSON.stringify(JSON.parse(payloadJson), null, 2);
  } catch {
    pretty = payloadJson;
  }
  if (pretty.length > MAX_PAYLOAD_TEXT_CHARS) {
    return `${pretty.slice(0, MAX_PAYLOAD_TEXT_CHARS)}\n…[内容过长，已截断]`;
  }
  return pretty;
}

export function toWebhookEndpointView(record: WebhookEndpointRecord): WebhookEndpointView {
  return {
    id: record.id,
    botId: record.botId,
    name: record.name,
    source: record.source,
    secretPrefix: record.secretPrefix,
    enabled: record.enabled,
    url: `/api/webhooks/in/${record.id}`,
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
    status: record.status,
    batchId: record.batchId,
    attempts: record.attempts,
    createdAt: record.createdAt,
    processedAt: record.processedAt,
    error: record.error,
  };
}

/**
 * Generic Webhook Event Inbox:
 * 1. Fast ack (`202 Accepted`) with auth verification, payload limit, and `(bot_id, source, external_event_id)` deduplication.
 * 2. Single active per-bot serialized drainer batching pending events into the owning bot's conversation via `whenBusy: 'followUp'`.
 * 3. Startup crash recovery of any `pending` / interrupted `processing` rows using deterministic `webhook-batch:<batchId>` requestIds.
 * 4. Untrusted payload isolation via `wrapExternal(..., { source: 'webhook' })`.
 */
export class WebhookInboxService {
  private readonly now: () => number;
  private readonly secretsFile: string;
  private readonly activeDrains = new Map<string, Promise<void>>();
  private readonly dirtyBots = new Set<string>();
  private stopping = false;

  constructor(private readonly deps: WebhookInboxDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.secretsFile = webhookSecretsPath(deps.secretsFile);
  }

  start(): void {
    this.stopping = false;
    const bots = this.deps.db.listBotsWithPendingWebhooks();
    for (const botId of bots) {
      this.triggerDrain(botId);
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const pending = [...this.activeDrains.values()];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  createEndpoint(input: {
    botId: string;
    name: string;
    source?: string;
    secret?: string;
  }): { endpoint: WebhookEndpointView; secret: string } {
    const name = input.name.trim() || 'Webhook';
    const source = (input.source?.trim() || 'generic').toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 64) || 'generic';
    const secret = input.secret?.trim() ? input.secret.trim() : `whsec_${randomBytes(24).toString('hex')}`;
    if (secret.length < 16) {
      throw new Error('Webhook 密钥长度至少需要 16 个字符');
    }

    const id = shortId('wh');
    const now = this.now();
    const record = this.deps.db.insertWebhookEndpoint({
      id,
      botId: input.botId,
      name,
      source,
      secretHash: sha256Hex(secret),
      secretPrefix: secret.slice(0, 8),
      enabled: true,
      createdAt: now,
    });

    const allSecrets = readWebhookSecrets(this.secretsFile);
    allSecrets[id] = secret;
    writeWebhookSecrets(this.secretsFile, allSecrets);

    return { endpoint: toWebhookEndpointView(record), secret };
  }

  listEndpoints(botId: string): WebhookEndpointView[] {
    return this.deps.db.listWebhookEndpoints(botId).map(toWebhookEndpointView);
  }

  updateEndpoint(
    botId: string,
    endpointId: string,
    patch: { name?: string; source?: string; enabled?: boolean },
  ): WebhookEndpointView | undefined {
    const existing = this.deps.db.getWebhookEndpoint(endpointId);
    if (!existing || existing.botId !== botId) return undefined;
    const updated = this.deps.db.updateWebhookEndpoint(endpointId, {
      ...(patch.name !== undefined ? { name: patch.name.trim() || existing.name } : {}),
      ...(patch.source !== undefined
        ? {
            source:
              patch.source.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 64) || existing.source,
          }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      updatedAt: this.now(),
    });
    return updated ? toWebhookEndpointView(updated) : undefined;
  }

  deleteEndpoint(botId: string, endpointId: string): boolean {
    const existing = this.deps.db.getWebhookEndpoint(endpointId);
    if (!existing || existing.botId !== botId) return false;
    const deleted = this.deps.db.deleteWebhookEndpoint(endpointId);
    if (deleted) {
      const allSecrets = readWebhookSecrets(this.secretsFile);
      if (endpointId in allSecrets) {
        delete allSecrets[endpointId];
        writeWebhookSecrets(this.secretsFile, allSecrets);
      }
    }
    return deleted;
  }

  deleteSecretsForBot(botId: string): void {
    const endpoints = this.deps.db.listWebhookEndpoints(botId);
    if (endpoints.length === 0) return;
    const allSecrets = readWebhookSecrets(this.secretsFile);
    let changed = false;
    for (const ep of endpoints) {
      if (ep.id in allSecrets) {
        delete allSecrets[ep.id];
        changed = true;
      }
    }
    if (changed) writeWebhookSecrets(this.secretsFile, allSecrets);
  }

  listEvents(botId: string, options: { status?: WebhookEventStatus; limit?: number } = {}): WebhookEventView[] {
    return this.deps.db.listWebhookEvents(botId, options).map(toWebhookEventView);
  }

  ingestWebhook(input: {
    endpointId: string;
    rawBody: string;
    headers: Headers | Record<string, string | undefined>;
  }): WebhookIngestResult {
    const bodyBytes = Buffer.byteLength(input.rawBody, 'utf8');
    if (bodyBytes > MAX_WEBHOOK_BODY_BYTES) {
      return {
        status: 413,
        body: { error: `Webhook 请求体过大（上限 ${MAX_WEBHOOK_BODY_BYTES} 字节）`, code: 'payload_too_large' },
      };
    }

    const endpoint = this.deps.db.getWebhookEndpoint(input.endpointId);
    if (!endpoint || !this.deps.store.getBot(endpoint.botId)) {
      return { status: 404, body: { error: 'Webhook 端点不存在', code: 'webhook_not_found' } };
    }
    if (!endpoint.enabled) {
      return { status: 403, body: { error: 'Webhook 端点已停用', code: 'webhook_disabled' } };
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
      nonEmptyString(headers['idempotency-key'], 200) ??
      nonEmptyString(payloadObj?.eventId, 200) ??
      nonEmptyString(payloadObj?.id, 200) ??
      null;

    const eventType =
      nonEmptyString(headers['x-github-event'], 120) ??
      nonEmptyString(headers['x-webhook-event'], 120) ??
      nonEmptyString(payloadObj?.type, 120) ??
      nonEmptyString(payloadObj?.event, 120) ??
      '';

    const safeHeaders: Record<string, string> = {};
    for (const key of SAFE_WEBHOOK_HEADERS) {
      if (headers[key]) safeHeaders[key] = headers[key].slice(0, 500);
    }

    const now = this.now();
    const inserted = this.deps.db.insertWebhookEvent({
      id: shortId('whev'),
      botId: endpoint.botId,
      endpointId: endpoint.id,
      source: endpoint.source,
      externalEventId,
      eventType,
      headersJson: JSON.stringify(safeHeaders),
      payloadJson: JSON.stringify(parsed),
      createdAt: now,
    });

    this.deps.db.touchWebhookEndpointLastEvent(endpoint.id, now);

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
      const secrets = readWebhookSecrets(this.secretsFile);
      const signingSecret = secrets[endpoint.id];
      if (!signingSecret) {
        return { ok: false, message: 'Webhook HMAC 密钥不可用' };
      }
      const expected = hmacSha256Hex(signingSecret, rawBody);
      if (!safeHexEqual(match[1]!, expected)) {
        return { ok: false, message: 'Webhook HMAC 签名校验失败' };
      }
      return { ok: true };
    }

    const token = extractBearer(headers['authorization']) || headers['x-webhook-token']?.trim();
    if (token) {
      const candidateHash = sha256Hex(token);
      if (!safeHexEqual(candidateHash, endpoint.secretHash)) {
        return { ok: false, message: 'Webhook 令牌无效' };
      }
      return { ok: true };
    }

    return { ok: false, message: '缺少 Webhook 鉴权头（X-Webhook-Signature / Authorization: Bearer / X-Webhook-Token）' };
  }

  /** Wakes the single per-bot drainer loop if not already running. */
  triggerDrain(botId: string): void {
    if (this.stopping) return;
    this.dirtyBots.add(botId);
    if (this.activeDrains.has(botId)) return;

    const job = this.drainBotLoop(botId).finally(() => {
      this.activeDrains.delete(botId);
      if (!this.stopping && this.dirtyBots.has(botId)) {
        this.triggerDrain(botId);
      }
    });
    this.activeDrains.set(botId, job);
  }

  /** Drains all queued batches for `botId` sequentially; exposed for deterministic test awaiting. */
  async drainBotNow(botId: string): Promise<void> {
    this.triggerDrain(botId);
    const active = this.activeDrains.get(botId);
    if (active) await active;
  }

  private async drainBotLoop(botId: string): Promise<void> {
    while (!this.stopping) {
      this.dirtyBots.delete(botId);

      if (!this.deps.store.getBot(botId)) {
        this.deps.db.markPendingWebhooksFailedForBot(botId, '所属 Bot 不存在', this.now());
        break;
      }

      const batch = this.deps.db.claimWebhookBatch(botId, shortId('whbatch'), MAX_WEBHOOK_BATCH_SIZE);
      if (!batch) break;

      try {
        await this.deliverBatch(botId, batch.batchId, batch.events);
        if (!this.deps.db.hasAcpPendingWake('webhook_batch', batch.batchId)) {
          this.deps.db.markWebhookBatchProcessed(batch.batchId, this.now());
        }
      } catch (error) {
        const message = errorMessage(error);
        log.warn(`delivering webhook batch ${batch.batchId} to bot ${botId} failed: ${message}`);
        this.deps.db.markWebhookBatchFailed(batch.batchId, message, this.now());
      }
    }
  }

  private async deliverBatch(botId: string, batchId: string, events: WebhookEventRecord[]): Promise<void> {
    const dm = await this.deps.ensureDmThread(botId);
    const dmId = String(dm.id);
    this.deps.subscribe(dmId);
    await this.deps.refreshBeforeDispatch(dmId);

    const uniqueSources = [...new Set(events.map((ev) => sanitizeInlineLabel(ev.source)))];
    const items = events.map((ev, index) => {
      const source = sanitizeInlineLabel(ev.source);
      const eventType = ev.eventType ? sanitizeInlineLabel(ev.eventType) : 'event';
      const extId = ev.externalEventId ? ` · externalId=${sanitizeInlineLabel(ev.externalEventId)}` : '';
      const wrappedPayload = wrapExternal(formatPayloadForModel(ev.payloadJson), {
        source: 'webhook',
        attrs: {
          eventId: ev.id,
          webhookSource: ev.source,
          eventType: ev.eventType || undefined,
          externalEventId: ev.externalEventId || undefined,
        },
      });
      return `### 事件 ${index + 1}（${source} · ${eventType}${extId}）\n${wrappedPayload}`;
    });

    const content = renderPrompt('events/webhook-inbox', {
      webhook: {
        count: String(events.length),
        sources: sanitizeXmlAttr(uniqueSources.join(', ')),
        items: items.join('\n\n'),
      },
    });

    const displaySummary =
      events.length === 1
        ? `收到 Webhook 事件（${uniqueSources[0]}${events[0]?.eventType ? ` · ${sanitizeInlineLabel(events[0].eventType)}` : ''}）`
        : `收到 ${events.length} 条 Webhook 事件（${uniqueSources.join(', ')}）`;

    const requestId = webhookBatchRequestId(batchId);
    const entryData = {
      batchId,
      count: events.length,
      sources: uniqueSources,
      summary: displaySummary,
      at: this.now(),
    };
    const bot = this.deps.store.getBot(botId);
    if (bot?.acpAgentId?.trim() && this.deps.deliverAcpWebhookBatch) {
      const existing =
        typeof dm.commit === 'function'
          ? await dm.commit(async (tx) => tx.submissionByRequest(dm.id, requestId), bgCtx)
          : undefined;
      if (existing?.entry !== undefined) {
        this.deps.db.deleteAcpPendingWakeBySource('webhook_batch', batchId);
        return;
      }
      await this.deps.deliverAcpWebhookBatch({
        conversation: dm,
        conversationId: dmId,
        bot,
        modelPrompt: content,
        displayText: displaySummary,
        deferredEntry: {
          kind: 'app.webhook-event',
          requestId,
          data: entryData,
        },
      });
      return;
    }

    await dm.submit(
      {
        type: 'input',
        whenBusy: 'followUp',
        requestId,
        content,
        entry: {
          kind: 'app.webhook-event',
          data: entryData,
        },
      },
      bgCtx,
    );
  }
}

export function webhookInboxOf(host: object): WebhookInboxService | undefined {
  return (host as { readonly webhooks?: WebhookInboxService }).webhooks;
}

export const getWebhookInbox = webhookInboxOf;
