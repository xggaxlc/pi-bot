import { toLlmContent } from '@earendil-works/pi-mcp';
import { McpOAuthAuthorizationRequiredError } from '@earendil-works/pi-mcp/oauth';
import {
  OAUTH_REQUIRED_MESSAGE,
  formatMcpErrorMessage,
  loadMcpConfig,
  sanitizeMcpToolName,
} from '../../../domain/mcp-config.js';
import type { BotConfig } from '../../../domain/types.js';
import { wrapLlmBlocks } from '../../../security/external-content.js';
import { globalMcpManager, mcpTools } from '../../mcp-manager/service.js';
import { awaitBridgeToolApproval, toBridgeToolResult, type BridgeApprovalDeps } from '../bridge-approval.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';

const MAX_LISTED_TOOLS = 40;
const MAX_SCHEMA_JSON_CHARS = 2400;

export const PLATFORM_MCP_BRIDGE_TOOL_NAMES = new Set([
  'platform_mcp_list',
  'platform_mcp_call',
]);

export function isPlatformMcpBridgeTool(toolName: string): boolean {
  return PLATFORM_MCP_BRIDGE_TOOL_NAMES.has(toolName);
}

function resolveSchemaForTool(
  serverName: string,
  toolName: string,
  fallbackSchema?: unknown,
): Record<string, unknown> | undefined {
  if (fallbackSchema && typeof fallbackSchema === 'object' && !Array.isArray(fallbackSchema)) {
    return fallbackSchema as Record<string, unknown>;
  }
  const sanitized = sanitizeMcpToolName(serverName, toolName);
  const reg = mcpTools.find((entry) => entry.name === sanitized);
  if (reg?.parameters && typeof reg.parameters === 'object' && !Array.isArray(reg.parameters)) {
    return reg.parameters as Record<string, unknown>;
  }
  return undefined;
}

function clipSchemaText(schema: Record<string, unknown>): string {
  try {
    const raw = JSON.stringify(schema);
    return raw.length > MAX_SCHEMA_JSON_CHARS ? `${raw.slice(0, MAX_SCHEMA_JSON_CHARS)}…（schema 已截断）` : raw;
  } catch {
    return '{}';
  }
}

export async function runPlatformMcpListTool(
  deps: BridgeApprovalDeps,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const manager = deps.options.mcpManager ?? globalMcpManager;
  const config = loadMcpConfig(deps.options.mcpConfigPath);
  const serverFilter = typeof args.server === 'string' ? args.server.trim() : '';
  const queryFilter = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const includeSchema = args.includeSchema !== false;

  const names = new Set<string>();
  for (const [name, cfg] of Object.entries(config.mcpServers ?? {})) {
    if (cfg && typeof cfg === 'object' && cfg.enabled !== false) names.add(name);
  }
  for (const { name } of manager.listClients()) {
    names.add(name);
  }

  const orderedNames = [...names].sort((a, b) => a.localeCompare(b));
  const selectedNames = serverFilter ? orderedNames.filter((n) => n === serverFilter) : orderedNames;

  if (selectedNames.length === 0) {
    return {
      text: serverFilter
        ? `未找到已启用或已连接的外部 MCP 服务「${serverFilter}」。`
        : '（平台当前未配置任何已启用的外部 MCP 服务）',
    };
  }

  const sections: string[] = [];
  let totalListedTools = 0;
  let truncated = false;

  for (const serverName of selectedNames) {
    const client = manager.getClient(serverName);
    const needsSignIn = manager.needsSignIn(serverName);
    const err = manager.getServerError(serverName);

    if (!client) {
      const state = needsSignIn ? OAUTH_REQUIRED_MESSAGE : err ? `未连接（${err}）` : '未连接';
      sections.push(`## ${serverName} [${state}]`);
      continue;
    }

    const baseTools = manager.getServerTools(serverName) as Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
    }>;

    // 注入 fake client 且未调 setServerInfo 时，按需尝试读取 listTools()
    let toolList = baseTools;
    if (toolList.length === 0 && typeof client.listTools === 'function' && includeSchema) {
      try {
        const listed = await client.listTools();
        if (Array.isArray(listed)) {
          toolList = listed.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          }));
        }
      } catch {
        // 保持空列表，避免阻塞其它服务
      }
    }

    const matched = queryFilter
      ? toolList.filter(
          (t) =>
            t.name.toLowerCase().includes(queryFilter) ||
            (t.description ?? '').toLowerCase().includes(queryFilter),
        )
      : toolList;

    if (queryFilter && matched.length === 0) continue;

    const lines: string[] = [`## ${serverName} [已连接，${matched.length} 个工具]`];
    for (const tool of matched) {
      if (totalListedTools >= MAX_LISTED_TOOLS) {
        truncated = true;
        break;
      }
      totalListedTools += 1;
      const desc = tool.description?.trim().replace(/\s+/g, ' ');
      lines.push(`- \`${tool.name}\`${desc ? `：${desc.slice(0, 200)}` : ''}`);
      if (includeSchema) {
        const schema = resolveSchemaForTool(serverName, tool.name, tool.inputSchema);
        if (schema) {
          lines.push(`  schema: ${clipSchemaText(schema)}`);
        }
      }
    }
    sections.push(lines.join('\n'));
    if (truncated) break;
  }

  if (sections.length === 0) {
    return { text: `（未找到匹配「${queryFilter}」的外部 MCP 工具）` };
  }
  if (truncated) {
    sections.push(`提示：已达到单次列出上限 ${MAX_LISTED_TOOLS} 个工具；请传 \`server\` 或 \`query\` 缩小范围。`);
  }
  return { text: sections.join('\n\n') };
}

