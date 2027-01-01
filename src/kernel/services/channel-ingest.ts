import crypto from 'node:crypto';
import { EXTENSION_ID_RE } from '../../domain/plugin-scope.js';
import type { BotConfig } from '../../domain/types.js';
import { wrapExternal } from '../../security/external-content.js';
import {
  KERNEL_CHANNEL_ENTRY_KIND,
  MAX_CHANNEL_ID_CHARS,
  MAX_SUMMARY_CHARS,
  sanitizeInline,
  type KernelChannelIngestInput,
  type KernelChannelIngestResult,
  type KernelChannelMessageEntryData,
  type KernelChannelRuntimeDeps,
  type StoredEntryKind,
} from './channel-types.js';

export interface PreparedChannelIngest {
  pluginId: string;
  channelId: string;
  botId: string;
  bot: BotConfig;
  entryKind: string;
  entryData: Record<string, unknown>;
  wrappedText: string;
  summary: string;
  requestId: string;
  externalMessageId?: string;
  dedupKey?: string;
}

export type PrepareChannelIngestOutcome =
  | { ok: true; prepared: PreparedChannelIngest }
  | { ok: false; result: KernelChannelIngestResult };

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function prepareChannelIngest(
  input: KernelChannelIngestInput,
  deps: KernelChannelRuntimeDeps | undefined,
  entryKinds: ReadonlyMap<string, StoredEntryKind>,
): PrepareChannelIngestOutcome {
  const pluginId = typeof input.pluginId === 'string' ? input.pluginId.trim() : '';
  if (!EXTENSION_ID_RE.test(pluginId)) {
    return { ok: false, result: { ok: false, code: 'invalid_plugin_id', error: `Invalid kernel plugin id: '${pluginId}'` } };
  }

  const rawChannelId = typeof input.channelId === 'string' ? input.channelId : '';
  const channelId = sanitizeInline(rawChannelId, MAX_CHANNEL_ID_CHARS);
  if (!channelId) {
    return { ok: false, result: { ok: false, code: 'invalid_channel_id', error: 'channelId must be a non-empty string' } };
  }

  if (typeof input.text !== 'string' || !input.text.trim()) {
    return { ok: false, result: { ok: false, code: 'empty_text', error: 'Message text must be non-empty' } };
  }

  const entryKind = input.entryKind?.trim() || KERNEL_CHANNEL_ENTRY_KIND;
  if (entryKind !== KERNEL_CHANNEL_ENTRY_KIND) {
    const owner = entryKinds.get(entryKind)?.pluginId;
    if (owner !== pluginId) {
      return {
        ok: false,
        result: {
          ok: false,
          code: 'invalid_entry_kind',
          error: owner
            ? `Entry kind '${entryKind}' is owned by plugin '${owner}'`
            : `Entry kind '${entryKind}' is not registered by plugin '${pluginId}'`,
        },
      };
    }
  }

  if (!deps) {
    return { ok: false, result: { ok: false, code: 'runtime_unbound', error: 'KernelChannelService runtime is not bound yet' } };
  }

  const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
  if (!botId || !deps.isEnabledForBot(pluginId, botId)) {
    return {
      ok: false,
      result: { ok: false, code: 'plugin_disabled', error: `Plugin '${pluginId}' is not enabled for bot '${botId}'` },
    };
  }

  const bot = deps.store.getBot(botId);
  if (!bot) {
    return { ok: false, result: { ok: false, code: 'bot_not_found', error: `Bot not found: '${botId}'` } };
  }

  const externalMessageId = sanitizeInline(input.externalMessageId, 160) || undefined;
  const rawExternalMessageId =
    externalMessageId && typeof input.externalMessageId === 'string' ? input.externalMessageId : undefined;
  const externalMessageHash =
    rawExternalMessageId !== undefined ? sha256Hex(rawExternalMessageId).slice(0, 32) : undefined;
  const channelHash = sha256Hex(rawChannelId).slice(0, 16);
  const dedupKey = externalMessageHash
    ? JSON.stringify([pluginId, channelHash, botId, externalMessageHash])
    : undefined;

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

  const baseEntryData: KernelChannelMessageEntryData = {
    pluginId,
    channelId,
    senderName,
    ...(senderId ? { senderId } : {}),
    ...(externalMessageId ? { externalMessageId } : {}),
    summary,
    at,
    ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
  };
  const entryData: Record<string, unknown> = input.entryData
    ? {
        ...input.entryData,
        ...(input.attachments !== undefined && input.entryData.attachments === undefined
          ? { attachments: input.attachments }
          : {}),
        ...(input.immutable === true ? { immutable: true } : {}),
      }
    : {
        ...baseEntryData,
        ...(input.immutable === true ? { immutable: true } : {}),
      };

  return {
    ok: true,
    prepared: {
      pluginId,
      channelId,
      botId,
      bot,
      entryKind,
      entryData,
      wrappedText,
      summary,
      requestId,
      externalMessageId,
      dedupKey,
    },
  };
}
