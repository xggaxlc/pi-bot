import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { UiBlock } from '../../contracts/extensions.js';
import { ExtensionStateQuotaError } from '../../db/extensions.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { isExtensionEnabledForBot, validateUiBlockLimits } from '../../domain/extensions-manifest.js';
import { SecretValidationError, assertSafeBotId, validateSecretName } from '../../domain/secrets.js';
import { neutralizeIdentityPrefixes } from '../../security/external-content.js';
import { MAX_HOST_SECRET_LIST, MAX_REPLY_TEXT_LEN, log } from './constants.js';
import { readJsonBody, sendJson, timingSafeEquals } from './host-ipc-server.js';
import type { ExtensionHostInternal } from './internal.js';
import { extractBlocksFromPanelState, isValidCardStatus } from './runtime-adapter.js';
import { handleChannelRequest } from './channel-api.js';

const ctx = BACKGROUND_CONTEXT;

// ── Internal Host HTTP Server (127.0.0.1:0) ──────────────────────────────

export async function ensureHostServer(this: ExtensionHostInternal): Promise<void> {
  if (this.hostServer) return;
  if (this.hostServerPromise) return this.hostServerPromise;
  this.hostServerPromise = (async () => {
    const server = http.createServer((req, res) => {
      void this.handleHostRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind extension host loopback server'));
          return;
        }
        this.hostPort = addr.port;
        this.hostServer = server;
        server.unref();
        resolve();
      });
    });
  })().catch((err) => {
    this.hostServerPromise = undefined;
    throw err;
  });
  return this.hostServerPromise;
}

export function authenticateHostRequest(this: ExtensionHostInternal, req: IncomingMessage): { extId: string; channelAdapter: boolean } | undefined {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return undefined;
  const token = auth.slice('Bearer '.length);
  if (!token) return undefined;
  for (const [registeredToken, extId] of this.hostTokenToExtId) {
    if (timingSafeEquals(registeredToken, token)) return extId;
  }
  return undefined;
}

export async function assertConversationAccess(
  this: ExtensionHostInternal,
  extId: string,
  conversationId: string,
): Promise<{ ok: true; botId: string } | { ok: false; status: number; error: string }> {
  const reg = this.db.getRegistry(extId);
  if (!reg || !reg.enabled) {
    return { ok: false, status: 403, error: 'Extension is disabled' };
  }
  const botId = this.bindings?.botIdOf(conversationId) ?? (await this.resolveBotIdFallback(conversationId));
  if (!botId) {
    return { ok: false, status: 404, error: 'Conversation not found' };
  }
  if (!isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) {
    return { ok: false, status: 403, error: 'Extension is not enabled for this bot' };
  }
  return { ok: true, botId };
}

/**
 * 状态作用域校验：`ext_state` 的行属于「哪个扩展 + 哪个作用域」，所以读也一样要过这一关。
 * `GET /api/ext/:extId/state`（面板/前端读状态）与 `/host/state` 共用这一份判据（#446 m5）。
 */
export async function assertStateScopeAccess(
  this: ExtensionHostInternal,
  extId: string,
  scopeType: 'global' | 'bot' | 'conversation',
  scopeId: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const reg = this.db.getRegistry(extId);
  if (!reg || !reg.enabled) {
    return { ok: false, status: 403, error: 'Extension is disabled' };
  }
  if (scopeType === 'global') return { ok: true };
  if (scopeType === 'bot') {
    if (!scopeId) return { ok: false, status: 400, error: 'scopeId is required' };
    if (!isExtensionEnabledForBot(reg.enabled, reg.scope, scopeId)) {
      return { ok: false, status: 403, error: 'Extension is not enabled for this bot' };
    }
    return { ok: true };
  }
  if (!scopeId) return { ok: false, status: 400, error: 'scopeId is required' };
  const convAccess = await this.assertConversationAccess(extId, scopeId);
  if (!convAccess.ok) return convAccess;
  return { ok: true };
}

