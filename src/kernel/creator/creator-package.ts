import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  KernelCreatorImportPackageResult,
  KernelCreatorPackageSource,
  KernelCreatorTestResult,
  KernelPluginManifest,
  KernelPluginValidationReport,
} from '../../contracts/kernel-plugins.js';
import { EXTENSION_ID_RE } from '../../domain/plugin-scope.js';
import { createZip, readZip } from '../../util/zip.js';
import { checkStaticDraftEntryExports, runDryRunInWorker } from './creator-dry-run.js';
import { MAX_DRAFT_FILE_BYTES } from './creator-validate.js';
import { hasDeclaredDependencies } from './deps.js';
import { validateKernelPluginManifest } from '../manifest.js';
import type { PluginKernel } from '../host/host.js';
import {
  assertSafePluginId,
  errorText,
  findPluginSymlinksRecursive,
  listPluginFilesRecursive,
  normalizeRelativeFilePath,
  swapDirectoryAtomic,
} from '../host/loader-utils.js';

export const MAX_DRAFT_FILES = 64;
export const MAX_FILE_BYTES = MAX_DRAFT_FILE_BYTES;
export const MAX_TOTAL_DRAFT_BYTES = 2 * 1024 * 1024;
export const LOCKFILE_NAME = 'package-lock.json';
/** Root package-lock.json gets 1 fixed slot outside MAX_DRAFT_FILES and its own 2 MiB ceiling. */
export const MAX_LOCKFILE_BYTES = 2 * 1024 * 1024;
export const DRAFT_COPY_OPTIONS = {
  maxBytes: MAX_TOTAL_DRAFT_BYTES,
  maxFiles: MAX_DRAFT_FILES,
  maxFileBytes: MAX_FILE_BYTES,
  exemptRootFile: { name: LOCKFILE_NAME, maxBytes: MAX_LOCKFILE_BYTES },
} as const;

/** Compressed zip upload cap (4 MiB); multipart framing gets an extra 64 KiB slack. */
export const MAX_PLUGIN_ZIP_BYTES = 4 * 1024 * 1024;
export const MULTIPART_FRAME_SLACK_BYTES = 64 * 1024;
/** Decompression bomb ceiling across all entries (including ignored node_modules/.git). */
const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_RAW_ENTRIES = 512;

export function isRootLockfile(rel: string): boolean {
  return rel === LOCKFILE_NAME;
}

