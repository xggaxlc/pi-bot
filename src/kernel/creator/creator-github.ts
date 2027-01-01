import type { KernelCreatorPackageSource } from '../../contracts/kernel-plugins.js';
import { KernelPackageError } from './creator-package.js';
import { errorText } from '../host/loader-utils.js';

/** Hard ceiling for downloading a public GitHub archive zip into memory (64 MiB). */
export const MAX_GITHUB_ARCHIVE_BYTES = 64 * 1024 * 1024;
/** Safety ceiling for git smart-HTTP ref advertisements (8 MiB). */
export const MAX_GITHUB_REFS_BYTES = 8 * 1024 * 1024;
export const DEFAULT_GITHUB_FETCH_TIMEOUT_MS = 30_000;

const GITHUB_HOST = 'github.com';
const CODELOAD_HOST = 'codeload.github.com';
const ALLOWED_GITHUB_HOSTS = new Set([GITHUB_HOST, CODELOAD_HOST]);
const MAX_REDIRECTS = 3;

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const ZERO_SHA = '0'.repeat(40);
const PKT_LEN_RE = /^[0-9a-f]{4}$/i;

export interface ParsedGitHubUrl {
  owner: string;
  repo: string;
  /** Path segments after `/tree/`, if a `/tree/...` URL was provided. */
  treeSegments?: string[];
}

export interface GitHubRefMap {
  defaultBranch?: string;
  headSha?: string;
  branches: Map<string, string>;
  tags: Map<string, string>;
}

export interface FetchGitHubPluginOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxArchiveBytes?: number;
  maxRefsBytes?: number;
}

export interface FetchedGitHubPluginArchive {
  zipBytes: Buffer;
  source: KernelCreatorPackageSource;
}

function invalidUrl(message: string): KernelPackageError {
  return new KernelPackageError(400, 'invalid_github_url', message);
}

function repoNotFoundError(): KernelPackageError {
  return new KernelPackageError(
    404,
    'github_repo_not_found',
    '仓库不存在或非公开（GitHub 对这两种情况返回相同结果，仅支持公开仓库）',
  );
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error
    && (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

function decodePathSegment(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw invalidUrl('GitHub 地址包含非法的 URL 编码');
  }
  if (
    !decoded
    || decoded === '.'
    || decoded === '..'
    || decoded.includes('/')
    || decoded.includes('\\')
    || decoded.includes('\0')
  ) {
    throw invalidUrl(`GitHub 地址包含非法路径段：${raw}`);
  }
  return decoded;
}

/**
 * Parse a public GitHub repository or `/tree/<ref>[/<subdir>]` URL.
 * Returns normalized owner/repo and raw `/tree/` segments so ref resolution
 * can match branch/tag names containing slashes against advertised git refs.
 */
export function parseGitHubPluginUrl(rawUrl: string): ParsedGitHubUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw invalidUrl('请输入公开 GitHub 仓库地址');
  }
  if (trimmed.length > 2048) {
    throw invalidUrl('GitHub 地址过长');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalidUrl('GitHub 地址格式不合法，请输入完整的 https://github.com/owner/repo 地址');
  }

  if (parsed.protocol !== 'https:') {
    throw invalidUrl('仅支持 https://github.com 开头的公开仓库地址');
  }
  if (parsed.username || parsed.password) {
    throw invalidUrl('GitHub 地址不允许包含用户名或密码凭据');
  }
  if (parsed.hostname.toLowerCase() !== GITHUB_HOST) {
    throw invalidUrl(`不支持的主机 ${parsed.hostname}，仅支持 github.com 公开仓库`);
  }
  if (parsed.port) {
    throw invalidUrl('GitHub 地址不允许指定端口');
  }
  if (parsed.search) {
    throw invalidUrl('GitHub 地址不支持查询参数，请使用仓库主页或 /tree/<ref>[/<subdir>] 地址');
  }

  // Inspect raw path before URL normalization so `/tree/main/../other` is rejected instead of folded.
  const schemeEnd = trimmed.indexOf('://');
  const pathStart = schemeEnd >= 0 ? trimmed.indexOf('/', schemeEnd + 3) : -1;
  if (pathStart >= 0) {
    const hashIdx = trimmed.indexOf('#', pathStart);
    const rawPath = hashIdx >= 0 ? trimmed.slice(pathStart, hashIdx) : trimmed.slice(pathStart);
    if (rawPath.includes('\\') || rawPath.includes('\0')) {
      throw invalidUrl('GitHub 地址包含非法路径字符');
    }
    const rawParts = rawPath.split('/').slice(1);
    while (rawParts.length > 0 && rawParts[rawParts.length - 1] === '') {
      rawParts.pop();
    }
    if (rawParts.some((seg) => !seg)) {
      throw invalidUrl('GitHub 地址包含空的路径段');
    }
    for (const seg of rawParts) {
      decodePathSegment(seg);
    }
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 2) {
    throw invalidUrl('GitHub 地址缺少仓库路径，格式应为 https://github.com/<owner>/<repo>');
  }

  const owner = decodePathSegment(segments[0]!);
  let repo = decodePathSegment(segments[1]!);

  if (segments.length === 2 && repo.endsWith('.git')) {
    repo = repo.slice(0, -4);
  }
  if (!OWNER_RE.test(owner)) {
    throw invalidUrl(`GitHub 用户名或组织名不合法：${owner}`);
  }
  if (!REPO_RE.test(repo) || repo === '.' || repo === '..' || repo.endsWith('.')) {
    throw invalidUrl(`GitHub 仓库名不合法：${repo}`);
  }

  if (segments.length === 2) {
    return { owner, repo };
  }

  const section = decodePathSegment(segments[2]!);
  if (section !== 'tree') {
    throw invalidUrl(
      `暂不支持该 GitHub 页面类型（/${section}/），请填写仓库主页或 /tree/<ref>[/<subdir>] 地址`,
    );
  }
  if (segments.length === 3) {
    throw invalidUrl('GitHub /tree/ 地址缺少分支、标签或 commit');
  }

  const treeSegments = segments.slice(3).map(decodePathSegment);
  return { owner, repo, treeSegments };
}

