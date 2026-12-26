import fs from 'node:fs';
import path from 'node:path';
import type {
  KernelCreatorImportPackageResult,
  KernelPluginManifest,
  KernelPluginValidationReport,
} from '../contracts/kernel-plugins.js';
import { EXTENSION_ID_RE } from '../domain/plugin-scope.js';
import { createZip, readZip } from '../util/zip.js';
import { MAX_DRAFT_FILE_BYTES } from './creator-validate.js';
import { hasDeclaredDependencies } from './deps.js';
import { validateKernelPluginManifest } from './manifest.js';
import type { PluginKernel } from './host.js';
import {
  assertSafePluginId,
  errorText,
  findPluginSymlinksRecursive,
  listPluginFilesRecursive,
  normalizeRelativeFilePath,
  swapDirectoryAtomic,
} from './loader-utils.js';

export const MAX_DRAFT_FILES = 64;
export const MAX_FILE_BYTES = MAX_DRAFT_FILE_BYTES;
export const MAX_TOTAL_DRAFT_BYTES = 2 * 1024 * 1024;

/** Compressed zip upload cap (4 MiB); multipart framing gets an extra 64 KiB slack. */
export const MAX_PLUGIN_ZIP_BYTES = 4 * 1024 * 1024;
export const MULTIPART_FRAME_SLACK_BYTES = 64 * 1024;
/** Decompression bomb ceiling across all entries (including ignored node_modules/.git). */
const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_RAW_ENTRIES = 512;

export class KernelPackageError extends Error {
  readonly status: 400 | 404 | 413;
  readonly code: string;

