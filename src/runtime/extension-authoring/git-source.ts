import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PRIVATE_FETCH_ENV,
  ipLiteralOf,
  isBlockedHostname,
  isBlockedIp,
} from '../../security/net-guard.js';
import { directoryBytes, isInsideDir, runCommandWithTimeout } from './fs-ops.js';
import type { DnsLookupFn, GitCloneRunner, InstallFromGitInput } from './types.js';

export type { DnsLookupFn, GitCloneRunner, InstallFromGitInput } from './types.js';

const GIT_CLONE_TIMEOUT_MS = 30_000;
/**
 * 克隆后的目录体检上限（#446 m10）。`--depth=1` 只限制历史，不限制工作树：一个仓库可以把几 GB 的文件塞进
 * 一次浅克隆，磁盘和后续的 `copyDirectoryTree` 都在这之后才知道。
 */
const MAX_GIT_CLONE_BYTES = 50 * 1024 * 1024;
const GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates an external Git repository URL for shallow-clone extension import.
 * Strictly allows `https://` and `http://` only (blocks `file://`, `ssh://`, `ext::`, local paths,
 * option-injection leading `-`, embedded credentials, and private/loopback/metadata addresses).
 */
export function validateGitCloneUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const url = raw.trim();
  if (!url) return { ok: false, error: 'Git 仓库地址不能为空' };
  if (url.length > 512) return { ok: false, error: 'Git 仓库地址过长（最多 512 字符）' };
  if (url.startsWith('-')) return { ok: false, error: 'Git 仓库地址格式非法' };
  if (/\s/.test(url) || hasControlChar(url)) return { ok: false, error: 'Git 仓库地址不能包含空白或控制字符' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: '请输入合法的 https:// 或 http:// Git 仓库地址' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: `不支持的协议 '${parsed.protocol}'，仅支持 https:// 或 http://` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '请勿在 Git URL 中嵌入账号或密钥凭据' };
  }
  if (!parsed.hostname || !parsed.pathname || parsed.pathname === '/') {
    return { ok: false, error: 'Git 仓库地址必须包含完整仓库路径' };
  }
  if (process.env[PRIVATE_FETCH_ENV] !== '1') {
    if (isBlockedHostname(parsed.hostname)) {
      return { ok: false, error: `出于安全限制，不允许从本机或内网主机克隆：${parsed.hostname}` };
    }
    const ip = ipLiteralOf(parsed.hostname);
    if (ip && isBlockedIp(ip)) {
      return { ok: false, error: `出于安全限制，不允许从私网或环回地址克隆：${ip}` };
    }
  }
  return { ok: true, url };
}

export function validateGitRef(raw: string): { ok: true; ref: string } | { ok: false; error: string } {
  const ref = raw.trim();
  if (!ref) return { ok: false, error: '分支或标签名不能为空' };
  if (ref.startsWith('-') || ref.includes('..') || ref.includes('@{') || ref.includes('\\')) {
    return { ok: false, error: `非法的分支或标签名：${ref}` };
  }
  if (!GIT_REF_RE.test(ref)) {
    return { ok: false, error: `非法的分支或标签名：${ref}` };
  }
  return { ok: true, ref };
}

export function validateGitSubpath(raw: string): { ok: true; subpath: string } | { ok: false; error: string } {
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!cleaned) return { ok: false, error: '子目录路径不能为空' };
  if (cleaned.length > 256 || cleaned.includes('\\') || hasControlChar(cleaned)) {
    return { ok: false, error: `非法的子目录路径：${raw}` };
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg === '.git') {
      return { ok: false, error: `非法的子目录路径：${raw}` };
    }
  }
  return { ok: true, subpath: segments.join('/') };
}

