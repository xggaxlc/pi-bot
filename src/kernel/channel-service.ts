import crypto from 'node:crypto';
import type { Conversation } from '@earendil-works/pi-durable';
import { EXTENSION_ID_RE } from '../domain/plugin-scope.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { wrapExternal } from '../security/external-content.js';

const MAX_DEDUP_KEYS = 5_000;
const MAX_SUMMARY_CHARS = 180;
const MAX_CHANNEL_ID_CHARS = 80;

export const KERNEL_CHANNEL_ENTRY_KIND = 'app.kernel-channel-message' as const;

export interface KernelChannelMessageEntryData {
  pluginId: string;
  channelId: string;
  senderName: string;
  senderId?: string;
  externalMessageId?: string;
  summary: string;
  at: number;
}

export interface KernelChannelIngestInput {
  pluginId: string;
  channelId: string;
  botId: string;
  text: string;
  senderName?: string;
  senderId?: string;
  externalMessageId?: string;
  summary?: string;
  at?: number;
}

export interface KernelChannelIngestResult {
  ok: boolean;
  deduplicated?: boolean;
  route?: 'native' | 'acp';
  conversationId?: string;
  requestId?: string;
  error?: string;
  code?:
    | 'invalid_plugin_id'
    | 'invalid_channel_id'
    | 'empty_text'
    | 'runtime_unbound'
    | 'plugin_disabled'
    | 'bot_not_found'
    | 'acp_not_accepted';
}

export interface KernelChannelDelivery {
  botId: string;
  conversationId: string;
  text: string;
  channelId?: string;
  externalMessageId?: string;
  replyToMessageId?: string;
  metadata?: Record<string, unknown>;
  at?: number;
}

export interface KernelChannelAdapter {
  channelId: string;
  onDeliver?: (reply: KernelChannelDelivery) => Promise<void> | void;
}

export interface KernelChannelAdapterInfo {
  pluginId: string;
  channelId: string;
  hasOnDeliver: boolean;
}

export interface KernelChannelDeliveryResult {
  delivered: number;
  errors: Array<{ pluginId: string; error: string }>;
}

export interface KernelChannelNativeSendInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  content: string;
  requestId: string;
  whenBusy: 'followUp';
  entry: {
    kind: typeof KERNEL_CHANNEL_ENTRY_KIND;
    data: KernelChannelMessageEntryData;
  };
}

export interface KernelChannelAcpSendInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  modelPrompt: string;
  displayText: string;
  requestId: string;
  deferredEntry: {
    kind: typeof KERNEL_CHANNEL_ENTRY_KIND;
    requestId: string;
    data: KernelChannelMessageEntryData;
  };
}

export interface KernelChannelRuntimeDeps {
  store: Pick<DomainStore, 'getBot'>;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  sendNative: (input: KernelChannelNativeSendInput) => Promise<unknown>;
  sendAcp?: (input: KernelChannelAcpSendInput) => Promise<unknown>;
  isEnabledForBot: (pluginId: string, botId: string) => boolean;
  now?: () => number;
}

interface StoredAdapter {
  pluginId: string;
  channelId: string;
  onDeliver?: (reply: KernelChannelDelivery) => Promise<void> | void;
}

