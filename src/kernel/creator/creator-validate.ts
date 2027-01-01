import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';
import type { KernelPluginManifest, KernelPluginValidationReport } from '../../contracts/kernel-plugins.js';
import { KernelClientBundler } from '../host/client-bundler.js';
import { arePluginDepsMatching, isRegularDir, readDeclaredDependencyNames } from './deps.js';
import {
  copyPluginDirectoryTree,
  errorText,
  findPluginSymlinksRecursive,
  hasSymlinkInRelativePath,
  isInsidePluginDir,
  listPluginFilesRecursive,
} from '../host/loader-utils.js';
import { validateKernelPluginManifest } from '../manifest.js';

export const MAX_DRAFT_FILE_BYTES = 256 * 1024;
const SYNTAX_CHECK_EXT_RE = /\.(?:ts|tsx|mts|js|mjs)$/i;
const UNINSTALLED_BARE_IMPORT_RE = /^Unsupported bare import '([^']+)' in client plugin bundle$/;
const UNRESOLVED_NODE_MODULES_PACKAGE_RE = /^Cannot resolve package '([^']+)' in plugin node_modules$/;

function extractBarePackageName(specifier: string): string | null {
  const parts = specifier.split('/');
  if (!parts[0]) return null;
  if (specifier.startsWith('@')) {
    return parts[1] ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0];
}

function isPackagePresentInNodeModules(liveDir: string, pkgName: string): boolean {
  const parts = pkgName.split('/');
  if (parts.length === 0 || parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))) {
    return true;
  }
  return fs.existsSync(path.join(liveDir, 'node_modules', ...parts));
}

function extractMissingDeclaredBareImports(
  error: unknown,
  declaredDepNames: readonly string[],
  options: { reusableLiveDir?: string } = {},
): string[] | null {
  const errs = (error as { errors?: Array<{ text?: string }> })?.errors;
  if (!Array.isArray(errs) || errs.length === 0) return null;
  const declared = new Set(declaredDepNames);
  const missing = new Set<string>();
  const allowReusable = Boolean(options.reusableLiveDir);
  for (const entry of errs) {
    const text = typeof entry?.text === 'string' ? entry.text.trim() : '';
    const match =
      UNINSTALLED_BARE_IMPORT_RE.exec(text)
      ?? (allowReusable ? UNRESOLVED_NODE_MODULES_PACKAGE_RE.exec(text) : null);
    if (!match) return null;
    const pkgName = extractBarePackageName(match[1]!);
    if (!pkgName || !declared.has(pkgName)) return null;
    // Only downgrade when the package root directory itself is absent from liveDir/node_modules;
    // subpath/exports/named-export errors inside an installed package stay hard failures because
    // applyDraft carries matching node_modules verbatim without running npm install.
    if (options.reusableLiveDir && isPackagePresentInNodeModules(options.reusableLiveDir, pkgName)) {
      return null;
    }
    missing.add(pkgName);
  }
  if (missing.size === 0) return null;
  return [...missing].sort();
}

