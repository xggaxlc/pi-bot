/**
 * ACP 会话的 `mcpServers` 组装器（`session/new` 与 `session/load` 时调用）+ 热会话配置漂移检测。
 *
 * 为什么单独一个文件：`turns.ts` 有单文件 800 行棘轮，这一块逻辑（策略判定、配置读取、逐条过滤、
 * 把「没接上 / 被策略拦下」写进会话、热会话外部 MCP 指纹比对与驱逐、绑定审计）放在这里更清晰。
 *
 * 单次建会话里 `resolveMcpServers` 可能被调两次（`session/load` 失败后重试 `session/new`），
 * 所以结果按 `(supportsHttp, networkAllowed)` 缓存；命中缓存时仍重新写入待绑定指纹，防止重试漏绑。
 * 缓存返回深拷贝（`structuredClone`），避免调用方改动 `args` / `env` / `headers` 污染缓存。
 */
import { createHash } from 'node:crypto';
import type { InitializeResponse, McpServer } from '@agentclientprotocol/sdk/unstable';
import type { Cursor } from '@earendil-works/pi-durable';
import type { AuditInput } from '../../../db/audit.js';
import { effectiveRules, loadSecurityPolicy } from '../../../domain/security.js';
import type { SecurityOverride } from '../../../contracts/settings.js';
import type { DroppedExternalMcpServer } from '../external-mcp-servers.js';
import {
  buildAcpSessionMcpServers,
  formatDroppedExternalMcpServers,
  resolveExternalMcpServers,
} from '../external-mcp-servers.js';
import { supportsHttpMcp } from '../protocol-options.js';
import { ctx, log } from './shared.js';
import type { ActiveDirectConversation } from './types.js';

/** 同一会话里最近一次外部 MCP 提示原文；空串表示无未解除的异常（从未异常或已写恢复提示），没有记录表示进程重启后还没看过。 */
const droppedNoticeByConversation = new Map<string, string>();
const MAX_DROPPED_NOTICES = 500;
const NOTICE_HISTORY_PAGE_SIZE = 200;
const NOTICE_HISTORY_MAX_PAGES = 5;
const EXTERNAL_MCP_RECOVERED_NOTE = '之前的外部 MCP 接入提示已解除。';

interface RecordedExternalMcpFingerprint {
  supportsHttp: boolean;
  networkAllowed: boolean;
  digest: string;
  configPath?: string;
  /** 仅存外部 MCP 名称（不含凭据、URL、header），用于会话绑定时写审计。 */
  externalServerNames: string[];
}

export interface ExternalMcpBindAudit {
  botId: string;
  taskId?: string;
  audit: (entry: AuditInput) => void;
}

interface CachedTurnMcpResolution {
  servers: McpServer[];
  fingerprint: RecordedExternalMcpFingerprint;
}

/** 仅保存 SHA-256 摘要（绝不留凭据明文）：用于热会话复用前检测外部 MCP 清单/凭据/策略是否漂移。 */
const pendingFingerprintByScope = new Map<string, RecordedExternalMcpFingerprint>();
const sessionFingerprintByKey = new Map<string, RecordedExternalMcpFingerprint>();

function setBounded<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= MAX_DROPPED_NOTICES && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function cloneMcpServers(servers: readonly McpServer[]): McpServer[] {
  return structuredClone([...servers]);
}

function hashExternalState(servers: readonly McpServer[], networkAllowed: boolean): string {
  return createHash('sha256')
    .update(JSON.stringify({ networkAllowed, servers }))
    .digest('hex');
}

function isNetworkAllowedForBot(botSecurity?: SecurityOverride): boolean {
  return effectiveRules(loadSecurityPolicy(), botSecurity).rules.network === 'allow';
}

function scopeKey(conversationId: string, agentId: string): string {
  return `${conversationId}\u0000${agentId}`;
}

function sessionKey(conversationId: string, agentId: string, sessionId: string): string {
  return `${conversationId}\u0000${agentId}\u0000${sessionId}`;
}

/**
 * 把本次建会话观测到的外部 MCP 指纹绑定到具体的 `(conversationId, agentId, sessionId)`；
 * 若处于 `network=allow` 且下发了外部 MCP，则写一条仅含服务名的 `db.audit`。
 */
