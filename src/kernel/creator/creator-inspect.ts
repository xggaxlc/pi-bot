import fs from 'node:fs';
import path from 'node:path';
import type {
  KernelCreatorInspectResult,
  KernelPluginBackupInfo,
  KernelPluginValidationReport,
} from '../../contracts/kernel-plugins.js';
import { EXTENSION_ID_RE } from '../../domain/plugin-scope.js';
import type { PluginKernel } from '../host/host.js';
import {
  assertSafePluginId,
  hasSymlinkInRelativePath,
  isInsidePluginDir,
  listPluginFilesRecursive,
  normalizeRelativeFilePath,
} from '../host/loader-utils.js';
import { KERNEL_UI_SLOT_CATALOG } from './slot-catalog.js';

export const MAX_READ_BYTES = 128 * 1024;

export interface CreatorInspectDeps {
  kernel: PluginKernel;
  pluginsDir: string;
  draftsDir: string;
  listBackups: (rawId: string) => KernelPluginBackupInfo[];
  validateDirectory: (dir: string, expectedId: string) => Promise<KernelPluginValidationReport>;
}

export function listDraftIds(draftsDir: string): string[] {
  try {
    return fs
      .readdirSync(draftsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && EXTENSION_ID_RE.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

export async function inspectKernelPlugins(
  deps: CreatorInspectDeps,
  input?: { id?: string; source?: 'live' | 'draft' | 'auto'; file?: string },
): Promise<KernelCreatorInspectResult> {
  const services = deps.kernel.listServices();
  const slots = [...KERNEL_UI_SLOT_CATALOG];

  if (!input?.id) {
    const livePlugins = deps.kernel.listPlugins();
    const liveIds = new Set(livePlugins.map((p) => p.id));
    const plugins = livePlugins.map((p) => ({
      ...p,
      hasDraft: fs.existsSync(path.join(deps.draftsDir, p.id)),
      backupsCount: deps.listBackups(p.id).length,
    }));
    const draftsOnly: Array<{ id: string; files: string[]; valid: boolean; errors: string[] }> = [];
    for (const draftId of listDraftIds(deps.draftsDir)) {
      if (liveIds.has(draftId)) continue;
      const draftDir = path.join(deps.draftsDir, draftId);
      const report = await deps.validateDirectory(draftDir, draftId);
      draftsOnly.push({
        id: draftId,
        files: listPluginFilesRecursive(draftDir),
        valid: report.ok,
        errors: report.errors,
      });
    }
    return { kind: 'list', safeMode: deps.kernel.isSafeMode(), plugins, draftsOnly, services, slots };
  }

  const id = assertSafePluginId(input.id);
  const loc = deps.kernel.getPluginLocation(id);
  const liveDir = loc?.dir ?? path.join(deps.pluginsDir, id);
  const draftDir = path.join(deps.draftsDir, id);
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

  const live = deps.kernel.getPlugin(id);
  return {
    kind: 'detail',
    id,
    ...(loc?.builtin ? { builtin: true } : {}),
    ...(live ? { live } : {}),
    liveFiles: hasLive ? listPluginFilesRecursive(liveDir) : [],
    hasDraft,
    draftFiles: hasDraft ? listPluginFilesRecursive(draftDir) : [],
    ...(hasDraft ? { draftValidation: await deps.validateDirectory(draftDir, id) } : {}),
    backups: deps.listBackups(id),
    services,
    slots,
  };
}
