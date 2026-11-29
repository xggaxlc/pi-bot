import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRegistry, type Harness } from '@earendil-works/pi-durable';
import { PATHS } from '../config.js';
import type {
  EntryTelemetry,
  ExtCardView,
  ExtensionActionPayload,
  ExtensionManifest,
  ExtensionScope,
  ExtensionSourceInfo,
  ExtensionView,
} from '../contracts/extensions.js';
import { evalSafeExpr, renderSafeTemplate } from '../domain/extensions-expr.js';
import {
  normalizeExtensionScope,
  validateExtensionManifest,
} from '../domain/extensions-manifest.js';
import { EventBus } from './events.js';
import {
  GIT_CLONE_TIMEOUT_MS,
  NPM_INSTALL_TIMEOUT_MS,
  SYNTAX_CHECK_TIMEOUT_MS,
  runCommandWithTimeout,
} from './extension-authoring-cmd.js';
import {
  MAX_GIT_CLONE_BYTES,
  backupLiveDirectory as backupLiveDirectoryOnDisk,
  copyDirectoryTree,
  directoryBytes,
  listDraftIds as listDraftIdsOnDisk,
  listExtensionBackups,
  listFilesRecursive,
  swapDirectoryAtomic,
  type ExtensionBackupInfo,
} from './extension-authoring-fs.js';
import {
  defaultGitCloneRunner,
  resolveGitClonePins,
  validateGitCloneUrl,
  validateGitRef,
  validateGitSubpath,
  type DnsLookupFn,
  type GitCloneRunner,
  type InstallFromGitInput,
} from './extension-authoring-git.js';
import {
  MAX_DRAFT_FILES,
  MAX_FILE_BYTES,
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_FILES,
  MAX_READ_BYTES,
  MAX_TOTAL_DRAFT_BYTES,
  assertSafeExtId,
  builtinIdConflictError,
  hasSymlinkInRelativePath,
  isInsideDir,
  normalizeRelativeFilePath,
} from './extension-authoring-paths.js';
import { ExtensionHostService } from './extension-host.js';

export type { DnsLookupFn, GitCloneRunner, InstallFromGitInput };
export { validateGitCloneUrl, validateGitRef, validateGitSubpath };
export type { ExtensionBackupInfo } from './extension-authoring-fs.js';

const TEST_STARTUP_TIMEOUT_MS = 8_000;
const TEST_CALL_TIMEOUT_MS = 15_000;
const TEST_SHUTDOWN_TIMEOUT_MS = 2_000;

export interface ExtensionAuthoringOptions {
  host: ExtensionHostService;
  extensionsDir?: string;
  draftsDir?: string;
  backupsDir?: string;
  trashDir?: string;
  now?: () => number;
  gitCloneRunner?: GitCloneRunner;
  dnsLookup?: DnsLookupFn;
}

export interface ExtensionValidationReport {
  ok: boolean;
  manifest?: ExtensionManifest;
  errors: string[];
  warnings: string[];
}

export interface ExtensionInspectListResult {
  kind: 'list';
  safeMode: boolean;
  extensions: Array<ExtensionView & { hasDraft: boolean; backupsCount: number }>;
  draftsOnly: Array<{ id: string; files: string[]; valid: boolean; errors: string[] }>;
}

export interface ExtensionInspectDetailResult {
  kind: 'detail';
  id: string;
  live?: ExtensionView;
  liveFiles: string[];
  hasDraft: boolean;
  draftFiles: string[];
  draftValidation?: ExtensionValidationReport;
  backups: ExtensionBackupInfo[];
  logs?: string[];
}

export interface ExtensionInspectFileResult {
  kind: 'file';
  id: string;
  source: 'live' | 'draft';
  file: string;
  content: string;
  truncated: boolean;
}

export type ExtensionInspectResult =
  | ExtensionInspectListResult
  | ExtensionInspectDetailResult
  | ExtensionInspectFileResult;

export interface SaveDraftInput {
  id: string;
  files?: Record<string, string>;
  deleteFiles?: string[];
  cloneFrom?: string;
  replaceAll?: boolean;
}