async function bundleWithReusableNodeModules(
  expectedId: string,
  draftDir: string,
  liveDir: string,
  clientEntry: string,
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `pibot-client-check-${expectedId}-`));
  try {
    copyPluginDirectoryTree(draftDir, tmpDir);
    fs.cpSync(path.join(liveDir, 'node_modules'), path.join(tmpDir, 'node_modules'), {
      recursive: true,
      verbatimSymlinks: true,
      dereference: false,
    });
    return await new KernelClientBundler().bundle(expectedId, tmpDir, clientEntry);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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

function checkManifestFile(
  dir: string,
  realDir: string,
  rel: string,
  label: string,
  maxFileBytes: number,
  errors: string[],
): void {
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
  else if (stat.size > maxFileBytes) errors.push(`${label} exceeds size limit (${maxFileBytes} bytes): ${rel}`);
}

export async function validateKernelPluginDirectory(options: {
  dir: string;
  expectedId: string;
  pluginsDir: string;
  liveServices: ReadonlySet<string>;
  maxFileBytes?: number;
}): Promise<KernelPluginValidationReport> {
  const { dir, expectedId, pluginsDir, liveServices } = options;
  const maxFileBytes = options.maxFileBytes ?? MAX_DRAFT_FILE_BYTES;
  const errors: string[] = [];
  const warnings: string[] = [];
  const missingServices: string[] = [];
  let clientBundleBytes: number | undefined;
  let clientBundleHash: string | undefined;
  let pendingDepsClientBundle = false;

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

  checkManifestFile(dir, realDir, manifest.entry, 'Entry file', maxFileBytes, errors);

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
    if (stat.size > maxFileBytes) {
      errors.push(`File exceeds size limit (${maxFileBytes} bytes): ${rel}`);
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

  const declaredDepNames = readDeclaredDependencyNames(dir);
  const hasDeps = declaredDepNames.length > 0;
  const hasDraftNodeModules = isRegularDir(path.join(dir, 'node_modules'));
  const liveDir = path.join(pluginsDir, expectedId);
  const reusableDeps = Boolean(
    hasDeps && !hasDraftNodeModules && isRegularDir(path.join(liveDir, 'node_modules')) && arePluginDepsMatching(dir, liveDir),
  );

  // Validate & trial-bundle clientEntry using a fresh throwaway bundler.
  if (manifest.clientEntry) {
    const beforeErrs = errors.length;
    checkManifestFile(dir, realDir, manifest.clientEntry, 'Client entry', maxFileBytes, errors);
    if (errors.length === beforeErrs) {
      try {
        const bundled = await new KernelClientBundler().bundle(expectedId, dir, manifest.clientEntry);
        clientBundleBytes = bundled.bytes;
        clientBundleHash = bundled.hash;
      } catch (error) {
        const missingDeclared =
          hasDeps && !hasDraftNodeModules ? extractMissingDeclaredBareImports(error, declaredDepNames) : null;
        if (missingDeclared && reusableDeps) {
          try {
            const bundled = await bundleWithReusableNodeModules(expectedId, dir, liveDir, manifest.clientEntry);
            clientBundleBytes = bundled.bytes;
            clientBundleHash = bundled.hash;
          } catch (reusableError) {
            const reusableMissing = extractMissingDeclaredBareImports(reusableError, declaredDepNames, {
              reusableLiveDir: liveDir,
            });
            if (reusableMissing !== null) {
              pendingDepsClientBundle = true;
              warnings.push(
                `Existing node_modules cache is incomplete or cannot resolve declared dependencies (${reusableMissing.join(', ')}); full client bundle validation will run after installing dependencies.`,
              );
            } else {
              errors.push(`Client bundle failed: ${formatEsbuildError(reusableError)}`);
            }
          }
        } else if (missingDeclared) {
          pendingDepsClientBundle = true;
          warnings.push(
            `Frontend imports declared dependencies (${missingDeclared.join(', ')}) that are not installed yet; full client bundle validation will run after installing dependencies.`,
          );
        } else {
          errors.push(`Client bundle failed: ${formatEsbuildError(error)}`);
        }
      }
    }
  }

  for (const svc of manifest.inject ?? []) {
    if (!liveServices.has(svc)) {
      missingServices.push(svc);
      warnings.push(`Service '${svc}' is not currently provided on the kernel context; plugin will stay pending until available.`);
    }
  }

  if (hasDeps && !hasDraftNodeModules && !reusableDeps) {
    warnings.push('package.json declares dependencies that are not installed yet; install them after applying.');
  }

  return {
    ok: errors.length === 0,
    manifest,
    errors,
    warnings,
    ...(missingServices.length > 0 ? { missingServices } : {}),
    ...(clientBundleBytes !== undefined ? { clientBundleBytes } : {}),
    ...(clientBundleHash !== undefined ? { clientBundleHash } : {}),
    ...(pendingDepsClientBundle ? { pendingDepsClientBundle: true } : {}),
  };
}

export async function verifyPendingClientBundle(
  bundler: KernelClientBundler,
  id: string,
  bundleDir: string,
  report: KernelPluginValidationReport,
): Promise<string | undefined> {
  if (!report.pendingDepsClientBundle || !report.manifest?.clientEntry) return undefined;
  if (!isRegularDir(path.join(bundleDir, 'node_modules'))) return undefined;
  try {
    bundler.invalidate(id);
    await bundler.bundle(id, bundleDir, report.manifest.clientEntry);
    return undefined;
  } catch (error) {
    return `Client bundle failed: ${formatEsbuildError(error)}`;
  }
}