export function bindExternalMcpFingerprint(
  conversationId: string,
  agentId: string,
  sessionId: string,
  auditCtx?: ExternalMcpBindAudit,
): void {
  if (!sessionId) return;
  const sKey = scopeKey(conversationId, agentId);
  const pending = pendingFingerprintByScope.get(sKey);
  if (!pending) return;
  pendingFingerprintByScope.delete(sKey);
  const key = sessionKey(conversationId, agentId, sessionId);
  const prev = sessionFingerprintByKey.get(key);
  setBounded(sessionFingerprintByKey, key, pending);
  if (
    auditCtx &&
    pending.networkAllowed &&
    pending.externalServerNames.length > 0 &&
    (!prev || prev.digest !== pending.digest || prev.networkAllowed !== pending.networkAllowed)
  ) {
    try {
      auditCtx.audit({
        botId: auditCtx.botId,
        conversationId,
        taskId: auditCtx.taskId ?? '',
        tool: `acp:${agentId}`,
        capability: 'network',
        decision: 'allow',
        detail: `外部 MCP 原生下发给 ACP 智能体（network=allow）：${pending.externalServerNames.join(', ')}`,
      });
    } catch (error) {
      log.warn(`recording external MCP audit for ${conversationId} failed:`, error);
    }
  }
}

/**
 * 在复用热会话之前比对 `network` 策略与外部 MCP 清单（含已解析 `${VAR}`）的 SHA-256 摘要；
 * 仅在有变更且驱逐成功后删除旧指纹，避免驱逐失败丢记录或 `mcp.json` 临时损坏时误驱逐。
 */
export async function evictIfExternalMcpDrifted(
  manager: { evictSession?: (agentId: string, sessionId: string, sessionScope?: string) => Promise<void> },
  conversationId: string,
  agentId: string,
  sessionId?: string,
  botSecurity?: SecurityOverride,
): Promise<boolean> {
  if (!sessionId || typeof manager.evictSession !== 'function') return false;
  const key = sessionKey(conversationId, agentId, sessionId);
  const recorded = sessionFingerprintByKey.get(key);
  if (!recorded) return false;
  const networkAllowed = isNetworkAllowedForBot(botSecurity);
  const current = resolveExternalMcpServers({
    supportsHttp: recorded.supportsHttp,
    networkAllowed,
    ...(recorded.configPath ? { configPath: recorded.configPath } : {}),
  });
  if (current.configUnreadable && networkAllowed === recorded.networkAllowed) return false;
  const currentDigest = hashExternalState(current.servers, networkAllowed);
  if (currentDigest === recorded.digest) return false;
  log.info(
    `外部 MCP 配置、凭据或 network 策略已变更，驱逐热会话以刷新下发：conversation=${conversationId} agent=${agentId} session=${sessionId}`,
  );
  await manager.evictSession(agentId, sessionId, conversationId);
  sessionFingerprintByKey.delete(key);
  return true;
}

function isExternalMcpNoticeText(text: string): boolean {
  if (text === EXTERNAL_MCP_RECOVERED_NOTE) return true;
  if (text.startsWith('当前安全策略禁止外部 MCP 原生下发')) return true;
  if (text.includes('个外部 MCP 服务未接入本次会话：')) return true;
  return false;
}

/** Look back through recent transcript pages for the newest external MCP notice across all categories. */
async function findRecentNoticeText(
  run: ActiveDirectConversation,
): Promise<string | undefined> {
  let cursor: Cursor | undefined;
  for (let page = 0; page < NOTICE_HISTORY_MAX_PAGES; page += 1) {
    const chunk = await run.conversation.entries(
      { order: 'descending' },
      NOTICE_HISTORY_PAGE_SIZE,
      cursor,
      ctx,
    );
    for (const record of chunk.items) {
      if (record.kind !== 'app.note') continue;
      const data = (record.data ?? {}) as { text?: unknown };
      const text = typeof data.text === 'string' ? data.text : '';
      if (isExternalMcpNoticeText(text)) return text;
    }
    if (!chunk.next) return undefined;
    cursor = chunk.next;
  }
  return undefined;
}

async function emitExternalMcpNotice(
  run: ActiveDirectConversation,
  conversationId: string,
  text: string,
): Promise<void> {
  const stored = droppedNoticeByConversation.get(conversationId);
  if (stored === text) return;
  if (stored === undefined) {
    try {
      const previous = await findRecentNoticeText(run);
      if (previous === text) {
        setBounded(droppedNoticeByConversation, conversationId, text);
        return;
      }
    } catch (error) {
      log.warn(`reading recent external MCP notices for ${conversationId} failed:`, error);
    }
  }
  try {
    await run.conversation.submit(
      { type: 'write', entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } } },
      ctx,
    );
    setBounded(droppedNoticeByConversation, conversationId, text);
  } catch (error) {
    log.warn(`writing external MCP notice for ${conversationId} failed:`, error);
  }
}