export function computeDraftHash(dir: string): string {
  const hash = crypto.createHash('sha256');
  const files = listPluginFilesRecursive(dir);
  for (const rel of files) {
    const data = fs.readFileSync(path.join(dir, rel));
    hash.update(`file:\0${rel}\0${data.byteLength}\0`);
    hash.update(data);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function checkDraftHashMismatch(
  id: string,
  draftDir: string,
  expectedHash: string | undefined,
): { ok: false; id: string; code: 'draft_changed'; errors: string[]; warnings: string[] } | null {
  if (expectedHash !== undefined && computeDraftHash(draftDir) !== expectedHash) {
    return {
      ok: false,
      id,
      code: 'draft_changed',
      errors: ['该插件草稿已被新的上传更新，请刷新预览后重试'],
      warnings: [],
    };
  }
  return null;
}

export type KernelPackageErrorStatus = 400 | 404 | 409 | 413 | 502 | 504;

export class KernelPackageError extends Error {
  readonly status: KernelPackageErrorStatus;
  readonly code: string;

  constructor(status: KernelPackageErrorStatus, code: string, message: string) {
    super(message);
    this.name = 'KernelPackageError';
    this.status = status;
    this.code = code;
  }
}

function isJunkSegment(seg: string): boolean {
  return seg === '__MACOSX' || seg === '.DS_Store' || seg === 'Thumbs.db';
}

function isProtectedTopDir(rel: string): boolean {
  return rel === 'node_modules' || rel === '.git' || rel.startsWith('node_modules/') || rel.startsWith('.git/');
}

function rawZipError(error: unknown): KernelPackageError {
  const message = errorText(error);
  if (/数量超过上限/.test(message)) {
    return new KernelPackageError(400, 'too_many_files', `压缩包内条目过多（解压条目超过 ${MAX_ZIP_RAW_ENTRIES} 个防爆上限）`);
  }
  if (/单文件超过大小上限/.test(message)) {
    return new KernelPackageError(400, 'zip_too_large', `压缩包内单个条目解压后超过 ${MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES} 字节防爆上限`);
  }
  if (/解压总大小超过上限/.test(message)) {
    return new KernelPackageError(400, 'zip_too_large', `压缩包解压后总体积超过防爆上限 ${MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES} 字节`);
  }
  return new KernelPackageError(400, 'invalid_plugin_package', `无效的 ZIP 压缩包：${message}`);
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val === 'string') out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface PreparedPackage {
  id: string;
  manifest: KernelPluginManifest;
  entries: Array<{ path: string; data: Buffer }>;
  files: string[];
  dependencies?: Record<string, string>;
  hasDevDependencies: boolean;
  warnings: string[];
}

export interface PreparePackageOptions {
  /** Normalized relative subdirectory inside the archive's single wrapper folder. */
  subdir?: string;
  /** Override error code when plugin.json is absent (GitHub import uses `missing_plugin_json`). */
  missingManifestCode?: string;
}

interface PackageEntryPool {
  entries: Array<{ path: string; data: Buffer }>;
  ignoredProtected: boolean;
}

/**
 * Shared archive pre-processing: read the zip (optionally filtered to a `/tree/.../<subdir>`),
 * strip the single wrapper directory, drop junk/protected top-level dirs, and make sure
 * `plugin.json` is reachable at the package root. Feeds `preparePackageFiles`, which is also the
 * path used by the manifest-only update check so both accept exactly the same archive layouts.
 */
function resolvePackageEntryPool(zipBytes: Buffer, options: PreparePackageOptions): PackageEntryPool {
  const subdir = options.subdir ? options.subdir.replace(/^\/+|\/+$/g, '') : undefined;
  const subdirPrefix = subdir ? `${subdir}/` : undefined;
  const missingCode = options.missingManifestCode ?? 'invalid_plugin_package';

  let rawEntries: Array<{ path: string; data: Buffer }>;
  try {
    rawEntries = readZip(zipBytes, {
      maxEntries: MAX_ZIP_RAW_ENTRIES,
      maxEntryBytes: MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES,
      maxTotalBytes: MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES,
      ...(subdirPrefix
        ? {
            entryFilter: (entryPath: string) => {
              const slash = entryPath.indexOf('/');
              return slash > 0 && entryPath.slice(slash + 1).startsWith(subdirPrefix);
            },
          }
        : {}),
    });
  } catch (error) {
    throw rawZipError(error);
  }

  let workingEntries = rawEntries;
  if (subdir && subdirPrefix) {
    const wrapperDirs = new Set<string>();
    for (const entry of rawEntries) {
      const slash = entry.path.indexOf('/');
      if (slash > 0) wrapperDirs.add(entry.path.slice(0, slash));
    }
    if (wrapperDirs.size === 0) {
      throw new KernelPackageError(404, 'subdir_not_found', `仓库中未找到子目录：${subdir}`);
    }
    if (wrapperDirs.size !== 1) {
      throw new KernelPackageError(400, 'invalid_plugin_package', '压缩包包含多个外层目录，无法确定目标插件目录');
    }
    const stripPrefix = `${[...wrapperDirs][0]!}/${subdirPrefix}`;
    workingEntries = rawEntries.map((entry) => ({ path: entry.path.slice(stripPrefix.length), data: entry.data }));
  }

  // 1. Drop directory markers & OS junk (readZip already drops directory entries, __MACOSX & .DS_Store).
  const cleaned: Array<{ path: string; data: Buffer }> = [];
  for (const entry of workingEntries) {
    if (!entry.path || entry.path.endsWith('/')) continue;
    if (entry.path.split('/').some(isJunkSegment)) continue;
    cleaned.push({ path: entry.path, data: entry.data });
  }
  if (subdir && cleaned.length === 0) {
    throw new KernelPackageError(404, 'subdir_not_found', `仓库子目录为空或不存在：${subdir}`);
  }

  // 2. Ignore top-level node_modules/.git before locating the wrapper directory.
  let ignoredProtected = cleaned.length > cleaned.filter((e) => !isProtectedTopDir(e.path)).length;
  let pool = cleaned.filter((entry) => !isProtectedTopDir(entry.path));

  // 3. Locate plugin.json: at root, or (when no subdir was pre-stripped) inside one wrapper directory.
  if (!pool.some((entry) => entry.path === 'plugin.json')) {
    if (subdir) {
      throw new KernelPackageError(400, missingCode, `子目录 ${subdir} 中缺少 plugin.json`);
    }
    const rootFiles = pool.filter((entry) => !entry.path.includes('/'));
    const wrapperDirs = new Set<string>();
    for (const entry of pool) {
      const idx = entry.path.indexOf('/');
      if (idx > 0 && entry.path.slice(idx + 1) === 'plugin.json') {
        wrapperDirs.add(entry.path.slice(0, idx));
      }
    }
    if (rootFiles.length > 0 || wrapperDirs.size !== 1) {
      throw new KernelPackageError(
        400,
        missingCode,
        missingCode === 'missing_plugin_json'
          ? '仓库根目录缺少 plugin.json，请确认地址是否指向插件目录（支持 /tree/<ref>/<subdir>）'
          : '压缩包根目录（或唯一外层文件夹内）必须包含 plugin.json，且不能混放多个插件目录或其它根级文件',
      );
    }
    const wrapperDir = [...wrapperDirs][0]!;
    const prefix = `${wrapperDir}/`;
    const extras = pool.filter((entry) => !entry.path.startsWith(prefix));
    if (extras.length > 0) {
      throw new KernelPackageError(
        400,
        'invalid_plugin_package',
        `压缩包在唯一外层文件夹 ${wrapperDir}/ 之外还包含其它目录或文件（如 ${extras[0]!.path}），请仅打包该插件目录`,
      );
    }
    const unwrapped = pool.map((entry) => ({ path: entry.path.slice(prefix.length), data: entry.data }));
    if (unwrapped.some((entry) => isProtectedTopDir(entry.path))) ignoredProtected = true;
    pool = unwrapped.filter((entry) => !isProtectedTopDir(entry.path));
  }
  return { entries: pool, ignoredProtected };
}

export interface PackageManifestSnapshot {
  id: string;
  manifest: KernelPluginManifest;
  version: string;
}

/**
 * Read and validate `plugin.json` from a plugin archive (GitHub update checks need the published
 * version without materializing the file tree). Reuses `preparePackageFiles`, so path / count /
 * size limits are exactly the ones enforced by a real import.
 */
export function readPackageManifestFromZip(
  zipBytes: Buffer,
  options: Pick<PreparePackageOptions, 'subdir' | 'missingManifestCode'> = {},
): PackageManifestSnapshot {
  const prepared = preparePackageFiles(zipBytes, options);
  return { id: prepared.id, manifest: prepared.manifest, version: prepared.manifest.version };
}

export function preparePackageFiles(zipBytes: Buffer, options: PreparePackageOptions = {}): PreparedPackage {
  const { entries: pool, ignoredProtected } = resolvePackageEntryPool(zipBytes, options);
  const warnings: string[] = [];
  if (ignoredProtected) {
    warnings.push('已忽略包内的 node_modules/.git，依赖请通过 package.json 安装');
  }

  // 4. Validate draft path, count, per-file and total byte limits BEFORE touching disk.
  const seen = new Set<string>();
  const entries: Array<{ path: string; data: Buffer }> = [];
  let sourceBytes = 0;
  let sourceFileCount = 0;
  for (const entry of pool) {
    const rawPath = entry.path;
    if (
      rawPath.startsWith('/') ||
      rawPath.startsWith('\\') ||
      /^[A-Za-z]:/.test(rawPath) ||
      rawPath.split(/[\\/]/).some((seg) => seg === '..')
    ) {
      throw new KernelPackageError(400, 'invalid_plugin_package', `插件包内包含禁止的路径（绝对路径或 .. 穿越）：${rawPath}`);
    }
    let rel: string;
    try {
      rel = normalizeRelativeFilePath(entry.path);
    } catch (error) {
      throw new KernelPackageError(400, 'invalid_plugin_package', `插件包内包含非法文件路径 ${entry.path}：${errorText(error)}`);
    }
    if (seen.has(rel)) {
      throw new KernelPackageError(400, 'invalid_plugin_package', `插件包内存在重复文件路径：${rel}`);
    }
    seen.add(rel);
    if (isRootLockfile(rel)) {
      if (entry.data.byteLength > MAX_LOCKFILE_BYTES) {
        throw new KernelPackageError(
          400,
          'file_too_large',
          `文件 ${rel} 大小 ${entry.data.byteLength} 字节超过 lock 文件上限 ${MAX_LOCKFILE_BYTES} 字节（2 MiB）`,
        );
      }
    } else {
      if (entry.data.byteLength > MAX_FILE_BYTES) {
        throw new KernelPackageError(
          400,
          'file_too_large',
          `文件 ${rel} 大小 ${entry.data.byteLength} 字节超过单文件上限 ${MAX_FILE_BYTES} 字节（256 KiB）`,
        );
      }
      sourceBytes += entry.data.byteLength;
      if (sourceBytes > MAX_TOTAL_DRAFT_BYTES) {
        throw new KernelPackageError(400, 'package_too_large', `插件源码总大小超过上限 ${MAX_TOTAL_DRAFT_BYTES} 字节（2 MiB）`);
      }
      sourceFileCount += 1;
    }
    entries.push({ path: rel, data: entry.data });
  }
  if (sourceFileCount > MAX_DRAFT_FILES) {
    throw new KernelPackageError(
      400,
      'too_many_files',
      `插件源码文件数量 ${sourceFileCount} 超过草稿上限 ${MAX_DRAFT_FILES} 个（不含根级 ${LOCKFILE_NAME}）`,
    );
  }

  const manifestEntry = entries.find((entry) => entry.path === 'plugin.json');
  if (!manifestEntry) {
    throw new KernelPackageError(400, 'invalid_plugin_package', '压缩包内缺少 plugin.json');
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestEntry.data.toString('utf8'));
  } catch (error) {
    throw new KernelPackageError(400, 'invalid_plugin_package', `plugin.json 不是合法的 JSON：${errorText(error)}`);
  }
  const validated = validateKernelPluginManifest(rawManifest);
  if (!validated.ok) {
    throw new KernelPackageError(400, 'invalid_plugin_package', `plugin.json 清单无效：${validated.errors.join('；')}`);
  }
  if (!EXTENSION_ID_RE.test(validated.manifest.id)) {
    throw new KernelPackageError(400, 'invalid_plugin_package', `插件 id 不合法：${validated.manifest.id}`);
  }

  const pkgEntry = entries.find((entry) => entry.path === 'package.json');
  const { dependencies, hasDevDependencies } = parsePackageDepsBytes(pkgEntry?.data);

  return {
    id: validated.manifest.id,
    manifest: validated.manifest,
    entries,
    files: entries.map((entry) => entry.path).sort((a, b) => a.localeCompare(b)),
    ...(dependencies ? { dependencies } : {}),
    hasDevDependencies,
    warnings,
  };
}

function parsePackageDepsBytes(data: Buffer | undefined): {
  dependencies?: Record<string, string>;
  hasDevDependencies: boolean;
} {
  let dependencies: Record<string, string> | undefined;
  let hasDevDependencies = false;
  if (data) {
    try {
      const pkg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      dependencies = stringMap(pkg.dependencies);
      const optDeps = stringMap(pkg.optionalDependencies);
      if (optDeps) dependencies = { ...dependencies, ...optDeps };
      hasDevDependencies = Boolean(stringMap(pkg.devDependencies));
    } catch {
      // package.json syntax errors surface during dependency install.
    }
  }
  return { ...(dependencies ? { dependencies } : {}), hasDevDependencies };
}

export function readVersionField(dir: string): string | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')) as { version?: unknown };
    if (typeof raw.version === 'string' && raw.version) return raw.version;
  } catch {
    // best effort
  }
  return undefined;
}

