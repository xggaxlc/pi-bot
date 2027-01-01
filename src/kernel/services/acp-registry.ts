import { createLogger } from '../../log.js';
import { KNOWN_PLATFORM_TOOL_NAMES } from '../../runtime/acp/tool-mapping.js';
import type { AcpAgentInput, AcpAgentStatus } from '../../contracts/acp.js';
import type {
  AcpBridgeSessionContext,
  AcpBridgeSessionKind,
  BridgeToolResult,
  McpToolDef,
} from '../../runtime/acp-platform-bridge/types.js';
import { assertValidKernelToolName } from '../host/loader-utils.js';
import {
  cloneToolMeta,
  effectiveToolMeta,
  resolveToolRisk,
  type KernelToolActivityCategory,
  type KernelToolMeta,
} from '../tool-meta.js';

const log = createLogger('kernel-acp');

const ACP_PROMPT_SECTION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const ACP_PROMPT_TAG_RE = /^[a-z][a-z0-9-]{0,63}$/;

function assertValidPromptSectionId(pluginId: string, rawId: string): string {
  if (typeof rawId !== 'string' || !rawId || rawId !== rawId.trim() || !ACP_PROMPT_SECTION_ID_RE.test(rawId)) {
    throw new Error(
      `Kernel plugin '${pluginId}' registered ACP prompt section with invalid id '${String(rawId)}'`,
    );
  }
  return rawId;
}

function normalizePromptSectionTag(pluginId: string, sectionId: string, rawTag?: string): string {
  if (rawTag !== undefined) {
    if (typeof rawTag !== 'string' || !rawTag || rawTag !== rawTag.trim() || !ACP_PROMPT_TAG_RE.test(rawTag)) {
      throw new Error(
        `Kernel plugin '${pluginId}' registered ACP prompt section '${sectionId}' with invalid tag '${String(rawTag)}'`,
      );
    }
    return rawTag;
  }
  const derived = sectionId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!derived || !ACP_PROMPT_TAG_RE.test(derived)) {
    throw new Error(
      `Kernel plugin '${pluginId}' registered ACP prompt section '${sectionId}' without a valid derived tag`,
    );
  }
  return derived;
}

export interface KernelAcpToolRegistration {
  pluginId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Defaults to `'write'` (fail-closed) when omitted. */
  risk?: 'read' | 'write';
  /** Defaults to `['dm']` when omitted. */
  sessionKinds?: readonly AcpBridgeSessionKind[];
  /** Optional dynamic visibility predicate for `tools/list`. Throwing fails closed (hidden). */
  isVisible?: (context: AcpBridgeSessionContext) => boolean;
  /** Optional refusal text returned when invoked from a disallowed session kind. */
  disallowedSessionMessage?: string;
  /** Optional human-readable label passed to the approval card and refusal/timeout messages. */
  approvalLabel?: string;
  /** Optional declarative metadata (`capability` is only honored for built-in plugins). */
  meta?: KernelToolMeta;
  execute: (args: Record<string, unknown>, context: AcpBridgeSessionContext) => Promise<BridgeToolResult>;
}

export interface KernelAcpPromptSectionRegistration {
  pluginId: string;
  id: string;
  tag?: string;
  sessionKinds?: readonly AcpBridgeSessionKind[];
  render: (context: AcpBridgeSessionContext) => string | undefined | Promise<string | undefined>;
  onClearedNotice?: string;
}

export interface KernelAcpPromptSectionDescriptor {
  readonly pluginId: string;
  readonly id: string;
  readonly tag: string;
  readonly render: (context: AcpBridgeSessionContext) => string | undefined | Promise<string | undefined>;
  readonly onClearedNotice?: string;
}

interface StoredAcpTool extends Omit<KernelAcpToolRegistration, 'sessionKinds' | 'meta'> {
  risk: 'read' | 'write';
  sessionKinds: ReadonlySet<AcpBridgeSessionKind>;
  meta?: KernelToolMeta;
}

interface StoredPromptSection extends KernelAcpPromptSectionDescriptor {
  readonly sessionKinds?: ReadonlySet<AcpBridgeSessionKind>;
}

/** Safe ACP agent configuration/status view exposed to kernel plugins (`envKeys` only, never env values). */
export type KernelAcpAgentView = AcpAgentStatus;

export interface KernelAcpUpsertAgentInput {
  pluginId: string;
  id: string;
  input: AcpAgentInput;
}

export interface KernelAcpRemoveAgentInput {
  pluginId: string;
  id: string;
}