export async function defaultGitCloneRunner(input: {
  url: string;
  ref?: string;
  destDir: string;
  timeoutMs: number;
  resolvePins?: ReadonlyArray<{ hostname: string; port: number; address: string }>;
}): Promise<{ ok: boolean; error?: string }> {
  // `http.curloptResolve`（git >= 2.31 的 curl 透传）把校验时的 `host → address` 钉在这次克隆上，
  // 让「校验时解析到公网、连接时解析到内网」的 rebinding 没有第二次解析可用（#446 m10）。
  // 老版本 git 不认识这个键会直接忽略（不报错），所以下面还有一条克隆后的体积体检兜底。
  const resolveArgs = (input.resolvePins ?? []).flatMap((pin) => [
    '-c',
    `http.curloptResolve=${pin.hostname}:${pin.port}:${pin.address}`,
  ]);
  const args = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.symlinks=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'credential.helper=',
    '-c',
    'filter.lfs.smudge=',
    '-c',
    'filter.lfs.process=',
    '-c',
    'http.followRedirects=false',
    '-c',
    'protocol.allow=never',
    '-c',
    'protocol.https.allow=always',
    '-c',
    'protocol.http.allow=always',
    ...resolveArgs,
    'clone',
    '--depth=1',
    '--single-branch',
    '--no-recurse-submodules',
    ...(input.ref ? ['--branch', input.ref] : []),
    '--',
    input.url,
    input.destDir,
  ];
  const res = await runCommandWithTimeout('git', args, {
    cwd: path.dirname(input.destDir),
    timeoutMs: input.timeoutMs,
    stripEnvPrefixes: ['GIT_'],
    extraEnv: {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      GIT_SSH_COMMAND: 'false',
    },
  });
  if (res.timedOut) {
    return { ok: false, error: `git clone 超时（>${Math.round(input.timeoutMs / 1000)}s）` };
  }
  if (res.code !== 0) {
    return { ok: false, error: `git clone 失败：${res.stderr || res.stdout || `exit ${res.code}`}` };
  }
  return { ok: true };
}

export async function withClonedGitSource<T>(
  input: InstallFromGitInput,
  deps: { gitCloneRunner: GitCloneRunner; dnsLookup: DnsLookupFn },
  onReady: (resolved: { sourceDir: string; sourceRef: string }) => Promise<T>,
): Promise<T | { ok: false; id: string; errors: string[] }> {
  const urlCheck = validateGitCloneUrl(input.url);
  if (!urlCheck.ok) {
    return { ok: false, id: '', errors: [urlCheck.error] };
  }
  // 先解析一次，既拦内网地址，也把结果交给 git 钉死（`http.curloptResolve`，见 `defaultGitCloneRunner`）。
  // **残余风险**（#446 m10）：老版本 git 不认识这个键会静默忽略，此时「校验时解析到公网、连接时解析到内网」的
  // DNS rebinding 依然成立；那种情况下只有克隆后的体积体检（`MAX_GIT_CLONE_BYTES`）能限制损失，挡不住读内网。
  const resolvePins: Array<{ hostname: string; port: number; address: string }> = [];
  if (process.env[PRIVATE_FETCH_ENV] !== '1') {
    const parsed = new URL(urlCheck.url);
    if (!ipLiteralOf(parsed.hostname)) {
      let resolved: Array<{ address: string }>;
      try {
        resolved = await deps.dnsLookup(parsed.hostname);
      } catch (error) {
        return {
          ok: false,
          id: '',
          errors: [`DNS 解析失败（${parsed.hostname}）：${error instanceof Error ? error.message : String(error)}`],
        };
      }
      if (resolved.length === 0) {
        return { ok: false, id: '', errors: [`DNS 未返回有效地址：${parsed.hostname}`] };
      }
      for (const addr of resolved) {
        if (isBlockedIp(addr.address)) {
          return {
            ok: false,
            id: '',
            errors: [`出于安全限制，目标主机解析到内网或环回地址（${addr.address}），已拒绝克隆`],
          };
        }
      }
      const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
      for (const addr of resolved) {
        resolvePins.push({ hostname: parsed.hostname, port, address: addr.address });
      }
    }
  }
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
    const cloned = await deps.gitCloneRunner({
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
    return await onReady({ sourceDir: realTargetDir, sourceRef });
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore cleanup error */
    }
  }
}
