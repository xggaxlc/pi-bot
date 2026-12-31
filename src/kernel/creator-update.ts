/**
 * GitHub source tracking + update checking / one-click update for kernel plugins.
 *
 * Only the GitHub URL the user typed at install time is remembered (normalized, never a commit
 * or ref snapshot). Update checks fetch the repository's advertised refs via git smart HTTP and
 * compare the highest version-like tag (`x.y.z`, optional `v` prefix) with the installed plugin
 * version; only repositories with no parseable version tag fall back to reading `plugin.json`
 * from the archive of the recorded URL. One-click update downloads the exact commit of the
 * highest version tag (preserving any recorded `/tree/<ref>/<subdir>` subdir without letting a
 * same-name branch shadow the tag) into an isolated temp directory, checks the manifest version
 * against the installed version before any disk write, validates there, and applies through the
 * regular creator apply core (leaving user drafts and sidecars untouched).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  KernelCreatorApplyResult,
  KernelCreatorUpdateResult,
  KernelPluginUpdateCheck,
  KernelPluginValidationReport,
} from '../contracts/kernel-plugins.js';
import type { KernelPluginsDb } from '../db/kernel-plugins.js';
import { compareVersionTriples, parseVersionTriple } from '../runtime/version-compare.js';
import {
  downloadGitHubPluginArchive,
  fetchGitHubPluginArchive,
  fetchGitHubPluginRefs,
  normalizeGitHubPluginUrl,
  resolveGitHubTarget,
  type GitHubRefMap,
  type GitHubResolvedTarget,
  type ParsedGitHubUrl,
} from './creator-github.js';
import {
  KernelPackageError,
  preparePackageFiles,
  readPackageManifestFromZip,
  readVersionField,
  writePreparedEntries,
} from './creator-package.js';
import type { PluginKernel } from './host.js';
import { assertSafePluginId, errorText } from './loader-utils.js';

/** Default per-source-URL update check cache TTL (10 minutes). */
export const DEFAULT_UPDATE_CHECK_TTL_MS = 10 * 60 * 1000;
/** Failed lookups (network / GitHub / invalid package) are cached only briefly (max 30s). */
export const FAILED_UPDATE_CHECK_TTL_MS = 30 * 1000;
/** Max simultaneous GitHub lookups during one bulk update check. */
const UPDATE_CHECK_CONCURRENCY = 3;

// ── Draft source sidecar ───────────────────────────────────────────────────────────────────

/**
 * Sidecar file written next to the draft directory (`<draftsDir>/.source-<id>.json`,
 * content `{"url":"https://github.com/<owner>/<repo>[/tree/<ref>[/<subdir>]]"}`).
 * Deliberately OUTSIDE `<draftsDir>/<id>/` so import/apply never copies it into live plugin dirs.
 * Consumed (read + deleted) when `applyDraft` succeeds with `discardDraft !== false`; a kept draft
 * (`discardDraft: false`) keeps the sidecar so a repeated apply reads the same URL again.
 */
export function draftSourcePath(draftsDir: string, id: string): string {
  return path.join(draftsDir, `.source-${id}.json`);
}

export function writeDraftSource(draftsDir: string, id: string, url: string): void {
  fs.mkdirSync(draftsDir, { recursive: true });
  fs.writeFileSync(draftSourcePath(draftsDir, id), JSON.stringify({ url }), 'utf8');
}

export function clearDraftSource(draftsDir: string, id: string): void {
  fs.rmSync(draftSourcePath(draftsDir, id), { force: true });
}

export function readDraftSource(draftsDir: string, id: string): string | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(draftSourcePath(draftsDir, id), 'utf8')) as { url?: unknown };
    return typeof raw.url === 'string' && raw.url ? raw.url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * After a successful apply (new live tree in place): persist the draft's GitHub source URL into
 * `kernel_plugin_registry.source_url` (`''` for uploaded-zip drafts). The sidecar file is only
 * removed when `keepSidecar` is not set, so `applyDraft({ discardDraft: false })` can be applied
 * again without clearing the recorded URL.
 */
