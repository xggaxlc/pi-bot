import path from 'node:path';
import { PATHS } from '../../../config.js';
import { loadAcpConfig } from '../../../domain/acp-config.js';
import { resolveCanonicalPath } from '../../../domain/path-normalize.js';
import type { BotConfig } from '../../../domain/types.js';
import { createLogger } from '../../../log.js';
import { createBotCommPlugin } from '../../../plugins/bot-comm.js';
import { isEqualOrChild } from '../../acp/direct-chat/shared.js';
import type { PluginServices } from '../../services.js';
import { buildBridgeToolApi, executePluginTool } from '../plugin-adapter.js';
import type { BridgeToolResult } from '../types.js';

const log = createLogger('acp-platform-bridge');

export async function resolveAcpWorkspaceRoot(
  services: PluginServices,
  bot: BotConfig,
  conversationId: string,
  acpConfigPath?: string,
): Promise<string> {
  return (
    (await threadSendFileRoot(services, conversationId)) ??
    acpSendFileRoot(bot, acpConfigPath) ??
    services.store.resolveCwd(bot)
  );
}

export async function runSendFileTool(
  services: PluginServices,
  bot: BotConfig,
  conversationId: string,
  args: Record<string, unknown>,
  acpConfigPath?: string,
): Promise<BridgeToolResult> {
  // 相对路径根优先级：线程显式 cwd（Swarm worktree 成员的 worktree）> `acpAgents[<id>].cwd` > Bot 工作区。
  const root = (await threadSendFileRoot(services, conversationId)) ?? acpSendFileRoot(bot, acpConfigPath);
  const result = await services.sendFile({
    botId: bot.id,
    conversationId,
    rawPath: typeof args.path === 'string' ? args.path.trim() : '',
    caption: typeof args.caption === 'string' ? args.caption : undefined,
    // 相对路径跟着外部智能体的 cwd 走（它刚写下的文件就在那儿），否则按工作区。
    ...(root ? { root } : {}),
  });
  return { text: result.message, isError: !result.ok };
}

/**
 * 线程显式 `cwd`（如 Swarm worktree 成员的独立 worktree）：ACP 进程的 cwd 就是它，刚写的 `report.md` 在那边。
 * `services.whoIs` 返回的就是 AppThread 文档（含可选 `cwd`），读不到就退回 `acpSendFileRoot`。
 */
async function threadSendFileRoot(services: PluginServices, conversationId: string): Promise<string | undefined> {
  try {
    if (typeof services.whoIs !== 'function') return undefined;
    const who = await services.whoIs(conversationId);
    const thread = who?.thread as unknown as { cwd?: unknown } | undefined;
    const raw = typeof thread?.cwd === 'string' ? thread.cwd.trim() : '';
    return safeAcpRoot(raw, 'thread cwd');
  } catch (err) {
    log.warn(`resolving thread cwd for ${conversationId} failed; send_file falls back to ACP cwd`, err);
    return undefined;
  }
}

/**
 * `send_file` 相对路径的根（P2）：`acpAgents[<id>].cwd` 与智能体自己的 cwd 一致；没配就用工作区。
 *
 * 配到平台数据目录里就退回工作区：那里的 cwd 只可能是本 Bot 自己的工作区（direct-chat 那一层已经拦掉了别的），
 * 两个值本来就一样；真配成 `secrets/`、`bots/`、`runtime.db` 所在目录的，也不该因为一句“投递文件”被读到底。
 */
function acpSendFileRoot(bot: BotConfig, acpConfigPath?: string): string | undefined {
  const agentId = bot.acpAgentId?.trim();
  if (!agentId) return undefined;
  const configured = loadAcpConfig(acpConfigPath).acpAgents?.[agentId]?.cwd?.trim();
  return safeAcpRoot(configured, 'agent cwd');
}

/** 同一个安全边界：落在平台数据目录（`PATHS.data`，含软链真实路径与平台大小写变体）里的根一律不采用。 */
function safeAcpRoot(raw: string | undefined, label: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const resolved = path.resolve(trimmed);
  const canonicalCandidate = resolveCanonicalPath(trimmed);
  const rawDataRoot = path.resolve(PATHS.data);
  const canonicalDataRoot = resolveCanonicalPath(PATHS.data);
  if (
    isEqualOrChild(resolved, rawDataRoot) ||
    isEqualOrChild(resolved, canonicalDataRoot) ||
    isEqualOrChild(canonicalCandidate, rawDataRoot) ||
    isEqualOrChild(canonicalCandidate, canonicalDataRoot)
  ) {
    log.warn(`ACP ${label} points inside the platform data directory; send_file falls back to the bot workspace`);
    return undefined;
  }
  return resolved;
}

export async function runSendMessageTool(
  services: PluginServices,
  fromBotId: string,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  // ACP 桥历来默认 followUp（原生工具默认 steer）；显式传入归一化后的 mode 后委托原生实现。
  const normalizedArgs: Record<string, unknown> = {
    ...args,
    mode: args.mode === 'steer' ? 'steer' : 'followUp',
  };
  const wrappedServices: PluginServices =
    typeof services.whoIs === 'function'
      ? services
      : ({
          ...services,
          whoIs: async () => ({
            bot: { id: fromBotId },
            thread: { botId: fromBotId, kind: 'dm', taskId: '' },
          }),
        } as unknown as PluginServices);
  return await executePluginTool({
    plugin: createBotCommPlugin(wrappedServices),
    toolName: 'send_message',
    args: normalizedArgs,
    api: buildBridgeToolApi({ conversationId }),
    validate: true,
  });
}

export async function runReportToUserTool(
  services: PluginServices,
  fromBotId: string,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const normalized: Record<string, unknown> = {
    ...args,
    kind: args.kind === '' || args.kind === undefined ? 'progress' : args.kind,
  };
  return await executePluginTool({
    plugin: createBotCommPlugin(services),
    toolName: 'report_to_user',
    args: normalized,
    api: buildBridgeToolApi({
      conversationId,
      thread: { botId: fromBotId, kind: 'task', taskId: '' },
    }),
    validate: true,
  });
}