function buildPackagePreviewResult(input: {
  kernel: PluginKernel;
  id: string;
  draftDir: string;
  files: string[];
  report: KernelPluginValidationReport;
  manifestFallback?: KernelPluginManifest;
  dependencies?: Record<string, string>;
  hasDevDependencies: boolean;
  extraWarnings?: string[];
  source?: KernelCreatorPackageSource;
}): KernelCreatorImportPackageResult {
  const { kernel, id, draftDir, files, report, manifestFallback, dependencies, hasDevDependencies, extraWarnings, source } = input;
  const loc = kernel.getPluginLocation(id);
  const installedVersion = loc && !loc.builtin ? readVersionField(loc.dir) : undefined;
  const liveDir = path.join(kernel.getPluginsDir(), id);
  const hasNodeModules = Boolean(
    (loc && !loc.builtin && fs.existsSync(path.join(loc.dir, 'node_modules')))
    || fs.existsSync(path.join(liveDir, 'node_modules')),
  );
  const hasDeps =
    Boolean(dependencies && Object.keys(dependencies).length > 0) || hasDeclaredDependencies(draftDir);
  const manifest = report.manifest ?? manifestFallback;
  return {
    ok: report.ok,
    draftSaved: true,
    draftHash: computeDraftHash(draftDir),
    ...(source ? { source } : {}),
    id,
    files,
    ...(manifest ? { manifest } : {}),
    errors: report.errors,
    warnings: [...(extraWarnings ?? []), ...report.warnings],
    ...(report.missingServices ? { missingServices: report.missingServices } : {}),
    ...(report.clientBundleBytes !== undefined ? { clientBundleBytes: report.clientBundleBytes } : {}),
    ...(report.clientBundleHash !== undefined ? { clientBundleHash: report.clientBundleHash } : {}),
    ...(report.pendingDepsClientBundle ? { pendingDepsClientBundle: true } : {}),
    alreadyInstalled: Boolean(loc && !loc.builtin),
    ...(installedVersion ? { installedVersion } : {}),
    hasDependencies: hasDeps,
    ...(dependencies ? { dependencies } : {}),
    hasDevDependencies,
    hasNodeModules,
  };
}

