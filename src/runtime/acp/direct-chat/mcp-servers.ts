/**
 * ACP 会话的 `mcpServers` 组装器（`session/new` 与 `session/load` 时调用）+ 热会话配置漂移检测。
 *
 * 为什么单独一个文件：`turns.ts` 已经贴着单文件 800 行棘轮，这一块逻辑（配置读取、逐条过滤、
 * 把「没接上」写进会话、以及热会话外部 MCP 指纹比对与驱逐）放在这里才放得下，也不打扰主链路的可读性。
 *
 * 单次建会话里 `resolveMcpServers` 可能被调两次（`session/load` 失败后重试 `session/new`），
 * 所以结果按「agent 支不支持 http」缓存一次：一份 mcp.json 在同一次建会话内只读一遍。
 * 跨轮热会话复用时则由 {@link evictIfExternalMcpDrifted} 比对已解析外部清单的 SHA-256 指纹，
 * 配置或 `${VAR}` 凭据变更即驱逐旧热会话，避免旧凭据/清单长期漂移。
 *
 * 缓存的是**组装结果**，每次返回的是浅拷贝：manager 侧将来若在这份清单上原地 `push` / `filter`
 * （目前没有，但这属于调用方的自由），同一会话的下一轮也不会拿到被改过的数组。
 */
import { createHash } from 'node:crypto';
import type { InitializeResponse, McpServer } from '@agentclientprotocol/sdk/unstable';
import type { DroppedExternalMcpServer } from '../external-mcp-servers.js';
import {
  buildAcpSessionMcpServers,
  formatDroppedExternalMcpServers,
  resolveExternalMcpServers,
} from '../external-mcp-servers.js';
import { supportsHttpMcp } from '../protocol-options.js';
import { ctx, log } from './shared.js';
import type { ActiveDirectConversation } from './types.js';

/** 同一会话里同一份「外部 MCP 没接上」清单只提示一次，别每轮刷屏。 */
const droppedNoticeByConversation = new Map<string, string>();
const MAX_DROPPED_NOTICES = 500;

interface RecordedExternalMcpFingerprint {
  supportsHttp: boolean;
  digest: string;
  configPath?: string;
}

/** 仅保存 SHA-256 摘要（绝不留凭据明文）：用于热会话复用前检测外部 MCP 清单/凭据是否漂移。 */
const pendingFingerprintByScope = new Map<string, RecordedExternalMcpFingerprint>();
const sessionFingerprintByKey = new Map<string, RecordedExternalMcpFingerprint>();

function setBounded<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= MAX_DROPPED_NOTICES && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function hashServers(servers: readonly McpServer[]): string {
  return createHash('sha256').update(JSON.stringify(servers)).digest('hex');
}

function scopeKey(conversationId: string, agentId: string): string {
  return `${conversationId}\u0000${agentId}`;
}

function sessionKey(conversationId: string, agentId: string, sessionId: string): string {
  return `${conversationId}\u0000${agentId}\u0000${sessionId}`;
}

/** 把本次建会话观测到的外部 MCP 指纹绑定到具体的 `(conversationId, agentId, sessionId)`。 */
export function bindExternalMcpFingerprint(conversationId: string, agentId: string, sessionId: string): void {
  if (!sessionId) return;
  const sKey = scopeKey(conversationId, agentId);
  const pending = pendingFingerprintByScope.get(sKey);
  if (!pending) return;
  pendingFingerprintByScope.delete(sKey);
  setBounded(sessionFingerprintByKey, sessionKey(conversationId, agentId, sessionId), pending);
}

/**
 * 在复用热会话之前比对外部 MCP 清单（含已解析 `${VAR}`）的 SHA-256 摘要；
 * 仅在有变更时驱逐旧热会话，下一行 `runPrompt` 会用新配置重新建/载入会话。
 */
