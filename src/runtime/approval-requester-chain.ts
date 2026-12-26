import type { ApprovalRequester } from '../contracts/work.js';
import { CAPABILITIES, type Capability } from '../domain/security.js';
import { resolveToolRisk, type KernelToolMeta } from '../kernel/tool-meta.js';

export type ApprovalRequesterResolver = (call: {
  conversationId: string;
  callId?: string;
}) => Promise<ApprovalRequester | null | undefined> | ApprovalRequester | null | undefined;

export interface RequesterResolverChain {
  register(pluginId: string, fn: ApprovalRequesterResolver): () => void;
  removePlugin(pluginId: string): void;
  resolve(call: { conversationId: string; callId?: string }): Promise<ApprovalRequester | null>;
}

/**
 * Multi-resolver chain for approval requester display labels (`ApprovalRequester`).
 * Resolvers run in registration order and the first non-null result wins; failures are
 * isolated so a misbehaving plugin cannot block approval creation.
 */
export function createRequesterResolverChain(fallback?: ApprovalRequesterResolver): RequesterResolverChain {
  const entries: Array<{ pluginId: string; fn: ApprovalRequesterResolver }> = [];

  return {
    register(pluginId, fn) {
      const entry = { pluginId, fn };
      entries.push(entry);
      return () => {
        const idx = entries.indexOf(entry);
        if (idx >= 0) entries.splice(idx, 1);
      };
    },

    removePlugin(pluginId) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]!.pluginId === pluginId) entries.splice(i, 1);
      }
    },

    async resolve(call) {
      for (const entry of entries.slice()) {
        try {
          const result = await entry.fn(call);
          if (result) return result;
        } catch {
          // Display-only metadata; ignore failing resolvers.
        }
      }
      if (fallback) {
        try {
          return (await fallback(call)) ?? null;
        } catch {
          return null;
        }
      }
      return null;
    },
  };
}

/**
 * Maps a kernel plugin tool to its approval capability and reason.
 *
 * Security boundary (`docs/trust-model.md`): ONLY built-in kernel plugins (`isBuiltin === true`)
 * may map `meta.capability` to a non-extension capability. Third-party plugins always fail closed
 * to `extension.tool.read` / `extension.tool.write`.
 */
export function resolveKernelToolCapability(
  tool: string,
  args: Record<string, unknown>,
  deps: {
    isBuiltin: boolean;
    meta?: KernelToolMeta;
    fallbackRisk?: 'read' | 'write';
  },
): { capability: Capability; reason: string } {
  let customReason: string | undefined;
  if (deps.meta?.describeApproval) {
    try {
      const described = deps.meta.describeApproval(args);
      if (typeof described === 'string' && described.trim()) customReason = described.trim();
    } catch {
      // ignore description formatter errors
    }
  }
  if (
    deps.isBuiltin &&
    deps.meta?.capability &&
    CAPABILITIES.includes(deps.meta.capability)
  ) {
    return {
      capability: deps.meta.capability,
      reason: customReason ?? tool,
    };
  }
  const capability = kernelToolCapabilityOf(deps);
  if (capability === 'extension.tool.read') {
    return {
      capability,
      reason: customReason ?? `扩展只读工具：${tool}`,
    };
  }
  return {
    capability,
    reason: customReason ?? `扩展写操作工具：${tool}`,
  };
}

/**
 * Declared capability of a kernel tool without formatting the approval reason: a built-in plugin's
 * `meta.capability` wins; everything else fails closed to `extension.tool.read` / `extension.tool.write`.
 */
export function kernelToolCapabilityOf(deps: {
  isBuiltin: boolean;
  meta?: KernelToolMeta;
  fallbackRisk?: 'read' | 'write';
}): Capability {
  if (deps.isBuiltin && deps.meta?.capability && CAPABILITIES.includes(deps.meta.capability)) {
    return deps.meta.capability;
  }
  return resolveToolRisk(deps.fallbackRisk, deps.meta?.risk) === 'read'
    ? 'extension.tool.read'
    : 'extension.tool.write';
}