export function writePreparedEntries(targetDir: string, entries: ReadonlyArray<{ path: string; data: Buffer }>): void {
  for (const entry of entries) {
    const full = path.join(targetDir, entry.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, entry.data);
  }
}

export async function importDraftZip(
  kernel: PluginKernel,
  draftsDir: string,
  zipBytes: Buffer,
  runWithPluginLock: <T>(id: string, fn: () => Promise<T>) => Promise<T>,
  validateDirectory: (dir: string, expectedId: string) => Promise<KernelPluginValidationReport>,
  options: PreparePackageOptions & {
    source?: KernelCreatorPackageSource;
    /** Reject (before any disk write) when the archive's manifest id differs from the expected update target. */
    expectedId?: string;
    /** Runs while the per-plugin lock is held, after the draft directory has been swapped and validated. */
    onDraftSaved?: (id: string, ok: boolean) => void;
  } = {},
): Promise<KernelCreatorImportPackageResult> {
  // All format, layout and size checks run BEFORE any filesystem mutation so old drafts stay intact on rejection.
  const prepared = preparePackageFiles(zipBytes, options);
  const { id } = prepared;
  if (options.expectedId !== undefined && options.expectedId !== id) {
    throw new KernelPackageError(400, 'plugin_id_mismatch', `仓库里的插件 id 已变成 ${id}，无法作为 ${options.expectedId} 的更新安装`);
  }
  if (kernel.getPluginLocation(id)?.builtin) {
    const via = options.source ? 'GitHub 导入' : '上传';
    throw new KernelPackageError(400, 'builtin_protected', `内置插件 '${id}' 随平台分发，不允许通过${via}覆盖`);
  }

  return await runWithPluginLock(id, async () => {
    if (kernel.getPluginLocation(id)?.builtin) {
      throw new KernelPackageError(400, 'builtin_protected', `内置插件 '${id}' 不允许覆盖`);
    }
    fs.mkdirSync(draftsDir, { recursive: true });
    const draftDir = path.join(draftsDir, id);
    const stagingDir = fs.mkdtempSync(path.join(draftsDir, `.staging-zip-${id}-`));
    try {
      writePreparedEntries(stagingDir, prepared.entries);
      swapDirectoryAtomic(stagingDir, draftDir);
    } catch (error) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      throw error;
    }

    const report = await validateDirectory(draftDir, id);
    options.onDraftSaved?.(id, report.ok);
    return buildPackagePreviewResult({
      kernel,
      id,
      draftDir,
      files: prepared.files,
      report,
      manifestFallback: prepared.manifest,
      dependencies: prepared.dependencies,
      hasDevDependencies: prepared.hasDevDependencies,
      extraWarnings: prepared.warnings,
      ...(options.source ? { source: options.source } : {}),
    });
  });
}

