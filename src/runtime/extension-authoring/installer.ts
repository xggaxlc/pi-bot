import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../config.js';
import type { ExtensionSourceInfo } from '../../contracts/extensions.js';
import { normalizeExtensionScope, validateExtensionManifest } from '../../domain/extensions-manifest.js';
import type { ExtensionHostService } from '../extension-host.js';
import { executeDraftTest } from './draft-tester.js';
import {
  MAX_TOTAL_DRAFT_BYTES,
  assertSafeExtId,
  backupLiveDirectory,
  copyDirectoryTree,
  hasSymlinkInRelativePath,
  isInsideDir,
  listExtensionBackups,
  listExtensionDraftIds,
  listFilesRecursive,
  readExtensionInspectFile,
  runCommandWithTimeout,
  swapDirectoryAtomic,
  writeDraftDirectory,
} from './fs-ops.js';
import { defaultGitCloneRunner, withClonedGitSource } from './git-source.js';
import type {
  ApplyDraftInput,
  ApplyDraftResult,
  DnsLookupFn,
  ExtensionAuthoringOptions,
  ExtensionBackupInfo,
  ExtensionInspectResult,
  ExtensionValidationReport,
  GitCloneRunner,
  InstallFromGitInput,
  ManageExtensionInput,
  ManageExtensionResult,
  RollbackResult,
  SaveDraftInput,
  SaveDraftResult,
  TestDraftInput,
  TestDraftResult,
} from './types.js';

const MAX_IMPORT_FILES = 256;
const MAX_IMPORT_FILE_BYTES = 1024 * 1024;
const SYNTAX_CHECK_TIMEOUT_MS = 5_000;

/** Shared rejection message for user extensions that would take over a built-in extension id. */
function builtinIdConflictError(id: string): string {
  return `该 id 属于内置扩展：${id}（内置扩展不可被用户扩展覆盖，请改用其他 id）`;
}

/**
 * Self-authoring, isolated testing, backup/rollback, and lifecycle management service
 * backing `ext_inspect` / `ext_save` / `ext_test` / `ext_apply` / `ext_manage` and UI routes.
 */
export class ExtensionAuthoringService {
  private readonly host: ExtensionHostService;
  private readonly extensionsDir: string;
  private readonly draftsDir: string;
  private readonly backupsDir: string;
  private readonly trashDir: string;
  private readonly now: () => number;
  private readonly gitCloneRunner: GitCloneRunner;
  private readonly dnsLookup: DnsLookupFn;

  constructor(options: ExtensionAuthoringOptions) {
    this.host = options.host;
    this.extensionsDir = options.extensionsDir ?? PATHS.extensions;
    this.draftsDir = options.draftsDir ?? PATHS.extensionDrafts;
    this.backupsDir = options.backupsDir ?? PATHS.extensionBackups;
    this.trashDir = options.trashDir ?? PATHS.extensionsTrash;
    this.now = options.now ?? Date.now;
    this.gitCloneRunner = options.gitCloneRunner ?? defaultGitCloneRunner;
    this.dnsLookup = options.dnsLookup ?? ((hostname) => dns.lookup(hostname, { all: true }));
  }

  private liveDirOf(id: string): string {
    return path.join(this.extensionsDir, id);
  }

  private draftDirOf(id: string): string {
    return path.join(this.draftsDir, id);
  }

  private backupsDirOf(id: string): string {
    return path.join(this.backupsDir, id);
  }

  listBackups(rawId: string): ExtensionBackupInfo[] {
    return listExtensionBackups(this.backupsDir, rawId);
  }

