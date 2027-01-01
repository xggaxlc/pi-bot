import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import type { KernelCreatorTestResult, KernelPluginManifest } from '../../contracts/kernel-plugins.js';
import { realpathIfExists } from '../../domain/path-normalize.js';
import {
  errorText,
  extractPluginEntry,
  isInsidePluginDir,
  normalizeInjectList,
  runKernelDryRunMount,
  type PluginModuleShape,
} from '../host/loader-utils.js';
import { installKernelModuleHooks, registerKernelPluginRoot } from '../host/module-hooks.js';

interface DryRunWorkerData {
  id: string;
  draftDir: string;
  manifest: KernelPluginManifest;
  overrideConfig?: Record<string, unknown>;
  liveServices: string[];
  tmpRoot: string;
}

async function main(): Promise<void> {
  const data = workerData as DryRunWorkerData;
  const result: KernelCreatorTestResult = {
    ok: true,
    id: data.id,
    errors: [],
    warnings: [],
    manifest: data.manifest,
  };

  try {
    installKernelModuleHooks();
    const realDir = realpathIfExists(data.draftDir);
    if (!realDir) {
      throw new Error(`Draft directory not found: ${data.draftDir}`);
    }
    const realEntry = realpathIfExists(path.resolve(data.draftDir, data.manifest.entry));
    if (!realEntry || !isInsidePluginDir(realDir, realEntry)) {
      throw new Error(`Entry file escapes draft directory: ${data.manifest.entry}`);
    }
    registerKernelPluginRoot(realDir);
    const mod = (await import(`${pathToFileURL(realEntry).href}?creatorTest=${Date.now()}`)) as PluginModuleShape;
    const extracted = extractPluginEntry(mod);
    const inject = [...new Set([...(data.manifest.inject ?? []), ...normalizeInjectList(extracted.inject)])];
    const liveSet = new Set(data.liveServices);
    result.inject = inject;
    result.missingServices = inject.filter((dep) => !liveSet.has(dep));

    await runKernelDryRunMount({
      id: data.id,
      manifest: data.manifest,
      component: extracted.component,
      inject,
      overrideConfig: data.overrideConfig,
      result,
      tmpRoot: data.tmpRoot,
    });
  } catch (error) {
    result.ok = false;
    result.dryRunStatus = 'failed';
    result.errors.push(`Dry-run mount failed: ${errorText(error)}`);
  }

  parentPort?.postMessage(result);
}

void main();