export async function testDraftLocked(
  deps: {
    kernel: PluginKernel;
    draftsDir: string;
    dryRunTimeoutMs: number;
    runWithPluginLock: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
    validateDirectory: (dir: string, expectedId: string) => Promise<KernelPluginValidationReport>;
  },
  input: {
    id: string;
    dryRunMount?: boolean;
    config?: Record<string, unknown>;
    draftHash?: string;
  },
): Promise<KernelCreatorTestResult> {
  const id = assertSafePluginId(input.id);
  if (deps.kernel.isSafeMode()) {
    return {
      ok: false,
      id,
      errors: ['安全模式（PI_BOT_SAFE_MODE=1）下禁止测试内核插件草稿'],
      warnings: [],
    };
  }

  return await deps.runWithPluginLock(id, async () => {
    const draftDir = path.join(deps.draftsDir, id);
    if (!fs.existsSync(draftDir)) {
      return {
        ok: false,
        id,
        ...(input.draftHash !== undefined ? { code: 'draft_changed' as const } : {}),
        errors: [`Draft directory not found for kernel plugin '${id}'`],
        warnings: [],
      };
    }
    const stale = checkDraftHashMismatch(id, draftDir, input.draftHash);
    if (stale) return stale;

    const report = await deps.validateDirectory(draftDir, id);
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

    const liveServiceNames = deps.kernel.listServices().map((s) => s.name);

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
      timeoutMs: deps.dryRunTimeoutMs,
      clientBundleBytes: report.clientBundleBytes,
      clientBundleHash: report.clientBundleHash,
    });
  });
}

