import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import type { ExtensionScope } from '../contracts/plugin-shared.js';
import type {
  KernelCreatorApplyResult,
  KernelCreatorImportPackageResult,
  KernelCreatorInspectResult,
  KernelCreatorManageResult,
  KernelCreatorRollbackResult,
  KernelCreatorSaveResult,
  KernelCreatorTestResult,
  KernelPluginBackupInfo,
  KernelPluginCatalogResponse,
  KernelPluginInstallDepsResult,
  KernelPluginValidationReport,
} from '../contracts/kernel-plugins.js';
import { EXTENSION_ID_RE } from '../domain/plugin-scope.js';
import { realpathIfExists } from '../domain/path-normalize.js';
import { createLogger } from '../log.js';
import { fsStamp } from '../util/files.js';
import { computePresetPluginState, swapPluginDirectorySafely } from './creator-state.js';
import { DRAFT_COPY_OPTIONS, MAX_DRAFT_FILES, MAX_FILE_BYTES, MAX_LOCKFILE_BYTES, MAX_TOTAL_DRAFT_BYTES, buildDraftPreview, checkDraftHashMismatch, computeDraftHash, importDraftZip, isRootLockfile } from './creator-package.js';
import {
  DEFAULT_NPM_INSTALL_TIMEOUT_MS,
  buildNpmInstallArgs,
  hasDeclaredDependencies,
  commitStagedNodeModules,
  defaultRunNpmInstall,
  isRegularDir,
  arePluginDepsMatching,
  isRegularFile,
  type NpmInstallRunner,
} from './deps.js';
import {
  DRY_RUN_TIMEOUT_MS,
  checkStaticDraftEntryExports,
  runDryRunInWorker,
} from './creator-dry-run.js';
import { validateKernelPluginDirectory, verifyPendingClientBundle } from './creator-validate.js';
import { migrateLegacyKernelPluginsTrash } from './plugin-trash.js';
import type { PluginKernel } from './host.js';
import {
  assertSafePluginId,
  copyPluginDirectoryTree,
  errorText,
  findPluginSymlinksRecursive,
  hasSymlinkInRelativePath,
  isInsidePluginDir,
  listPluginFilesRecursive,
  moveDirectory,
  normalizeRelativeFilePath,
  swapDirectoryAtomic,
} from './loader-utils.js';

const log = createLogger('kernel-creator');

export { MAX_DRAFT_FILES, MAX_FILE_BYTES, MAX_TOTAL_DRAFT_BYTES };
export const MAX_READ_BYTES = 128 * 1024;
export const MAX_BACKUPS_PER_PLUGIN = 5;
export { DRY_RUN_TIMEOUT_MS };

import { KERNEL_UI_SLOT_CATALOG } from './slot-catalog.js';
export { KERNEL_UI_SLOT_CATALOG };

export interface KernelPluginCreatorOptions {
  kernel: PluginKernel;
  pluginsDir?: string;
  draftsDir?: string;
  backupsDir?: string;
  trashDir?: string;
  dryRunTimeoutMs?: number;
  npmInstallTimeoutMs?: number;
  runNpm?: NpmInstallRunner;
  now?: () => number;
}

/**
 * Creator Mode authoring, static validation, isolated dry-run testing, atomic apply,
 * backup/rollback, and uninstall lifecycle service for Cordis Kernel Plugins.
 *
 * Intentionally holds ZERO imports from `src/runtime/*`.
 */
export class KernelPluginCreatorService {
  private readonly kernel: PluginKernel;
  private readonly pluginsDir: string;
  private readonly draftsDir: string;
  private readonly backupsDir: string;
  private readonly trashDir: string;
  private readonly dryRunTimeoutMs: number;
  private readonly npmInstallTimeoutMs: number;
  private readonly runNpm: NpmInstallRunner;
  private readonly now: () => number;
  private readonly pluginLocks = new Map<string, Promise<unknown>>();