export function commitDraftSource(
  draftsDir: string,
  db: Pick<KernelPluginsDb, 'setRegistrySourceUrl'>,
  id: string,
  options: { keepSidecar?: boolean } = {},
): void {
  const url = readDraftSource(draftsDir, id) ?? '';
  db.setRegistrySourceUrl(id, url);
  if (options.keepSidecar !== true) clearDraftSource(draftsDir, id);
}

// ── Update checking + one-click update ─────────────────────────────────────────────────────

interface CachedLatest {
  latestVersion: string | null;
  latestTag?: string | null;
  error?: string;
  checkedAt: number;
}

export interface KernelPluginUpdateServiceOptions {
  kernel: PluginKernel;
  draftsDir?: string;
  githubFetch?: typeof fetch;
  githubTimeoutMs?: number;
  updateCheckTtlMs?: number;
  now?: () => number;
}

/** Creator callbacks used by `updateFromGithub` (the caller holds the per-plugin lock around both). */
export interface KernelPluginUpdateIo {
  validateDirectory(dir: string, expectedId: string): Promise<KernelPluginValidationReport>;
  applyStagedDirectory(input: {
    id: string;
    sourceDir: string;
    report: KernelPluginValidationReport;
    sourceUrl: string;
  }): Promise<KernelCreatorApplyResult>;
}

/** Highest version-like tag in a repository's advertised refs. */
export interface LatestVersionTag {
  /** Original tag name as advertised by the repository (e.g. `v0.3.0`). */
  tag: string;
  /** Normalized `x.y.z` version compared with the installed plugin version. */
  version: string;
  /** Commit SHA the tag resolves to (peeled SHA for annotated tags). */
  commit: string;
}

/**
 * Pick the highest tag whose name parses as `x.y.z` (optional `v` prefix / surrounding whitespace).
 * Tags are compared by version number only (never by tag date); non-version tags are ignored.
 */
export function pickLatestVersionTag(tags: ReadonlyMap<string, string>): LatestVersionTag | undefined {
  let best: { entry: LatestVersionTag; triple: [number, number, number] } | undefined;
  for (const [tag, commit] of tags) {
    const triple = parseVersionTriple(tag);
    if (!triple) continue;
    if (!best || compareVersionTriples(triple, best.triple) > 0) {
      best = { entry: { tag, version: `${triple[0]}.${triple[1]}.${triple[2]}`, commit }, triple };
    }
  }
  return best?.entry;
}

function resolveSubdirForUpdate(parsed: ParsedGitHubUrl, refs: GitHubRefMap): string | undefined {
  if (!parsed.treeSegments || parsed.treeSegments.length === 0) return undefined;
  try {
    return resolveGitHubTarget(parsed.treeSegments, refs).subdir;
  } catch {
    // The recorded `/tree/<ref>/<subdir>` ref no longer exists (renamed branch / deleted
    // tag): keep the trailing segments as the subdir so the latest tag can still install.
    return parsed.treeSegments.slice(1).join('/') || undefined;
  }
}

function checkUpdateVersion(
  installedVersion: string | undefined,
  packageVersion: string,
  latestTag: LatestVersionTag | undefined,
): string | undefined {
  const currentTriple = parseVersionTriple(installedVersion);
  const incomingTriple = parseVersionTriple(packageVersion);
  if (!currentTriple || !incomingTriple) {
    return `插件版本号不是 x.y.z 格式，无法确认是否高于当前已安装版本（当前 ${installedVersion ?? '未知'}，包内 ${packageVersion}）`;
  }
  const order = compareVersionTriples(incomingTriple, currentTriple);
  if (order > 0) return undefined;
  const tagTriple = latestTag ? parseVersionTriple(latestTag.version) : null;
  const tagMismatch = Boolean(latestTag && (!tagTriple || compareVersionTriples(tagTriple, incomingTriple) !== 0));
  if (order < 0) {
    return tagMismatch
      ? `仓库标签版本（${latestTag!.tag}）与实际插件版本不一致，不执行降级（当前 ${installedVersion}，包内 ${packageVersion}）`
      : `包内插件版本低于当前已安装版本，不执行降级（当前 ${installedVersion}，包内 ${packageVersion}）`;
  }
  return tagMismatch
    ? `仓库标签版本（${latestTag!.tag}）与实际插件版本不一致，包内版本与当前已安装版本相同，不执行更新（当前 ${installedVersion}，包内 ${packageVersion}）`
    : `包内插件版本与当前已安装版本相同，无需更新（当前 ${installedVersion}，包内 ${packageVersion}）`;
}