function sanitizeInline(raw: string | undefined, maxChars: number): string {
  const cleaned = (raw ?? '').replace(/[\r\n\v\f\0\u0085\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  return (chars.length > maxChars ? chars.slice(0, maxChars).join('') : cleaned).trim();
}

/**
 * Unified external channel ingestion & delivery primitive for Cordis Kernel Plugins (`ctx.channels`).
 *
 * - Routes inbound messages automatically to Native (`sendNative`) or ACP (`sendAcp`) based on `bot.acpAgentId`.
 * - Wraps untrusted external message text via `wrapExternal` (`source: 'extension'`).
 * - Enforces bounded FIFO idempotency deduplication when `externalMessageId` is supplied.
 * - Tracks outbound channel adapters per plugin with reversible disposers and `removePlugin(pluginId)`.
 */
export class KernelChannelService {
  private deps?: KernelChannelRuntimeDeps;
  private readonly adapters = new Map<string, Set<StoredAdapter>>();
  private readonly dedup = new Map<string, string | undefined>();
  private readonly inFlight = new Map<string, Promise<KernelChannelIngestResult>>();

  bindRuntime(deps: KernelChannelRuntimeDeps): void {
    this.deps = deps;
  }

  private rememberDedup(key: string, conversationId: string | undefined): void {
    if (this.dedup.has(key)) {
      this.dedup.set(key, conversationId);
      return;
    }
    while (this.dedup.size >= MAX_DEDUP_KEYS) {
      const oldest = this.dedup.keys().next().value;
      if (oldest === undefined) break;
      this.dedup.delete(oldest);
    }
    this.dedup.set(key, conversationId);
  }

  async ingest(input: KernelChannelIngestInput): Promise<KernelChannelIngestResult> {
    const pluginId = typeof input.pluginId === 'string' ? input.pluginId.trim() : '';
    if (!EXTENSION_ID_RE.test(pluginId)) {
      return {
        ok: false,
        code: 'invalid_plugin_id',
        error: `Invalid kernel plugin id: '${pluginId}'`,
      };
    }

    const rawChannelId = typeof input.channelId === 'string' ? input.channelId : '';
    const channelId = sanitizeInline(rawChannelId, MAX_CHANNEL_ID_CHARS);
    if (!channelId) {
      return {
        ok: false,
        code: 'invalid_channel_id',
        error: 'channelId must be a non-empty string',
      };
    }

    if (typeof input.text !== 'string' || !input.text.trim()) {
      return {
        ok: false,
        code: 'empty_text',
        error: 'Message text must be non-empty',
      };
    }

    const deps = this.deps;
    if (!deps) {
      return {
        ok: false,
        code: 'runtime_unbound',
        error: 'KernelChannelService runtime is not bound yet',
      };
    }

    const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
    if (!botId || !deps.isEnabledForBot(pluginId, botId)) {
      return {
        ok: false,
        code: 'plugin_disabled',
        error: `Plugin '${pluginId}' is not enabled for bot '${botId}'`,
      };
    }

    const bot = deps.store.getBot(botId);
    if (!bot) {
      return {
        ok: false,
        code: 'bot_not_found',
        error: `Bot not found: '${botId}'`,
      };
    }

    const externalMessageId = sanitizeInline(input.externalMessageId, 160) || undefined;
    const rawExternalMessageId = externalMessageId && typeof input.externalMessageId === 'string'
      ? input.externalMessageId
      : undefined;
    const sha256Hex = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
    const externalMessageHash = rawExternalMessageId !== undefined ? sha256Hex(rawExternalMessageId).slice(0, 32) : undefined;
    const channelHash = sha256Hex(rawChannelId).slice(0, 16);
    const dedupKey = externalMessageHash
      ? JSON.stringify([pluginId, channelHash, botId, externalMessageHash])
      : undefined;
    if (dedupKey && this.dedup.has(dedupKey)) {
      return {
        ok: true,
        deduplicated: true,
        conversationId: this.dedup.get(dedupKey),
      };
    }
    if (dedupKey) {
      const existingFlight = this.inFlight.get(dedupKey);
      if (existingFlight) {
        const res = await existingFlight;
        return {
          ok: res.ok,
          deduplicated: true,
          ...(res.conversationId ? { conversationId: res.conversationId } : {}),
        };
      }
    }

    const now = deps.now ?? Date.now;
    const at = typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : now();
    const senderName = sanitizeInline(input.senderName, 120) || 'external';
    const senderId = sanitizeInline(input.senderId, 160) || undefined;
    const summary =
      sanitizeInline(input.summary, MAX_SUMMARY_CHARS) ||
      sanitizeInline(`[${channelId}] ${senderName}: ${input.text}`, MAX_SUMMARY_CHARS);

    const requestId = externalMessageHash
      ? `kch:${pluginId}:${channelHash}:${botId}:${externalMessageHash}`
      : `kch:${pluginId}:${channelHash}:${crypto.randomUUID()}`;

    const wrappedText = wrapExternal(input.text, {
      source: 'extension',
      attrs: {
        channel: channelId,
        plugin: pluginId,
        sender: senderName,
        externalMessageId,
      },
    });

    const entryData: KernelChannelMessageEntryData = {
      pluginId,
      channelId,
      senderName,
      ...(senderId ? { senderId } : {}),
      ...(externalMessageId ? { externalMessageId } : {}),
      summary,
      at,
    };

    const deliver = async (): Promise<KernelChannelIngestResult> => {
      const dm = await deps.ensureDmThread(botId);
      const conversationId = String(dm.id);

      if (bot.acpAgentId?.trim() && deps.sendAcp) {
        const acpResult: unknown = await deps.sendAcp({
          conversation: dm,
          conversationId,
          bot,
          modelPrompt: wrappedText,
          displayText: summary,
          requestId,
          deferredEntry: {
            kind: KERNEL_CHANNEL_ENTRY_KIND,
            requestId,
            data: entryData,
          },
        });
        if (acpResult && typeof acpResult === 'object' && (acpResult as { accepted?: unknown }).accepted === false) {
          return {
            ok: false,
            code: 'acp_not_accepted',
            route: 'acp',
            conversationId,
            error: 'ACP runtime did not accept the channel message',
          };
        }
        if (dedupKey) this.rememberDedup(dedupKey, conversationId);
        return { ok: true, route: 'acp', conversationId, requestId };
      }

      await deps.sendNative({
        conversation: dm,
        conversationId,
        bot,
        content: wrappedText,
        requestId,
        whenBusy: 'followUp',
        entry: {
          kind: KERNEL_CHANNEL_ENTRY_KIND,
          data: entryData,
        },
      });
      if (dedupKey) this.rememberDedup(dedupKey, conversationId);
      return { ok: true, route: 'native', conversationId, requestId };
    };

    if (!dedupKey) {
      return await deliver();
    }

    const promise = deliver();
    this.inFlight.set(dedupKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(dedupKey) === promise) {
        this.inFlight.delete(dedupKey);
      }
    }
  }

  registerAdapter(pluginId: string, adapter: KernelChannelAdapter): () => void {
    if (!EXTENSION_ID_RE.test(pluginId)) {
      throw new Error(`Invalid kernel plugin id for channel adapter: '${pluginId}'`);
    }
    const channelId = sanitizeInline(adapter.channelId, MAX_CHANNEL_ID_CHARS);
    if (!channelId) {
      throw new Error(`Kernel plugin '${pluginId}' cannot register a channel adapter with an empty channelId`);
    }

    const stored: StoredAdapter = {
      pluginId,
      channelId,
      onDeliver: adapter.onDeliver,
    };

    let set = this.adapters.get(channelId);
    if (!set) {
      set = new Set();
      this.adapters.set(channelId, set);
    }
    set.add(stored);

    return () => {
      const current = this.adapters.get(channelId);
      if (!current) return;
      current.delete(stored);
      if (current.size === 0) {
        this.adapters.delete(channelId);
      }
    };
  }

  async notifyDelivery(channelId: string, reply: KernelChannelDelivery): Promise<KernelChannelDeliveryResult> {
    const cleanChannelId = sanitizeInline(channelId, MAX_CHANNEL_ID_CHARS);
    const set = this.adapters.get(cleanChannelId);
    if (!set || set.size === 0) {
      return { delivered: 0, errors: [] };
    }

    const payload: KernelChannelDelivery = {
      ...reply,
      channelId: reply.channelId ?? cleanChannelId,
      at: reply.at ?? this.deps?.now?.() ?? Date.now(),
    };

    let delivered = 0;
    const errors: Array<{ pluginId: string; error: string }> = [];
    for (const adapter of Array.from(set)) {
      if (!adapter.onDeliver) continue;
      try {
        await adapter.onDeliver(payload);
        delivered += 1;
      } catch (error) {
        errors.push({
          pluginId: adapter.pluginId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { delivered, errors };
  }

  listAdapters(): KernelChannelAdapterInfo[] {
    const out: KernelChannelAdapterInfo[] = [];
    for (const set of this.adapters.values()) {
      for (const adapter of set) {
        out.push({
          pluginId: adapter.pluginId,
          channelId: adapter.channelId,
          hasOnDeliver: typeof adapter.onDeliver === 'function',
        });
      }
    }
    return out.sort((a, b) => a.channelId.localeCompare(b.channelId) || a.pluginId.localeCompare(b.pluginId));
  }

  removePlugin(pluginId: string): void {
    for (const [channelId, set] of this.adapters.entries()) {
      for (const adapter of set) {
        if (adapter.pluginId === pluginId) {
          set.delete(adapter);
        }
      }
      if (set.size === 0) {
        this.adapters.delete(channelId);
      }
    }
  }
}
