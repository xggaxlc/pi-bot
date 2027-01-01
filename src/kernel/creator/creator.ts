import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../config.js';
import type { ExtensionScope } from '../../contracts/plugin-shared.js';
import type {
  KernelCreatorApplyResult,
  KernelCreatorImportPackageResult,
  KernelCreatorInspectResult,
  KernelCreatorManageResult,
  KernelCreatorRollbackResult,
  KernelCreatorSaveResult,
  KernelCreatorTestResult,
  KernelCreatorUpdateResult,
  KernelPluginBackupInfo,
  KernelPluginCatalogResponse,
  KernelPluginUpdateCheck,
  KernelPluginInstallDepsResult,
  KernelPluginValidationReport,
} from '../../contracts/kernel-plugins.js';
import { fsStamp } from '../../util/files.js';
import {
  applyPluginDirectoryUnlocked,
  listPluginBackups,
  prunePluginBackups,
} from './creator-state.js';
import { rollbackKernelPlugin } from './creator-rollback.js';
import { withPluginLock } from '../host/plugin-locks.js';
import { DRAFT_COPY_OPTIONS, MAX_DRAFT_FILES, MAX_FILE_BYTES, MAX_LOCKFILE_BYTES, MAX_TOTAL_DRAFT_BYTES, buildDraftPreview, computeDraftHash, importDraftZip, isRootLockfile, testDraftLocked } from './creator-package.js';
import { fetchGitHubPluginArchive, normalizeGitHubPluginUrl } from './creator-github.js';
import { KernelPluginUpdateService, clearDraftSource, commitDraftSource, writeDraftSource } from './creator-update.js';
import {
  DEFAULT_NPM_INSTALL_TIMEOUT_MS,
  defaultRunNpmInstall,
  type NpmInstallRunner,
} from './deps.js';
import { installKernelPluginDepsUnlocked } from './creator-deps-install.js';
import { MAX_READ_BYTES, inspectKernelPlugins } from './creator-inspect.js';
import { DRY_RUN_TIMEOUT_MS } from './creator-dry-run.js';
import { validateKernelPluginDirectory, verifyPendingClientBundle } from './creator-validate.js';
import { migrateLegacyKernelPluginsTrash } from '../host/plugin-trash.js';
import type { PluginKernel } from '../host/host.js';
import {
  assertSafePluginId,
  copyPluginDirectoryTree,
  listPluginFilesRecursive,
  moveDirectory,
  normalizeRelativeFilePath,
  swapDirectoryAtomic,
} from '../host/loader-utils.js';

export { MAX_DRAFT_FILES, MAX_FILE_BYTES, MAX_READ_BYTES, MAX_TOTAL_DRAFT_BYTES };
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
  githubFetch?: typeof fetch;
  githubTimeoutMs?: number;
  /** Update-check cache TTL per GitHub source URL (default 10 minutes). */
  updateCheckTtlMs?: number;
  now?: () => number;
}

