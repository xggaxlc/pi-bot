import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { PATHS } from '../config.js';
import type { ExtensionScope } from '../contracts/plugin-shared.js';
import type {
  KernelCreatorApplyResult,
  KernelCreatorInspectResult,
  KernelCreatorManageResult,
  KernelCreatorRollbackResult,
  KernelCreatorSaveResult,
  KernelCreatorTestResult,
  KernelPluginBackupInfo,
  KernelPluginCatalogResponse,
  KernelPluginManifest,
  KernelPluginSlotCatalogEntry,
  KernelPluginValidationReport,
} from '../contracts/kernel-plugins.js';
import { EXTENSION_ID_RE } from '../domain/plugin-scope.js';
import { realpathIfExists } from '../domain/path-normalize.js';
import { createLogger } from '../log.js';
import { fsStamp } from '../util/files.js';
import { KernelClientBundler } from './client-bundler.js';
import { computePresetPluginState, restoreLiveDirectoryFromBackup } from './creator-state.js';
import {
  DRY_RUN_TIMEOUT_MS,
  checkStaticDraftEntryExports,
  runDryRunInWorker,
} from './creator-dry-run.js';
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
import { validateKernelPluginManifest } from './manifest.js';

const log = createLogger('kernel-creator');

export const MAX_DRAFT_FILES = 64;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_DRAFT_BYTES = 2 * 1024 * 1024;
export const MAX_READ_BYTES = 128 * 1024;
export const MAX_BACKUPS_PER_PLUGIN = 5;
export { DRY_RUN_TIMEOUT_MS };

const SYNTAX_CHECK_EXT_RE = /\.(?:ts|tsx|mts|js|mjs)$/i;

/**
 * Authoritative catalog of the 8 core frontend UI slots exported by `web/src/plugins/slotRegistry.ts`.
 */
export const KERNEL_UI_SLOT_CATALOG: readonly KernelPluginSlotCatalogEntry[] = Object.freeze([
  {
    name: 'entry.renderer',
    shape: 'keyed',
    description: 'Mounted in ChatEntryRow to render custom chat transcript entry kinds (keyed by entry.kind).',
    props: '{ entry: ThreadEntry; activeBot: BotConfig | null; allBots: BotConfig[] }',
  },
  {
    name: 'inspector.section',
    shape: 'list',
    description: 'Mounted in RightTaskPanel inspector sidebar as ordered collapsible/panel sections.',
    props: '{ activeBot: BotConfig | null; conversationId?: string | null }',
  },
  {
    name: 'sidebar.section',
    shape: 'list',
    description: 'Mounted in Sidebar navigation area as ordered custom sections.',
    props: '{ activeBot: BotConfig | null; bots: BotConfig[] }',
  },
  {
    name: 'chat.overlay',
    shape: 'list',
    description: 'Mounted in App main chat workspace for floating overlays, banners, or toolbars.',
    props: '{ activeBot: BotConfig | null; conversationId?: string | null }',
  },
  {
    name: 'bot.settings.tab',
    shape: 'keyed',
    description: 'Mounted in EditBotModal as extra bot configuration tabs (keyed by tab id; meta: { id, label, shortLabel? }).',
    props: '{ bot: BotConfig | null }',
  },
  {
    name: 'app.settings.tab',
    shape: 'keyed',
    description: 'Mounted in SettingsModal as extra app-wide settings tabs (keyed by tab id; meta: { id, label }).',
    props: '{ activeBot: BotConfig | null; bots: BotConfig[] }',
  },
  {
    name: 'runtime.metrics',
    shape: 'list',
    description: 'Mounted in RuntimeSection for live performance/runtime metric cards (meta: { summarize?, hasContent? }).',
    props: '{ liveState: LiveStateView | null; botId: string | null; isAcpBot: boolean }',
  },
  {
    name: 'message.footer',
    shape: 'list',
    description: 'Mounted in MessageBubbleRow below assistant replies for per-turn badges/metadata (meta: { hasContent? }).',
    props: '{ entry: ThreadEntry; botId: string | null; telemetry?: EntryTelemetry }',
  },
]);

export interface KernelPluginCreatorOptions {
  kernel: PluginKernel;
  pluginsDir?: string;
  draftsDir?: string;
  backupsDir?: string;
  trashDir?: string;
  dryRunTimeoutMs?: number;
  now?: () => number;
}

