import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 本机能不能起命令沙箱（D233）。只探测，不读配置，所以 `pi-bot doctor` 也能直接用。
 *
 * - Linux：`bwrap`（bubblewrap）。装了但起不来（容器里 user namespace 被禁、内核关了 unprivileged userns）
 *   照样算不可用，原因写进 `reason`。
 * - macOS：系统自带的 `/usr/bin/sandbox-exec`（Seatbelt）。
 * - 其他平台：不可用。
 *
 * 不可用时**不**把命令改成要审批：运行时只剩命令文本里的硬禁区拦截（`domain/hard-boundary.ts`），启动日志和
 * doctor 各报一次。
 */
export type SandboxKind = 'bwrap' | 'seatbelt';

export type SandboxDetection =
  | { readonly available: true; readonly kind: SandboxKind; readonly bin: string }
  | { readonly available: false; readonly kind?: SandboxKind; readonly reason: string };

const SEATBELT_BIN = '/usr/bin/sandbox-exec';

function findOnPath(name: string, envPath: string | undefined): string | undefined {
  const dirs = ['/usr/bin', '/usr/local/bin', '/bin', ...(envPath ?? '').split(path.delimiter)].filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* next */
    }
  }
  return undefined;
}

export interface DetectOptions {
  readonly platform?: NodeJS.Platform;
  readonly envPath?: string;
  /** 测试注入：替代真的 `spawnSync` 探针。返回 `undefined` 表示成功，否则是失败原因。 */
  readonly probe?: (bin: string, args: string[]) => string | undefined;
}

function realProbe(bin: string, args: string[]): string | undefined {
  const res = spawnSync(bin, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'ignore', 'pipe'] });
  if (res.error) return res.error.message;
  if (res.status !== 0) return (res.stderr || `exit ${String(res.status)}`).trim().slice(0, 300);
  return undefined;
}

export function detectSandboxNow(options: DetectOptions = {}): SandboxDetection {
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? realProbe;
  if (platform === 'linux') {
    const bin = findOnPath('bwrap', options.envPath ?? process.env.PATH);
    if (!bin) return { available: false, kind: 'bwrap', reason: '没有找到 bwrap（bubblewrap），请安装：apt install bubblewrap / dnf install bubblewrap' };
    // 探针用上真正会用到的选项（`--perms` 要 bwrap ≥ 0.5），免得探针过了、每条命令都失败。
    const failure = probe(bin, ['--bind', '/', '/', '--die-with-parent', '--perms', '0111', '--tmpfs', '/tmp', 'true']);
    if (failure) return { available: false, kind: 'bwrap', reason: `bwrap 起不来（常见原因：容器或内核禁用了 user namespace）：${failure}` };
    return { available: true, kind: 'bwrap', bin };
  }
  if (platform === 'darwin') {
    if (!fs.existsSync(SEATBELT_BIN)) return { available: false, kind: 'seatbelt', reason: `没有找到 ${SEATBELT_BIN}` };
    const failure = probe(SEATBELT_BIN, ['-p', '(version 1)(allow default)', '/usr/bin/true']);
    if (failure) return { available: false, kind: 'seatbelt', reason: `sandbox-exec 起不来：${failure}` };
    return { available: true, kind: 'seatbelt', bin: SEATBELT_BIN };
  }
  return { available: false, reason: `平台 ${platform} 没有可用的命令沙箱` };
}

let cached: SandboxDetection | undefined;

/** 进程内只探一次（每次探测要起一个子进程）。 */
export function detectSandbox(): SandboxDetection {
  cached ??= detectSandboxNow();
  return cached;
}

/** 测试用：清掉缓存，或者直接钉一个结果。 */
export function setSandboxDetectionForTest(value: SandboxDetection | undefined): void {
  cached = value;
}