export async function buildDraftPreview(
  kernel: PluginKernel,
  draftsDir: string,
  rawId: string,
  runWithPluginLock: <T>(id: string, fn: () => Promise<T>) => Promise<T>,
  validateDirectory: (dir: string, expectedId: string) => Promise<KernelPluginValidationReport>,
): Promise<KernelCreatorImportPackageResult> {
  let id: string;
  try {
    id = assertSafePluginId(rawId);
  } catch {
    throw new KernelPackageError(400, 'invalid_id', `非法插件 ID: ${rawId}`);
  }
  if (kernel.getPluginLocation(id)?.builtin) {
    throw new KernelPackageError(400, 'builtin_protected', `内置插件 '${id}' 不支持草稿预览`);
  }
  return await runWithPluginLock(id, async () => {
    const draftDir = path.join(draftsDir, id);
    if (!fs.existsSync(draftDir) || fs.lstatSync(draftDir).isSymbolicLink() || !fs.statSync(draftDir).isDirectory()) {
      throw new KernelPackageError(404, 'not_found', `插件 '${id}' 的草稿不存在或已被安装清理，请重新上传`);
    }
    const files = listPluginFilesRecursive(draftDir);
    const pkgPath = path.join(draftDir, 'package.json');
    const pkgBytes = fs.existsSync(pkgPath) && fs.lstatSync(pkgPath).isFile() ? fs.readFileSync(pkgPath) : undefined;
    const { dependencies, hasDevDependencies } = parsePackageDepsBytes(pkgBytes);
    const report = await validateDirectory(draftDir, id);
    return buildPackagePreviewResult({
      kernel,
      id,
      draftDir,
      files,
      report,
      dependencies,
      hasDevDependencies,
    });
  });
}