/**
 * Canonical form of a supported GitHub plugin URL:
 * `https://github.com/<owner>/<repo>[/tree/<ref>[/<subdir>]]`.
 * Strips `.git`, trailing slashes, query/hash; re-encodes each path segment. Throws the same
 * `invalid_github_url` KernelPackageError as {@link parseGitHubPluginUrl} for unsupported URLs.
 */
export function normalizeGitHubPluginUrl(rawUrl: string): string {
  const parsed = parseGitHubPluginUrl(rawUrl);
  const base = `https://${GITHUB_HOST}/${parsed.owner}/${parsed.repo}`;
  if (!parsed.treeSegments || parsed.treeSegments.length === 0) return base;
  const tree = parsed.treeSegments.map((segment) => encodeURIComponent(segment)).join('/');
  return `${base}/tree/${tree}`;
}

/**
 * Parse a git smart-HTTP `info/refs?service=git-upload-pack` pkt-line advertisement.
 * For annotated tags, the peeled `^{}` commit SHA overwrites the tag object SHA.
 */
export function parseGitUploadPackRefs(body: Buffer): GitHubRefMap {
  const branches = new Map<string, string>();
  const tags = new Map<string, string>();
  const peeledTags = new Set<string>();
  let defaultBranch: string | undefined;
  let headSha: string | undefined;
  let sawServiceHeader = false;
  let parsedRefLines = 0;

  let offset = 0;
  while (offset < body.length) {
    if (offset + 4 > body.length) {
      throw new KernelPackageError(502, 'github_fetch_failed', 'GitHub 返回的 refs 数据不完整');
    }
    const lenHex = body.subarray(offset, offset + 4).toString('ascii');
    if (!PKT_LEN_RE.test(lenHex)) {
      throw new KernelPackageError(502, 'github_fetch_failed', 'GitHub 返回的 refs 数据格式异常');
    }
    const len = Number.parseInt(lenHex, 16);
    offset += 4;
    if (len === 0 || len === 1 || len === 2) {
      continue;
    }
    if (len < 4) {
      throw new KernelPackageError(502, 'github_fetch_failed', 'GitHub 返回的 refs pkt-line 长度无效');
    }
    const payloadLen = len - 4;
    if (offset + payloadLen > body.length) {
      throw new KernelPackageError(502, 'github_fetch_failed', 'GitHub 返回的 refs pkt-line 数据截断');
    }
    const rawLine = body.subarray(offset, offset + payloadLen).toString('utf8');
    offset += payloadLen;

    const line = rawLine.endsWith('\n') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('# service=')) {
      sawServiceHeader = true;
      continue;
    }
    if (line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('ERR ')) {
      const msg = line.slice(4).trim();
      if (/not found/i.test(msg)) throw repoNotFoundError();
      throw new KernelPackageError(502, 'github_fetch_failed', `GitHub 返回错误：${msg || 'unknown'}`);
    }

    const nulIdx = line.indexOf('\0');
    const refPart = nulIdx >= 0 ? line.slice(0, nulIdx) : line;
    const capsPart = nulIdx >= 0 ? line.slice(nulIdx + 1) : '';
    if (capsPart) {
      for (const cap of capsPart.split(' ')) {
        if (cap.startsWith('symref=HEAD:refs/heads/')) {
          const branch = cap.slice('symref=HEAD:refs/heads/'.length);
          if (branch) defaultBranch = branch;
        }
      }
    }

    const spaceIdx = refPart.indexOf(' ');
    if (spaceIdx <= 0) continue;
    const sha = refPart.slice(0, spaceIdx).toLowerCase();
    const refName = refPart.slice(spaceIdx + 1);
    if (!FULL_SHA_RE.test(sha) || sha === ZERO_SHA) continue;

    parsedRefLines += 1;
    if (refName === 'HEAD') {
      headSha = sha;
      continue;
    }
    if (refName.startsWith('refs/heads/')) {
      const name = refName.slice('refs/heads/'.length);
      if (name) branches.set(name, sha);
      continue;
    }
    if (refName.startsWith('refs/tags/')) {
      const rawTag = refName.slice('refs/tags/'.length);
      if (rawTag.endsWith('^{}')) {
        const name = rawTag.slice(0, -3);
        if (name) {
          tags.set(name, sha);
          peeledTags.add(name);
        }
      } else if (rawTag && !peeledTags.has(rawTag)) {
        tags.set(rawTag, sha);
      }
    }
  }

  if (!sawServiceHeader && parsedRefLines === 0) {
    throw new KernelPackageError(502, 'github_fetch_failed', 'GitHub 返回的 refs 响应无法解析');
  }

  return {
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(headSha ? { headSha } : {}),
    branches,
    tags,
  };
}

