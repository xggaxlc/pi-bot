/**
 * GitHub source tracking + update checking / one-click update for kernel plugins.
 *
 * Only the GitHub URL the user typed at install time is remembered (normalized, never a commit
 * or ref snapshot). Update checks fetch the repository's advertised refs via git smart HTTP and
 * compare the highest version-like tag (`x.y.z`, optional `v` prefix) with the installed plugin
 * version; only repositories with no parseable version tag fall back to reading `plugin.json`
 * from the archive of the recorded URL. One-click update imports the exact latest-tag tree
 * (keeping any recorded `/tree/<ref>/<subdir>` subdir) into a draft and reuses the regular
 * creator apply path (backup / rollback / state preservation stay in `applyDraft`).
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  KernelCreatorApplyResult,
  KernelCreatorImportPackageResult,
  KernelCreatorUpdateResult,
  KernelPluginUpdateCheck,
} from '../contracts/kernel-plugins.js';
import type { KernelPluginsDb } from '../db/kernel-plugins.js';
import { compareVersionTriples, parseVersionTriple } from '../runtime/version-compare.js';
import {
  fetchGitHubPluginArchive,
  fetchGitHubPluginRefs,
  parseGitHubPluginUrl,
  resolveGitHubTarget,
  type ParsedGitHubUrl,
} from './creator-github.js';
import { KernelPackageError, readPackageManifestFromZip } from './creator-package.js';
import type { PluginKernel } from './host.js';
import { assertSafePluginId, errorText } from './loader-utils.js';

/** Default per-source-URL update check cache TTL (10 minutes). */
export const DEFAULT_UPDATE_CHECK_TTL_MS = 10 * 60 * 1000;
/** Failed lookups (network / GitHub / invalid package) are cached only briefly (max 30s). */
export const FAILED_UPDATE_CHECK_TTL_MS = 30 * 1000;
/** Max simultaneous GitHub lookups during one bulk update check. */
const UPDATE_CHECK_CONCURRENCY = 3;
const GITHUB_WEB_BASE = 'https://github.com';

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
  draftsDir: string;
  githubFetch?: typeof fetch;
  githubTimeoutMs?: number;
  updateCheckTtlMs?: number;
  now?: () => number;
}

/** Creator callbacks used by `updateFromGithub` (the caller holds the per-plugin lock around both). */
export interface KernelPluginUpdateIo {
  importPackageFromGitHub(
    url: string,
    options?: { expectedId?: string; recordedSourceUrl?: string },
  ): Promise<KernelCreatorImportPackageResult>;
  applyDraft(input: { id: string; discardDraft?: boolean }): Promise<KernelCreatorApplyResult>;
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

function encodePathSegments(value: string): string {
  return value.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

/** `https://github.com/<owner>/<repo>/tree/<tag>[/<subdir>]` derived from the recorded source URL. */
function latestTagTreeUrl(parsed: ParsedGitHubUrl, tag: string, subdir: string | undefined): string {
  const base = `${GITHUB_WEB_BASE}/${parsed.owner}/${parsed.repo}/tree/${encodeURIComponent(tag)}`;
  return subdir ? `${base}/${encodePathSegments(subdir)}` : base;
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
  private readonly draftsDir: string;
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
    this.draftsDir = options.draftsDir;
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
   * One-click update: resolve the repository's highest version tag (falling back to the recorded
   * URL when the repo has no parseable version tag), import that archive as the same plugin id
   * (`expectedId` mismatch is rejected before any disk write), then apply the draft
   * (`discardDraft: true`, no enable/scope/config patch so registry state is preserved).
   * Import/validation failures leave the live install untouched; a failure after `applyDraft`
   * swapped the live tree (client bundle / reload health check) returns `ok:false` with
   * `updated:false` while the new code is already live and the previous version is kept as a
   * backup (`backupId`). The caller must hold the per-plugin lock for the whole update.
   */
  async updateFromGithub(rawId: string, io: KernelPluginUpdateIo): Promise<KernelCreatorUpdateResult> {
    const id = assertSafePluginId(rawId);
    if (this.kernel.getPluginLocation(id)?.builtin) {
      return updateFailure(id, 'builtin_protected', [`内置插件 '${id}' 随平台分发，不允许通过 GitHub 更新`]);
    }
    if (!this.kernel.getPluginLocation(id)) {
      return updateFailure(id, 'not_found', [`内核插件 '${id}' 未安装，无法更新`]);
    }
    const sourceUrl = this.kernel.db.getRegistry(id)?.sourceUrl ?? '';
    if (!sourceUrl) {
      return updateFailure(id, 'not_github_source', ['该插件不是通过 GitHub 安装的，无法自动更新']);
    }

    let importUrl: string;
    try {
      importUrl = await this.resolveUpdateImportUrl(sourceUrl);
    } catch (error) {
      const code = error instanceof KernelPackageError ? error.code : 'github_update_failed';
      return updateFailure(id, code, [errorText(error)]);
    }

    let imported: KernelCreatorImportPackageResult;
    try {
      imported = await io.importPackageFromGitHub(importUrl, { expectedId: id, recordedSourceUrl: sourceUrl });
    } catch (error) {
      const code = error instanceof KernelPackageError ? error.code : 'github_update_failed';
      return updateFailure(id, code, [errorText(error)]);
    }
    if (!imported.ok) {
      return updateFailure(id, 'invalid_plugin_package', imported.errors, imported.warnings);
    }

    const applied = await io.applyDraft({ id, discardDraft: true });
    if (!applied.ok) {
      const errors = applied.errors ?? [];
      return {
        ...applied,
        updated: false,
        ...(errors.length > 0 ? { error: errors[0]! } : {}),
      };
    }
    const version = applied.plugin?.version ?? imported.manifest?.version;
    return { ...applied, updated: true, ...(version ? { version } : {}) };
  }

  /**
   * Import URL for one-click update: the repository's highest version-like tag, preserving the
   * recorded `/tree/<ref>/<subdir>` subdir when the source URL had one. Repositories without a
   * parseable version tag fall back to re-importing the recorded URL itself.
   */
  private async resolveUpdateImportUrl(sourceUrl: string): Promise<string> {
    const parsed = parseGitHubPluginUrl(sourceUrl);
    const { refs } = await fetchGitHubPluginRefs(sourceUrl, {
      fetch: this.githubFetch,
      timeoutMs: this.githubTimeoutMs,
    });
    const latestTag = pickLatestVersionTag(refs.tags);
    if (!latestTag) return sourceUrl;
    let subdir: string | undefined;
    if (parsed.treeSegments && parsed.treeSegments.length > 0) {
      try {
        subdir = resolveGitHubTarget(parsed.treeSegments, refs).subdir;
      } catch {
        // The recorded `/tree/<ref>/<subdir>` ref no longer exists (renamed branch / deleted
        // tag): keep the trailing segments as the subdir so the latest tag can still install.
        subdir = parsed.treeSegments.slice(1).join('/') || undefined;
      }
    }
    return latestTagTreeUrl(parsed, latestTag.tag, subdir);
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
