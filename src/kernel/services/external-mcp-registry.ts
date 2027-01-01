import { BUILTIN_EXTERNAL_MCP_TOOL_NAMES } from '../../contracts/external-mcp.js';
import { createLogger } from '../../log.js';
import { assertValidKernelToolName } from '../host/loader-utils.js';
import type { KernelExternalMcpHostTools } from './external-mcp-host-tools.js';

const log = createLogger('kernel-external-mcp');

const UNBOUND_HOST_TOOLS = new Proxy({} as KernelExternalMcpHostTools, {
  get(_target, prop) {
    if (prop === 'then' || typeof prop === 'symbol') return undefined;
    throw new Error(`KernelExternalMcpService.hostTools.${String(prop)} is not bound`);
  },
});

const RESERVED_EXTERNAL_MCP_TOOL_NAMES = new Set<string>(BUILTIN_EXTERNAL_MCP_TOOL_NAMES);

export interface ExternalMcpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ExternalMcpToolCallContext {
  clientId: string;
  sourceId: string;
}

export type ExternalMcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface ExternalMcpToolResult {
  text?: string;
  content?: ExternalMcpContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  /** Policy decision for `db.audit` (`'deny'` for policy/guard rejections; defaults to `'allow'` when executed). */
  auditDecision?: 'allow' | 'deny';
  /** Optional non-sensitive target summary appended to `db.audit.detail` (stripped before returning over MCP). */
  auditDetail?: string;
}

export interface ExternalMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: ExternalMcpToolAnnotations;
}

export interface KernelExternalMcpToolRegistration {
  pluginId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Defaults to `'write'` (fail-closed) when omitted. */
  risk?: 'read' | 'write';
  annotations?: ExternalMcpToolAnnotations;
  /** Optional dynamic visibility predicate for `tools/list` and `tools/call`. Throwing fails closed (hidden). */
  isVisible?: (context: ExternalMcpToolCallContext) => boolean;
  execute: (args: Record<string, unknown>, context: ExternalMcpToolCallContext) => Promise<ExternalMcpToolResult>;
}

interface StoredExternalMcpTool extends KernelExternalMcpToolRegistration {
  risk: 'read' | 'write';
  annotations?: ExternalMcpToolAnnotations;
}

export type ExternalMcpCallOutcome =
  | { found: false }
  | {
      found: true;
      pluginId: string;
      risk: 'read' | 'write';
      result: ExternalMcpToolResult;
    };

function cloneAnnotations(raw: ExternalMcpToolAnnotations | undefined): ExternalMcpToolAnnotations | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: ExternalMcpToolAnnotations = {};
  if (typeof raw.title === 'string' && raw.title.trim()) out.title = raw.title.trim();
  if (typeof raw.readOnlyHint === 'boolean') out.readOnlyHint = raw.readOnlyHint;
  if (typeof raw.destructiveHint === 'boolean') out.destructiveHint = raw.destructiveHint;
  if (typeof raw.idempotentHint === 'boolean') out.idempotentHint = raw.idempotentHint;
  if (typeof raw.openWorldHint === 'boolean') out.openWorldHint = raw.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
}

function checkVisible(tool: StoredExternalMcpTool, context: ExternalMcpToolCallContext): boolean {
  if (!tool.isVisible) return true;
  try {
    return tool.isVisible(context) === true;
  } catch (error) {
    log.warn(`kernel external MCP tool '${tool.pluginId}/${tool.name}' isVisible threw; hiding tool`, error);
    return false;
  }
}

/**
 * Dynamic external MCP (`POST /mcp`) tool registry for Cordis Kernel Plugins.
 *
 * Mirrors `KernelAcpService`: rejects reserved core tool names and duplicate registrations,
 * defaults risk to `'write'` (fail-closed), fences visibility errors closed, and tracks
 * plugin ownership for automatic cleanup on unload/reload/timeout.
 */
export class KernelExternalMcpService {
  readonly hostTools: KernelExternalMcpHostTools;
  private readonly tools = new Map<string, StoredExternalMcpTool>();

  constructor(hostTools?: KernelExternalMcpHostTools) {
    this.hostTools = hostTools ?? UNBOUND_HOST_TOOLS;
  }

  registerTool(input: KernelExternalMcpToolRegistration): () => void {
    const name = assertValidKernelToolName(input.pluginId, input.name, RESERVED_EXTERNAL_MCP_TOOL_NAMES);
    const existing = this.tools.get(name);
    if (existing) {
      throw new Error(
        `Kernel plugin '${input.pluginId}' cannot register external MCP tool '${name}': already registered by '${existing.pluginId}'`,
      );
    }

    const stored: StoredExternalMcpTool = {
      ...input,
      name,
      risk: input.risk === 'read' ? 'read' : 'write',
      annotations: cloneAnnotations(input.annotations),
    };
    this.tools.set(name, stored);

    return () => {
      if (this.tools.get(name) === stored) {
        this.tools.delete(name);
      }
    };
  }

  removePlugin(pluginId: string): void {
    for (const [name, tool] of Array.from(this.tools.entries())) {
      if (tool.pluginId === pluginId) {
        this.tools.delete(name);
      }
    }
  }

  hasTool(name: string): boolean {
    return this.tools.has(name);
  }

  toolsOf(pluginId: string): Array<{ name: string; risk: 'read' | 'write' }> {
    const out: Array<{ name: string; risk: 'read' | 'write' }> = [];
    for (const tool of this.tools.values()) {
      if (tool.pluginId === pluginId) {
        out.push({ name: tool.name, risk: tool.risk });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  listToolDefinitions(context: ExternalMcpToolCallContext): ExternalMcpToolDefinition[] {
    const out: ExternalMcpToolDefinition[] = [];
    const sorted = [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const tool of sorted) {
      if (!checkVisible(tool, context)) continue;
      out.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.annotations ? { annotations: { ...tool.annotations } } : {}),
      });
    }
    return out;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    context: ExternalMcpToolCallContext,
  ): Promise<ExternalMcpCallOutcome> {
    const tool = this.tools.get(name);
    if (!tool || !checkVisible(tool, context)) {
      return { found: false };
    }
    try {
      const result = await tool.execute(args, context);
      return {
        found: true,
        pluginId: tool.pluginId,
        risk: tool.risk,
        result,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        found: true,
        pluginId: tool.pluginId,
        risk: tool.risk,
        result: {
          text: `Kernel external MCP tool error (${tool.pluginId}/${tool.name}): ${message}`,
          isError: true,
          auditDecision: 'allow',
        },
      };
    }
  }
}