export interface SaveDraftResult {
  ok: boolean;
  id: string;
  files: string[];
  manifest?: ExtensionManifest;
  errors: string[];
  warnings: string[];
}

export interface TestDraftToolCall {
  tool: string;
  args?: Record<string, unknown>;
}

export interface TestDraftCardAction {
  cardIndex?: number;
  cardId?: string;
  actionId: string;
  values?: Record<string, unknown>;
  selectedIds?: string[];
  customText?: string;
}

export interface TestDraftInput {
  id: string;
  installDeps?: boolean;
  config?: Record<string, unknown>;
  toolCalls?: TestDraftToolCall[];
  cardActions?: TestDraftCardAction[];
  sampleTelemetry?: Partial<EntryTelemetry>;
}

export interface TestDraftResult {
  ok: boolean;
  id: string;
  runtime?: 'none' | 'node';
  errors: string[];
  warnings: string[];
  renderedFooter?: Array<{ index: number; label?: string; text: string | null; skipped: boolean }>;
  health?: 'ok' | 'failed';
  toolResults?: Array<{
    tool: string;
    isError: boolean;
    text: string;
    terminate?: boolean;
    details?: unknown;
  }>;
  actionResults?: Array<{
    cardId: string;
    actionId: string;
    ok: boolean;
    error?: string;
    status?: string;
  }>;
  cards?: ExtCardView[];
  reminder?: string | null;
  state?: Record<string, unknown>;
  replies?: Array<{ text: string; mode?: string }>;
  logs?: string[];
}

export interface ApplyDraftInput {
  id: string;
  enable?: boolean;
  scope?: ExtensionScope;
  config?: Record<string, unknown>;
  discardDraft?: boolean;
}

export interface ApplyDraftResult {
  ok: boolean;
  id: string;
  backupId?: string;
  extension?: ExtensionView;
  errors?: string[];
}

export interface RollbackResult {
  ok: boolean;
  id: string;
  restoredFrom?: string;
  backupId?: string;
  extension?: ExtensionView;
  error?: string;
}

export interface ManageExtensionInput {
  id: string;
  enabled?: boolean;
  scope?: ExtensionScope;
  config?: Record<string, unknown>;
  uninstall?: boolean;
}

export interface ManageExtensionResult {
  ok: boolean;
  id: string;
  uninstalled?: boolean;
  extension?: ExtensionView;
  error?: string;
}

