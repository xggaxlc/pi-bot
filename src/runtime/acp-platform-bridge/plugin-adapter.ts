import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { compile } from '@earendil-works/pi-schema';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { toMcpInputSchema } from '../tool-params/projection.js';
import { toBridgeToolResult } from './bridge-approval.js';
import type { AcpBridgeSessionContext, BridgeToolResult, McpToolDef } from './types.js';

type PluginToolDef = Pick<ToolRegistration, 'name' | 'description' | 'parameters'>;

export interface ToolDefOverride {
  description?: string;
  /** Replace the entire projected inputSchema (only when ACP genuinely differs). */
  inputSchema?: Record<string, unknown>;
  /** Override or add specific property schemas on the projected inputSchema. */
  properties?: Record<string, unknown>;
  /** Remove specific property names from `properties` (and `required`). */
  omitProperties?: readonly string[];
  /** Override `required` on the projected inputSchema. */
  required?: string[];
  /** Override `stripAdditionalProperties` for this tool. */
  stripAdditionalProperties?: boolean;
}

export interface ProjectPluginToolsOptions {
  /** Only include tools in this exact order. Throws if a requested tool is missing. */
  names?: readonly string[];
  /** Exclude tools by name. */
  exclude?: readonly string[];
  /** Explicit per-tool overrides where ACP genuinely differs from native plugin. */
  overrides?: Record<string, ToolDefOverride>;
  /** Strip `additionalProperties` recursively via `toMcpInputSchema` (default: true). */
  stripAdditionalProperties?: boolean;
}

function projectSingle(
  tool: PluginToolDef,
  override: ToolDefOverride | undefined,
  defaultStrip: boolean,
): McpToolDef {
  const strip = override?.stripAdditionalProperties ?? defaultStrip;
  let inputSchema: Record<string, unknown>;
  if (override?.inputSchema) {
    inputSchema = override.inputSchema;
  } else {
    const base = strip
      ? toMcpInputSchema(tool.parameters as never)
      : ({ ...(tool.parameters as unknown as Record<string, unknown>) });
    const baseProps =
      base.properties && typeof base.properties === 'object' && !Array.isArray(base.properties)
        ? { ...(base.properties as Record<string, unknown>) }
        : {};
    let required = Array.isArray(base.required) ? [...(base.required as string[])] : undefined;

    if (override?.omitProperties) {
      const omitSet = new Set(override.omitProperties);
      for (const key of omitSet) delete baseProps[key];
      if (required) required = required.filter((key) => !omitSet.has(key));
    }
    if (override?.properties) {
      Object.assign(baseProps, override.properties);
    }
    if (override?.required) {
      required = [...override.required];
    }

    inputSchema = {
      ...base,
      properties: baseProps,
      ...(required && required.length > 0 ? { required } : {}),
    };
    if (override?.required && override.required.length === 0) {
      delete inputSchema.required;
    } else if (required && required.length === 0) {
      delete inputSchema.required;
    }
  }

  return {
    name: tool.name,
    description: (override?.description ?? tool.description).trim(),
    inputSchema,
  };
}

/**
 * Project native `Extension.tools` (`defineTool`) into ACP bridge `McpToolDef[]`.
 * Preserves tool order (or follows `options.names` order) and applies explicit overrides only where ACP differs.
 */
export function projectPluginTools(
  plugin: { tools?: readonly PluginToolDef[] },
  options: ProjectPluginToolsOptions = {},
): McpToolDef[] {
  const tools = plugin.tools ?? [];
  const defaultStrip = options.stripAdditionalProperties ?? true;
  const excludeSet = options.exclude ? new Set(options.exclude) : undefined;

  let selected: readonly PluginToolDef[];
  if (options.names) {
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    selected = options.names
      .filter((name) => !excludeSet?.has(name))
      .map((name) => {
        const found = byName.get(name);
        if (!found) {
          throw new Error(`ACP bridge failed to project missing native tool: ${name}`);
        }
        return found;
      });
  } else {
    selected = excludeSet ? tools.filter((tool) => !excludeSet.has(tool.name)) : tools;
  }

  return selected.map((tool) => projectSingle(tool, options.overrides?.[tool.name], defaultStrip));
}