  constructor(options: KernelPluginCreatorOptions) {
    this.kernel = options.kernel;
    this.pluginsDir = options.pluginsDir ?? options.kernel.getPluginsDir() ?? PATHS.kernelPlugins;
    this.draftsDir = options.draftsDir ?? PATHS.kernelPluginDrafts;
    this.backupsDir = options.backupsDir ?? PATHS.kernelPluginBackups;
    this.trashDir = options.trashDir ?? PATHS.kernelPluginsTrash;
    if (options.trashDir === undefined) migrateLegacyKernelPluginsTrash();
    this.dryRunTimeoutMs = options.dryRunTimeoutMs ?? DRY_RUN_TIMEOUT_MS;
    this.npmInstallTimeoutMs = options.npmInstallTimeoutMs ?? DEFAULT_NPM_INSTALL_TIMEOUT_MS;
    this.runNpm = options.runNpm ?? defaultRunNpmInstall;
    this.now = options.now ?? (() => Date.now());
  }

  private withPluginLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pluginLocks.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    this.pluginLocks.set(id, tail);
    void tail.finally(() => {
      if (this.pluginLocks.get(id) === tail) this.pluginLocks.delete(id);
    });
    return next;
  }

  catalog(): KernelPluginCatalogResponse {
    return {
      services: this.kernel.listServices(),
      slots: [...KERNEL_UI_SLOT_CATALOG],
      safeMode: this.kernel.isSafeMode(),
    };
  }

  listBackups(rawId: string): KernelPluginBackupInfo[] {
    const id = assertSafePluginId(rawId);
    const dir = path.join(this.backupsDir, id);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const items: KernelPluginBackupInfo[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      let version: string | undefined;
      let name: string | undefined;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, entry.name, 'plugin.json'), 'utf8')) as {
          version?: unknown;
          name?: unknown;
        };
        if (typeof raw.version === 'string') version = raw.version;
        if (typeof raw.name === 'string') name = raw.name;
      } catch {
        // ignore unreadable manifest
      }
      items.push({ id, stamp: entry.name, version, name });
    }
    return items.sort((a, b) => b.stamp.localeCompare(a.stamp));
  }

  async validateDirectory(dir: string, expectedId: string): Promise<KernelPluginValidationReport> {
    return await validateKernelPluginDirectory({
      dir,
      expectedId,
      pluginsDir: this.pluginsDir,
      liveServices: new Set(this.kernel.listServices().map((s) => s.name)),
      maxFileBytes: MAX_FILE_BYTES,
    });
  }

  async inspect(input?: {
    id?: string;
    source?: 'live' | 'draft' | 'auto';
    file?: string;
  }): Promise<KernelCreatorInspectResult> {
    const services = this.kernel.listServices();
    const slots = [...KERNEL_UI_SLOT_CATALOG];

    if (!input?.id) {
      const livePlugins = this.kernel.listPlugins();
      const liveIds = new Set(livePlugins.map((p) => p.id));
      const plugins = livePlugins.map((p) => ({
        ...p,
        hasDraft: fs.existsSync(path.join(this.draftsDir, p.id)),
        backupsCount: this.listBackups(p.id).length,
      }));
      const draftsOnly: Array<{ id: string; files: string[]; valid: boolean; errors: string[] }> = [];
      for (const draftId of this.listDraftIds()) {
        if (liveIds.has(draftId)) continue;
        const draftDir = path.join(this.draftsDir, draftId);
        const report = await this.validateDirectory(draftDir, draftId);
        draftsOnly.push({ id: draftId, files: listPluginFilesRecursive(draftDir), valid: report.ok, errors: report.errors });
      }
      return { kind: 'list', safeMode: this.kernel.isSafeMode(), plugins, draftsOnly, services, slots };
    }

    const id = assertSafePluginId(input.id);
    const loc = this.kernel.getPluginLocation(id);
    const liveDir = loc?.dir ?? path.join(this.pluginsDir, id);
    const draftDir = path.join(this.draftsDir, id);
    const hasLive = Boolean(loc) || fs.existsSync(liveDir);
    const hasDraft = fs.existsSync(draftDir);

    if (input.file) {
      const rel = normalizeRelativeFilePath(input.file);
      const sourcePref = input.source ?? 'auto';
      const chosenSource: 'live' | 'draft' =
        sourcePref === 'draft' ? 'draft' : sourcePref === 'live' ? 'live' : hasDraft ? 'draft' : 'live';
      if (chosenSource === 'draft' && !hasDraft) throw new Error(`Kernel plugin '${id}' has no draft directory`);
      if (chosenSource === 'live' && !hasLive) throw new Error(`Kernel plugin '${id}' is not installed`);
      const root = chosenSource === 'draft' ? draftDir : liveDir;
      if (hasSymlinkInRelativePath(root, rel)) throw new Error(`Symlink file access is not allowed: ${rel}`);
      const target = path.resolve(root, rel);
      if (!fs.existsSync(target)) throw new Error(`File not found: ${chosenSource}/${id}/${rel}`);
      const realTarget = fs.realpathSync(target);
      if (!isInsidePluginDir(fs.realpathSync(root), realTarget) || !fs.statSync(realTarget).isFile()) {
        throw new Error(`File path escapes plugin directory or is not a file: ${rel}`);
      }
      const buf = fs.readFileSync(realTarget);
      const truncated = buf.byteLength > MAX_READ_BYTES;
      return {
        kind: 'file',
        id,
        source: chosenSource,
        file: rel,
        content: (truncated ? buf.subarray(0, MAX_READ_BYTES) : buf).toString('utf8'),
        truncated,
      };
    }

    const live = this.kernel.getPlugin(id);
    return {
      kind: 'detail',
      id,
      ...(loc?.builtin ? { builtin: true } : {}),
      ...(live ? { live } : {}),
      liveFiles: hasLive ? listPluginFilesRecursive(liveDir) : [],
      hasDraft,
      draftFiles: hasDraft ? listPluginFilesRecursive(draftDir) : [],
      ...(hasDraft ? { draftValidation: await this.validateDirectory(draftDir, id) } : {}),
      backups: this.listBackups(id),
      services,
      slots,
    };
  }

  async saveDraft(input: {
    id: string;
    files?: Record<string, string>;
    deleteFiles?: string[];
    cloneFrom?: string;
    replaceAll?: boolean;
  }): Promise<KernelCreatorSaveResult> {
    const id = assertSafePluginId(input.id);
    return await this.withPluginLock(id, async () => {
      this.assertNotBuiltin(id, 'modify draft for');

      fs.mkdirSync(this.draftsDir, { recursive: true });
      const draftDir = path.join(this.draftsDir, id);
      const stagingDir = fs.mkdtempSync(path.join(this.draftsDir, `.staging-${id}-`));
      const copyOpts = DRAFT_COPY_OPTIONS;

      let files: string[];
      try {
        if (input.cloneFrom) {
          const srcId = assertSafePluginId(input.cloneFrom);
          const srcDir = this.kernel.getPluginLocation(srcId)?.dir ?? path.join(this.pluginsDir, srcId);
          if (!fs.existsSync(srcDir)) throw new Error(`cloneFrom plugin is not installed: ${srcId}`);
          copyPluginDirectoryTree(srcDir, stagingDir, copyOpts);
        } else if (!input.replaceAll && fs.existsSync(draftDir)) {
          copyPluginDirectoryTree(draftDir, stagingDir, copyOpts);
        }

        for (const rawDel of input.deleteFiles ?? []) {
          fs.rmSync(path.join(stagingDir, normalizeRelativeFilePath(rawDel)), { recursive: true, force: true });
        }

        const existingSizes = new Map<string, number>();
        let runningTotalBytes = 0;
        for (const rel of listPluginFilesRecursive(stagingDir)) {
          const size = fs.statSync(path.join(stagingDir, rel)).size;
          existingSizes.set(rel, size);
          if (!isRootLockfile(rel)) runningTotalBytes += size;
        }

        for (const [rawPath, content] of Object.entries(input.files ?? {})) {
          const rel = normalizeRelativeFilePath(rawPath);
          if (typeof content !== 'string') throw new Error(`File content must be a string: ${rel}`);
          const byteLen = Buffer.byteLength(content, 'utf8');
          const isLock = isRootLockfile(rel);
          if (isLock) {
            if (byteLen > MAX_LOCKFILE_BYTES) {
              throw new Error(`File exceeds lockfile size limit (${MAX_LOCKFILE_BYTES} bytes): ${rel}`);
            }
          } else if (byteLen > MAX_FILE_BYTES) {
            throw new Error(`File exceeds size limit (${MAX_FILE_BYTES} bytes): ${rel}`);
          }
          const prevSize = existingSizes.get(rel);
          if (!isLock) {
            const sourceCount = [...existingSizes.keys()].filter((k) => !isRootLockfile(k)).length;
            if (prevSize === undefined && sourceCount + 1 > MAX_DRAFT_FILES) {
              throw new Error(`Draft exceeds file count limit (${MAX_DRAFT_FILES})`);
            }
            const nextTotal = runningTotalBytes - (prevSize ?? 0) + byteLen;
            if (nextTotal > MAX_TOTAL_DRAFT_BYTES) {
              throw new Error(`Draft exceeds total size limit (${MAX_TOTAL_DRAFT_BYTES} bytes)`);
            }
            runningTotalBytes = nextTotal;
          }
          const full = path.join(stagingDir, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, content, 'utf8');
          existingSizes.set(rel, byteLen);
        }

        files = listPluginFilesRecursive(stagingDir);
        if (files.length === 0) throw new Error('Draft cannot be empty; provide at least plugin.json');
        swapDirectoryAtomic(stagingDir, draftDir);
      } catch (error) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        throw error;
      }

      const report = await this.validateDirectory(draftDir, id);
      return {
        ok: report.ok,
        id,
        files,
        ...(report.manifest ? { manifest: report.manifest } : {}),
        errors: report.errors,
        warnings: report.warnings,
        ...(report.missingServices ? { missingServices: report.missingServices } : {}),
        ...(report.clientBundleBytes !== undefined ? { clientBundleBytes: report.clientBundleBytes } : {}),
        ...(report.clientBundleHash !== undefined ? { clientBundleHash: report.clientBundleHash } : {}),
        ...(report.pendingDepsClientBundle ? { pendingDepsClientBundle: true } : {}),
      };
    });
  }

  async testDraft(input: {
    id: string;
    dryRunMount?: boolean;
    config?: Record<string, unknown>;
    draftHash?: string;
  }): Promise<KernelCreatorTestResult> {
    const id = assertSafePluginId(input.id);
    if (this.kernel.isSafeMode()) {
      return {
        ok: false,
        id,
        errors: ['安全模式（PI_BOT_SAFE_MODE=1）下禁止测试内核插件草稿'],
        warnings: [],
      };
    }

    const draftDir = path.join(this.draftsDir, id);
    if (!fs.existsSync(draftDir)) {
      return { ok: false, id, errors: [`Draft directory not found for kernel plugin '${id}'`], warnings: [] };
    }
    const stale = checkDraftHashMismatch(id, draftDir, input.draftHash);
    if (stale) return stale;

    const report = await this.validateDirectory(draftDir, id);
    if (!report.ok || !report.manifest) {
      return {
        ok: false,
        id,
        errors: report.errors,
        warnings: report.warnings,
        ...(report.manifest ? { manifest: report.manifest } : {}),
        ...(report.missingServices ? { missingServices: report.missingServices } : {}),
        ...(report.clientBundleBytes !== undefined ? { clientBundleBytes: report.clientBundleBytes } : {}),
        ...(report.clientBundleHash !== undefined ? { clientBundleHash: report.clientBundleHash } : {}),
      };
    }

    const liveServiceNames = this.kernel.listServices().map((s) => s.name);

    // Static export check (ZERO user code execution) when dryRunMount is not explicitly requested.
    if (input.dryRunMount !== true) {
      return await checkStaticDraftEntryExports({
        id,
        draftDir,
        manifest: report.manifest,
        liveServices: new Set(liveServiceNames),
        warnings: report.warnings,
        clientBundleBytes: report.clientBundleBytes,
        clientBundleHash: report.clientBundleHash,
      });
    }

    // Isolated worker dry-run mount with hard timeout and guaranteed tmpRoot cleanup.
    return await runDryRunInWorker({
      id,
      draftDir,
      manifest: report.manifest,
      overrideConfig: input.config,
      liveServices: liveServiceNames,
      warnings: report.warnings,
      timeoutMs: this.dryRunTimeoutMs,
      clientBundleBytes: report.clientBundleBytes,
      clientBundleHash: report.clientBundleHash,
    });
  }

  async applyDraft(input: {
    id: string; enable?: boolean; scope?: ExtensionScope; config?: Record<string, unknown>; discardDraft?: boolean; draftHash?: string;
  }): Promise<KernelCreatorApplyResult> {
    const id = assertSafePluginId(input.id);
    return await this.withPluginLock(id, async () => {
      this.assertNotBuiltin(id, 'overwrite');
      const draftDir = path.join(this.draftsDir, id);
      if (!fs.existsSync(draftDir)) return { ok: false, id, errors: [`Draft directory not found for kernel plugin '${id}'`] };
      if (input.draftHash !== undefined && computeDraftHash(draftDir) !== input.draftHash) {
        return { ok: false, id, code: 'draft_changed', errors: ['该插件草稿已被新的上传更新，请刷新预览后重试'] };
      }
      const report = await this.validateDirectory(draftDir, id);
      if (!report.ok) {
        return { ok: false, id, errors: report.errors, ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}) };
      }

      const presetPatch = Object.fromEntries(
        Object.entries({ enabled: input.enable, scope: input.scope, config: input.config })
          .filter(([, v]) => v !== undefined),
      );
      const prevRegistry = this.kernel.db.getRegistry(id);
      // Pre-check merged config size before touching live code, backups, or registry state.
      computePresetPluginState(id, prevRegistry, presetPatch);

      fs.mkdirSync(this.pluginsDir, { recursive: true });
      const liveDir = path.join(this.pluginsDir, id);
      const stagingDir = fs.mkdtempSync(path.join(this.pluginsDir, `.staging-${id}-`));
      let backupId: string | undefined;
      try {
        copyPluginDirectoryTree(draftDir, stagingDir, DRAFT_COPY_OPTIONS);
        backupId = await swapPluginDirectorySafely({
          id,
          pluginsDir: this.pluginsDir,
          backupsDir: this.backupsDir,
          liveDir,
          stagingDir,
          backupLiveDirectory: (target) => this.backupLiveDirectory(id, target),
          afterSwap: async () => {
            // Always run under the kernel lock so first-time installs default to enabled
            // while overwrites without explicit patch keep their existing registry state.
            await this.kernel.presetPluginState(id, presetPatch);
          },
        });
      } catch (error) {
        // Do NOT rmSync(stagingDir) here: swapPluginDirectorySafely cleans staging when safe and
        // intentionally preserves it (with node_modules) when the last dependency copy is inside.
        // presetPluginState only writes at its final upsert; on throw it wrote nothing,
        // so keep any registry row (including concurrent updates) unless this was a first install.
        if (!prevRegistry && this.kernel.db.getRegistry(id)) {
          try {
            this.kernel.db.deletePluginData(id);
          } catch (cleanupErr) {
            log.warn(`Failed to clean first-install registry row after applyDraft failure for ${id}`, cleanupErr);
          }
        }
        throw error;
      }

      const safeMode = this.kernel.isSafeMode();
      const plugin = await this.kernel.reloadPlugin(id);
      const reloaded = !safeMode && Boolean(plugin);
      const failed = plugin?.status === 'error';
      const bundleError = !failed
        ? await verifyPendingClientBundle(this.kernel.clientBundler, id, this.kernel.getPluginLocation(id)?.dir ?? liveDir, report)
        : undefined;
      if (bundleError) {
        return {
          ok: false, id, code: 'client_bundle_failed', reloaded, ...(safeMode ? { safeMode: true } : {}),
          ...(backupId ? { backupId } : {}), ...(plugin ? { plugin } : {}),
          errors: [bundleError], ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
        };
      }
      if (!failed && input.discardDraft !== false) fs.rmSync(draftDir, { recursive: true, force: true });
      return {
        ok: !failed, id, reloaded, ...(safeMode ? { safeMode: true } : {}),
        ...(backupId ? { backupId } : {}), ...(plugin ? { plugin } : {}),
        ...(failed && plugin?.error ? { errors: [plugin.error] } : {}),
        ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
      };
    });
  }

  async rollback(rawId: string, stamp?: string): Promise<KernelCreatorRollbackResult> {
    const id = assertSafePluginId(rawId);
    return await this.withPluginLock(id, async () => {
      this.assertNotBuiltin(id, 'rollback');
      const backups = this.listBackups(id);
      if (backups.length === 0) return { ok: false, id, error: `No backups found for kernel plugin '${id}'` };

      let chosen: KernelPluginBackupInfo | undefined;
      if (stamp) {
        const cleaned = stamp.trim();
        if (!cleaned || cleaned.includes('/') || cleaned.includes('\\') || cleaned.includes('..') || cleaned.includes('\0')) {
          return { ok: false, id, error: `Invalid backup stamp: ${stamp}` };
        }
        chosen = backups.find((b) => b.stamp === cleaned);
        if (!chosen) return { ok: false, id, error: `Backup '${cleaned}' not found for kernel plugin '${id}'` };
      } else {
        chosen = backups[0];
      }

      const backupDir = path.join(this.backupsDir, id, chosen!.stamp);
      const backupsRoot = realpathIfExists(path.join(this.backupsDir, id));
      const realBackupDir = realpathIfExists(backupDir);
      if (!backupsRoot || !realBackupDir || !isInsidePluginDir(backupsRoot, realBackupDir)) {
        return { ok: false, id, error: `Backup directory is missing or invalid: ${chosen!.stamp}` };
      }
      const stat = fs.lstatSync(backupDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { ok: false, id, error: `Backup entry is not a regular directory: ${chosen!.stamp}` };
      }
      const symlinks = findPluginSymlinksRecursive(backupDir);
      if (symlinks.length > 0) {
        return { ok: false, id, error: `Backup contains forbidden symlink(s): ${symlinks.join(', ')}` };
      }

      const liveDir = path.join(this.pluginsDir, id);
      const depsMatch = arePluginDepsMatching(liveDir, backupDir);
      // Compute before backup pruning: backing up live may evict the chosen oldest backup directory.
      const backupDeclaresDeps = hasDeclaredDependencies(backupDir);
      fs.mkdirSync(this.pluginsDir, { recursive: true });
      const stagingDir = fs.mkdtempSync(path.join(this.pluginsDir, `.rollback-${id}-`));
      let backupId: string | undefined;
      let reloadedPlugin: KernelCreatorRollbackResult['plugin'];
      try {
        // Copy the chosen backup before backing up live and pruning old backups: pruning may
        // evict the chosen (oldest) backup once the 5-backup cap is exceeded.
        copyPluginDirectoryTree(backupDir, stagingDir);
        backupId = await swapPluginDirectorySafely({
          id,
          pluginsDir: this.pluginsDir,
          backupsDir: this.backupsDir,
          liveDir,
          stagingDir,
          backupLiveDirectory: (target) => this.backupLiveDirectory(id, target),
          afterSwap: async () => {
            reloadedPlugin = await this.kernel.reloadPlugin(id);
          },
        });
      } catch (error) {
        // swapPluginDirectorySafely already cleaned staging or preserved it if it holds the only node_modules.
        try {
          await this.kernel.reloadPlugin(id);
        } catch {
          // best-effort reload of restored previous live version
        }
        return { ok: false, id, error: `Rollback failed: ${errorText(error)}` };
      }

      const plugin = reloadedPlugin ?? (await this.kernel.reloadPlugin(id));
      if (plugin?.status === 'error') {
        const hint = depsMatch
          ? ''
          : 'Dependencies changed in this backup and do not match the previous node_modules; run install-deps to install matching dependencies and recover. ';
        return {
          ok: false,
          id,
          restoredFrom: chosen!.stamp,
          ...(backupId ? { backupId } : {}),
          plugin,
          error: `${hint}${plugin.error ?? 'Restored plugin failed to load'}`,
        };
      }
      const depsNotice =
        !depsMatch && backupDeclaresDeps
          ? 'Dependencies in this backup do not match the previous node_modules; run install-deps to ensure dependencies match.'
          : undefined;
      return {
        ok: true,
        id,
        restoredFrom: chosen!.stamp,
        ...(backupId ? { backupId } : {}),
        ...(plugin ? { plugin } : {}),
        ...(depsNotice ? { warning: depsNotice } : {}),
      };
    });
  }

  async installDeps(
    rawId: string,
    options?: { allowScripts?: boolean; timeoutMs?: number },
  ): Promise<KernelPluginInstallDepsResult> {
    const id = assertSafePluginId(rawId);
    return await this.withPluginLock(id, () => this.installDepsUnlocked(id, options));
  }

  private async installDepsUnlocked(
    id: string,
    options?: { allowScripts?: boolean; timeoutMs?: number },
  ): Promise<KernelPluginInstallDepsResult> {
    this.assertNotBuiltin(id, 'install dependencies for');
    const liveDir = path.join(this.pluginsDir, id);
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
    const hadImportedPluginWithNodeModules = this.kernel.hasImportedPluginWithNodeModules(id);
    // Run npm install in an isolated staging copy so a failed or timed-out install never
    // leaves a half-written live node_modules behind or disturbs the running plugin.
    const stagingDir = fs.mkdtempSync(path.join(this.pluginsDir, `.npm-staging-${id}-`));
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
      const res = await this.runNpm({
        cwd: stagingDir,
        args: buildNpmInstallArgs({ allowScripts: options?.allowScripts }),
        timeoutMs: options?.timeoutMs ?? this.npmInstallTimeoutMs,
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
      // changed it) back into liveDir, never replacing the whole directory (preserves .git, symlinks,
      // and user files that copyPluginDirectoryTree intentionally skips). On failure old node_modules
      // has already been restored by commitStagedNodeModules.
      try {
        commitStagedNodeModules(realLiveDir, stagingDir);
      } catch (error) {
        return { ok: false, id, ...(output ? { output } : {}), error: `Failed to apply installed dependencies: ${errorText(error)}` };
      }
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
    this.kernel.clientBundler.invalidate(id);
    const safeMode = this.kernel.isSafeMode();
    const plugin = await this.kernel.reloadPlugin(id);
    const reloaded = !safeMode && Boolean(plugin);
    const failed = plugin?.status === 'error';
    if (!failed && !safeMode && plugin?.clientEntry) {
      const bundleDir = this.kernel.getPluginLocation(id)?.dir ?? realLiveDir;
      try {
        await this.kernel.clientBundler.bundle(id, bundleDir, plugin.clientEntry);
      } catch (bundleError) {
        return { ok: false, id, code: 'client_bundle_failed', reloaded, ...(output ? { output } : {}), ...(plugin ? { plugin } : {}), error: `Client bundle failed after installing dependencies: ${errorText(bundleError)}` };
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
      ok: !failed, id, reloaded, ...(safeMode ? { safeMode: true } : {}), ...(output ? { output } : {}),
      ...(plugin ? { plugin } : {}), ...(restartRequired ? { restartRequired: true } : {}),
      ...(warning ? { warning } : {}), ...(failed && plugin?.error ? { error: plugin.error } : {}),
    };
  }

  async manage(input: {
    id: string;
    enabled?: boolean;
    scope?: ExtensionScope;
    config?: Record<string, unknown>;
    botId?: string;
    botConfig?: Record<string, unknown>;
    installDeps?: boolean;
    allowScripts?: boolean;
    uninstall?: boolean;
  }): Promise<KernelCreatorManageResult & { trashPath?: string; output?: string }> {
    const id = assertSafePluginId(input.id);
    return await this.withPluginLock(id, async () => {
      if (input.uninstall) {
        this.assertNotBuiltin(id, 'uninstall');
        const liveDir = path.join(this.pluginsDir, id);
        if (!this.kernel.getPluginLocation(id) && !fs.existsSync(liveDir)) {
          return { ok: false, id, error: `Kernel plugin '${id}' is not installed` };
        }
        await this.kernel.removePlugin(id);
        let trashPath: string | undefined;
        if (fs.existsSync(liveDir)) {
          const nowMs = this.now();
          const trashParent = path.join(this.trashDir, new Date(nowMs).toISOString().slice(0, 10));
          fs.mkdirSync(trashParent, { recursive: true });
          const base = path.join(trashParent, `${id}-${fsStamp(nowMs)}`);
          let trashDest = base;
          for (let i = 1; fs.existsSync(trashDest); i += 1) trashDest = `${base}-${i}`;
          moveDirectory(liveDir, trashDest);
          trashPath = trashDest;
        }
        return { ok: true, id, uninstalled: true, ...(trashPath ? { trashPath } : {}) };
      }

      let installMeta: { output?: string; warning?: string; restartRequired?: true } = {};
      if (input.installDeps) {
        const installed = await this.installDepsUnlocked(id, { allowScripts: input.allowScripts });
        if (!installed.ok) {
          return {
            ok: false,
            id,
            ...(installed.output ? { output: installed.output } : {}),
            ...(installed.plugin ? { plugin: installed.plugin } : {}),
            error: installed.error ?? 'Failed to install plugin dependencies',
          };
        }
        installMeta = {
          ...(installed.output ? { output: installed.output } : {}),
          ...(installed.restartRequired ? { restartRequired: true as const } : {}),
          ...(installed.warning ? { warning: installed.warning } : {}),
        };
      }
      const hasStatePatch = input.enabled !== undefined || input.scope !== undefined || input.config !== undefined || input.botId !== undefined || input.botConfig !== undefined;
      if (input.installDeps && !hasStatePatch) {
        const plugin = this.kernel.getPlugin(id);
        return { ok: true, id, ...(plugin ? { plugin } : {}), ...installMeta };
      }
      const plugin = await this.kernel.updatePluginState(id, {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
        ...(input.botId !== undefined ? { botId: input.botId } : {}),
        ...(input.botConfig !== undefined ? { botConfig: input.botConfig } : {}),
      });
      if (!plugin) return { ok: false, id, error: `Kernel plugin '${id}' not found or manifest invalid` };
      return { ok: true, id, plugin, ...installMeta };
    });
  }

  // ── Internal helpers ───────────────────────────────────────────────────────

  importPackageZip(zipBytes: Buffer): Promise<KernelCreatorImportPackageResult> {
    return importDraftZip(this.kernel, this.draftsDir, zipBytes, (id, fn) => this.withPluginLock(id, fn), (d, i) => this.validateDirectory(d, i));
  }
  previewDraft(rawId: string): Promise<KernelCreatorImportPackageResult> {
    return buildDraftPreview(this.kernel, this.draftsDir, rawId, (id, fn) => this.withPluginLock(id, fn), (d, i) => this.validateDirectory(d, i));
  }

  private assertNotBuiltin(id: string, action: string): void {
    if (this.kernel.getPluginLocation(id)?.builtin) {
      throw new Error(`Cannot ${action} built-in kernel plugin '${id}'`);
    }
  }

  private listDraftIds(): string[] {
    try {
      return fs
        .readdirSync(this.draftsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.isSymbolicLink() && EXTENSION_ID_RE.test(e.name))
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  }

  private backupLiveDirectory(id: string, liveDir: string): string | undefined {
    if (!fs.existsSync(liveDir)) return undefined;
    const extBackupsRoot = path.join(this.backupsDir, id);
    fs.mkdirSync(extBackupsRoot, { recursive: true });
    let stamp = fsStamp(this.now());
    let dest = path.join(extBackupsRoot, stamp);
    for (let i = 1; fs.existsSync(dest); i += 1) {
      stamp = `${fsStamp(this.now())}-${i}`;
      dest = path.join(extBackupsRoot, stamp);
    }
    const staging = fs.mkdtempSync(path.join(extBackupsRoot, `.bak-${id}-`));
    try {
      copyPluginDirectoryTree(liveDir, staging);
      fs.renameSync(staging, dest);
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    for (const stale of this.listBackups(id).slice(MAX_BACKUPS_PER_PLUGIN)) {
      try {
        fs.rmSync(path.join(extBackupsRoot, stale.stamp), { recursive: true, force: true });
      } catch (error) {
        log.warn(`Failed to prune stale kernel plugin backup ${id}/${stale.stamp}`, error);
      }
    }
    return stamp;
  }
}