export async function runPlatformMcpCallTool(
  deps: BridgeApprovalDeps,
  context: AcpBridgeSessionContext,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const services = deps.getServices();
  if (!services) {
    return { text: 'Error: 平台服务尚未就绪', isError: true };
  }

  const serverName = typeof args.server === 'string' ? args.server.trim() : '';
  const toolName = typeof args.tool === 'string' ? args.tool.trim() : '';
  if (!serverName) {
    return { text: 'Error: server 必填（请先用 platform_mcp_list 查询可用外部 MCP 服务）', isError: true };
  }
  if (!toolName) {
    return { text: 'Error: tool 必填（请先用 platform_mcp_list 查询工具名）', isError: true };
  }
  let callArgs: Record<string, unknown> = {};
  if (args.arguments !== undefined) {
    if (!args.arguments || typeof args.arguments !== 'object' || Array.isArray(args.arguments)) {
      return { text: 'Error: arguments 必须是 JSON 对象', isError: true };
    }
    callArgs = args.arguments as Record<string, unknown>;
  }

  const manager = deps.options.mcpManager ?? globalMcpManager;
  if (manager.needsSignIn(serverName)) {
    return { text: OAUTH_REQUIRED_MESSAGE, isError: true };
  }
  const client = manager.getClient(serverName);
  if (!client) {
    const err = manager.getServerError(serverName);
    return {
      text: err
        ? `外部 MCP 服务「${serverName}」当前未连接：${err}`
        : `外部 MCP 服务「${serverName}」未连接或未启用（请先用 platform_mcp_list 检查状态）`,
      isError: true,
    };
  }

  const approval = await awaitBridgeToolApproval({
    deps,
    services,
    context,
    toolName: 'platform_mcp_call',
    args,
    label: '外部 MCP 调用',
  });
  if (approval.ok === false) return approval.result;

  const isTurnAborted = () =>
    Boolean(deps.isTurnAborted?.(context.conversationId) || deps.getTurnAbort?.(context.conversationId)?.aborted);
  if (isTurnAborted()) {
    return { text: '本轮已中止，外部 MCP 调用未执行。', isError: true };
  }

  try {
    const activeClient = manager.getClient(serverName) ?? client;
    const timeoutMs = manager.getCallTimeoutMs(serverName);
    const result = await activeClient.callTool(
      toolName,
      callArgs,
      timeoutMs !== undefined ? { timeoutMs } : undefined,
    );
    const output = toLlmContent(result);
    const wrapped = wrapLlmBlocks(output, {
      source: 'mcp',
      attrs: { server: serverName, tool: toolName },
    });

    services.db?.audit?.({
      botId: bot.id,
      conversationId: context.conversationId,
      tool: 'platform_mcp_call',
      capability: approval.verdict.capability === 'none' ? 'network' : approval.verdict.capability,
      decision: 'allow',
      detail: `${approval.approvalSource}：[mcp:${serverName}/${toolName}]`,
    });

    if (wrapped.length === 0) {
      return { text: '(empty result)', ...(result.isError ? { isError: true } : {}) };
    }
    return toBridgeToolResult(wrapped, Boolean(result.isError));
  } catch (error) {
    if (error instanceof McpOAuthAuthorizationRequiredError) {
      manager.markNeedsSignIn(serverName, true);
    }
    const message = formatMcpErrorMessage(error, manager.getServerResolvedSecrets(serverName));
    return { text: `MCP tool error: ${message}`, isError: true };
  }
}
