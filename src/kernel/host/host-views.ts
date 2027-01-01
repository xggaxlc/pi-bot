import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'cordis';
import type {
  KernelPluginClientEntry,
  KernelPluginClientsResponse,
  KernelPluginStatus,
  KernelPluginView,
  KernelServiceSummary,
} from '../../contracts/kernel-plugins.js';
import type { KernelPluginsDb } from '../../db/kernel-plugins.js';
import { createLogger } from '../../log.js';
import { hasDeclaredDependencies, isRegularDir, isRegularFile } from '../creator/deps.js';
import type { KernelAcpService } from '../services/acp-registry.js';
import type { KernelExternalMcpService } from '../services/external-mcp-registry.js';
import type { KernelHarnessService } from '../services/harness-registry.js';
import type { KernelHttpService } from '../services/http-registry.js';
import type { KernelClientBundler } from './client-bundler.js';
import { cordisServiceProviderFiberName, listCordisServiceImpls } from './cordis-compat.js';
import { KERNEL_PLUGIN_FIBER_PREFIX, type LoadedKernelPlugin } from './host-loader.js';
import { errorText, resolveConfigDefaults } from './loader-utils.js';

const log = createLogger('kernel');

export interface HostViewDeps {
  root: Context;
  db: KernelPluginsDb;
  coreServices: ReadonlySet<string>;
  records: ReadonlyMap<string, LoadedKernelPlugin>;
  clientBundler: KernelClientBundler;
  http: KernelHttpService;
  harness: KernelHarnessService;
  acp: KernelAcpService;
  externalMcp: KernelExternalMcpService;
}

export function resolveDiscoveredPluginEntry(
  pluginsDir: string,
  builtinPluginsDir: string | undefined,
  id: string,
): { dir: string; builtin: boolean } | undefined {
  if (builtinPluginsDir && fs.existsSync(path.join(builtinPluginsDir, id, 'plugin.json'))) {
    return { dir: path.join(builtinPluginsDir, id), builtin: true };
  }
  if (fs.existsSync(path.join(pluginsDir, id, 'plugin.json'))) {
    return { dir: path.join(pluginsDir, id), builtin: false };
  }
  return undefined;
}

export function discoverPluginEntries(
  pluginsDir: string,
  builtinPluginsDir: string | undefined,
): Map<string, { dir: string; builtin: boolean }> {
  const discovered = new Map<string, { dir: string; builtin: boolean }>();
  const scanRoot = (rootDir: string | undefined, builtin: boolean) => {
    if (!rootDir || !fs.existsSync(rootDir)) return;
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const pluginDir = path.join(rootDir, entry.name);
      if (!fs.existsSync(path.join(pluginDir, 'plugin.json'))) continue;
      if (!builtin && discovered.get(entry.name)?.builtin) {
        log.error(`用户内核插件 '${entry.name}' 与内置插件同名，已忽略：${pluginDir}`);
        continue;
      }
      discovered.set(entry.name, { dir: pluginDir, builtin });
    }
  };

  scanRoot(builtinPluginsDir, true);
  scanRoot(pluginsDir, false);
  return discovered;
}

export function computeMissingServices(root: Context, record: LoadedKernelPlugin): string[] {
  if (record.fiber) {
    const snap = record.fiber.snapshot;
    if (snap.state === 'PENDING') return [...snap.missing];
  }
  return record.inject.filter((dep) => root.get(dep as never) === undefined);
}

export function liveProvidesOf(root: Context, pluginId: string): string[] {
  const target = `${KERNEL_PLUGIN_FIBER_PREFIX}${pluginId}`;
  const names = new Set<string>();
  for (const impl of listCordisServiceImpls(root)) {
    if (cordisServiceProviderFiberName(impl) === target) names.add(impl.name);
  }
  return [...names].sort();
}

