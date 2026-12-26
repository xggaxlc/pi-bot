import type { Capability } from '../contracts/settings.js';

export type KernelToolRisk = 'read' | 'write';
export type KernelToolActivityCategory = 'messaging' | 'file' | 'command';
export type KernelToolLocale = 'zh-Hans' | 'zh-Hant' | 'en';

/**
 * Declarative metadata for kernel plugin tools (native pi-durable and ACP bridge).
 *
 * Security invariants (see `docs/trust-model.md`):
 * - `pathArgs` are enforced unconditionally by `protectedSecretsRefusal` and `risk-classifier` for ALL kernel tools.
 * - `capability` is honored ONLY for built-in plugins (`builtin === true`); third-party plugins remain fail-closed
 *   to `extension.tool.read` / `extension.tool.write`.
 */
export interface KernelToolMeta {
  risk?: KernelToolRisk;
  capability?: Capability;
  pathArgs?: readonly string[];
  describeApproval?: (args: Record<string, unknown>) => string;
  activityCategory?: KernelToolActivityCategory;
  labels?: Partial<Record<KernelToolLocale, string>>;
}

/** Merge explicit risk and metadata risk fail-closed (any `'write'` wins; omitted defaults to `'write'`). */
export function resolveToolRisk(
  explicitRisk?: KernelToolRisk,
  metaRisk?: KernelToolRisk,
): KernelToolRisk {
  if (explicitRisk === 'write' || metaRisk === 'write') return 'write';
  if (explicitRisk === 'read' || metaRisk === 'read') return 'read';
  return 'write';
}

/** Defensive copy of declared tool metadata so callers cannot mutate internal registry state. */
export function cloneToolMeta(meta: KernelToolMeta | undefined): KernelToolMeta | undefined {
  if (!meta) return undefined;
  const pathArgs = Array.isArray(meta.pathArgs)
    ? meta.pathArgs.filter((key): key is string => typeof key === 'string' && key.length > 0 && key === key.trim())
    : undefined;
  const labels = meta.labels ? { ...meta.labels } : undefined;
  const out: KernelToolMeta = {};
  if (meta.risk === 'read' || meta.risk === 'write') out.risk = meta.risk;
  if (typeof meta.capability === 'string' && meta.capability.length > 0) out.capability = meta.capability;
  if (pathArgs && pathArgs.length > 0) out.pathArgs = Object.freeze([...new Set(pathArgs)]);
  if (typeof meta.describeApproval === 'function') out.describeApproval = meta.describeApproval;
  if (meta.activityCategory === 'messaging' || meta.activityCategory === 'file' || meta.activityCategory === 'command') {
    out.activityCategory = meta.activityCategory;
  }
  if (labels && Object.keys(labels).length > 0) out.labels = labels;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Return effective metadata enforcing the built-in boundary (`capability` stripped for third-party plugins). */
export function effectiveToolMeta(
  meta: KernelToolMeta | undefined,
  isBuiltin: boolean,
): KernelToolMeta | undefined {
  if (!meta) return undefined;
  const out: KernelToolMeta = {};
  if (meta.risk !== undefined) out.risk = meta.risk;
  if (isBuiltin && meta.capability !== undefined) out.capability = meta.capability;
  if (meta.pathArgs !== undefined) out.pathArgs = [...meta.pathArgs];
  if (meta.describeApproval !== undefined) out.describeApproval = meta.describeApproval;
  if (meta.activityCategory !== undefined) out.activityCategory = meta.activityCategory;
  if (meta.labels !== undefined) out.labels = { ...meta.labels };
  return Object.keys(out).length > 0 ? out : undefined;
}
