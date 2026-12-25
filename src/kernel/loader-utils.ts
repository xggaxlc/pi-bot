import type { Context } from 'cordis';

const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface PluginModuleShape {
  name?: string;
  inject?: readonly string[] | Record<string, unknown>;
  apply?: (ctx: Context, config: Record<string, unknown>) => unknown;
  default?: unknown;
}

export function sanitizeConfigValue(value: unknown, depth = 0): unknown {
  if (depth > 12) return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeConfigValue(item, depth + 1)).filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_CONFIG_KEYS.has(k)) continue;
      const clean = sanitizeConfigValue(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return undefined;
}

export function sanitizeConfigObject(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_CONFIG_KEYS.has(k)) continue;
    const clean = sanitizeConfigValue(v, 0);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

export function normalizeInjectList(raw: readonly string[] | Record<string, unknown> | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((s) => s.trim());
  }
  if (typeof raw === 'object') {
    return Object.keys(raw).filter((k) => k.trim().length > 0);
  }
  return [];
}

export function extractPluginEntry(mod: PluginModuleShape): {
  component:
    | ((ctx: Context, config: Record<string, unknown>) => unknown)
    | (new (ctx: Context, config: Record<string, unknown>) => unknown)
    | { apply(ctx: Context, config: Record<string, unknown>): unknown };
  inject: string[];
} {
  const modInject = normalizeInjectList(mod.inject);
  if (typeof mod.apply === 'function') {
    return { component: mod.apply, inject: modInject };
  }
  const def = mod.default;
  if (typeof def === 'function') {
    const defInject = normalizeInjectList((def as { inject?: readonly string[] | Record<string, unknown> }).inject);
    return {
      component: def as (ctx: Context, config: Record<string, unknown>) => unknown,
      inject: [...new Set([...modInject, ...defInject])],
    };
  }
  if (def && typeof def === 'object' && typeof (def as { apply?: unknown }).apply === 'function') {
    const defObj = def as {
      inject?: readonly string[] | Record<string, unknown>;
      apply: (ctx: Context, config: Record<string, unknown>) => unknown;
    };
    return {
      component: defObj,
      inject: [...new Set([...modInject, ...normalizeInjectList(defObj.inject)])],
    };
  }
  throw new Error('Plugin entry must export an apply(ctx, config) function, default function/class, or default { apply }');
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