type ApplyDraftInput = { id: string; enable?: boolean; scope?: ExtensionScope; config?: Record<string, unknown>; discardDraft?: boolean; draftHash?: string };
type RunWithPluginLockFn = <T>(id: string, fn: () => Promise<T>) => Promise<T>;
/** Used when the caller already holds `withPluginLock(id)` (the lock is not re-entrant). */
const runWithoutPluginLock: RunWithPluginLockFn = (_id, fn) => fn();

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
  private readonly githubFetch?: typeof fetch;
  private readonly githubTimeoutMs?: number;
  private readonly now: () => number;
  private readonly updates: KernelPluginUpdateService;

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
    this.githubFetch = options.githubFetch;
    this.githubTimeoutMs = options.githubTimeoutMs;
    this.now = options.now ?? (() => Date.now());
    this.updates = new KernelPluginUpdateService({ kernel: this.kernel, githubFetch: this.githubFetch, githubTimeoutMs: this.githubTimeoutMs, updateCheckTtlMs: options.updateCheckTtlMs, now: this.now });
  }

  catalog(): KernelPluginCatalogResponse {
    return {
      services: this.kernel.listServices(),
      slots: [...KERNEL_UI_SLOT_CATALOG],
      safeMode: this.kernel.isSafeMode(),
    };
  }

  listBackups(rawId: string): KernelPluginBackupInfo[] {
    return listPluginBackups(this.backupsDir, assertSafePluginId(rawId));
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

  inspect(input?: {
    id?: string;
    source?: 'live' | 'draft' | 'auto';
    file?: string;
  }): Promise<KernelCreatorInspectResult> {
    return inspectKernelPlugins(
      {
        kernel: this.kernel,
        pluginsDir: this.pluginsDir,
        draftsDir: this.draftsDir,
        listBackups: (rawId) => this.listBackups(rawId),
        validateDirectory: (dir, expectedId) => this.validateDirectory(dir, expectedId),
      },
      input,
    );
  }

  async saveDraft(input: {
    id: string;
    files?: Record<string, string>;
    deleteFiles?: string[];
    cloneFrom?: string;
    replaceAll?: boolean;
  }): Promise<KernelCreatorSaveResult> {
    const id = assertSafePluginId(input.id);
    return await withPluginLock(id, async () => {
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

  testDraft(input: {
    id: string;
    dryRunMount?: boolean;
    config?: Record<string, unknown>;
    draftHash?: string;
  }): Promise<KernelCreatorTestResult> {
    return testDraftLocked(
      {
        kernel: this.kernel,
        draftsDir: this.draftsDir,
        dryRunTimeoutMs: this.dryRunTimeoutMs,
        runWithPluginLock: (id, fn) => withPluginLock(id, fn),
        validateDirectory: (d, i) => this.validateDirectory(d, i),
      },
      input,
    );
  }

  async applyDraft(input: ApplyDraftInput): Promise<KernelCreatorApplyResult> {
    return await withPluginLock(assertSafePluginId(input.id), () => this.applyDraftUnlocked(input));
  }

  /** Caller must already hold `withPluginLock(id)`. */
  private async applyDraftUnlocked(input: ApplyDraftInput): Promise<KernelCreatorApplyResult> {
    const id = assertSafePluginId(input.id);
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
    return await applyPluginDirectoryUnlocked({
      kernel: this.kernel,
      id,
      sourceDir: draftDir,
      pluginsDir: this.pluginsDir,
      backupsDir: this.backupsDir,
      report,
      presetPatch,
      copyOptions: DRAFT_COPY_OPTIONS,
      backupLiveDirectory: (target) => this.backupLiveDirectory(id, target),
      verifyClientBundle: (pid, dir, rep) => verifyPendingClientBundle(this.kernel.clientBundler, pid, dir, rep),
      onSuccess: () => {
        if (input.discardDraft !== false) fs.rmSync(draftDir, { recursive: true, force: true });
        commitDraftSource(this.draftsDir, this.kernel.db, id, { keepSidecar: input.discardDraft === false });
      },
    });
  }

  rollback(rawId: string, stamp?: string): Promise<KernelCreatorRollbackResult> {
    return rollbackKernelPlugin(
      {
        kernel: this.kernel,
        pluginsDir: this.pluginsDir,
        backupsDir: this.backupsDir,
        maxBackupsPerPlugin: MAX_BACKUPS_PER_PLUGIN,
        listBackups: (id) => this.listBackups(id),
        backupLiveDirectory: (id, liveDir, options) => this.backupLiveDirectory(id, liveDir, options),
        assertNotBuiltin: (id, action) => this.assertNotBuiltin(id, action),
      },
      rawId,
      stamp,
    );
  }

  async installDeps(
    rawId: string,
    options?: { allowScripts?: boolean; timeoutMs?: number },
  ): Promise<KernelPluginInstallDepsResult> {
    const id = assertSafePluginId(rawId);
    return await withPluginLock(id, () => this.installDepsUnlocked(id, options));
  }

  private installDepsUnlocked(
    id: string,
    options?: { allowScripts?: boolean; timeoutMs?: number },
  ): Promise<KernelPluginInstallDepsResult> {
    return installKernelPluginDepsUnlocked(
      {
        kernel: this.kernel,
        pluginsDir: this.pluginsDir,
        npmInstallTimeoutMs: this.npmInstallTimeoutMs,
        runNpm: this.runNpm,
        assertNotBuiltin: (pluginId, action) => this.assertNotBuiltin(pluginId, action),
      },
      id,
      options,
    );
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
    return await withPluginLock(id, async () => {
      if (input.uninstall) {
        this.assertNotBuiltin(id, 'uninstall');
        const liveDir = path.join(this.pluginsDir, id);
        if (!this.kernel.getPluginLocation(id) && !fs.existsSync(liveDir)) {
          return { ok: false, id, error: `Kernel plugin '${id}' is not installed` };
        }
        await this.kernel.removePluginUnlocked(id);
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
      const plugin = await this.kernel.updatePluginStateUnlocked(id, {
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
    return importDraftZip(this.kernel, this.draftsDir, zipBytes, (id, fn) => withPluginLock(id, fn), (d, i) => this.validateDirectory(d, i), {
      onDraftSaved: (id) => clearDraftSource(this.draftsDir, id),
    });
  }
  async importPackageFromGitHub(url: string, options: { expectedId?: string; recordedSourceUrl?: string; locked?: boolean } = {}): Promise<KernelCreatorImportPackageResult> {
    const normalizedUrl = normalizeGitHubPluginUrl(url);
    const recordedUrl = normalizeGitHubPluginUrl(options.recordedSourceUrl ?? url);
    const runWithLock: RunWithPluginLockFn = options.locked ? runWithoutPluginLock : (id, fn) => withPluginLock(id, fn);
    const { zipBytes, source } = await fetchGitHubPluginArchive(normalizedUrl, { fetch: this.githubFetch, timeoutMs: this.githubTimeoutMs });
    return await importDraftZip(this.kernel, this.draftsDir, zipBytes, runWithLock, (d, i) => this.validateDirectory(d, i), {
      subdir: source.subdir, missingManifestCode: 'missing_plugin_json', source,
      ...(options.expectedId !== undefined ? { expectedId: options.expectedId } : {}),
      onDraftSaved: (id, ok) => { if (ok) writeDraftSource(this.draftsDir, id, recordedUrl); },
    });
  }
  previewDraft(rawId: string): Promise<KernelCreatorImportPackageResult> {
    return buildDraftPreview(this.kernel, this.draftsDir, rawId, (id, fn) => withPluginLock(id, fn), (d, i) => this.validateDirectory(d, i));
  }
  checkGithubUpdates(options?: { force?: boolean }): Promise<KernelPluginUpdateCheck[]> {
    return this.updates.checkGithubUpdates(options);
  }
  async updateFromGithub(rawId: string): Promise<KernelCreatorUpdateResult> {
    const id = assertSafePluginId(rawId);
    return withPluginLock(id, () => this.updates.updateFromGithub(id, {
      validateDirectory: (dir, expectedId) => this.validateDirectory(dir, expectedId),
      applyStagedDirectory: ({ id: targetId, sourceDir, report, sourceUrl }) =>
        applyPluginDirectoryUnlocked({
          kernel: this.kernel,
          id: targetId,
          sourceDir,
          pluginsDir: this.pluginsDir,
          backupsDir: this.backupsDir,
          report,
          presetPatch: {},
          copyOptions: DRAFT_COPY_OPTIONS,
          backupLiveDirectory: (target) => this.backupLiveDirectory(targetId, target),
          verifyClientBundle: (pid, dir, rep) => verifyPendingClientBundle(this.kernel.clientBundler, pid, dir, rep),
          onSuccess: () => this.kernel.db.setRegistrySourceUrl(targetId, sourceUrl),
        }),
    }));
  }

  private assertNotBuiltin(id: string, action: string): void {
    if (this.kernel.getPluginLocation(id)?.builtin) {
      throw new Error(`Cannot ${action} built-in kernel plugin '${id}'`);
    }
  }

  private backupLiveDirectory(id: string, liveDir: string, options?: { prune?: boolean }): string | undefined {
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
    if (options?.prune !== false) {
      prunePluginBackups(this.backupsDir, id, this.listBackups(id), MAX_BACKUPS_PER_PLUGIN);
    }
    return stamp;
  }
}