function buildUpdateCheck(
  id: string,
  sourceUrl: string,
  currentVersion: string,
  latest: CachedLatest,
): KernelPluginUpdateCheck {
  const latestTag = latest.latestTag ?? null;
  if (latest.error !== undefined) {
    return {
      id,
      sourceUrl,
      currentVersion,
      latestVersion: latest.latestVersion,
      latestTag,
      hasUpdate: false,
      error: `检查更新失败：${latest.error}`,
    };
  }
  const latestVersion = latest.latestVersion;
  if (!latestVersion) {
    return { id, sourceUrl, currentVersion, latestVersion: null, latestTag, hasUpdate: false, error: '仓库里的 plugin.json 缺少版本号' };
  }
  const currentTriple = parseVersionTriple(currentVersion);
  const latestTriple = parseVersionTriple(latestVersion);
  if (!currentTriple || !latestTriple) {
    return {
      id,
      sourceUrl,
      currentVersion,
      latestVersion,
      latestTag,
      hasUpdate: false,
      error: '版本号不是 x.y.z 格式，无法比较',
    };
  }
  return {
    id,
    sourceUrl,
    currentVersion,
    latestVersion,
    latestTag,
    hasUpdate: compareVersionTriples(latestTriple, currentTriple) > 0,
  };
}

function updateFailure(
  id: string,
  code: string | undefined,
  errors: string[],
  warnings: string[] = [],
): KernelCreatorUpdateResult {
  const list = errors.length > 0 ? errors : ['更新失败'];
  return {
    ok: false,
    id,
    updated: false,
    ...(code ? { code } : {}),
    error: list[0]!,
    errors: list,
    warnings,
  };
}