  constructor(status: 400 | 404 | 413, code: string, message: string) {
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

interface PreparedPackage {
  id: string;
  manifest: KernelPluginManifest;
  entries: Array<{ path: string; data: Buffer }>;
  files: string[];
  dependencies?: Record<string, string>;
  hasDevDependencies: boolean;
  warnings: string[];
}

function preparePackageFiles(zipBytes: Buffer): PreparedPackage {
  let rawEntries: Array<{ path: string; data: Buffer }>;
  try {
    rawEntries = readZip(zipBytes, {
      maxEntries: MAX_ZIP_RAW_ENTRIES,
      maxEntryBytes: MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES,
      maxTotalBytes: MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES,
    });
  } catch (error) {
    throw rawZipError(error);
  }

  // 1. Drop directory markers & OS junk (readZip already drops directory entries, __MACOSX & .DS_Store).
  const cleaned: Array<{ path: string; data: Buffer }> = [];
  for (const entry of rawEntries) {
    if (!entry.path || entry.path.endsWith('/')) continue;
    if (entry.path.split('/').some(isJunkSegment)) continue;
    cleaned.push({ path: entry.path, data: entry.data });
  }

  // 2. Ignore top-level node_modules/.git before locating the wrapper directory.
  let ignoredProtected = cleaned.length > cleaned.filter((e) => !isProtectedTopDir(e.path)).length;
  let pool = cleaned.filter((entry) => !isProtectedTopDir(entry.path));

  // 3. Locate plugin.json: at root, or inside exactly one single-level wrapper directory with no extra root files.
  if (!pool.some((entry) => entry.path === 'plugin.json')) {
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
        'invalid_plugin_package',
        '压缩包根目录（或唯一外层文件夹内）必须包含 plugin.json，且不能混放多个插件目录或其它根级文件',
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

  const warnings: string[] = [];
  if (ignoredProtected) {
    warnings.push('已忽略包内的 node_modules/.git，依赖请通过 package.json 安装');
  }

  // 4. Validate draft path, count, per-file and total byte limits BEFORE touching disk.
  const seen = new Set<string>();
  const entries: Array<{ path: string; data: Buffer }> = [];
  let totalBytes = 0;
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
    if (entry.data.byteLength > MAX_FILE_BYTES) {
      throw new KernelPackageError(
        400,
        'file_too_large',
        `文件 ${rel} 大小 ${entry.data.byteLength} 字节超过单文件上限 ${MAX_FILE_BYTES} 字节（256 KiB）`,
      );
    }
    totalBytes += entry.data.byteLength;
    if (totalBytes > MAX_TOTAL_DRAFT_BYTES) {
      throw new KernelPackageError(400, 'package_too_large', `插件源码总大小超过上限 ${MAX_TOTAL_DRAFT_BYTES} 字节（2 MiB）`);
    }
    entries.push({ path: rel, data: entry.data });
  }
  if (entries.length > MAX_DRAFT_FILES) {
    throw new KernelPackageError(400, 'too_many_files', `插件文件数量 ${entries.length} 超过草稿上限 ${MAX_DRAFT_FILES} 个`);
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
  let dependencies: Record<string, string> | undefined;
  let hasDevDependencies = false;
  if (pkgEntry) {
    try {
      const pkg = JSON.parse(pkgEntry.data.toString('utf8')) as Record<string, unknown>;
      dependencies = stringMap(pkg.dependencies);
      const optDeps = stringMap(pkg.optionalDependencies);
      if (optDeps) dependencies = { ...dependencies, ...optDeps };
      hasDevDependencies = Boolean(stringMap(pkg.devDependencies));
    } catch {
      // package.json syntax errors surface during dependency install.
    }
  }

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

function readVersionField(dir: string): string | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')) as { version?: unknown };
    if (typeof raw.version === 'string' && raw.version) return raw.version;
  } catch {
    // best effort
  }
  return undefined;
}

export async function importDraftZip(
  kernel: PluginKernel,
  draftsDir: string,
  zipBytes: Buffer,
  runWithPluginLock: <T>(id: string, fn: () => Promise<T>) => Promise<T>,
  validateDirectory: (dir: string, expectedId: string) => Promise<KernelPluginValidationReport>,
): Promise<KernelCreatorImportPackageResult> {
  // All format, layout and size checks run BEFORE any filesystem mutation so old drafts stay intact on rejection.
  const prepared = preparePackageFiles(zipBytes);
  const { id } = prepared;
  if (kernel.getPluginLocation(id)?.builtin) {
    throw new KernelPackageError(400, 'builtin_protected', `内置插件 '${id}' 随平台分发，不允许通过上传覆盖`);
  }

  return await runWithPluginLock(id, async () => {
    if (kernel.getPluginLocation(id)?.builtin) {
      throw new KernelPackageError(400, 'builtin_protected', `内置插件 '${id}' 不允许覆盖`);
    }
    fs.mkdirSync(draftsDir, { recursive: true });
    const draftDir = path.join(draftsDir, id);
    const stagingDir = fs.mkdtempSync(path.join(draftsDir, `.staging-zip-${id}-`));
    try {
      for (const entry of prepared.entries) {
        const full = path.join(stagingDir, entry.path);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, entry.data);
      }
      swapDirectoryAtomic(stagingDir, draftDir);
    } catch (error) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      throw error;
    }

    const report = await validateDirectory(draftDir, id);
    const loc = kernel.getPluginLocation(id);
    const installedVersion = loc && !loc.builtin ? readVersionField(loc.dir) : undefined;
    const liveDir = path.join(kernel.getPluginsDir(), id);
    const hasNodeModules = Boolean(
      (loc && !loc.builtin && fs.existsSync(path.join(loc.dir, 'node_modules')))
      || fs.existsSync(path.join(liveDir, 'node_modules')),
    );
    const hasDeps =
      Boolean(prepared.dependencies && Object.keys(prepared.dependencies).length > 0) || hasDeclaredDependencies(draftDir);

    return {
      ok: report.ok,
      draftSaved: true,
      id,
      files: prepared.files,
      manifest: report.manifest ?? prepared.manifest,
      errors: report.errors,
      warnings: [...prepared.warnings, ...report.warnings],
      ...(report.missingServices ? { missingServices: report.missingServices } : {}),
      ...(report.clientBundleBytes !== undefined ? { clientBundleBytes: report.clientBundleBytes } : {}),
      ...(report.clientBundleHash !== undefined ? { clientBundleHash: report.clientBundleHash } : {}),
      alreadyInstalled: Boolean(loc && !loc.builtin),
      ...(installedVersion ? { installedVersion } : {}),
      hasDependencies: hasDeps,
      ...(prepared.dependencies ? { dependencies: prepared.dependencies } : {}),
      hasDevDependencies: prepared.hasDevDependencies,
      hasNodeModules,
    };
  });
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
  const zip = createZip(entries);
  const version = (readVersionField(loc.dir) ?? '0.0.0').replace(/[^A-Za-z0-9._-]/g, '_') || '0.0.0';
  return { zip, filename: `${id}-${version}.zip` };
}
