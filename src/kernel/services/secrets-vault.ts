import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SecretMeta } from '../../contracts/secrets.js';
import { EXTENSION_ID_RE } from '../../domain/plugin-scope.js';
import { MAX_SECRET_LABEL_LEN, MAX_SECRET_VALUE_BYTES, ensureSecretsDir } from '../../domain/secrets.js';

const PLUGIN_SECRET_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{1,63}$/;
const FORBIDDEN_SECRET_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

interface StoredPluginSecret {
  value: string;
  label?: string;
  createdAt: number;
  updatedAt: number;
}

interface PluginSecretsFile {
  version: 1;
  secrets: Record<string, StoredPluginSecret>;
}

export interface ScopedPluginSecrets {
  get(key: string): string | undefined;
  set(key: string, value: string, label?: string): SecretMeta;
  delete(key: string): boolean;
  list(): SecretMeta[];
}

function assertSafePluginId(pluginId: string): string {
  if (typeof pluginId !== 'string' || !EXTENSION_ID_RE.test(pluginId)) {
    throw new Error(`Invalid kernel plugin id for secrets access: '${pluginId}'`);
  }
  return pluginId;
}

function assertSafeSecretKey(key: string): string {
  if (typeof key !== 'string' || !PLUGIN_SECRET_KEY_RE.test(key) || FORBIDDEN_SECRET_KEYS.has(key)) {
    throw new Error(`Invalid plugin secret key '${key}': must match ${PLUGIN_SECRET_KEY_RE}`);
  }
  return key;
}

function pluginSecretsFile(pluginId: string): string {
  const safeId = assertSafePluginId(pluginId);
  const dir = ensureSecretsDir('plugins');
  const target = path.resolve(dir, `${safeId}.json`);
  if (path.dirname(target) !== path.resolve(dir)) {
    throw new Error('Plugin secrets file path escaped secrets/plugins directory');
  }
  return target;
}

function createEmptySecretsMap(): Record<string, StoredPluginSecret> {
  return Object.create(null) as Record<string, StoredPluginSecret>;
}

function readVault(file: string): PluginSecretsFile {
  if (!fs.existsSync(file)) return { version: 1, secrets: createEmptySecretsMap() };
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Plugin secrets file is not a regular file: ${path.basename(file)}`);
  }
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) {
    throw new Error(`Plugin secrets file is empty or corrupt: ${path.basename(file)}`);
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Plugin secrets file has invalid top-level format: ${path.basename(file)}`);
  }
  const rawSecrets = (parsed as { secrets?: unknown }).secrets;
  if (!rawSecrets || typeof rawSecrets !== 'object' || Array.isArray(rawSecrets)) {
    throw new Error(`Plugin secrets file has invalid secrets map: ${path.basename(file)}`);
  }
  const safeSecrets = createEmptySecretsMap();
  for (const [k, v] of Object.entries(rawSecrets as Record<string, unknown>)) {
    if (FORBIDDEN_SECRET_KEYS.has(k)) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      safeSecrets[k] = v as StoredPluginSecret;
    }
  }
  return { version: 1, secrets: safeSecrets };
}

function writeVault(file: string, data: PluginSecretsFile): void {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Ignore on platforms that reject chmod.
    }
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Ignore on platforms that reject chmod.
    }
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure after rename or error.
    }
  }
}

/**
 * Isolated per-plugin secrets vault stored at `${PATHS.secrets}/plugins/<pluginId>.json` (`0o700` dir, `0o600` file).
 * Because it lives under `${PATHS.secrets}/`, the platform's existing hard refusal rule in `docs/trust-model.md`
 * automatically blocks agent file/shell tools from reading it.
 */
export class KernelSecretsService {
  get(pluginId: string, key: string): string | undefined {
    const safeKey = assertSafeSecretKey(key);
    const file = pluginSecretsFile(pluginId);
    const vault = readVault(file);
    return vault.secrets[safeKey]?.value;
  }

  set(pluginId: string, key: string, value: string, label?: string, now = Date.now()): SecretMeta {
    const safeKey = assertSafeSecretKey(key);
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error('Secret value must be a non-empty string');
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_SECRET_VALUE_BYTES) {
      throw new Error(`Secret value exceeds ${MAX_SECRET_VALUE_BYTES} bytes`);
    }
    const cleanLabel =
      typeof label === 'string' && label.trim() ? label.trim().slice(0, MAX_SECRET_LABEL_LEN) : undefined;
    const file = pluginSecretsFile(pluginId);
    const vault = readVault(file);
    const prev = vault.secrets[safeKey];
    const createdAt = prev?.createdAt ?? now;
    vault.secrets[safeKey] = {
      value,
      ...(cleanLabel ? { label: cleanLabel } : {}),
      createdAt,
      updatedAt: now,
    };
    writeVault(file, vault);
    return {
      name: safeKey,
      ...(cleanLabel ? { label: cleanLabel } : {}),
      createdAt,
      updatedAt: now,
    };
  }

  delete(pluginId: string, key: string): boolean {
    const safeKey = assertSafeSecretKey(key);
    const file = pluginSecretsFile(pluginId);
    if (!fs.existsSync(file)) return false;
    const vault = readVault(file);
    if (!Object.hasOwn(vault.secrets, safeKey)) return false;
    delete vault.secrets[safeKey];
    writeVault(file, vault);
    return true;
  }

  list(pluginId: string): SecretMeta[] {
    const file = pluginSecretsFile(pluginId);
    const vault = readVault(file);
    return Object.entries(vault.secrets)
      .map(([name, rec]) => ({
        name,
        ...(rec.label ? { label: rec.label } : {}),
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  scoped(pluginId: string): ScopedPluginSecrets {
    assertSafePluginId(pluginId);
    return {
      get: (key) => this.get(pluginId, key),
      set: (key, value, label) => this.set(pluginId, key, value, label),
      delete: (key) => this.delete(pluginId, key),
      list: () => this.list(pluginId),
    };
  }
}