async function clearExternalMcpNotice(
  run: ActiveDirectConversation,
  conversationId: string,
): Promise<void> {
  const stored = droppedNoticeByConversation.get(conversationId);
  if (stored === '') return;
  if (stored === undefined) {
    let previous: string | undefined;
    try {
      previous = await findRecentNoticeText(run);
    } catch (error) {
      log.warn(`reading recent external MCP notices for ${conversationId} failed:`, error);
      return;
    }
    if (previous === undefined || previous === EXTERNAL_MCP_RECOVERED_NOTE) {
      setBounded(droppedNoticeByConversation, conversationId, '');
      return;
    }
  }
  try {
    await run.conversation.submit(
      {
        type: 'write',
        entry: { kind: 'app.note', data: { text: EXTERNAL_MCP_RECOVERED_NOTE, level: 'info', at: Date.now() } },
      },
      ctx,
    );
    setBounded(droppedNoticeByConversation, conversationId, '');
  } catch (error) {
    log.warn(`writing external MCP recovery notice for ${conversationId} failed:`, error);
  }
}

/**
 * 把「外部 MCP 未原生下发 / 被策略退回代理 / 之前提示已解除」写进会话（`app.note`）。
 * 同一份状态在同一会话只写一次；恢复正常（无 drop 且未阻断）时，若此前最近状态是异常则写一条恢复提示并标记为空串，
 * 确保重启后再出现相同异常能重新提示。
 * 配置临时损坏（`configUnreadable`）时状态未知，直接返回，不写提示也不改内存状态。
 */
async function noteExternalMcpNotice(
  run: ActiveDirectConversation,
  conversationId: string,
  input: {
    dropped: readonly DroppedExternalMcpServer[];
    networkBlocked?: boolean;
    networkBlockedCount?: number;
    configUnreadable?: boolean;
  },
): Promise<void> {
  if (input.configUnreadable) return;
  if (input.networkBlocked) {
    if ((input.networkBlockedCount ?? 0) === 0) {
      await clearExternalMcpNotice(run, conversationId);
      return;
    }
    const text =
      `当前安全策略禁止外部 MCP 原生下发（network 非 allow），已退回平台代理（共 ${input.networkBlockedCount} 个服务）。` +
      '这些服务仍可通过 platform_mcp_list / platform_mcp_call 使用。';
    await emitExternalMcpNotice(run, conversationId, text);
    return;
  }

  if (input.dropped.length === 0) {
    await clearExternalMcpNotice(run, conversationId);
    return;
  }
  const sortedDropped = [...input.dropped].sort((a, b) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    if (a.reason !== b.reason) return a.reason < b.reason ? -1 : 1;
    return 0;
  });
  const text =
    `${sortedDropped.length} 个外部 MCP 服务未接入本次会话：${formatDroppedExternalMcpServers(sortedDropped)}。` +
    '这些服务仍可通过 platform_mcp_list / platform_mcp_call 使用。';
  await emitExternalMcpNotice(run, conversationId, text);
}

/** 返回 `resolveMcpServers` 回调：`[...外部服务器（按名字排序）, 桥接服务器]`。 */
export function createTurnMcpServerResolver(
  run: ActiveDirectConversation,
  conversationId: string,
  bridge?: { stdio: McpServer; http: McpServer },
  configPath?: string,
  agentId?: string,
  options?: { botSecurity?: SecurityOverride },
): (init: InitializeResponse) => Promise<McpServer[]> {
  const cache = new Map<string, CachedTurnMcpResolution>();
  return async (init: InitializeResponse) => {
    const supportsHttp = supportsHttpMcp(init);
    const networkAllowed = isNetworkAllowedForBot(options?.botSecurity);
    const cacheKey = `${supportsHttp}:${networkAllowed}`;
    const cached = cache.get(cacheKey);
    if (cached) {
      if (agentId) {
        setBounded(pendingFingerprintByScope, scopeKey(conversationId, agentId), {
          ...cached.fingerprint,
          externalServerNames: [...cached.fingerprint.externalServerNames],
        });
      }
      return cloneMcpServers(cached.servers);
    }
    const composed = buildAcpSessionMcpServers({
      supportsHttp,
      networkAllowed,
      ...(bridge ? { bridge } : {}),
      ...(configPath ? { configPath } : {}),
    });
    const fingerprint: RecordedExternalMcpFingerprint = {
      supportsHttp,
      networkAllowed,
      digest: hashExternalState(composed.externalServers, networkAllowed),
      ...(configPath ? { configPath } : {}),
      externalServerNames: composed.externalServers.map((s) => s.name),
    };
    if (agentId) {
      setBounded(pendingFingerprintByScope, scopeKey(conversationId, agentId), {
        ...fingerprint,
        externalServerNames: [...fingerprint.externalServerNames],
      });
    }
    cache.set(cacheKey, { servers: cloneMcpServers(composed.servers), fingerprint });
    await noteExternalMcpNotice(run, conversationId, composed);
    return cloneMcpServers(composed.servers);
  };
}