function validateExportEntries(entries: ReadonlyArray<{ path: string; data: Buffer }>): void {
  if (entries.length > MAX_ZIP_RAW_ENTRIES) {
    throw new KernelPackageError(400, 'too_many_files', `导出文件数 ${entries.length} 超过 ZIP 条目上限 ${MAX_ZIP_RAW_ENTRIES}`);
  }
  let sourceFileCount = 0;
  let sourceBytes = 0;
  let totalUncompressed = 0;
  for (const entry of entries) {
    const size = entry.data.byteLength;
    totalUncompressed += size;
    if (totalUncompressed > MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES) {
      throw new KernelPackageError(
        400,
        'zip_too_large',
        `导出文件解压后总体积超过导入上限 ${MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES} 字节（8 MiB）`,
      );
    }
    if (isRootLockfile(entry.path)) {
      if (size > MAX_LOCKFILE_BYTES) {
        throw new KernelPackageError(
          400,
          'file_too_large',
          `导出文件 ${entry.path} 大小 ${size} 字节超过 lock 文件上限 ${MAX_LOCKFILE_BYTES} 字节（2 MiB）`,
        );
      }
      continue;
    }
    if (size > MAX_FILE_BYTES) {
      throw new KernelPackageError(
        400,
        'file_too_large',
        `导出文件 ${entry.path} 大小 ${size} 字节超过单文件上限 ${MAX_FILE_BYTES} 字节（256 KiB）`,
      );
    }
    sourceBytes += size;
    if (sourceBytes > MAX_TOTAL_DRAFT_BYTES) {
      throw new KernelPackageError(
        400,
        'package_too_large',
        `导出源码总大小超过导入上限 ${MAX_TOTAL_DRAFT_BYTES} 字节（2 MiB）`,
      );
    }
    sourceFileCount += 1;
  }
  if (sourceFileCount > MAX_DRAFT_FILES) {
    throw new KernelPackageError(
      400,
      'too_many_files',
      `导出源码文件数量 ${sourceFileCount} 超过导入上限 ${MAX_DRAFT_FILES} 个（不含根级 ${LOCKFILE_NAME}）`,
    );
  }
}

export function buildPluginExportZip(
  kernel: PluginKernel,
  rawId: string,
): { zip: Buffer; filename: string } {
  let id: string;
  try {
    id = assertSafePluginId(rawId);
  } catch {
    throw new KernelPackageError(400, 'invalid_id', `非法插件 ID: ${rawId}`);
  }
  const loc = kernel.getPluginLocation(id);
  if (!loc || !fs.existsSync(loc.dir) || !fs.statSync(loc.dir).isDirectory()) {
    throw new KernelPackageError(404, 'not_found', `内核插件不存在: ${id}`);
  }
  if (loc.builtin) {
    throw new KernelPackageError(400, 'builtin_protected', `内置插件 '${id}' 随平台分发，不支持导出`);
  }
  const symlinks = findPluginSymlinksRecursive(loc.dir);
  if (symlinks.length > 0) {
    throw new KernelPackageError(400, 'symlink_forbidden', `插件目录包含符号链接，为安全起见不导出：${symlinks.join(', ')}`);
  }
  const files = listPluginFilesRecursive(loc.dir);
  const entries = files.map((rel) => ({ path: rel, data: fs.readFileSync(path.join(loc.dir, rel)) }));
  validateExportEntries(entries);
  const zip = createZip(entries);
  if (zip.length > MAX_PLUGIN_ZIP_BYTES) {
    throw new KernelPackageError(
      400,
      'zip_too_large',
      `导出的插件压缩包体积 ${zip.length} 字节超过导入上限 ${MAX_PLUGIN_ZIP_BYTES} 字节（4 MiB）`,
    );
  }
  const version = (readVersionField(loc.dir) ?? '0.0.0').replace(/[^A-Za-z0-9._-]/g, '_') || '0.0.0';
  return { zip, filename: `${id}-${version}.zip` };
}