const DEFAULT_SAMPLE_TELEMETRY: EntryTelemetry = {
  inputTokens: 12_000,
  outputTokens: 480,
  cacheReadTokens: 9_600,
  cacheHitRatio: 0.8,
  ttftMs: 620,
  tokensPerSecond: 60,
  durationMs: 8_620,
  toolCallCount: 1,
  provider: 'anthropic',
  model: 'claude-sonnet',
};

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
    const id = assertSafeExtId(rawId);
    return listExtensionBackups(this.backupsDirOf(id), id);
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
      const rel = normalizeRelativeFilePath(input.file);
      const sourcePref = input.source ?? 'auto';
      let chosenSource: 'live' | 'draft';
      if (sourcePref === 'draft') {
        if (!hasDraft) throw new Error(`扩展 '${id}' 没有草稿目录`);
        chosenSource = 'draft';
      } else if (sourcePref === 'live') {
        if (!hasLive) throw new Error(`扩展 '${id}' 未安装`);
        chosenSource = 'live';
      } else {
        chosenSource = hasDraft ? 'draft' : 'live';
        if (!hasDraft && !hasLive) throw new Error(`扩展 '${id}' 不存在（未安装且无草稿）`);
      }

      const root = chosenSource === 'draft' ? draftDir : liveDir;
      const target = path.resolve(root, rel);
      if (!fs.existsSync(target)) {
        throw new Error(`文件不存在：${chosenSource}/${id}/${rel}`);
      }
      const realRoot = fs.realpathSync(root);
      const realTarget = fs.realpathSync(target);
      if (!isInsideDir(realRoot, realTarget)) {
        throw new Error(`文件路径越界：${rel}`);
      }
      const stat = fs.statSync(realTarget);
      if (!stat.isFile()) {
        throw new Error(`目标不是普通文件：${rel}`);
      }
      const buf = fs.readFileSync(realTarget);
      const truncated = buf.byteLength > MAX_READ_BYTES;
      const content = (truncated ? buf.subarray(0, MAX_READ_BYTES) : buf).toString('utf8');
      return {
        kind: 'file',
        id,
        source: chosenSource,
        file: rel,
        content,
        truncated,
      };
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
    fs.mkdirSync(this.draftsDir, { recursive: true });
    const stagingDir = fs.mkdtempSync(path.join(this.draftsDir, `.staging-${id}-`));
    const exclude = new Set(['node_modules', '.git']);

    try {
      if (input.cloneFrom) {
        const srcId = assertSafeExtId(input.cloneFrom);
        const srcDir = this.host.getExtensionDir(srcId) ?? this.liveDirOf(srcId);
        if (!fs.existsSync(srcDir)) {
          throw new Error(`cloneFrom 指定的扩展未安装：${srcId}`);
        }
        copyDirectoryTree(srcDir, stagingDir, {
          excludeTopDirs: exclude,
          maxBytes: MAX_TOTAL_DRAFT_BYTES,
        });
      } else if (!input.replaceAll && fs.existsSync(draftDir)) {
        copyDirectoryTree(draftDir, stagingDir, {
          excludeTopDirs: exclude,
          maxBytes: MAX_TOTAL_DRAFT_BYTES,
        });
      }

      for (const rawDel of input.deleteFiles ?? []) {
        const rel = normalizeRelativeFilePath(rawDel);
        const full = path.join(stagingDir, rel);
        if (fs.existsSync(full)) {
          fs.rmSync(full, { force: true });
        }
      }

      for (const [rawPath, content] of Object.entries(input.files ?? {})) {
        const rel = normalizeRelativeFilePath(rawPath);
        if (typeof content !== 'string') {
          throw new Error(`文件内容必须是字符串：${rel}`);
        }
        const bytes = Buffer.byteLength(content, 'utf8');
        if (bytes > MAX_FILE_BYTES) {
          throw new Error(`单文件超过体积上限（${MAX_FILE_BYTES} 字节）：${rel}`);
        }
        const full = path.join(stagingDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      }

      const files = listFilesRecursive(stagingDir, { excludeTopDirs: exclude });
      if (files.length === 0) {
        throw new Error('草稿不能为空，请至少提供 manifest.json');
      }
      if (files.length > MAX_DRAFT_FILES) {
        throw new Error(`草稿文件数超过上限（${MAX_DRAFT_FILES} 个）`);
      }
      let totalBytes = 0;
      for (const rel of files) {
        totalBytes += fs.statSync(path.join(stagingDir, rel)).size;
      }
      if (totalBytes > MAX_TOTAL_DRAFT_BYTES) {
        throw new Error(`草稿总大小超过上限（${MAX_TOTAL_DRAFT_BYTES} 字节）`);
      }

      // Preserve existing draft node_modules if package.json stayed byte-identical
      const oldNodeModules = path.join(draftDir, 'node_modules');
      const oldPkg = path.join(draftDir, 'package.json');
      const newPkg = path.join(stagingDir, 'package.json');
      const preserveNodeModules =
        !input.replaceAll &&
        fs.existsSync(oldNodeModules) &&
        fs.existsSync(oldPkg) &&
        fs.existsSync(newPkg) &&
        fs.readFileSync(oldPkg).equals(fs.readFileSync(newPkg));

      if (preserveNodeModules) {
        fs.renameSync(oldNodeModules, path.join(stagingDir, 'node_modules'));
      }

      swapDirectoryAtomic(stagingDir, draftDir);

      const report = await this.validateDirectory(draftDir, id);
      return {
        ok: report.ok,
        id,
        files,
        manifest: report.manifest,
        errors: report.errors,
        warnings: report.warnings,
      };
    } catch (error) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      throw error;
    }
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
    const manifest = report.manifest;

    if (manifest.runtime === 'none') {
      const telemetry: EntryTelemetry = {
        ...DEFAULT_SAMPLE_TELEMETRY,
        ...input.sampleTelemetry,
      };
      const config: Record<string, unknown> = {};
      for (const field of manifest.configSchema ?? []) {
        if (field.default !== undefined) config[field.key] = field.default;
      }
      Object.assign(config, input.config ?? {});
      const scope = { telemetry, config };
      const footerRule = manifest.ui?.messageFooter;
      const footerGuardedOut =
        footerRule?.when !== undefined &&
        (() => {
          const g = evalSafeExpr(footerRule.when!, scope);
          return !g.ok || !g.value;
        })();

      const renderedFooter = (footerRule?.items ?? []).map((item, index) => {
        if (footerGuardedOut) {
          return { index, label: item.label, text: null, skipped: true };
        }
        if (item.when) {
          const cond = evalSafeExpr(item.when, scope);
          if (!cond.ok || !cond.value) {
            return { index, label: item.label, text: null, skipped: true };
          }
        }
        const text = renderSafeTemplate(item.template, scope);
        return { index, label: item.label, text, skipped: text === null };
      });
      return {
        ok: true,
        id,
        runtime: 'none',
        errors: [],
        warnings: report.warnings,
        renderedFooter,
      };
    }

    // runtime === 'node'
    if (input.installDeps && fs.existsSync(path.join(draftDir, 'package.json'))) {
      const install = await runCommandWithTimeout(
        'npm',
        ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
        { cwd: draftDir, timeoutMs: NPM_INSTALL_TIMEOUT_MS },
      );
      if (install.timedOut) {
        return {
          ok: false,
          id,
          runtime: 'node',
          errors: [`npm install 超时（>${NPM_INSTALL_TIMEOUT_MS}ms）`],
          warnings: report.warnings,
        };
      }
      if (install.code !== 0) {
        return {
          ok: false,
          id,
          runtime: 'node',
          errors: [`npm install 失败（exit ${install.code}）：${install.stderr || install.stdout}`],
          warnings: report.warnings,
        };
      }
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `pi-bot-ext-test-${id}-`));
    const tmpExtensionsDir = path.join(tmpRoot, 'extensions');
    const tmpExtDir = path.join(tmpExtensionsDir, id);
    const replies: Array<{ text: string; mode?: string }> = [];
    const testBotId = 'ext-test-bot';
    const testConvId = 'ext-test-conv';

    const testSecrets = new Map<string, { value: string; label?: string; createdAt: number; updatedAt: number }>();
    const testHost = new ExtensionHostService({
      extensionsDir: tmpExtensionsDir,
      dbFile: path.join(tmpRoot, 'extensions.db'),
      events: new EventBus(),
      startupTimeoutMs: TEST_STARTUP_TIMEOUT_MS,
      callTimeoutMs: TEST_CALL_TIMEOUT_MS,
      shutdownTimeoutMs: TEST_SHUTDOWN_TIMEOUT_MS,
      safeMode: false,
      saveBotSecret: ({ botId, name, value, label, now }) => {
        const key = `${botId}:${name}`;
        const prev = testSecrets.get(key);
        const ts = now ?? Date.now();
        const createdAt = prev?.createdAt ?? ts;
        testSecrets.set(key, { value, label, createdAt, updatedAt: ts });
        return {
          meta: {
            name,
            label,
            createdAt,
            updatedAt: ts,
          },
          undo: () => {
            if (prev) testSecrets.set(key, prev);
            else testSecrets.delete(key);
          },
        };
      },
      listBotSecrets: (botId) => {
        const prefix = `${botId}:`;
        const out = [];
        for (const [k, v] of testSecrets.entries()) {
          if (!k.startsWith(prefix)) continue;
          const name = k.slice(prefix.length);
          out.push({
            name,
            ...(v.label ? { label: v.label } : {}),
            createdAt: v.createdAt,
            updatedAt: v.updatedAt,
          });
        }
        return out.sort((a, b) => a.name.localeCompare(b.name));
      },
    });

    try {
      copyDirectoryTree(draftDir, tmpExtDir, {
        excludeTopDirs: new Set(['node_modules', '.git']),
      });
      const draftNodeModules = path.join(draftDir, 'node_modules');
      if (fs.existsSync(draftNodeModules)) {
        fs.symlinkSync(draftNodeModules, path.join(tmpExtDir, 'node_modules'), 'dir');
      }

      const fakeHarness = {
        conversation: async () => ({
          appendEntry: async () => {},
          submit: async (payload: { type?: string; content?: string; whenBusy?: string }) => {
            if (payload?.type === 'input') {
              replies.push({ text: String(payload.content ?? ''), mode: payload.whenBusy });
            }
          },
        }),
      } as unknown as Harness;

      await testHost.start({
        registry: createRegistry(),
        harness: () => fakeHarness,
        botIdOf: () => testBotId,
        botExists: (botId) => botId === testBotId,
        whoIs: async () => ({ bot: { id: testBotId, name: 'Test Bot' } as never }),
        conversationContextOf: async () => ({
          threadKind: 'dm',
          envId: 'local',
          isLocalEnv: true,
        }),
      });

      if (input.config && Object.keys(input.config).length > 0) {
        await testHost.updateExtensionState(id, { config: input.config });
      }

      const probe = await testHost.probeExtension(id);
      if (!probe.ok) {
        return {
          ok: false,
          id,
          runtime: 'node',
          health: 'failed',
          errors: [probe.error ?? '扩展子进程启动或 /health 检查失败'],
          warnings: report.warnings,
          logs: testHost.getLogs(id),
        };
      }

      const toolResults: Array<{ tool: string; isError: boolean; text: string; terminate?: boolean; details?: unknown }> = [];
      for (const call of input.toolCalls ?? []) {
        const res = await testHost.invokeTool(id, call.tool, call.args ?? {}, {
          botId: testBotId,
          conversationId: testConvId,
        });
        const text = (res.output ?? [])
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n');
        toolResults.push({
          tool: call.tool,
          isError: res.isError === true,
          text,
          ...(res.control?.terminate === true ? { terminate: true } : {}),
          details: res.details,
        });
      }

      const actionResults: Array<{ cardId: string; actionId: string; ok: boolean; error?: string; status?: string }> =
        [];
      for (const act of input.cardActions ?? []) {
        const cardsNow = testHost.db
          .listCardsForConversation(testConvId)
          .filter((c) => c.extId === id);
        const targetCardId =
          act.cardId ?? (act.cardIndex !== undefined ? cardsNow[act.cardIndex]?.cardId : cardsNow[0]?.cardId);
        if (!targetCardId) {
          actionResults.push({
            cardId: act.cardId ?? '(none)',
            actionId: act.actionId,
            ok: false,
            error: '未找到可供测试的卡片',
          });
          continue;
        }
        const payload: ExtensionActionPayload = {
          actionId: act.actionId,
          values: act.values,
          selectedIds: act.selectedIds,
          customText: act.customText,
        };
        const actRes = await testHost.invokeCardAction(id, targetCardId, payload);
        actionResults.push({
          cardId: targetCardId,
          actionId: act.actionId,
          ok: actRes.ok,
          error: actRes.error,
          status: actRes.card?.status,
        });
      }

      const cards = testHost.db.listCardsForConversation(testConvId).filter((c) => c.extId === id);
      const reminder = testHost.db.getCachedReminders(testConvId)?.get(id) ?? null;
      const stateEntries = testHost.db.listState(id, 'conversation', testConvId);
      const state: Record<string, unknown> = {};
      for (const [k, entry] of Object.entries(stateEntries)) {
        state[k] = entry.value;
      }

      const anyFailed =
        toolResults.some((r) => r.isError) || actionResults.some((a) => !a.ok);

      return {
        ok: !anyFailed,
        id,
        runtime: 'node',
        health: 'ok',
        errors: anyFailed ? ['部分工具调用或卡片交互返回错误，请查看 toolResults / actionResults'] : [],
        warnings: report.warnings,
        toolResults,
        actionResults,
        cards,
        reminder,
        state,
        replies,
        logs: testHost.getLogs(id),
      };
    } finally {
      await testHost.stop().catch(() => {});
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private backupLiveDirectory(id: string): string | undefined {
    return backupLiveDirectoryOnDisk({
      liveDir: this.liveDirOf(id),
      backupsRoot: this.backupsDirOf(id),
      id,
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
    const urlCheck = validateGitCloneUrl(input.url);
    if (!urlCheck.ok) {
      return { ok: false, id: '', errors: [urlCheck.error] };
    }
    // 先解析一次，既拦内网地址，也把结果交给 git 钉死（`http.curloptResolve`，见 `defaultGitCloneRunner`）。
    // **残余风险**（#446 m10）：老版本 git 不认识这个键会静默忽略，此时「校验时解析到公网、连接时解析到内网」的
    // DNS rebinding 依然成立；那种情况下只有克隆后的体积体检（`MAX_GIT_CLONE_BYTES`）能限制损失，挡不住读内网。
    const pinCheck = await resolveGitClonePins(urlCheck.url, this.dnsLookup);
    if (!pinCheck.ok) {
      return { ok: false, id: '', errors: [pinCheck.error] };
    }
    const resolvePins = pinCheck.resolvePins;
    let ref: string | undefined;
    if (input.ref !== undefined && input.ref.trim().length > 0) {
      const refCheck = validateGitRef(input.ref);
      if (!refCheck.ok) {
        return { ok: false, id: '', errors: [refCheck.error] };
      }
      ref = refCheck.ref;
    }
    let subpath: string | undefined;
    if (input.subpath !== undefined && input.subpath.trim().length > 0) {
      const subpathCheck = validateGitSubpath(input.subpath);
      if (!subpathCheck.ok) {
        return { ok: false, id: '', errors: [subpathCheck.error] };
      }
      subpath = subpathCheck.subpath;
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-git-'));
    const cloneDir = path.join(tmpRoot, 'repo');
    try {
      const cloned = await this.gitCloneRunner({
        url: urlCheck.url,
        ...(ref ? { ref } : {}),
        destDir: cloneDir,
        timeoutMs: GIT_CLONE_TIMEOUT_MS,
        ...(resolvePins.length > 0 ? { resolvePins } : {}),
      });
      if (!cloned.ok) {
        return { ok: false, id: '', errors: [cloned.error || 'git clone 失败'] };
      }
      if (!fs.existsSync(cloneDir) || !fs.statSync(cloneDir).isDirectory()) {
        return { ok: false, id: '', errors: ['git clone 未生成有效目录'] };
      }

      const realCloneDir = fs.realpathSync(cloneDir);
      // `--depth=1` 限制的是历史，不是工作树：一个仓库可以把任意大的文件塞进一次浅克隆（#446 m10）。
      const cloneBytes = directoryBytes(realCloneDir);
      if (cloneBytes > MAX_GIT_CLONE_BYTES) {
        return {
          ok: false,
          id: '',
          errors: [
            `仓库体积 ${Math.round(cloneBytes / (1024 * 1024))} MB 超过上限 ` +
              `${Math.round(MAX_GIT_CLONE_BYTES / (1024 * 1024))} MB，已删除本地克隆`,
          ],
        };
      }
      let realTargetDir = realCloneDir;
      if (subpath) {
        const candidate = path.resolve(realCloneDir, subpath);
        if (!fs.existsSync(candidate)) {
          return { ok: false, id: '', errors: [`仓库中未找到子目录：${subpath}`] };
        }
        const resolved = fs.realpathSync(candidate);
        if (!isInsideDir(realCloneDir, resolved)) {
          return { ok: false, id: '', errors: [`子目录路径越界：${subpath}`] };
        }
        if (!fs.statSync(resolved).isDirectory()) {
          return { ok: false, id: '', errors: [`子目录不是有效目录：${subpath}`] };
        }
        realTargetDir = resolved;
      }

      const sourceRef = `${urlCheck.url}${ref ? `#${ref}` : ''}${subpath ? `:${subpath}` : ''}`;
      return await this.installFromDirectory(realTargetDir, {
        enable: input.enable,
        source: { kind: 'git', ref: sourceRef },
      });
    } finally {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        /* ignore cleanup error */
      }
    }
  }

  private listDraftIds(): string[] {
    return listDraftIdsOnDisk(this.draftsDir);
  }
}