  async validateDirectory(dir: string, expectedId: string): Promise<ExtensionValidationReport> {
    const errors: string[] = [];
    const warnings: string[] = [];
    const manifestPath = path.join(dir, 'manifest.json');
    if (hasSymlinkInRelativePath(dir, 'manifest.json')) {
      return { ok: false, errors: ['不允许使用符号链接作为 manifest.json'], warnings };
    }
    if (!fs.existsSync(manifestPath)) {
      return { ok: false, errors: ['缺少 manifest.json'], warnings };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      return {
        ok: false,
        errors: [`manifest.json 解析失败：${error instanceof Error ? error.message : String(error)}`],
        warnings,
      };
    }

    const validated = validateExtensionManifest(parsed);
    if (!validated.ok) {
      return { ok: false, errors: validated.errors, warnings };
    }
    const manifest = validated.manifest;
    if (manifest.id !== expectedId) {
      errors.push(`manifest.id（'${manifest.id}'）必须与扩展目录名（'${expectedId}'）一致`);
    }

    const realDir = fs.realpathSync(dir);
    if (manifest.ui?.inspectorPanel?.htmlFile) {
      const htmlRel = manifest.ui.inspectorPanel.htmlFile;
      const htmlPath = path.resolve(dir, htmlRel);
      if (hasSymlinkInRelativePath(dir, htmlRel)) {
        errors.push(`自定义面板 HTML 路径不允许包含符号链接：${htmlRel}`);
      } else if (!fs.existsSync(htmlPath)) {
        errors.push(`自定义面板 HTML 文件不存在：${htmlRel}`);
      } else {
        const realHtml = fs.realpathSync(htmlPath);
        if (!isInsideDir(realDir, realHtml)) {
          errors.push(`自定义面板 HTML 文件越出扩展目录范围：${htmlRel}`);
        } else {
          const st = fs.statSync(realHtml);
          if (!st.isFile()) {
            errors.push(`自定义面板 HTML 路径不是普通文件：${htmlRel}`);
          } else if (st.size > 128 * 1024) {
            errors.push(`自定义面板 HTML 文件超过上限（128 KiB）：${htmlRel}`);
          }
        }
      }
    }

    if (manifest.runtime === 'node') {
      const entryRel = manifest.entry ?? '';
      const entryPath = path.resolve(dir, entryRel);
      if (hasSymlinkInRelativePath(dir, entryRel)) {
        errors.push(`入口文件路径不允许包含符号链接：${entryRel}`);
      } else if (!fs.existsSync(entryPath)) {
        errors.push(`入口文件不存在：${entryRel}`);
      } else {
        const realEntry = fs.realpathSync(entryPath);
        if (!isInsideDir(realDir, realEntry)) {
          errors.push(`入口文件越出扩展目录范围：${entryRel}`);
        } else {
          const check = await runCommandWithTimeout(process.execPath, ['--check', realEntry], {
            cwd: realDir,
            timeoutMs: SYNTAX_CHECK_TIMEOUT_MS,
          });
          if (check.timedOut) {
            errors.push(`入口文件语法检查超时（>${SYNTAX_CHECK_TIMEOUT_MS}ms）`);
          } else if (check.code !== 0) {
            errors.push(`入口文件语法错误：${check.stderr || `exit ${check.code}`}`);
          }
        }
      }
      if (!manifest.tools?.length && !manifest.ui?.inspectorPanel && !manifest.commands?.length && !manifest.daemon) {
        warnings.push('runtime 为 node，但未声明任何 tools、inspectorPanel 或 daemon。');
      }
      const residentTools = (manifest.tools ?? []).filter((t) => t.deferred === false);
      if (residentTools.length > 0) {
        warnings.push(
          `声明了 ${residentTools.length} 个常驻工具（deferred: false）：它们会每轮直接占用模型上下文与能力清单，建议仅对高频核心工具开启。`,
        );
      }
    }

    return {
      ok: errors.length === 0,
      manifest,
      errors,
      warnings,
    };
  }