function loaderForFile(rel: string): esbuild.Loader {
  if (/\.tsx$/i.test(rel)) return 'tsx';
  if (/\.(?:ts|mts)$/i.test(rel)) return 'ts';
  return 'js';
}

function formatEsbuildError(error: unknown): string {
  const errs = (error as { errors?: Array<{ text: string; location?: { file?: string; line?: number; column?: number } | null }> })?.errors;
  if (Array.isArray(errs) && errs.length > 0) {
    return errs
      .slice(0, 5)
      .map((e) => `${e.location ? `${e.location.file ?? ''}:${e.location.line ?? 0}:${e.location.column ?? 0} ` : ''}${e.text}`.trim())
      .join('; ');
  }
  return errorText(error);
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
  private readonly now: () => number;
  private readonly pluginLocks = new Map<string, Promise<unknown>>();

  constructor(options: KernelPluginCreatorOptions) {
    this.kernel = options.kernel;
    this.pluginsDir = options.pluginsDir ?? options.kernel.getPluginsDir() ?? PATHS.kernelPlugins;
    this.draftsDir = options.draftsDir ?? PATHS.kernelPluginDrafts;
    this.backupsDir = options.backupsDir ?? PATHS.kernelPluginBackups;
    this.trashDir = options.trashDir ?? PATHS.kernelPluginsTrash;
    this.dryRunTimeoutMs = options.dryRunTimeoutMs ?? DRY_RUN_TIMEOUT_MS;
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
    const errors: string[] = [];
    const warnings: string[] = [];
    const missingServices: string[] = [];
    let clientBundleBytes: number | undefined;
    let clientBundleHash: string | undefined;

    if (!fs.existsSync(dir)) return { ok: false, errors: [`Plugin directory not found: ${dir}`], warnings };
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, errors: ['Plugin directory must be a regular directory (not a symlink)'], warnings };
    }
    const realDir = fs.realpathSync(dir);

    for (const symRel of findPluginSymlinksRecursive(dir)) {
      errors.push(`Symlink is not allowed inside kernel plugin directory: ${symRel}`);
    }

    const manifestPath = path.join(dir, 'plugin.json');
    if (hasSymlinkInRelativePath(dir, 'plugin.json')) {
      return { ok: false, errors: [...errors, 'plugin.json must not be a symlink'], warnings };
    }
    if (!fs.existsSync(manifestPath)) {
      return { ok: false, errors: [...errors, 'Missing plugin.json'], warnings };
    }

    let manifest: KernelPluginManifest;
    try {
      const realManifest = fs.realpathSync(manifestPath);
      if (!isInsidePluginDir(realDir, realManifest) || !fs.statSync(realManifest).isFile()) {
        return { ok: false, errors: [...errors, 'plugin.json escapes plugin directory or is not a regular file'], warnings };
      }
      const validated = validateKernelPluginManifest(JSON.parse(fs.readFileSync(realManifest, 'utf8')));
      if (!validated.ok) return { ok: false, errors: [...errors, ...validated.errors], warnings };
      manifest = validated.manifest;
    } catch (error) {
      return { ok: false, errors: [...errors, `plugin.json parse error: ${errorText(error)}`], warnings };
    }

    if (manifest.id !== expectedId) {
      errors.push(`plugin.json id ('${manifest.id}') must match target id ('${expectedId}')`);
    }

    this.checkManifestFile(dir, realDir, manifest.entry, 'Entry file', errors);

    // Syntax-check every JS/TS/TSX/MJS/MTS file via esbuild.transform (ZERO user code execution).
    for (const rel of listPluginFilesRecursive(dir)) {
      if (!SYNTAX_CHECK_EXT_RE.test(rel) || hasSymlinkInRelativePath(dir, rel)) continue;
      const realTarget = fs.realpathSync(path.join(dir, rel));
      if (!isInsidePluginDir(realDir, realTarget)) {
        errors.push(`File escapes plugin directory: ${rel}`);
        continue;
      }
      const stat = fs.statSync(realTarget);
      if (!stat.isFile()) continue;
      if (stat.size > MAX_FILE_BYTES) {
        errors.push(`File exceeds size limit (${MAX_FILE_BYTES} bytes): ${rel}`);
        continue;
      }
      const loader = loaderForFile(rel);
      try {
        await esbuild.transform(fs.readFileSync(realTarget, 'utf8'), {
          loader,
          format: 'esm',
          sourcefile: rel,
          target: 'es2022',
          ...(loader === 'tsx' ? { jsx: 'automatic' } : {}),
          logLevel: 'silent',
        });
      } catch (error) {
        errors.push(`Syntax error in ${rel}: ${formatEsbuildError(error)}`);
      }
    }

    // Validate & trial-bundle clientEntry using a fresh throwaway bundler.
    if (manifest.clientEntry) {
      const beforeErrs = errors.length;
      this.checkManifestFile(dir, realDir, manifest.clientEntry, 'Client entry', errors);
      if (errors.length === beforeErrs) {
        try {
          const bundled = await new KernelClientBundler().bundle(expectedId, dir, manifest.clientEntry);
          clientBundleBytes = bundled.bytes;
          clientBundleHash = bundled.hash;
        } catch (error) {
          errors.push(`Client bundle failed: ${formatEsbuildError(error)}`);
        }
      }
    }

    const liveServices = new Set(this.kernel.listServices().map((s) => s.name));
    for (const svc of manifest.inject ?? []) {
      if (!liveServices.has(svc)) {
        missingServices.push(svc);
        warnings.push(`Service '${svc}' is not currently provided on the kernel context; plugin will stay pending until available.`);
      }
    }

    return {
      ok: errors.length === 0,
      manifest,
      errors,
      warnings,
      ...(missingServices.length > 0 ? { missingServices } : {}),
      ...(clientBundleBytes !== undefined ? { clientBundleBytes } : {}),
      ...(clientBundleHash !== undefined ? { clientBundleHash } : {}),
    };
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
      const copyOpts = { maxBytes: MAX_TOTAL_DRAFT_BYTES, maxFiles: MAX_DRAFT_FILES, maxFileBytes: MAX_FILE_BYTES };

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
          runningTotalBytes += size;
        }

        for (const [rawPath, content] of Object.entries(input.files ?? {})) {
          const rel = normalizeRelativeFilePath(rawPath);
          if (typeof content !== 'string') throw new Error(`File content must be a string: ${rel}`);
          const byteLen = Buffer.byteLength(content, 'utf8');
          if (byteLen > MAX_FILE_BYTES) {
            throw new Error(`File exceeds size limit (${MAX_FILE_BYTES} bytes): ${rel}`);
          }
          const prevSize = existingSizes.get(rel);
          const nextCount = prevSize === undefined ? existingSizes.size + 1 : existingSizes.size;
          if (nextCount > MAX_DRAFT_FILES) {
            throw new Error(`Draft exceeds file count limit (${MAX_DRAFT_FILES})`);
          }
          const nextTotal = runningTotalBytes - (prevSize ?? 0) + byteLen;
          if (nextTotal > MAX_TOTAL_DRAFT_BYTES) {
            throw new Error(`Draft exceeds total size limit (${MAX_TOTAL_DRAFT_BYTES} bytes)`);
          }
          const full = path.join(stagingDir, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, content, 'utf8');
          existingSizes.set(rel, byteLen);
          runningTotalBytes = nextTotal;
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
      };
    });
  }

  async testDraft(input: {
    id: string;
    dryRunMount?: boolean;
    config?: Record<string, unknown>;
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
    id: string;
    enable?: boolean;
    scope?: ExtensionScope;
    config?: Record<string, unknown>;
    discardDraft?: boolean;
  }): Promise<KernelCreatorApplyResult> {
    const id = assertSafePluginId(input.id);
    return await this.withPluginLock(id, async () => {
      this.assertNotBuiltin(id, 'overwrite');
      const draftDir = path.join(this.draftsDir, id);
      if (!fs.existsSync(draftDir)) {
        return { ok: false, id, errors: [`Draft directory not found for kernel plugin '${id}'`] };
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
      try {
        copyPluginDirectoryTree(draftDir, stagingDir, {
          maxBytes: MAX_TOTAL_DRAFT_BYTES,
          maxFiles: MAX_DRAFT_FILES,
          maxFileBytes: MAX_FILE_BYTES,
        });
      } catch (error) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        throw error;
      }
      const backupId = this.backupLiveDirectory(id, liveDir);
      try {
        swapDirectoryAtomic(stagingDir, liveDir);
        // Always run under the kernel lock so first-time installs default to enabled
        // while overwrites without explicit patch keep their existing registry state.
        await this.kernel.presetPluginState(id, presetPatch);
      } catch (error) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        try {
          // presetPluginState only writes at its final upsert; on throw it wrote nothing,
          // so keep any registry row (including concurrent updates) unless this was a first install.
          restoreLiveDirectoryFromBackup(this.backupsDir, this.pluginsDir, id, backupId);
          if (!prevRegistry && this.kernel.db.getRegistry(id)) {
            this.kernel.db.deletePluginData(id);
          }
        } catch (restoreError) {
          log.warn(`Failed to restore live state after applyDraft failure for ${id}`, restoreError);
        }
        throw error;
      }

      const plugin = await this.kernel.reloadPlugin(id);
      const failed = plugin?.status === 'error';
      if (!failed && input.discardDraft !== false) {
        fs.rmSync(draftDir, { recursive: true, force: true });
      }
      return {
        ok: !failed,
        id,
        ...(backupId ? { backupId } : {}),
        ...(plugin ? { plugin } : {}),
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
      fs.mkdirSync(this.pluginsDir, { recursive: true });
      const stagingDir = fs.mkdtempSync(path.join(this.pluginsDir, `.rollback-${id}-`));
      try {
        // Copy the chosen backup before backing up live and pruning old backups: pruning may
        // evict the chosen (oldest) backup once the 5-backup cap is exceeded.
        copyPluginDirectoryTree(backupDir, stagingDir);
      } catch (error) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        return { ok: false, id, error: `Rollback failed: ${errorText(error)}` };
      }
      const backupId = this.backupLiveDirectory(id, liveDir);
      try {
        swapDirectoryAtomic(stagingDir, liveDir);
      } catch (error) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        return { ok: false, id, error: `Rollback failed: ${errorText(error)}` };
      }
      const plugin = await this.kernel.reloadPlugin(id);
      if (plugin?.status === 'error') {
        return {
          ok: false,
          id,
          restoredFrom: chosen!.stamp,
          ...(backupId ? { backupId } : {}),
          plugin,
          error: plugin.error ?? 'Restored plugin failed to load',
        };
      }
      return { ok: true, id, restoredFrom: chosen!.stamp, ...(backupId ? { backupId } : {}), ...(plugin ? { plugin } : {}) };
    });
  }

  async manage(input: {
    id: string;
    enabled?: boolean;
    scope?: ExtensionScope;
    config?: Record<string, unknown>;
    botId?: string;
    botConfig?: Record<string, unknown>;
    uninstall?: boolean;
  }): Promise<KernelCreatorManageResult & { trashPath?: string }> {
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

      const plugin = await this.kernel.updatePluginState(id, {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
        ...(input.botId !== undefined ? { botId: input.botId } : {}),
        ...(input.botConfig !== undefined ? { botConfig: input.botConfig } : {}),
      });
      if (!plugin) return { ok: false, id, error: `Kernel plugin '${id}' not found or manifest invalid` };
      return { ok: true, id, plugin };
    });
  }

  // ── Internal helpers ───────────────────────────────────────────────────────

  private checkManifestFile(dir: string, realDir: string, rel: string, label: string, errors: string[]): void {
    if (hasSymlinkInRelativePath(dir, rel)) {
      errors.push(`${label} must not be a symlink: ${rel}`);
      return;
    }
    const candidate = path.resolve(dir, rel);
    if (!fs.existsSync(candidate)) {
      errors.push(`${label} not found: ${rel}`);
      return;
    }
    const realTarget = fs.realpathSync(candidate);
    if (!isInsidePluginDir(realDir, realTarget)) {
      errors.push(`${label} escapes plugin directory: ${rel}`);
      return;
    }
    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) errors.push(`${label} path is not a regular file: ${rel}`);
    else if (stat.size > MAX_FILE_BYTES) errors.push(`${label} exceeds size limit (${MAX_FILE_BYTES} bytes): ${rel}`);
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