export interface GitHubResolvedTarget {
  ref: string;
  commit: string;
  subdir?: string;
}

/** Resolve target ref, commit SHA, and optional subdir using longest-prefix match over branches/tags. */
export function resolveGitHubTarget(
  treeSegments: readonly string[] | undefined,
  refs: GitHubRefMap,
): GitHubResolvedTarget {
  if (!treeSegments || treeSegments.length === 0) {
    if (refs.defaultBranch) {
      const commit = refs.branches.get(refs.defaultBranch);
      if (commit) return { ref: refs.defaultBranch, commit };
    }
    if (refs.headSha) {
      for (const [name, sha] of refs.branches) {
        if (sha === refs.headSha) return { ref: name, commit: sha };
      }
      return { ref: refs.headSha, commit: refs.headSha };
    }
    throw new KernelPackageError(404, 'github_ref_not_found', '仓库为空或未找到默认分支');
  }

  for (let len = treeSegments.length; len >= 1; len -= 1) {
    const candidate = treeSegments.slice(0, len).join('/');
    const subdir = treeSegments.slice(len).join('/') || undefined;
    const branchSha = refs.branches.get(candidate);
    if (branchSha) return { ref: candidate, commit: branchSha, ...(subdir ? { subdir } : {}) };
    const tagSha = refs.tags.get(candidate);
    if (tagSha) return { ref: candidate, commit: tagSha, ...(subdir ? { subdir } : {}) };
  }

  const first = treeSegments[0]!;
  if (FULL_SHA_RE.test(first)) {
    const commit = first.toLowerCase();
    const subdir = treeSegments.slice(1).join('/') || undefined;
    return { ref: commit, commit, ...(subdir ? { subdir } : {}) };
  }

  throw new KernelPackageError(
    404,
    'github_ref_not_found',
    `未在仓库中找到匹配的分支、标签或完整 commit SHA：${treeSegments.join('/')}`,
  );
}

