import type {
  ExternalMcpContentBlock,
  ExternalMcpToolResult,
  KernelExternalMcpService,
} from '../kernel/external-mcp-registry.js';
import { buildExternalMcpToolDefinitions } from './external-mcp-tools.js';

export interface ExternalMcpAuditWriter {
  audit?(entry: {
    botId: string;
    conversationId?: string | null;
    taskId?: string | null;
    tool: string;
    capability: string;
    decision: 'allow' | 'deny' | 'ask' | 'allowed' | 'denied' | 'expired';
    detail?: string;
  }): void;
}

export interface ExternalMcpCallToolResult {
  content: ExternalMcpContentBlock[];
  isError: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface ExternalMcpDispatchScope {
  clientId: string;
  sourceId: string;
}

function normalizePluginResult(result: ExternalMcpToolResult): ExternalMcpCallToolResult {
  const blocks: ExternalMcpContentBlock[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block.type === 'text' && typeof block.text === 'string') {
        blocks.push({ type: 'text', text: block.text });
      } else if (
        block.type === 'image' &&
        typeof block.data === 'string' &&
        typeof block.mimeType === 'string'
      ) {
        blocks.push({ type: 'image', data: block.data, mimeType: block.mimeType });
      }
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: typeof result.text === 'string' ? result.text : '' });
  }
  return {
    content: blocks,
    isError: Boolean(result.isError),
    ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
  };
}

/** Merge the 8 core external MCP tools with all currently visible kernel-plugin tools. */
export function listAllExternalMcpTools(
  registry: KernelExternalMcpService | undefined,
  scope: ExternalMcpDispatchScope,
): Array<Record<string, unknown>> {
  const builtIn = buildExternalMcpToolDefinitions();
  if (!registry) return builtIn;
  const pluginTools = registry.listToolDefinitions({
    clientId: scope.clientId,
    sourceId: scope.sourceId,
  });
  return [
    ...builtIn,
    ...pluginTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    })),
  ];
}

/** Execute a kernel-plugin external MCP tool and write a non-sensitive audit entry. */
export async function dispatchPluginExternalMcpTool(input: {
  registry: KernelExternalMcpService | undefined;
  db: ExternalMcpAuditWriter;
  name: string;
  args: Record<string, unknown>;
  scope: ExternalMcpDispatchScope;
}): Promise<{ found: false } | { found: true; result: ExternalMcpCallToolResult }> {
  if (!input.registry) return { found: false };
  const outcome = await input.registry.callTool(input.name, input.args, {
    clientId: input.scope.clientId,
    sourceId: input.scope.sourceId,
  });
  if (!outcome.found) return { found: false };

  const callResult = normalizePluginResult(outcome.result);
  try {
    input.db.audit?.({
      botId: input.scope.sourceId,
      conversationId: null,
      taskId: null,
      tool: input.name,
      capability: outcome.risk === 'read' ? 'extension.tool.read' : 'extension.tool.write',
      decision: callResult.isError ? 'deny' : 'allow',
      detail: `external-mcp plugin=${outcome.pluginId} client=${input.scope.clientId}`,
    });
  } catch {
    // Audit write failures must not obscure the tool result.
  }
  return { found: true, result: callResult };
}
