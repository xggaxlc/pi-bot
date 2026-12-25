import { KNOWN_PLATFORM_TOOL_NAMES } from '../runtime/acp/tool-mapping.js';
import type {
  AcpBridgeSessionContext,
  AcpBridgeSessionKind,
  BridgeToolResult,
  McpToolDef,
} from '../runtime/acp-platform-bridge/types.js';
import { assertValidKernelToolName } from './loader-utils.js';

export interface KernelAcpToolRegistration {
  pluginId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Defaults to `'write'` (fail-closed) when omitted. */
  risk?: 'read' | 'write';
  /** Defaults to `['dm']` when omitted. */
  sessionKinds?: readonly AcpBridgeSessionKind[];
  execute: (args: Record<string, unknown>, context: AcpBridgeSessionContext) => Promise<BridgeToolResult>;
}

interface StoredAcpTool extends Omit<KernelAcpToolRegistration, 'sessionKinds'> {
  risk: 'read' | 'write';
  sessionKinds: ReadonlySet<AcpBridgeSessionKind>;
}

export interface KernelAcpApprovalOutcome {
  ok: true;
  approvalSource: string;
  capability: string;
}

/**
 * Dynamic ACP Platform Bridge tool registry for Cordis Kernel Plugins.
 *
 * Keeps zero runtime imports from `src/runtime/*`: approval evaluation is supplied
 * by the bridge dispatcher through `approveTool` so kernel tools always flow through
 * the unified `evaluateCall` / `extension.tool.{read,write}` gate and audit log.
 */
export class KernelAcpService {
  private isEnabledForBot: (pluginId: string, botId: string) => boolean = () => true;
  private readonly tools = new Map<string, StoredAcpTool>();

  bindVisibility(isEnabledForBot: (pluginId: string, botId: string) => boolean): void {
    this.isEnabledForBot = isEnabledForBot;
  }

  registerTool(input: KernelAcpToolRegistration): () => void {
    const name = assertValidKernelToolName(input.pluginId, input.name, KNOWN_PLATFORM_TOOL_NAMES);
    const existing = this.tools.get(name);
    if (existing) {
      throw new Error(
        `Kernel plugin '${input.pluginId}' cannot register ACP tool '${name}': already registered by '${existing.pluginId}'`,
      );
    }

    const stored: StoredAcpTool = {
      ...input,
      name,
      risk: input.risk === 'read' ? 'read' : 'write',
      sessionKinds: new Set<AcpBridgeSessionKind>(
        input.sessionKinds && input.sessionKinds.length > 0 ? input.sessionKinds : ['dm'],
      ),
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

  hasTool(toolName: string): boolean {
    return this.tools.has(toolName);
  }

  toolRiskOf(toolName: string): 'read' | 'write' | undefined {
    return this.tools.get(toolName)?.risk;
  }

  listToolsForContext(context: AcpBridgeSessionContext): McpToolDef[] {
    const out: McpToolDef[] = [];
    const sorted = [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const tool of sorted) {
      if (!tool.sessionKinds.has(context.sessionKind)) continue;
      if (!this.isEnabledForBot(tool.pluginId, context.botId)) continue;
      out.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        _meta: { 'antigravity/alwaysLoad': true },
      });
    }
    return out;
  }

  toolsOf(pluginId: string): Array<{ name: string; risk: 'read' | 'write' }> {
    const out: Array<{ name: string; risk: 'read' | 'write' }> = [];
    for (const tool of this.tools.values()) {
      if (tool.pluginId === pluginId) out.push({ name: tool.name, risk: tool.risk });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async dispatchTool(input: {
    context: AcpBridgeSessionContext;
    toolName: string;
    args: Record<string, unknown>;
    approve: (label: string) => Promise<{ ok: true; approvalSource: string; capability: string } | { ok: false; result: BridgeToolResult }>;
    audit?: (entry: {
      botId: string;
      conversationId: string;
      tool: string;
      capability: string;
      decision: 'allow';
      detail: string;
    }) => void;
  }): Promise<BridgeToolResult> {
    const tool = this.tools.get(input.toolName);
    if (!tool) {
      return { text: `Error: 未知内核插件工具 ${input.toolName}`, isError: true };
    }
    if (!this.isEnabledForBot(tool.pluginId, input.context.botId)) {
      return { text: `Error: 插件 '${tool.pluginId}' 未对当前智能体启用`, isError: true };
    }
    if (!tool.sessionKinds.has(input.context.sessionKind)) {
      return {
        text: `Error: 当前会话（${input.context.sessionKind}）不支持调用插件工具 ${tool.name}`,
        isError: true,
      };
    }

    const label = `内核插件工具 ${tool.pluginId}/${tool.name}`;
    const approved = await input.approve(label);
    if (!approved.ok) return approved.result;

    try {
      const result = await tool.execute(input.args, input.context);
      input.audit?.({
        botId: input.context.botId,
        conversationId: input.context.conversationId,
        tool: tool.name,
        capability: approved.capability === 'none' ? (tool.risk === 'read' ? 'extension.tool.read' : 'extension.tool.write') : approved.capability,
        decision: 'allow',
        detail: `${approved.approvalSource}：[kernel:${tool.pluginId}/${tool.name}]`,
      });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { text: `Kernel plugin tool error (${tool.pluginId}/${tool.name}): ${message}`, isError: true };
    }
  }
}