async function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function readResponseBytesWithLimit(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
  tooLargeError: () => KernelPackageError,
): Promise<Buffer> {
  const declaredRaw = res.headers.get('content-length');
  if (declaredRaw && /^\d+$/.test(declaredRaw.trim())) {
    const declared = Number(declaredRaw.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw tooLargeError();
    }
  }
  if (!res.body) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) throw tooLargeError();
    return Buffer.from(ab);
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await readChunkWithAbort(reader, signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLargeError();
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof KernelPackageError) throw error;
    if (signal.aborted || isAbortError(error)) {
      throw new KernelPackageError(504, 'github_timeout', '从 GitHub 下载超时，请稍后重试');
    }
    throw new KernelPackageError(502, 'github_fetch_failed', `读取 GitHub 响应失败：${errorText(error)}`);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore releaseLock error if a pending read is still unwinding after abort.
    }
  }
  return Buffer.concat(chunks, total);
}

async function fetchGitHub(
  initialUrl: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<Response> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new KernelPackageError(502, 'github_fetch_failed', 'GitHub 重定向地址无效');
    }
    if (parsed.protocol !== 'https:' || !ALLOWED_GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw new KernelPackageError(502, 'github_fetch_failed', `GitHub 返回了非预期主机重定向：${parsed.hostname}`);
    }

    let res: Response;
    try {
      res = await fetchImpl(parsed.toString(), {
        method: 'GET',
        headers: { 'User-Agent': 'pi-bot' },
        redirect: 'manual',
        credentials: 'omit',
        signal,
      });
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        throw new KernelPackageError(504, 'github_timeout', '从 GitHub 下载超时，请稍后重试');
      }
      throw new KernelPackageError(502, 'github_fetch_failed', `连接 GitHub 失败：${errorText(error)}`);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new KernelPackageError(502, 'github_fetch_failed', `GitHub 返回了缺少 Location 的重定向（HTTP ${res.status}）`);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, parsed);
      } catch {
        throw new KernelPackageError(502, 'github_fetch_failed', 'GitHub 重定向地址无效');
      }
      if (nextUrl.protocol !== 'https:' || !ALLOWED_GITHUB_HOSTS.has(nextUrl.hostname.toLowerCase())) {
        throw new KernelPackageError(502, 'github_fetch_failed', `GitHub 返回了非预期主机重定向：${nextUrl.hostname}`);
      }
      if (nextUrl.pathname === '/login' || nextUrl.pathname.startsWith('/login/')) {
        throw repoNotFoundError();
      }
      if (hop === MAX_REDIRECTS) {
        throw new KernelPackageError(502, 'github_fetch_failed', 'GitHub 重定向次数过多');
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    return res;
  }
  throw new KernelPackageError(502, 'github_fetch_failed', 'GitHub 重定向次数过多');
}

/**
 * Fetch a public repository's advertised refs via git smart HTTP
 * (`info/refs?service=git-upload-pack`; no GitHub REST API quota, no credentials).
 * Shared by archive downloads and tag-based update checks (the latter skip the archive).
 */