export type KernelAcpRemoveAgentResult =
  | { ok: true; deleted: boolean }
  | { ok: false; code: 'bound_by_bots'; error: string; bots: Array<{ id: string; name: string }> };

export interface KernelAcpRunAgentCommandEnvPatch {
  set?: Record<string, string>;
  unset?: readonly string[];
}

export interface KernelAcpRunAgentCommandInput {
  pluginId: string;
  agentId: string;
  command: string;
  args?: readonly string[];
  /** Overrides applied on top of the target agent's saved `env` (host filters platform-only keys). */
  env?: KernelAcpRunAgentCommandEnvPatch;
  timeoutMs?: number;
}

export interface KernelAcpRunAgentCommandResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError?: { code?: string; message: string };
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface KernelAcpAgentRuntimeBinding {
  getAgent(id: string): KernelAcpAgentView | undefined;
  getAgentRevision(id: string): string | undefined;
  upsertAgent(id: string, input: AcpAgentInput): KernelAcpAgentView;
  removeAgent(id: string): Promise<KernelAcpRemoveAgentResult>;
  runAgentCommand(input: KernelAcpRunAgentCommandInput): Promise<KernelAcpRunAgentCommandResult>;
}

export interface KernelAcpApprovalOutcome {
  ok: true;
  approvalSource: string;
  capability: string;
}

/**
 * Dynamic ACP Platform Bridge tool and prompt-section registry for Cordis Kernel Plugins.
 *
 * Approval evaluation is supplied by the bridge dispatcher through `approve` so kernel tools
 * always flow through the unified `evaluateCall` gate and audit log.
 */
export class KernelAcpService {
  private isEnabledForBot: (pluginId: string, botId: string) => boolean = () => true;
  private agentBinding?: KernelAcpAgentRuntimeBinding;
  private readonly tools = new Map<string, StoredAcpTool>();
  private readonly promptSections = new Map<string, StoredPromptSection>();
  private readonly builtinPlugins = new Set<string>();

  bindVisibility(isEnabledForBot: (pluginId: string, botId: string) => boolean): void {
    this.isEnabledForBot = isEnabledForBot;
  }

  bindAgents(binding: KernelAcpAgentRuntimeBinding): void {
    this.agentBinding = binding;
  }

  private requireAgentBinding(): KernelAcpAgentRuntimeBinding {
    if (!this.agentBinding) {
      throw new Error('ACP agent management runtime is not bound');
    }
    return this.agentBinding;
  }

  getAgent(id: string): KernelAcpAgentView | undefined {
    if (typeof id !== 'string') return undefined;
    const trimmed = id.trim();
    if (!trimmed) return undefined;
    return this.requireAgentBinding().getAgent(trimmed);
  }

  getAgentRevision(id: string): string | undefined {
    if (typeof id !== 'string') return undefined;
    const trimmed = id.trim();
    if (!trimmed) return undefined;
    return this.requireAgentBinding().getAgentRevision(trimmed);
  }

  async runAgentCommand(input: KernelAcpRunAgentCommandInput): Promise<KernelAcpRunAgentCommandResult> {
    return await this.requireAgentBinding().runAgentCommand(input);
  }

  upsertAgent(params: KernelAcpUpsertAgentInput): KernelAcpAgentView {
    return this.requireAgentBinding().upsertAgent(params.id, params.input);
  }

  async removeAgent(params: KernelAcpRemoveAgentInput): Promise<KernelAcpRemoveAgentResult> {
    return await this.requireAgentBinding().removeAgent(params.id);
  }

  /**
   * Mark whether a plugin is built-in. Only built-in plugins may map `meta.capability` to a
   * non-extension capability; third-party plugins remain fail-closed.
   */
  setPluginBuiltin(pluginId: string, builtin: boolean): void {
    if (builtin) this.builtinPlugins.add(pluginId);
    else this.builtinPlugins.delete(pluginId);
  }