export async function handleHostRequest(this: ExtensionHostInternal, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const auth = this.authenticateHostRequest(req);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const { extId, channelAdapter } = auth;
  try {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.hostPort}`);
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();
    if (channelAdapter) {
      await handleChannelRequest(this.bindings?.channels, extId, method, pathname, req, res);
      return;
    }
    // GET /host/state
    if (method === 'GET' && pathname === '/host/state') {
      const scopeType = url.searchParams.get('scopeType') as 'global' | 'bot' | 'conversation' | null;
      const scopeId = url.searchParams.get('scopeId') ?? (scopeType === 'global' ? 'global' : '');
      const key = url.searchParams.get('key');
      if (scopeType !== 'global' && scopeType !== 'bot' && scopeType !== 'conversation') {
        sendJson(res, 400, { error: 'Invalid scopeType' });
        return;
      }
      const access = await this.assertStateScopeAccess(extId, scopeType, scopeId);
      if (!access.ok) {
        sendJson(res, access.status, { error: access.error });
        return;
      }
      if (key) {
        const item = this.db.getState(extId, scopeType, scopeId, key);
        sendJson(res, 200, { value: item?.value ?? null, updatedAt: item?.updatedAt ?? null });
      } else {
        sendJson(res, 200, { state: this.db.listState(extId, scopeType, scopeId) });
      }
      return;
    }

    // GET /host/secrets/list
    if (method === 'GET' && pathname === '/host/secrets/list') {
      const botId = (url.searchParams.get('botId') ?? '').trim();
      if (!botId) {
        sendJson(res, 400, { error: 'botId is required' });
        return;
      }
      try {
        assertSafeBotId(botId);
      } catch (error) {
        if (error instanceof SecretValidationError) {
          sendJson(res, 400, { error: error.message });
          return;
        }
        throw error;
      }
      const access = await this.assertStateScopeAccess(extId, 'bot', botId);
      if (!access.ok) {
        sendJson(res, access.status, { error: access.error });
        return;
      }
      if (this.bindings?.botExists && !this.bindings.botExists(botId)) {
        sendJson(res, 404, { error: `Bot not found: ${botId}` });
        return;
      }
      const all = this.listBotSecrets(botId);
      // 一次只给一页（#453）：扩展要的是「这个 Bot 有哪些凭据名」，不是把整库镜像进自己的上下文。
      const truncated = all.length > MAX_HOST_SECRET_LIST;
      const secrets = all.slice(0, MAX_HOST_SECRET_LIST).map((secret) => ({
        name: secret.name,
        ...(secret.label ? { label: secret.label } : {}),
        createdAt: secret.createdAt,
        updatedAt: secret.updatedAt,
      }));
      if (truncated) {
        log.info(
          `extension ${extId} listed bot scope secrets of ${botId}: 截断到 ${MAX_HOST_SECRET_LIST} 条` +
            `（共 ${all.length} 条），未给出的请让用户按名字填写`,
        );
      }
      sendJson(res, 200, { secrets, ...(truncated ? { truncated: true, total: all.length } : {}) });
      return;
    }

    const body = await readJsonBody(req);

    // POST /host/state
    if (method === 'POST' && pathname === '/host/state') {
      const scopeType = body.scopeType as 'global' | 'bot' | 'conversation';
      const scopeId = typeof body.scopeId === 'string' ? body.scopeId : scopeType === 'global' ? 'global' : '';
      const key = typeof body.key === 'string' ? body.key.trim() : '';
      if ((scopeType !== 'global' && scopeType !== 'bot' && scopeType !== 'conversation') || !key) {
        sendJson(res, 400, { error: 'scopeType and key are required' });
        return;
      }
      const access = await this.assertStateScopeAccess(extId, scopeType, scopeId);
      if (!access.ok) {
        sendJson(res, access.status, { error: access.error });
        return;
      }
      const iframeStateErr = validateUiBlockLimits(extractBlocksFromPanelState(body.value));
      if (iframeStateErr) {
        sendJson(res, 400, { error: iframeStateErr });
        return;
      }
      let updatedAt: number;
      try {
        updatedAt = this.db.setState(extId, scopeType, scopeId, key, body.value);
      } catch (error) {
        // 单扩展状态总量超限是扩展自己的问题，不是宿主故障：413 让扩展（和读日志的人）知道该清 key 了（#446 m8）。
        if (error instanceof ExtensionStateQuotaError) {
          sendJson(res, 413, { error: error.message });
          return;
        }
        throw error;
      }
      this.events.publish({
        type: 'ext_state',
        data: { extId, scopeType, scopeId, key, value: body.value ?? null, updatedAt },
      });
      sendJson(res, 200, { ok: true, updatedAt });
      return;
    }

    // POST /host/reminder
    if (method === 'POST' && pathname === '/host/reminder') {
      const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
      const text = body.text === null ? null : typeof body.text === 'string' ? body.text : null;
      if (!conversationId) {
        sendJson(res, 400, { error: 'conversationId is required' });
        return;
      }
      const access = await this.assertConversationAccess(extId, conversationId);
      if (!access.ok) {
        sendJson(res, access.status, { error: access.error });
        return;
      }
      this.db.setReminder(extId, conversationId, text);
      sendJson(res, 200, { ok: true });
      return;
    }

    // POST /host/cards
    if (method === 'POST' && pathname === '/host/cards') {
      const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
      const cardId =
        typeof body.cardId === 'string' && body.cardId.trim()
          ? body.cardId.trim()
          : `xc_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      const blocks = Array.isArray(body.blocks) ? (body.blocks as UiBlock[]) : [];
      if (!conversationId || blocks.length === 0) {
        sendJson(res, 400, { error: 'conversationId and non-empty blocks are required' });
        return;
      }
      const iframeCardErr = validateUiBlockLimits(blocks);
      if (iframeCardErr) {
        sendJson(res, 400, { error: iframeCardErr });
        return;
      }
      const access = await this.assertConversationAccess(extId, conversationId);
      if (!access.ok) {
        sendJson(res, access.status, { error: access.error });
        return;
      }
      const rawStatus = body.status !== undefined ? body.status : 'active';
      if (!isValidCardStatus(rawStatus)) {
        sendJson(res, 400, { error: 'Invalid card status' });
        return;
      }
      const title = typeof body.title === 'string' ? body.title : undefined;
      const closeOnUserMessage = body.closeOnUserMessage === true;

      const existingCard = this.db.getCard(cardId);
      if (existingCard && (existingCard.extId !== extId || existingCard.conversationId !== conversationId)) {
        sendJson(res, 403, { error: 'Card belongs to another extension or conversation' });
        return;
      }

      const harness = this.bindings?.harness();
      let conversation: Awaited<ReturnType<Harness['conversation']>> | undefined;
      if (!existingCard && harness) {
        conversation = await harness.conversation(conversationIdOf(conversationId), ctx);
        if (!conversation) {
          sendJson(res, 404, { error: 'Conversation not found' });
          return;
        }
      }

      const card = this.db.upsertCard({
        cardId,
        extId,
        conversationId,
        title,
        blocks,
        closeOnUserMessage,
        status: rawStatus,
      });

      // Append immutable display-only `app.ext-card` entry once when card is first created; roll back on submit failure.
      if (!existingCard && conversation) {
        try {
          await conversation.submit(
            {
              type: 'write',
              entry: {
                kind: 'app.ext-card',
                data: {
                  cardId: card.cardId,
                  extId: card.extId,
                  title: card.title ?? '',
                  at: card.updatedAt,
                },
              },
            },
            ctx,
          );
        } catch (submitError) {
          this.db.deleteCard(cardId);
          const message = submitError instanceof Error ? submitError.message : String(submitError);
          sendJson(res, 500, { error: `Failed to write card entry: ${message}` });
          return;
        }
      }

      this.events.publish({ type: 'ext_card', data: { card } });
      sendJson(res, 200, { ok: true, card });
      return;
    }

    // POST /host/cards/:cardId/update
    const cardMatch = /^\/host\/cards\/([^/]+)\/update$/.exec(pathname);
    if (method === 'POST' && cardMatch) {
      const cardId = decodeURIComponent(cardMatch[1]!);
      const existing = this.db.getCard(cardId);
      if (!existing || existing.extId !== extId) {
        sendJson(res, 404, { error: 'Card not found' });
        return;
      }
      const access = await this.assertConversationAccess(extId, existing.conversationId);
      if (!access.ok) {
        sendJson(res, access.status, { error: access.error });
        return;
      }
      if (body.status !== undefined && !isValidCardStatus(body.status)) {
        sendJson(res, 400, { error: 'Invalid card status' });
        return;
      }
      if (body.blocks !== undefined && !Array.isArray(body.blocks)) {
        sendJson(res, 400, { error: 'Invalid blocks array' });
        return;
      }
      if (Array.isArray(body.blocks)) {
        const iframeUpdateErr = validateUiBlockLimits(body.blocks);
        if (iframeUpdateErr) {
          sendJson(res, 400, { error: iframeUpdateErr });
          return;
        }
      }
      const updated = this.db.updateCard(cardId, {
        status: body.status,
        title: typeof body.title === 'string' ? body.title : undefined,
        blocks: Array.isArray(body.blocks) ? (body.blocks as UiBlock[]) : undefined,
        closedReason: typeof body.closedReason === 'string' ? body.closedReason : undefined,
        resolvedText: typeof body.resolvedText === 'string' ? body.resolvedText : undefined,
      });
      if (updated) {
        this.events.publish({ type: 'ext_card', data: { card: updated } });
      }
      sendJson(res, 200, { ok: true, card: updated });
      return;
    }

    // POST /host/reply
    if (method === 'POST' && pathname === '/host/reply') {
      const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
      const rawText = typeof body.text === 'string' ? body.text.trim() : '';
      if (!conversationId || !rawText) {
        sendJson(res, 400, { error: 'conversationId and text are required' });
        return;
      }
      const access = await this.assertConversationAccess(extId, conversationId);
      if (!access.ok) {
        sendJson(res, access.status, { error: access.error });
        return;
      }
      const harness = this.bindings?.harness();
      if (!harness) {
        sendJson(res, 503, { error: 'Harness unavailable' });
        return;
      }
      const conversation = await harness.conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) {
        sendJson(res, 404, { error: 'Conversation not found' });
        return;
      }
      const safeText = neutralizeIdentityPrefixes(rawText).slice(0, MAX_REPLY_TEXT_LEN);
      await conversation.submit(
        {
          type: 'input',
          content: safeText,
          whenBusy: 'followUp',
          entry: {
            kind: 'app.ext-action-reply',
            data: { extId, at: Date.now() },
          },
        },
        ctx,
      );
      sendJson(res, 200, { ok: true });
      return;
    }

    // POST /host/secrets/save
    if (method === 'POST' && pathname === '/host/secrets/save') {
      const secretRef = typeof body.secretRef === 'string' ? body.secretRef : '';
      const keyName = typeof body.keyName === 'string' ? body.keyName.trim() : '';
      const label = typeof body.label === 'string' ? body.label.trim() : undefined;
      if (!secretRef || !keyName) {
        sendJson(res, 400, { error: 'secretRef and keyName are required' });
        return;
      }
      const nameCheck = validateSecretName(keyName);
      if (!nameCheck.ok) {
        sendJson(res, 400, { error: nameCheck.error });
        return;
      }
      // Strictly bind save target to the `(botId, extId)` captured when the main process intercepted the card action.
      const consumed = this.secretRefs.consume(secretRef, extId);
      if (!consumed) {
        sendJson(res, 403, { error: 'secretRef invalid, expired, or belongs to another extension' });
        return;
      }
      const { meta } = this.saveBotSecret({
        botId: consumed.botId,
        name: nameCheck.name,
        value: consumed.value,
        label,
      });
      sendJson(res, 200, { ok: true, meta });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, 400, { error: message });
  }
}