export function listKernelServices(root: Context, coreServices: ReadonlySet<string>): KernelServiceSummary[] {
  const out = new Map<string, string>();
  for (const coreName of coreServices) {
    out.set(coreName, 'core');
  }
  for (const impl of listCordisServiceImpls(root)) {
    const fiberName = cordisServiceProviderFiberName(impl);
    if (fiberName?.startsWith(KERNEL_PLUGIN_FIBER_PREFIX)) {
      out.set(impl.name, fiberName.slice(KERNEL_PLUGIN_FIBER_PREFIX.length));
    } else if (!out.has(impl.name)) {
      out.set(impl.name, 'core');
    }
  }
  return [...out.entries()]
    .map(([name, providerPluginId]) => ({ name, providerPluginId }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function collectRegisteredTools(
  harness: KernelHarnessService,
  acp: KernelAcpService,
  externalMcp: KernelExternalMcpService,
  pluginId: string,
): KernelPluginView['registeredTools'] {
  const byName = new Map<string, { name: string; risk: 'read' | 'write'; native: boolean; acp: boolean; externalMcp?: boolean }>();
  for (const t of harness.toolsOf(pluginId)) {
    byName.set(t.name, { name: t.name, risk: t.risk, native: true, acp: false });
  }
  for (const t of acp.toolsOf(pluginId)) {
    const existing = byName.get(t.name);
    if (existing) {
      existing.acp = true;
      if (t.risk === 'write') existing.risk = 'write';
    } else {
      byName.set(t.name, { name: t.name, risk: t.risk, native: false, acp: true });
    }
  }
  for (const t of externalMcp.toolsOf(pluginId)) {
    const existing = byName.get(t.name);
    if (existing) {
      existing.externalMcp = true;
      if (t.risk === 'write') existing.risk = 'write';
    } else {
      byName.set(t.name, { name: t.name, risk: t.risk, native: false, acp: false, externalMcp: true });
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Single shared view builder so `getPlugin(id)` is 100% deep-equal to `listPlugins().find(...)`. */
export function buildPluginView(deps: HostViewDeps, record: LoadedKernelPlugin): KernelPluginView {
  const reg = deps.db.getRegistry(record.id);
  const manifest = record.manifest;
  const enabled = reg?.enabled ?? false;
  const scope = reg?.scope ?? { scope: 'global' };
  const config = resolveConfigDefaults(manifest?.configSchema, reg?.config ?? {});
  const botConfigs = manifest ? deps.db.listBotConfigs(record.id) : {};

  const status: KernelPluginStatus = !manifest || record.status === 'error'
    ? 'error'
    : !enabled
      ? 'disabled'
      : record.status;

  const missingServices = status === 'pending' ? computeMissingServices(deps.root, record) : [];
  const clientBundleHash = manifest?.clientEntry ? deps.clientBundler.getCachedHash(record.id) : undefined;
  const hasPackageJson = isRegularFile(path.join(record.dir, 'package.json'));
  const hasDependencies = hasPackageJson && hasDeclaredDependencies(record.dir);
  const hasNodeModules = isRegularDir(path.join(record.dir, 'node_modules'));

  return {
    id: record.id,
    name: manifest?.name ?? record.id,
    version: manifest?.version ?? '0.0.0',
    description: manifest?.description ?? '',
    entry: manifest?.entry ?? '',
    ...(manifest?.clientEntry ? { clientEntry: manifest.clientEntry } : {}),
    ...(clientBundleHash ? { clientBundleHash } : {}),
    ...(record.builtin ? { builtin: true } : {}),
    ...(manifest?.platformWide ? { platformWide: true } : {}),
    ...(!record.builtin && reg?.sourceUrl ? { sourceUrl: reg.sourceUrl } : {}),
    enabled,
    scope,
    config,
    botConfigs,
    status,
    ...(record.error ? { error: record.error } : {}),
    inject: record.inject,
    provides: [...new Set([...record.provides, ...liveProvidesOf(deps.root, record.id)])].sort(),
    missingServices,
    registeredTools: collectRegisteredTools(deps.harness, deps.acp, deps.externalMcp, record.id),
    registeredRoutes: deps.http.routesOf(record.id),
    ...(manifest?.configSchema ? { configSchema: manifest.configSchema } : {}),
    ...(manifest?.botConfigSchema ? { botConfigSchema: manifest.botConfigSchema } : {}),
    ...(hasPackageJson ? { hasPackageJson: true } : {}),
    ...(hasDependencies ? { hasDependencies: true } : {}),
    ...(hasNodeModules ? { hasNodeModules: true } : {}),
    installedAt: reg?.installedAt ?? 0,
    updatedAt: reg?.updatedAt ?? 0,
  };
}

export async function listKernelClientEntries(
  deps: HostViewDeps,
  safeMode: boolean,
): Promise<KernelPluginClientsResponse> {
  if (safeMode) return { clients: [], safeMode: true };
  const clients: KernelPluginClientEntry[] = [];
  for (const record of [...deps.records.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const manifest = record.manifest;
    if (!manifest?.clientEntry || record.status === 'error') continue;
    const reg = deps.db.getRegistry(record.id);
    if (!reg?.enabled || reg.scope?.scope === 'off') continue;
    try {
      const bundled = await deps.clientBundler.bundle(record.id, record.dir, manifest.clientEntry);
      clients.push({
        id: record.id,
        name: manifest.name,
        version: manifest.version,
        clientEntry: manifest.clientEntry,
        bundleHash: bundled.hash,
        bundleUrl: `/api/kernel-plugins/${encodeURIComponent(record.id)}/client.js?h=${bundled.hash}`,
        scope: reg.scope ?? { scope: 'global' },
        config: resolveConfigDefaults(manifest.configSchema, reg.config ?? {}),
        botConfigs: deps.db.listBotConfigs(record.id),
      });
    } catch (error) {
      log.warn(`kernel plugin '${record.id}' client bundle failed: ${errorText(error)}`);
    }
  }
  return { clients, safeMode: false };
}
