import type {
  ExternalMcpContentBlock,
  ExternalMcpToolResult,
  KernelExternalMcpService,
} from '../../kernel/services/external-mcp-registry.js';
import { redactSecretsInText, sliceRedactedHead } from '../acp/output-sanitize.js';
import { buildExternalMcpToolDefinitions } from './tools.js';

const SHELL_SECRET_ASSIGN_RE =
  /(^|[\s;])([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS|PWD|CRED|AUTH)[A-Z0-9_]*)=('[^']*'|"[^"]*"|[^\s;'"]+)/gi;
const MAX_AUDIT_DETAIL_CHARS = 240;

function sanitizeAuditDetail(raw: string | undefined): string {
  if (!raw) return '';
  // Strip control characters and collapse newlines/whitespace into single spaces.
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : raw[i]!;
  }
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  cleaned = cleaned.replace(SHELL_SECRET_ASSIGN_RE, '$1$2=[已脱敏]');
  cleaned = redactSecretsInText(cleaned);
  if (cleaned.length <= MAX_AUDIT_DETAIL_CHARS) return cleaned;
  return `${sliceRedactedHead(cleaned, MAX_AUDIT_DETAIL_CHARS)}…`;
}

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
  const decision: 'allow' | 'deny' = outcome.result.auditDecision === 'deny' ? 'deny' : 'allow';
  const outcomeTag = decision === 'deny' ? 'denied' : callResult.isError ? 'error' : 'ok';
  const targetDetail = sanitizeAuditDetail(outcome.result.auditDetail);
  const detail = `external-mcp plugin=${outcome.pluginId} client=${input.scope.clientId} outcome=${outcomeTag}${targetDetail ? ` ${targetDetail}` : ''}`;
  try {
    input.db.audit?.({
      botId: input.scope.sourceId,
      conversationId: null,
      taskId: null,
      tool: input.name,
      capability: outcome.risk === 'read' ? 'extension.tool.read' : 'extension.tool.write',
      decision,
      detail,
    });
  } catch {
    // Audit write failures must not obscure the tool result.
  }
  return { found: true, result: callResult };
}