  async inspect(input: {
    id?: string;
    source?: 'live' | 'draft' | 'auto';
    file?: string;
    includeLogs?: boolean;
  }): Promise<ExtensionInspectResult> {
    if (!input.id) {
      const liveList = this.host.listExtensions();
      const liveIds = new Set(liveList.map((e) => e.id));
      const draftIds = this.listDraftIds();
      const draftSet = new Set(draftIds);

      const extensions = liveList.map((ext) => ({
        ...ext,
        hasDraft: draftSet.has(ext.id),
        backupsCount: this.listBackups(ext.id).length,
      }));

      const draftsOnly: Array<{ id: string; files: string[]; valid: boolean; errors: string[] }> = [];
      for (const draftId of draftIds) {
        if (liveIds.has(draftId)) continue;
        const draftDir = this.draftDirOf(draftId);
        const report = await this.validateDirectory(draftDir, draftId);
        draftsOnly.push({
          id: draftId,
          files: listFilesRecursive(draftDir, { excludeTopDirs: new Set(['node_modules', '.git']) }),
          valid: report.ok,
          errors: report.errors,
        });
      }

      return {
        kind: 'list',
        safeMode: this.host.isSafeMode(),
        extensions,
        draftsOnly,
      };
    }

    const id = assertSafeExtId(input.id);
    const liveDir = this.host.getExtensionDir(id) ?? this.liveDirOf(id);
    const draftDir = this.draftDirOf(id);
    const hasLive = fs.existsSync(liveDir);
    const hasDraft = fs.existsSync(draftDir);

    if (input.file) {
      return readExtensionInspectFile({
        id,
        file: input.file,
        source: input.source,
        liveDir,
        draftDir,
        hasLive,
        hasDraft,
      });
    }

    const exclude = new Set(['node_modules', '.git']);
    const live = this.host.getExtension(id);
    const liveFiles = hasLive ? listFilesRecursive(liveDir, { excludeTopDirs: exclude }) : [];
    const draftFiles = hasDraft ? listFilesRecursive(draftDir, { excludeTopDirs: exclude }) : [];
    const draftValidation = hasDraft ? await this.validateDirectory(draftDir, id) : undefined;
    const backups = this.listBackups(id);
    const logs = input.includeLogs ? this.host.getLogs(id).slice(-80) : undefined;

    return {
      kind: 'detail',
      id,
      live,
      liveFiles,
      hasDraft,
      draftFiles,
      draftValidation,
      backups,
      logs,
    };
  }

  async saveDraft(input: SaveDraftInput): Promise<SaveDraftResult> {
    const id = assertSafeExtId(input.id);
    const draftDir = this.draftDirOf(id);
    const files = writeDraftDirectory({
      id,
      draftsDir: this.draftsDir,
      draftDir,
      input,
      resolveLiveDir: (srcId) => this.host.getExtensionDir(srcId) ?? this.liveDirOf(srcId),
    });

    const report = await this.validateDirectory(draftDir, id);
    return {
      ok: report.ok,
      id,
      files,
      manifest: report.manifest,
      errors: report.errors,
      warnings: report.warnings,
    };
  }

  async testDraft(input: TestDraftInput): Promise<TestDraftResult> {
    const id = assertSafeExtId(input.id);
    // `PI_BOT_SAFE_MODE=1` must also cover draft testing: it spawns a real extension subprocess and
    // builds its own (non-safe-mode) temp host, so the host-level guard alone is not enough.
    if (this.host.isSafeMode()) {
      return { ok: false, id, errors: ['安全模式（PI_BOT_SAFE_MODE=1）下禁止测试草稿'], warnings: [] };
    }
    const draftDir = this.draftDirOf(id);
    if (!fs.existsSync(draftDir)) {
      return { ok: false, id, errors: [`草稿不存在：${id}`], warnings: [] };
    }

    const report = await this.validateDirectory(draftDir, id);
    if (!report.ok || !report.manifest) {
      return {
        ok: false,
        id,
        runtime: report.manifest?.runtime,
        errors: report.errors,
        warnings: report.warnings,
      };
    }

    return executeDraftTest({
      id,
      draftDir,
      manifest: report.manifest,
      warnings: report.warnings,
      input,
    });
  }

  private backupLiveDirectory(id: string): string | undefined {
    return backupLiveDirectory({
      id,
      liveDir: this.liveDirOf(id),
      extBackupsRoot: this.backupsDirOf(id),
      backupsDir: this.backupsDir,
      now: this.now,
    });
  }