export async function evictIfExternalMcpDrifted(
  manager: { evictSession?: (agentId: string, sessionId: string, sessionScope?: string) => Promise<void> },
  conversationId: string,
  agentId: string,
  sessionId?: string,
): Promise<boolean> {
  if (!sessionId || typeof manager.evictSession !== 'function') return false;
  const key = sessionKey(conversationId, agentId, sessionId);
  const recorded = sessionFingerprintByKey.get(key);
  if (!recorded) return false;
  const current = resolveExternalMcpServers({
    supportsHttp: recorded.supportsHttp,
    ...(recorded.configPath ? { configPath: recorded.configPath } : {}),
  });
  const currentDigest = hashServers(current.servers);
  if (currentDigest === recorded.digest) return false;
  log.info(
    `外部 MCP 配置或凭据已变更，驱逐热会话以刷新下发：conversation=${conversationId} agent=${agentId} session=${sessionId}`,
  );
  sessionFingerprintByKey.delete(key);
  await manager.evictSession(agentId, sessionId, conversationId);
  return true;
}

function droppedSignature(dropped: readonly DroppedExternalMcpServer[]): string {
  return dropped
    .map((d) => `${d.name}:${d.reason}`)
    .sort()
    .join(',');
}

/**
 * 把「哪些外部 MCP 没接上、为什么」写进会话（`app.note`，与「已停止外部 ACP 智能体执行」同一种行）。
 *
 * 只在日志里说是不够的：用户会奇怪「配了 MCP 怎么没工具」。日志那一句在 `external-mcp-servers`
 * 模块里（`log.warn`），这里负责让同一个事实在会话里也可见，同一份清单同一会话只写一条。
 */
async function noteDroppedExternalMcpServers(
  run: ActiveDirectConversation,
  conversationId: string,
  dropped: readonly DroppedExternalMcpServer[],
): Promise<void> {
  if (dropped.length === 0) return;
  const signature = droppedSignature(dropped);
  if (droppedNoticeByConversation.get(conversationId) === signature) return;
  if (droppedNoticeByConversation.size >= MAX_DROPPED_NOTICES) droppedNoticeByConversation.clear();
  droppedNoticeByConversation.set(conversationId, signature);
  const text =
    `${dropped.length} 个外部 MCP 服务未接入本次会话：${formatDroppedExternalMcpServers(dropped)}。` +
    '这些服务仍可通过 platform_mcp_list / platform_mcp_call 使用。';
  try {
    await run.conversation.submit(
      { type: 'write', entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } } },
      ctx,
    );
  } catch (error) {
    log.warn(`writing dropped external MCP notice for ${conversationId} failed:`, error);
  }
}


/** 返回 `resolveMcpServers` 回调：`[...外部服务器（按名字排序）, 桥接服务器]`。 */
export function createTurnMcpServerResolver(
  run: ActiveDirectConversation,
  conversationId: string,
  bridge?: { stdio: McpServer; http: McpServer },
  configPath?: string,
  agentId?: string,
): (init: InitializeResponse) => Promise<McpServer[]> {
  const cache = new Map<boolean, McpServer[]>();
  return async (init: InitializeResponse) => {
    const supportsHttp = supportsHttpMcp(init);
    const cached = cache.get(supportsHttp);
    if (cached) return [...cached];
    const composed = buildAcpSessionMcpServers({
      supportsHttp,
      ...(bridge ? { bridge } : {}),
      ...(configPath ? { configPath } : {}),
    });
    if (agentId) {
      // 仅对外部服务器算指纹（不含桥接动态端口/令牌），避免桥接变化误驱逐热会话。
      const externalOnly = bridge ? composed.servers.slice(0, -1) : composed.servers;
      setBounded(pendingFingerprintByScope, scopeKey(conversationId, agentId), {
        supportsHttp,
        digest: hashServers(externalOnly),
        ...(configPath ? { configPath } : {}),
      });
    }
    cache.set(supportsHttp, composed.servers);
    await noteDroppedExternalMcpServers(run, conversationId, composed.dropped);
    return [...composed.servers];
  };
}
