import path from 'node:path';
import type { ExtensionConfigField } from '../contracts/plugin-shared.js';
import type { KernelPluginManifest } from '../contracts/kernel-plugins.js';
import { EXTENSION_ID_RE, MAX_CONFIG_FIELDS } from '../domain/plugin-scope.js';

export const KERNEL_SERVICE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/;
const ENTRY_EXT_RE = /\.(?:ts|mts|mjs|js)$/i;
const CLIENT_ENTRY_EXT_RE = /\.(?:ts|tsx|mts|js|jsx|mjs)$/i;
const CONFIG_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,47}$/;
const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Repository-shipped built-in kernel plugins directory (read-only, optional). */
export const REPO_BUILTIN_KERNEL_PLUGINS_DIR = path.resolve(import.meta.dirname, '..', '..', 'kernel-plugins');

/** Built-in kernel plugins directory (overridable via `PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR` for isolated tests). */
export function builtinKernelPluginsDir(): string {
  const raw = process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR?.trim();
  return raw ? path.resolve(raw) : REPO_BUILTIN_KERNEL_PLUGINS_DIR;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function validateSafeRelativePosixPath(
  raw: unknown,
  extRe: RegExp,
  field: string,
  errors: string[],
): string | undefined {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    errors.push(`${field} must be a non-empty relative POSIX path`);
    return undefined;
  }
  if (value.includes('\0') || path.isAbsolute(value) || value.includes('..') || value.includes('\\')) {
    errors.push(`${field} must be a safe relative POSIX path inside the plugin directory`);
    return undefined;
  }
  if (!extRe.test(value)) {
    errors.push(`${field} has unsupported extension: ${value}`);
    return undefined;
  }
  return value;
}

function validateServiceList(raw: unknown, field: string, errors: string[]): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    errors.push(`${field} must be an array of service names`);
    return undefined;
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = typeof raw[i] === 'string' ? raw[i].trim() : '';
    if (!KERNEL_SERVICE_NAME_RE.test(item)) {
      errors.push(`${field}[${i}] '${item}' must match ${KERNEL_SERVICE_NAME_RE}`);
      continue;
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function validateConfigSchema(
  raw: unknown,
  field: string,
  errors: string[],
): ExtensionConfigField[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_CONFIG_FIELDS) {
    errors.push(`${field} must be an array of at most ${MAX_CONFIG_FIELDS} fields`);
    return undefined;
  }
  const out: ExtensionConfigField[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const f = raw[i];
    if (!isPlainObject(f)) {
      errors.push(`${field}[${i}] must be an object`);
      continue;
    }
    const key = typeof f.key === 'string' ? f.key.trim() : '';
    const label = typeof f.label === 'string' ? f.label.trim() : '';
    const type = f.type;
    if (!key || !CONFIG_KEY_RE.test(key) || FORBIDDEN_CONFIG_KEYS.has(key)) {
      errors.push(`${field}[${i}].key '${key}' is invalid`);
    } else if (seen.has(key)) {
      errors.push(`${field} contains duplicate key '${key}'`);
    } else {
      seen.add(key);
    }
    if (!label) errors.push(`${field}[${i}].label must be non-empty`);
    if (type !== 'string' && type !== 'number' && type !== 'boolean' && type !== 'select') {
      errors.push(`${field}[${i}].type must be string|number|boolean|select`);
    }
    out.push({
      key,
      label,
      type: type === 'number' || type === 'boolean' || type === 'select' ? type : 'string',
      default:
        typeof f.default === 'string' || typeof f.default === 'number' || typeof f.default === 'boolean'
          ? f.default
          : undefined,
      description: typeof f.description === 'string' ? f.description : undefined,
      options: Array.isArray(f.options)
        ? f.options.filter(
            (o): o is { value: string; label: string } =>
              isPlainObject(o) && typeof o.value === 'string' && typeof o.label === 'string',
          )
        : undefined,
    });
  }
  return out.length > 0 ? out : undefined;
}

export function validateKernelPluginManifest(
  raw: unknown,
): { ok: true; manifest: KernelPluginManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['plugin.json must be a JSON object'] };
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!EXTENSION_ID_RE.test(id)) {
    errors.push('id must match /^[a-z][a-z0-9-]{1,47}$/ (lowercase letters, digits, hyphens)');
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 80) {
    errors.push('name must be a non-empty string (<= 80 chars)');
  }

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!version || version.length > 32) {
    errors.push('version must be a non-empty string (<= 32 chars)');
  }

  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  if (!description || description.length > 400) {
    errors.push('description must be a non-empty string (<= 400 chars)');
  }

  const entry = validateSafeRelativePosixPath(raw.entry, ENTRY_EXT_RE, 'entry', errors);
  const clientEntry =
    raw.clientEntry !== undefined
      ? validateSafeRelativePosixPath(raw.clientEntry, CLIENT_ENTRY_EXT_RE, 'clientEntry', errors)
      : undefined;

  const inject = validateServiceList(raw.inject, 'inject', errors);
  const provides = validateServiceList(raw.provides, 'provides', errors);
  const configSchema = validateConfigSchema(raw.configSchema, 'configSchema', errors);
  const botConfigSchema = validateConfigSchema(raw.botConfigSchema, 'botConfigSchema', errors);
  const defaultEnabled =
    raw.defaultEnabled !== undefined
      ? typeof raw.defaultEnabled === 'boolean'
        ? raw.defaultEnabled
        : (errors.push('defaultEnabled must be a boolean'), undefined)
      : undefined;
  const platformWide =
    raw.platformWide !== undefined
      ? typeof raw.platformWide === 'boolean'
        ? raw.platformWide
        : (errors.push('platformWide must be a boolean'), undefined)
      : undefined;

  if (errors.length > 0 || !entry) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    manifest: {
      id,
      name,
      version,
      description,
      entry,
      ...(clientEntry ? { clientEntry } : {}),
      ...(inject && inject.length > 0 ? { inject } : {}),
      ...(provides && provides.length > 0 ? { provides } : {}),
      ...(configSchema ? { configSchema } : {}),
      ...(botConfigSchema ? { botConfigSchema } : {}),
      ...(defaultEnabled !== undefined ? { defaultEnabled } : {}),
      ...(platformWide !== undefined ? { platformWide } : {}),
    },
  };
}