  async applyDraft(input: ApplyDraftInput): Promise<ApplyDraftResult> {
    const id = assertSafeExtId(input.id);
    if (this.host.isReservedBuiltinExtensionId(id)) {
      return { ok: false, id, errors: [builtinIdConflictError(id)] };
    }
    const draftDir = this.draftDirOf(id);
    if (!fs.existsSync(draftDir)) {
      return { ok: false, id, errors: [`草稿不存在：${id}`] };
    }
    const report = await this.validateDirectory(draftDir, id);
    if (!report.ok || !report.manifest) {
      return { ok: false, id, errors: report.errors };
    }

    fs.mkdirSync(this.extensionsDir, { recursive: true });
    const backupId = this.backupLiveDirectory(id);
    const staging = fs.mkdtempSync(path.join(this.extensionsDir, `.apply-${id}-`));
    try {
      copyDirectoryTree(draftDir, staging, { excludeTopDirs: new Set(['.git']) });
      swapDirectoryAtomic(staging, this.liveDirOf(id));
    } catch (error) {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      throw error;
    }

    if (input.discardDraft !== false) {
      try {
        fs.rmSync(draftDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }

    if (input.enable !== undefined || input.scope !== undefined) {
      this.host.db.upsertRegistry({
        extId: id,
        ...(input.enable !== undefined ? { enabled: input.enable } : {}),
        ...(input.scope !== undefined ? { scope: normalizeExtensionScope(input.scope) } : {}),
      });
    }

    await this.host.reload();

    if (input.enable !== undefined || input.scope !== undefined || input.config !== undefined) {
      await this.host.updateExtensionState(id, {
        ...(input.enable !== undefined ? { enabled: input.enable } : {}),
        ...(input.scope !== undefined ? { scope: normalizeExtensionScope(input.scope) } : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
      });
    }

    return {
      ok: true,
      id,
      ...(backupId ? { backupId } : {}),
      extension: this.host.getExtension(id),
    };
  }

  async rollback(rawId: string, backupStamp?: string): Promise<RollbackResult> {
    const id = assertSafeExtId(rawId);
    const backups = this.listBackups(id);
    if (backups.length === 0) {
      return { ok: false, id, error: `扩展 '${id}' 没有可回滚的历史备份` };
    }
    const chosen = backupStamp ? backups.find((b) => b.stamp === backupStamp) : backups[0];
    if (!chosen) {
      return { ok: false, id, error: `未找到备份版本：${backupStamp}` };
    }
    const backupDir = path.join(this.backupsDirOf(id), chosen.stamp);
    const report = await this.validateDirectory(backupDir, id);
    if (!report.ok) {
      return { ok: false, id, error: `备份版本校验失败：${report.errors.join('；')}` };
    }

    fs.mkdirSync(this.extensionsDir, { recursive: true });
    // Stage the chosen backup BEFORE backing up & pruning the live directory so rolling back to the
    // oldest retained backup cannot have its source directory pruned out from under the copy.
    const staging = fs.mkdtempSync(path.join(this.extensionsDir, `.rollback-${id}-`));
    let backupId: string | undefined;
    try {
      copyDirectoryTree(backupDir, staging, { excludeTopDirs: new Set(['.git']) });
      backupId = this.backupLiveDirectory(id);
      swapDirectoryAtomic(staging, this.liveDirOf(id));
    } catch (error) {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      throw error;
    }

    await this.host.reload();
    return {
      ok: true,
      id,
      restoredFrom: chosen.stamp,
      ...(backupId ? { backupId } : {}),
      extension: this.host.getExtension(id),
    };
  }

  async manage(input: ManageExtensionInput): Promise<ManageExtensionResult> {
    const id = assertSafeExtId(input.id);
    if (input.uninstall === true) {
      if (this.host.isBuiltinExtension(id)) {
        return { ok: false, id, error: `内置扩展 '${id}' 不可卸载，可通过 enabled: false 停用或调整 scope` };
      }
      const removed = await this.host.uninstallExtension(id, this.trashDir);
      if (!removed) {
        return { ok: false, id, error: `扩展 '${id}' 不存在` };
      }
      return { ok: true, id, uninstalled: true };
    }

    const updated = await this.host.updateExtensionState(id, {
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.scope !== undefined ? { scope: normalizeExtensionScope(input.scope) } : {}),
      ...(input.config !== undefined ? { config: input.config } : {}),
    });
    if (!updated) {
      return { ok: false, id, error: `扩展 '${id}' 不存在或清单无效` };
    }
    return { ok: true, id, extension: updated };
  }

  /**
   * Installs an unpacked directory (e.g. from `.zip` upload or Git shallow clone) into `extensions/<id>/`
   * with full validation and automatic backup of any existing version.
   */
  async installFromDirectory(
    sourceDir: string,
    options?: { enable?: boolean; source?: ExtensionSourceInfo },
  ): Promise<ApplyDraftResult> {
    const manifestPath = path.join(sourceDir, 'manifest.json');
    if (hasSymlinkInRelativePath(sourceDir, 'manifest.json')) {
      return { ok: false, id: '', errors: ['不允许使用符号链接作为 manifest.json'] };
    }
    if (!fs.existsSync(manifestPath)) {
      const missingMsg =
        options?.source?.kind === 'git' ? 'Git 仓库目标目录缺少 manifest.json' : '压缩包缺少根目录 manifest.json';
      return { ok: false, id: '', errors: [missingMsg] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      return {
        ok: false,
        id: '',
        errors: [`manifest.json 解析失败：${error instanceof Error ? error.message : String(error)}`],
      };
    }
    const validated = validateExtensionManifest(parsed);
    if (!validated.ok) {
      return { ok: false, id: '', errors: validated.errors };
    }
    const id = assertSafeExtId(validated.manifest.id);
    if (this.host.isReservedBuiltinExtensionId(id)) {
      return { ok: false, id, errors: [builtinIdConflictError(id)] };
    }
    const report = await this.validateDirectory(sourceDir, id);
    if (!report.ok) {
      return { ok: false, id, errors: report.errors };
    }

    fs.mkdirSync(this.extensionsDir, { recursive: true });
    const staging = fs.mkdtempSync(path.join(this.extensionsDir, `.import-${id}-`));
    try {
      copyDirectoryTree(sourceDir, staging, {
        excludeTopDirs: new Set(['.git', 'node_modules']),
        maxBytes: MAX_TOTAL_DRAFT_BYTES * 2,
        maxFiles: MAX_IMPORT_FILES,
        maxFileBytes: MAX_IMPORT_FILE_BYTES,
      });
    } catch (error) {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      return {
        ok: false,
        id,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }

    const backupId = this.backupLiveDirectory(id);
    try {
      swapDirectoryAtomic(staging, this.liveDirOf(id));
    } catch (error) {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      throw error;
    }

    // 导入默认**不启用**（#446 m11）：`manifest.daemon` 的扩展一启用就会拉起子进程，导入动作不该顺手把它跑起来，
    // 由用户在设置页确认后再开。升级安装（同一 id 已存在）沿用原来的开关，别把用户正在跑的扩展悄悄关掉。
    const enable = options?.enable ?? this.host.db.getRegistry(id)?.enabled ?? false;
    // Persist `enabled` / `source` BEFORE `reload()` so installing a `daemon: true` extension never spawns a
    // subprocess that `reload()` would then have to stop.
    this.host.db.upsertRegistry({
      extId: id,
      enabled: enable,
      ...(options?.source !== undefined ? { source: options.source } : {}),
    });
    await this.host.reload();
    await this.host.updateExtensionState(id, { enabled: enable });
    return {
      ok: true,
      id,
      ...(backupId ? { backupId } : {}),
      extension: this.host.getExtension(id),
    };
  }

  /**
   * Shallow-clones a public HTTPS/HTTP Git repository into an isolated temp directory, validates the
   * extension manifest and code, and installs it atomically with backup support.
   */
  async installFromGit(input: InstallFromGitInput): Promise<ApplyDraftResult> {
    return withClonedGitSource(
      input,
      { gitCloneRunner: this.gitCloneRunner, dnsLookup: this.dnsLookup },
      ({ sourceDir, sourceRef }) =>
        this.installFromDirectory(sourceDir, {
          enable: input.enable,
          source: { kind: 'git', ref: sourceRef },
        }),
    );
  }

  private listDraftIds(): string[] {
    return listExtensionDraftIds(this.draftsDir);
  }
}