/** Run async lookups through a bounded worker pool so a large plugin list does not fan out at once. */
async function forEachWithConcurrency<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor]!;
      cursor += 1;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export class KernelPluginUpdateService {
  private readonly kernel: PluginKernel;
  private readonly githubFetch?: typeof fetch;
  private readonly githubTimeoutMs?: number;
  private readonly ttlMs: number;
  private readonly failedTtlMs: number;
  private readonly now: () => number;
  /** Per-source-URL latest-version cache (success: ttlMs, failure: failedTtlMs), pruned to installed URLs. */
  private readonly cache = new Map<string, CachedLatest>();
  /** In-flight lookups keyed by source URL so concurrent checks share one GitHub fetch. */
  private readonly inflight = new Map<string, Promise<CachedLatest>>();

  constructor(options: KernelPluginUpdateServiceOptions) {
    this.kernel = options.kernel;
    this.githubFetch = options.githubFetch;
    this.githubTimeoutMs = options.githubTimeoutMs;
    this.ttlMs = options.updateCheckTtlMs ?? DEFAULT_UPDATE_CHECK_TTL_MS;
    this.failedTtlMs = Math.min(this.ttlMs, FAILED_UPDATE_CHECK_TTL_MS);
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Compare every installed non-builtin plugin that has a recorded GitHub source URL against the
   * highest version-like tag in its repository (falling back to `plugin.json` when the repo has
   * no parseable version tag). Each plugin fails independently (per-entry `error`, never a
   * rejected promise). `force: true` bypasses the cache. Lookups run with bounded concurrency and
   * cache entries for URLs no longer installed with a sourceUrl are dropped.
   */
  async checkGithubUpdates(options: { force?: boolean } = {}): Promise<KernelPluginUpdateCheck[]> {
    const targets = this.kernel.listPlugins().filter((p) => !p.builtin && p.sourceUrl);
    const urls = [...new Set(targets.map((p) => p.sourceUrl!))];
    const activeUrls = new Set(urls);
    for (const cachedUrl of this.cache.keys()) {
      if (!activeUrls.has(cachedUrl)) this.cache.delete(cachedUrl);
    }
    const latestByUrl = new Map<string, CachedLatest>();
    await forEachWithConcurrency(urls, UPDATE_CHECK_CONCURRENCY, async (url) => {
      latestByUrl.set(url, await this.latestFor(url, options.force === true));
    });
    return targets.map((p) => buildUpdateCheck(p.id, p.sourceUrl!, p.version, latestByUrl.get(p.sourceUrl!)!));
  }

  /**
   * One-click update: fetch the repository's highest version tag directly by its commit SHA
   * (falling back to the recorded URL when the repo has no parseable version tag), validate the
   * archive manifest (`expectedId` mismatch and same/lower versions are rejected before any disk
   * write), stage into an isolated temp directory (never overwriting or deleting `drafts/<id>` or
   * its sidecar), validate statically, then apply without patching enabled/scope/config.
   * A failure after the live tree is swapped (client bundle / reload health check) returns
   * `ok:false` with `updated:false` while the new code is live and the previous version is kept
   * as a backup (`backupId`). The caller must hold the per-plugin lock for the whole update.
   */
  async updateFromGithub(rawId: string, io: KernelPluginUpdateIo): Promise<KernelCreatorUpdateResult> {
    const id = assertSafePluginId(rawId);
    const loc = this.kernel.getPluginLocation(id);
    if (loc?.builtin) {
      return updateFailure(id, 'builtin_protected', [`内置插件 '${id}' 随平台分发，不允许通过 GitHub 更新`]);
    }
    if (!loc) {
      return updateFailure(id, 'not_found', [`内核插件 '${id}' 未安装，无法更新`]);
    }
    const sourceUrl = this.kernel.db.getRegistry(id)?.sourceUrl ?? '';
    if (!sourceUrl) {
      return updateFailure(id, 'not_github_source', ['该插件不是通过 GitHub 安装的，无法自动更新']);
    }

    let recordedUrl: string;
    let latestTag: LatestVersionTag | undefined;
    let zipBytes: Buffer;
    let sourceSubdir: string | undefined;
    try {
      recordedUrl = normalizeGitHubPluginUrl(sourceUrl);
      const fetched = await this.fetchUpdateArchive(sourceUrl);
      latestTag = fetched.latestTag;
      zipBytes = fetched.zipBytes;
      sourceSubdir = fetched.sourceSubdir;
    } catch (error) {
      const code = error instanceof KernelPackageError ? error.code : 'github_update_failed';
      return updateFailure(id, code, [errorText(error)]);
    }

    let prepared;
    try {
      prepared = preparePackageFiles(zipBytes, {
        subdir: sourceSubdir,
        missingManifestCode: 'missing_plugin_json',
      });
      if (prepared.id !== id) {
        throw new KernelPackageError(400, 'plugin_id_mismatch', `仓库里的插件 id 已变成 ${prepared.id}，无法作为 ${id} 的更新安装`);
      }
    } catch (error) {
      const code = error instanceof KernelPackageError ? error.code : 'github_update_failed';
      return updateFailure(id, code, [errorText(error)]);
    }

    const installedVersion = readVersionField(loc.dir) ?? this.kernel.getPlugin(id)?.version;
    const versionError = checkUpdateVersion(installedVersion, prepared.manifest.version, latestTag);
    if (versionError) {
      return updateFailure(id, 'version_not_newer', [versionError]);
    }

    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), `pibot-plugin-update-${id}-`));
    try {
      writePreparedEntries(stagingDir, prepared.entries);
      const report = await io.validateDirectory(stagingDir, id);
      if (!report.ok) {
        return updateFailure(id, 'invalid_plugin_package', report.errors, [...prepared.warnings, ...report.warnings]);
      }

      const applied = await io.applyStagedDirectory({ id, sourceDir: stagingDir, report, sourceUrl: recordedUrl });
      if (!applied.ok) {
        const errors = applied.errors ?? [];
        return {
          ...applied,
          updated: false,
          ...(errors.length > 0 ? { error: errors[0]! } : {}),
        };
      }
      const version = applied.plugin?.version ?? report.manifest?.version ?? prepared.manifest.version;
      return { ...applied, updated: true, ...(version ? { version } : {}) };
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  /**
   * Fetch the archive for one-click update directly from the highest version tag's commit SHA
   * (bypassing branch-first ref matching so a branch sharing the tag name cannot shadow the tag)
   * while preserving the recorded `/tree/<ref>/<subdir>` subdir. Repositories without a parseable
   * version tag fall back to the recorded URL using the same ref snapshot.
   */
  private async fetchUpdateArchive(sourceUrl: string): Promise<{
    latestTag?: LatestVersionTag;
    zipBytes: Buffer;
    sourceSubdir?: string;
  }> {
    const { parsed, refs } = await fetchGitHubPluginRefs(sourceUrl, {
      fetch: this.githubFetch,
      timeoutMs: this.githubTimeoutMs,
    });
    const latestTag = pickLatestVersionTag(refs.tags);
    let target: GitHubResolvedTarget;
    if (latestTag) {
      const subdir = resolveSubdirForUpdate(parsed, refs);
      target = { ref: latestTag.tag, commit: latestTag.commit, ...(subdir ? { subdir } : {}) };
    } else {
      target = resolveGitHubTarget(parsed.treeSegments, refs);
    }
    const { zipBytes, source } = await downloadGitHubPluginArchive(parsed, target, {
      fetch: this.githubFetch,
      timeoutMs: this.githubTimeoutMs,
    });
    return {
      ...(latestTag ? { latestTag } : {}),
      zipBytes,
      ...(source.subdir ? { sourceSubdir: source.subdir } : {}),
    };
  }

  private async latestFor(sourceUrl: string, force: boolean): Promise<CachedLatest> {
    const cached = this.cache.get(sourceUrl);
    if (!force && cached) {
      const ttl = cached.error !== undefined ? this.failedTtlMs : this.ttlMs;
      if (this.now() - cached.checkedAt < ttl) return cached;
    }
    const pending = this.inflight.get(sourceUrl);
    if (pending) return await pending;
    const task = this.fetchLatest(sourceUrl).finally(() => {
      if (this.inflight.get(sourceUrl) === task) this.inflight.delete(sourceUrl);
    });
    this.inflight.set(sourceUrl, task);
    return await task;
  }

  private async fetchLatest(sourceUrl: string): Promise<CachedLatest> {
    let entry: CachedLatest;
    try {
      // Tag path: only the small refs advertisement is fetched (no archive download).
      const { refs } = await fetchGitHubPluginRefs(sourceUrl, {
        fetch: this.githubFetch,
        timeoutMs: this.githubTimeoutMs,
      });
      const latestTag = pickLatestVersionTag(refs.tags);
      if (latestTag) {
        entry = { latestVersion: latestTag.version, latestTag: latestTag.tag, checkedAt: this.now() };
      } else {
        // Fallback when the repo has no parseable version tag: legacy behavior — read plugin.json
        // from the archive of the recorded URL (default branch or its /tree/<ref>[/<subdir>]).
        const { zipBytes, source } = await fetchGitHubPluginArchive(sourceUrl, {
          fetch: this.githubFetch,
          timeoutMs: this.githubTimeoutMs,
        });
        const manifest = readPackageManifestFromZip(zipBytes, {
          subdir: source.subdir,
          missingManifestCode: 'missing_plugin_json',
        });
        entry = { latestVersion: manifest.version, latestTag: null, checkedAt: this.now() };
      }
    } catch (error) {
      entry = { latestVersion: null, latestTag: null, error: errorText(error), checkedAt: this.now() };
    }
    this.cache.set(sourceUrl, entry);
    return entry;
  }
}