  registerTool(input: KernelAcpToolRegistration): () => void {
    const name = assertValidKernelToolName(input.pluginId, input.name, KNOWN_PLATFORM_TOOL_NAMES);
    const existing = this.tools.get(name);
    if (existing) {
      throw new Error(
        `Kernel plugin '${input.pluginId}' cannot register ACP tool '${name}': already registered by '${existing.pluginId}'`,
      );
    }

    const meta = cloneToolMeta(input.meta);
    const stored: StoredAcpTool = {
      ...input,
      name,
      risk: resolveToolRisk(input.risk, meta?.risk),
      meta,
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

  registerPromptSection(input: KernelAcpPromptSectionRegistration): () => void {
    const id = assertValidPromptSectionId(input.pluginId, input.id);
    const tag = normalizePromptSectionTag(input.pluginId, id, input.tag);
    const existing = this.promptSections.get(id);
    if (existing) {
      throw new Error(
        `Kernel plugin '${input.pluginId}' cannot register ACP prompt section '${id}': already registered by '${existing.pluginId}'`,
      );
    }
    const onClearedNotice =
      typeof input.onClearedNotice === 'string' && input.onClearedNotice.trim()
        ? input.onClearedNotice.trim()
        : undefined;
    const stored: StoredPromptSection = {
      pluginId: input.pluginId,
      id,
      tag,
      render: input.render,
      ...(onClearedNotice ? { onClearedNotice } : {}),
      ...(input.sessionKinds && input.sessionKinds.length > 0
        ? { sessionKinds: new Set<AcpBridgeSessionKind>(input.sessionKinds) }
        : {}),
    };
    this.promptSections.set(id, stored);

    return () => {
      if (this.promptSections.get(id) === stored) {
        this.promptSections.delete(id);
      }
    };
  }

  listPromptSectionsForContext(context: AcpBridgeSessionContext): KernelAcpPromptSectionDescriptor[] {
    const out: KernelAcpPromptSectionDescriptor[] = [];
    const sorted = [...this.promptSections.values()].sort((a, b) => a.id.localeCompare(b.id));
    for (const sec of sorted) {
      if (!this.isEnabledForBot(sec.pluginId, context.botId)) continue;
      if (sec.sessionKinds && !sec.sessionKinds.has(context.sessionKind)) continue;
      out.push({
        pluginId: sec.pluginId,
        id: sec.id,
        tag: sec.tag,
        render: sec.render,
        ...(sec.onClearedNotice ? { onClearedNotice: sec.onClearedNotice } : {}),
      });
    }
    return out;
  }

  removePlugin(pluginId: string): void {
    for (const [name, tool] of Array.from(this.tools.entries())) {
      if (tool.pluginId === pluginId) {
        this.tools.delete(name);
      }
    }
    for (const [id, section] of Array.from(this.promptSections.entries())) {
      if (section.pluginId === pluginId) {
        this.promptSections.delete(id);
      }
    }
    this.builtinPlugins.delete(pluginId);
  }

  hasTool(toolName: string): boolean {
    return this.tools.has(toolName);
  }

  toolRiskOf(toolName: string): 'read' | 'write' | undefined {
    return this.tools.get(toolName)?.risk;
  }

  isBuiltinTool(toolName: string): boolean {
    const entry = this.tools.get(toolName);
    return entry ? this.builtinPlugins.has(entry.pluginId) : false;
  }

  toolMetaOf(toolName: string): KernelToolMeta | undefined {
    const entry = this.tools.get(toolName);
    if (!entry) return undefined;
    return effectiveToolMeta(entry.meta, this.builtinPlugins.has(entry.pluginId));
  }

  toolPathArgsOf(toolName: string): readonly string[] | undefined {
    const pathArgs = this.tools.get(toolName)?.meta?.pathArgs;
    return pathArgs && pathArgs.length > 0 ? pathArgs : undefined;
  }

  toolActivityCategoryOf(toolName: string): KernelToolActivityCategory | undefined {
    return this.tools.get(toolName)?.meta?.activityCategory;
  }

  disallowedSessionMessageOf(toolName: string): string | undefined {
    return this.tools.get(toolName)?.disallowedSessionMessage;
  }

  approvalLabelOf(toolName: string): string | undefined {
    return this.tools.get(toolName)?.approvalLabel;
  }

  listToolsForContext(context: AcpBridgeSessionContext): McpToolDef[] {
    const out: McpToolDef[] = [];
    const sorted = [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const tool of sorted) {
      if (!tool.sessionKinds.has(context.sessionKind)) continue;
      if (!this.isEnabledForBot(tool.pluginId, context.botId)) continue;
      if (tool.isVisible) {
        try {
          if (!tool.isVisible(context)) continue;
        } catch (error) {
          log.warn(`kernel ACP tool '${tool.pluginId}/${tool.name}' isVisible threw; hiding tool`, error);
          continue;
        }
      }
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
        text: tool.disallowedSessionMessage ?? `Error: 当前会话（${input.context.sessionKind}）不支持调用插件工具 ${tool.name}`,
        isError: true,
      };
    }

    const label = tool.approvalLabel ?? `内核插件工具 ${tool.pluginId}/${tool.name}`;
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
