/**
 * 每一轮 ACP 会话的 `mcpServers` 组装器（`session/new` 与 `session/load` 都会用到）。
 *
 * 为什么单独一个文件：`turns.ts` 已经贴着单文件 800 行棘轮，这一块逻辑（配置读取、逐条过滤、
 * 把「没接上」写进会话）放在这里才放得下，也不打扰主链路的可读性。
 *
 * 一次会话里 `resolveMcpServers` 可能被调两次（`session/load` 失败后重试 `session/new`），
 * 所以结果按「agent 支不支持 http」缓存一次：一份 mcp.json 一轮只读一遍。
 *
 * 缓存的是**组装结果**，每次返回的是浅拷贝：manager 侧将来若在这份清单上原地 `push` / `filter`
 * （目前没有，但这属于调用方的自由），同一会话的下一轮也不会拿到被改过的数组。
 */
import type { InitializeResponse, McpServer } from '@agentclientprotocol/sdk/unstable';
import type { DroppedExternalMcpServer } from '../external-mcp-servers.js';
import {
  buildAcpSessionMcpServers,
  formatDroppedExternalMcpServers,
} from '../external-mcp-servers.js';
import { supportsHttpMcp } from '../protocol-options.js';
import { ctx, log } from './shared.js';
import type { ActiveDirectConversation } from './types.js';

/** 同一会话里同一份「外部 MCP 没接上」清单只提示一次，别每轮刷屏。 */
const droppedNoticeByConversation = new Map<string, string>();
const MAX_DROPPED_NOTICES = 500;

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
    cache.set(supportsHttp, composed.servers);
    await noteDroppedExternalMcpServers(run, conversationId, composed.dropped);
    return [...composed.servers];
  };
}