export function projectSinglePluginTool(
  plugin: { tools?: readonly PluginToolDef[] },
  name: string,
  override?: ToolDefOverride,
  options?: { stripAdditionalProperties?: boolean },
): McpToolDef {
  return projectPluginTools(plugin, {
    names: [name],
    ...(override ? { overrides: { [name]: override } } : {}),
    ...(options?.stripAdditionalProperties !== undefined
      ? { stripAdditionalProperties: options.stripAdditionalProperties }
      : {}),
  })[0]!;
}

export function threadKindForSession(
  sessionKind: AcpBridgeSessionContext['sessionKind'],
): 'dm' | 'task' {
  return sessionKind === 'dm' ? 'dm' : 'task';
}

export function syntheticTaskIdForSession(
  sessionKind: AcpBridgeSessionContext['sessionKind'],
): string {
  switch (sessionKind) {
    case 'dm':
      return '';
    case 'routine':
      return 'sched:acp';
    case 'subagent':
      return 'sa-acp';
    case 'swarm':
      return 'sw:acp:member';
    case 'swarm_coordinator':
      return 'swc:acp';
    case 'assignment':
      return 'acp-task';
  }
}

export interface BridgeToolApiOptions {
  conversationId: string;
  commit?: (fn: unknown, ctx: unknown) => Promise<unknown>;
  snapshot?: (doc: unknown, id: unknown, ctx?: unknown) => Promise<unknown>;
  thread?: { botId: string; kind: 'dm' | 'task' | 'group'; taskId?: string; env?: string };
}

/** Build a lightweight `ToolApi` compatible with native `defineTool.execute` from ACP bridge context. */
export function buildBridgeToolApi(options: BridgeToolApiOptions): Record<string, unknown> {
  // Real durable ids are numeric strings; preserve synthetic non-numeric test ids instead of turning them into NaN / 0.
  const rawId = options.conversationId;
  const conversationId =
    typeof rawId === 'number'
      ? rawId
      : typeof rawId === 'string' && rawId.trim() !== '' && Number.isFinite(Number(rawId))
        ? conversationIdOf(rawId)
        : rawId;
  const api: Record<string, unknown> = {
    conversationId,
  };
  if (options.commit) {
    api.commit = options.commit;
  }
  if (options.snapshot) {
    api.snapshot = options.snapshot;
  } else if (options.thread) {
    const thread = options.thread;
    api.snapshot = async () => thread;
  }
  return api;
}

/** Validate raw MCP arguments against a native tool's `pi-schema` definition without coercing types. */
export function validateToolArgs(
  tool: Pick<ToolRegistration, 'name' | 'parameters'>,
  args: Record<string, unknown>,
): { ok: true } | { ok: false; result: BridgeToolResult } {
  const errors = compile(tool.parameters as never).errors(args);
  if (errors.length === 0) return { ok: true };
  const detail = errors.map((item) => `${item.path || '/'}: ${item.message}`).join('; ');
  return {
    ok: false,
    result: { text: `${tool.name} 参数不合法：${detail}`, isError: true },
  };
}

export interface ExecutePluginToolOptions {
  plugin: { tools?: readonly ToolRegistration[] };
  toolName: string;
  args: Record<string, unknown>;
  api: Record<string, unknown>;
  /** Validate args with `pi-schema` before invoking `execute` (default: true). */
  validate?: boolean;
  /** Label used in error message when tool is not registered on the plugin. */
  missingLabel?: string;
  /** Optional post-processor to preserve structured fields (e.g. `assign_task` `taskId`) or inspect `details`. */
  mapResult?: (
    raw: { output?: unknown; isError?: boolean; details?: unknown },
    converted: BridgeToolResult,
  ) => BridgeToolResult;
}

/** Execute a native plugin tool from ACP bridge context and convert its result to `BridgeToolResult`. */
export async function executePluginTool(
  options: ExecutePluginToolOptions,
): Promise<BridgeToolResult> {
  const tool = (options.plugin.tools ?? []).find((entry) => entry.name === options.toolName);
  if (!tool) {
    const label = options.missingLabel ?? '未知工具';
    return { text: `Error: ${label} ${options.toolName}`, isError: true };
  }

  if (options.validate !== false) {
    const validated = validateToolArgs(tool, options.args);
    if (!validated.ok) return validated.result;
  }

  const raw = (await tool.execute(
    options.args as never,
    options.api as never,
    BACKGROUND_CONTEXT as never,
  )) as { output?: unknown; isError?: boolean; details?: unknown };
  const converted = toBridgeToolResult(raw.output, raw.isError);
  return options.mapResult ? options.mapResult(raw, converted) : converted;
}