export interface KernelToolRegistryView {
  hasTool(toolName: string): boolean;
  isBuiltinTool(toolName: string): boolean;
  toolRiskOf(toolName: string): 'read' | 'write' | undefined;
  toolMetaOf(toolName: string): KernelToolMeta | undefined;
  toolPathArgsOf(toolName: string): readonly string[] | undefined;
}

/**
 * Merges `harness` and `acp` kernel tool security metadata fail-closed:
 * - If a tool name exists in both registries, `isBuiltinKernelTool` is true ONLY when both
 *   registrations are built-in; any collision with a third-party tool strips `capability`,
 *   drops ambiguous `describeApproval`, and escalates risk unless both declare `'read'`.
 * - `toolPathArgs` always returns the deduplicated union across both registries.
 */
export function createKernelToolSecurityLookups(kernel?: {
  harness: KernelToolRegistryView;
  acp: KernelToolRegistryView;
}): {
  toolPathArgs: (tool: string) => readonly string[] | undefined;
  isBuiltinKernelTool: (tool: string) => boolean;
  kernelToolMeta: (tool: string) => KernelToolMeta | undefined;
  kernelToolCapability: (tool: string) => Capability | undefined;
} {
  const toolPathArgs = (tool: string): readonly string[] | undefined => {
    const h = kernel?.harness.toolPathArgsOf(tool);
    const a = kernel?.acp.toolPathArgsOf(tool);
    if (!h?.length && !a?.length) return undefined;
    return [...new Set([...(h ?? []), ...(a ?? [])])];
  };

  const isBuiltinKernelTool = (tool: string): boolean => {
    if (!kernel) return false;
    const inH = kernel.harness.hasTool(tool);
    const inA = kernel.acp.hasTool(tool);
    if (inH && inA) {
      return kernel.harness.isBuiltinTool(tool) && kernel.acp.isBuiltinTool(tool);
    }
    return (inH && kernel.harness.isBuiltinTool(tool)) || (inA && kernel.acp.isBuiltinTool(tool));
  };

  const kernelToolMeta = (tool: string): KernelToolMeta | undefined => {
    if (!kernel) return undefined;
    const inH = kernel.harness.hasTool(tool);
    const inA = kernel.acp.hasTool(tool);
    const hMeta = inH ? kernel.harness.toolMetaOf(tool) : undefined;
    const aMeta = inA ? kernel.acp.toolMetaOf(tool) : undefined;
    if (!(inH && inA)) {
      const base = hMeta ?? aMeta;
      if (!base) return undefined;
      const registryRisk = (inH ? kernel.harness.toolRiskOf(tool) : kernel.acp.toolRiskOf(tool)) ?? resolveToolRisk(undefined, base.risk);
      return { ...base, risk: registryRisk };
    }
    const mergedPathArgs = toolPathArgs(tool);
    const risk: 'read' | 'write' =
      kernel.harness.toolRiskOf(tool) === 'read' && kernel.acp.toolRiskOf(tool) === 'read' ? 'read' : 'write';
    if (isBuiltinKernelTool(tool)) {
      const base = hMeta ?? aMeta;
      return {
        ...base,
        risk,
        ...(mergedPathArgs ? { pathArgs: mergedPathArgs } : {}),
      };
    }
    return {
      risk,
      ...(mergedPathArgs ? { pathArgs: mergedPathArgs } : {}),
    };
  };

  const kernelToolCapability = (tool: string): Capability | undefined => {
    if (!kernel) return undefined;
    const inH = kernel.harness.hasTool(tool);
    const inA = kernel.acp.hasTool(tool);
    if (!inH && !inA) return undefined;
    const hRisk = inH ? kernel.harness.toolRiskOf(tool) : undefined;
    const aRisk = inA ? kernel.acp.toolRiskOf(tool) : undefined;
    const fallbackRisk: 'read' | 'write' | undefined =
      inH && inA ? (hRisk === 'read' && aRisk === 'read' ? 'read' : 'write') : (hRisk ?? aRisk);
    return kernelToolCapabilityOf({
      isBuiltin: isBuiltinKernelTool(tool),
      meta: kernelToolMeta(tool),
      fallbackRisk,
    });
  };

  return { toolPathArgs, isBuiltinKernelTool, kernelToolMeta, kernelToolCapability };
}