export async function fetchGitHubPluginRefs(
  rawUrl: string,
  options: FetchGitHubPluginOptions = {},
): Promise<{ parsed: ParsedGitHubUrl; refs: GitHubRefMap }> {
  const parsed = parseGitHubPluginUrl(rawUrl);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GITHUB_FETCH_TIMEOUT_MS;
  const maxRefsBytes = options.maxRefsBytes ?? MAX_GITHUB_REFS_BYTES;

  // Rebuild URLs strictly from validated owner/repo; never fetch the raw user string.
  const infoRefsUrl = `https://${GITHUB_HOST}/${parsed.owner}/${parsed.repo}/info/refs?service=git-upload-pack`;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('GitHub fetch timed out', 'TimeoutError'));
  }, timeoutMs);
  timer.unref?.();

  try {
    const refsRes = await fetchGitHub(infoRefsUrl, fetchImpl, controller.signal);
    if (refsRes.status === 401 || refsRes.status === 404) {
      await refsRes.body?.cancel().catch(() => {});
      throw repoNotFoundError();
    }
    if (!refsRes.ok) {
      await refsRes.body?.cancel().catch(() => {});
      throw new KernelPackageError(
        502,
        'github_fetch_failed',
        `获取 GitHub 仓库 refs 失败（HTTP ${refsRes.status}）`,
      );
    }

    const refsBytes = await readResponseBytesWithLimit(
      refsRes,
      maxRefsBytes,
      controller.signal,
      () => new KernelPackageError(413, 'zip_too_large', `GitHub refs 响应超过大小上限（${maxRefsBytes} 字节）`),
    );
    return { parsed, refs: parseGitUploadPackRefs(refsBytes) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Download the exact commit zip archive from `codeload.github.com` for an already-resolved target.
 * Lets callers pin a selected tag commit directly without re-running branch-first ref matching.
 */
export async function downloadGitHubPluginArchive(
  parsed: ParsedGitHubUrl,
  target: GitHubResolvedTarget,
  options: FetchGitHubPluginOptions = {},
): Promise<FetchedGitHubPluginArchive> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GITHUB_FETCH_TIMEOUT_MS;
  const maxArchiveBytes = options.maxArchiveBytes ?? MAX_GITHUB_ARCHIVE_BYTES;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('GitHub fetch timed out', 'TimeoutError'));
  }, timeoutMs);
  timer.unref?.();

  try {
    const archiveUrl = `https://${CODELOAD_HOST}/${parsed.owner}/${parsed.repo}/zip/${target.commit}`;
    const zipRes = await fetchGitHub(archiveUrl, fetchImpl, controller.signal);
    if (zipRes.status === 401) {
      await zipRes.body?.cancel().catch(() => {});
      throw repoNotFoundError();
    }
    if (zipRes.status === 404) {
      await zipRes.body?.cancel().catch(() => {});
      throw new KernelPackageError(
        404,
        'github_ref_not_found',
        `未找到指定的 commit 或归档：${target.ref}`,
      );
    }
    if (!zipRes.ok) {
      await zipRes.body?.cancel().catch(() => {});
      throw new KernelPackageError(
        502,
        'github_fetch_failed',
        `下载 GitHub 归档失败（HTTP ${zipRes.status}）`,
      );
    }

    const zipBytes = await readResponseBytesWithLimit(
      zipRes,
      maxArchiveBytes,
      controller.signal,
      () => new KernelPackageError(
        413,
        'zip_too_large',
        `GitHub 仓库归档超过大小上限（${Math.round(maxArchiveBytes / (1024 * 1024))} MiB）`,
      ),
    );

    const source: KernelCreatorPackageSource = {
      repo: `${parsed.owner}/${parsed.repo}`,
      ref: target.ref,
      commit: target.commit,
      ...(target.subdir ? { subdir: target.subdir } : {}),
    };
    return { zipBytes, source };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve refs via git smart HTTP (no GitHub REST API quota, no credentials)
 * and download the exact commit zip archive from `codeload.github.com`.
 */
export async function fetchGitHubPluginArchive(
  rawUrl: string,
  options: FetchGitHubPluginOptions = {},
): Promise<FetchedGitHubPluginArchive> {
  const { parsed, refs } = await fetchGitHubPluginRefs(rawUrl, options);
  const target = resolveGitHubTarget(parsed.treeSegments, refs);
  return await downloadGitHubPluginArchive(parsed, target, options);
}
