import fs from 'node:fs';
import path from 'node:path';
import type { KernelPluginInstallDepsResult } from '../../contracts/kernel-plugins.js';
import { realpathIfExists } from '../../domain/path-normalize.js';
import type { PluginKernel } from '../host/host.js';
import { copyPluginDirectoryTree, errorText, isInsidePluginDir } from '../host/loader-utils.js';
import {
  buildNpmInstallArgs,
  commitStagedNodeModules,
  isRegularDir,
  isRegularFile,
  type NpmInstallRunner,
} from './deps.js';

export interface CreatorDepsInstallDeps {
  kernel: PluginKernel;
  pluginsDir: string;
  npmInstallTimeoutMs: number;
  runNpm: NpmInstallRunner;
  assertNotBuiltin: (id: string, action: string) => void;
}

export async function installKernelPluginDepsUnlocked(
  deps: CreatorDepsInstallDeps,
  id: string,
  options?: { allowScripts?: boolean; timeoutMs?: number },
): Promise<KernelPluginInstallDepsResult> {
  deps.assertNotBuiltin(id, 'install dependencies for');
  const liveDir = path.join(deps.pluginsDir, id);
  const realLiveDir = realpathIfExists(liveDir);
  if (!realLiveDir || !isRegularDir(liveDir)) {
    return { ok: false, id, code: 'not_found', error: `Kernel plugin '${id}' is not installed` };
  }
  const pkgPath = path.join(liveDir, 'package.json');
  if (!isRegularFile(pkgPath)) {
    return { ok: false, id, code: 'not_found', error: `package.json not found for kernel plugin '${id}'` };
  }
  const realPkg = realpathIfExists(pkgPath);
  if (!realPkg || !isInsidePluginDir(realLiveDir, realPkg)) {
    return { ok: false, id, error: `package.json escapes plugin directory: '${id}'` };
  }
  const hadImportedPluginWithNodeModules = deps.kernel.hasImportedPluginWithNodeModules(id);
  // Run npm install in an isolated staging copy so a failed or timed-out install never
  // leaves a half-written live node_modules behind or disturbs the running plugin.
  const stagingDir = fs.mkdtempSync(path.join(deps.pluginsDir, `.npm-staging-${id}-`));
  let output = '';
  try {
    copyPluginDirectoryTree(realLiveDir, stagingDir);
    const liveNm = path.join(realLiveDir, 'node_modules');
    if (isRegularDir(liveNm)) {
      fs.cpSync(liveNm, path.join(stagingDir, 'node_modules'), {
        recursive: true,
        verbatimSymlinks: true,
        dereference: false,
      });
    }
    const res = await deps.runNpm({
      cwd: stagingDir,
      args: buildNpmInstallArgs({ allowScripts: options?.allowScripts }),
      timeoutMs: options?.timeoutMs ?? deps.npmInstallTimeoutMs,
    });
    output = res.output;
    if (res.code !== 0) {
      return {
        ok: false,
        id,
        ...(res.output ? { output: res.output } : {}),
        error: `npm install failed with exit code ${res.code}`,
      };
    }
    // Commit ONLY dependency artifacts (node_modules, package-lock.json, and package.json if npm
    // changed it) back into liveDir, never replacing the whole directory.
    try {
      commitStagedNodeModules(realLiveDir, stagingDir);
    } catch (error) {
      return {
        ok: false,
        id,
        ...(output ? { output } : {}),
        error: `Failed to apply installed dependencies: ${errorText(error)}`,
      };
    }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  deps.kernel.clientBundler.invalidate(id);
  const safeMode = deps.kernel.isSafeMode();
  const plugin = await deps.kernel.reloadPluginUnlocked(id);
  const reloaded = !safeMode && Boolean(plugin);
  const failed = plugin?.status === 'error';
  if (!failed && !safeMode && plugin?.clientEntry) {
    const bundleDir = deps.kernel.getPluginLocation(id)?.dir ?? realLiveDir;
    try {
      await deps.kernel.clientBundler.bundle(id, bundleDir, plugin.clientEntry);
    } catch (bundleError) {
      return {
        ok: false,
        id,
        code: 'client_bundle_failed',
        reloaded,
        ...(output ? { output } : {}),
        ...(plugin ? { plugin } : {}),
        error: `Client bundle failed after installing dependencies: ${errorText(bundleError)}`,
      };
    }
  }
  const restartRequired = !failed && hadImportedPluginWithNodeModules;
  const warning = safeMode
    ? 'Dependencies were installed, but pi-bot is in safe mode (PI_BOT_SAFE_MODE=1); the plugin was not loaded. Exit safe mode or restart pi-bot for it to take effect.'
    : restartRequired
      ? (plugin?.status === 'disabled'
        ? 'Dependencies were installed, but previously loaded packages in node_modules may remain cached by Node.js (ESM/CJS); restart pi-bot to ensure upgraded dependencies take full effect.'
        : 'Dependencies were installed and the plugin entry was reloaded, but already-loaded packages in node_modules may remain cached by Node.js (ESM/CJS); restart pi-bot to ensure upgraded dependencies take full effect.')
      : undefined;
  return {
    ok: !failed,
    id,
    reloaded,
    ...(safeMode ? { safeMode: true } : {}),
    ...(output ? { output } : {}),
    ...(plugin ? { plugin } : {}),
    ...(restartRequired ? { restartRequired: true } : {}),
    ...(warning ? { warning } : {}),
    ...(failed && plugin?.error ? { error: plugin.error } : {}),
  };
}
