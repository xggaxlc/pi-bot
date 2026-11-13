import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { SandboxProblem } from '../contracts/settings.js';
import { bundledBwrapPath, verifyBundledBwrap } from './bundled-bwrap.js';

/**
 * 本机能不能起命令沙箱（D233）。只探测，不读配置，所以 `pi-bot doctor` 也能直接用。
 *
 * - Linux：`bwrap`（bubblewrap）。先找系统 PATH 里的（Ubuntu 的 AppArmor 例外按 `/usr/bin/bwrap` 路径给，系统那份
 *   优先），没有或起不来再试自带的静态版（`vendor/bwrap/`，先校验 SHA256）。每个候选都**真跑一次**探针；全都起不来时
 *   按现场分类：没有 bwrap / AppArmor 禁 user namespace / 在容器里 / 内核关了 userns / 其他（`SandboxProblem`）。
 * - macOS：系统自带的 `/usr/bin/sandbox-exec`（Seatbelt）。
 * - 其他平台：不可用。
 */
export type SandboxKind = 'bwrap' | 'seatbelt';
export type SandboxSource = 'system' | 'bundled';

export type SandboxDetection =
  | { readonly available: true; readonly kind: SandboxKind; readonly bin: string; readonly source?: SandboxSource }
  | {
      readonly available: false;
      readonly kind?: SandboxKind;
      readonly reason: string;
      readonly problem: SandboxProblem;
      /** 探测失败的那个二进制（修复命令里要用它的路径）；没有任何候选时不填。 */
      readonly bin?: string;
      readonly source?: SandboxSource;
      /** 本机也有自带版（且校验通过）时的路径：AppArmor 修复可以给它单独写 profile。 */
      readonly bundled?: string;
    };

const SEATBELT_BIN = '/usr/bin/sandbox-exec';

/** 探针用上真正会用到的选项（`--perms` 要 bwrap ≥ 0.5），免得探针过了、每条命令都失败。 */
export const BWRAP_PROBE_ARGS: readonly string[] = ['--cap-drop', 'ALL', '--bind', '/', '/', '--die-with-parent', '--perms', '0111', '--tmpfs', '/tmp', 'true'];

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

/** 分类要看的现场：都可以注入，测试不碰真文件。 */
export interface HostFacts {
  /** 读 `/proc/sys/...` 之类的小文件；读不到返回 `undefined`。 */
  readonly readFile: (file: string) => string | undefined;
  readonly exists: (file: string) => boolean;
  readonly env: NodeJS.ProcessEnv;
}

const realFacts: HostFacts = {
  readFile: (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  },
  exists: (file) => fs.existsSync(file),
  env: process.env,
};

export interface DetectOptions {
  readonly platform?: NodeJS.Platform;
  readonly envPath?: string;
  /** 测试注入：替代真的 `spawnSync` 探针。返回 `undefined` 表示成功，否则是失败原因。 */
  readonly probe?: (bin: string, args: readonly string[]) => string | undefined;
  /** 测试注入：自带二进制的位置；`null` = 本机没有自带版。 */
  readonly bundled?: string | null;
  /** 测试注入：校验自带二进制。 */
  readonly verifyBundled?: (file: string) => ReturnType<typeof verifyBundledBwrap>;
  readonly facts?: HostFacts;
}

function realProbe(bin: string, args: readonly string[]): string | undefined {
  const res = spawnSync(bin, [...args], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'ignore', 'pipe'] });
  if (res.error) return res.error.message;
  if (res.status !== 0) return (res.stderr || `exit ${String(res.status)}`).trim().slice(0, 300);
  return undefined;
}

function sysctl(facts: HostFacts, name: string): string | undefined {
  return facts.readFile(`/proc/sys/${name.replace(/\./g, '/')}`)?.trim();
}

/** 是不是在容器里：Docker / Podman / Kubernetes / LXC 的常见痕迹。 */
export function inContainer(facts: HostFacts): boolean {
  if (facts.exists('/.dockerenv') || facts.exists('/run/.containerenv')) return true;
  if (typeof facts.env.container === 'string' && facts.env.container !== '') return true;
  if (facts.env.KUBERNETES_SERVICE_HOST) return true;
  const cgroup = facts.readFile('/proc/1/cgroup') ?? '';
  return /docker|kubepods|containerd|libpod|lxc/.test(cgroup);
}

/**
 * 候选全都起不来时的分类。顺序有讲究：内核开关是最硬的事实；容器排在 AppArmor 前面（容器里也能读到宿主的
 * `apparmor_restrict_unprivileged_userns`，但修法完全不同）。
 */
export function classifyBwrapFailure(facts: HostFacts): SandboxProblem {
  if (sysctl(facts, 'kernel.unprivileged_userns_clone') === '0' || sysctl(facts, 'user.max_user_namespaces') === '0') return 'userns-disabled';
  if (inContainer(facts)) return 'container';
  if (sysctl(facts, 'kernel.apparmor_restrict_unprivileged_userns') === '1') return 'apparmor';
  // 其余（SELinux、seccomp、bwrap 太老……）给通用排查，原文在 `reason` 里。
  return 'other';
}

const PROBLEM_TEXT: Record<SandboxProblem, string> = {
  missing: '没有找到 bwrap（bubblewrap）',
  'bundled-invalid': '自带的 bwrap 校验没通过',
  apparmor: 'AppArmor 不允许 bwrap 创建 user namespace（Ubuntu 23.10 及以后默认如此）',
  container: '在容器里，容器默认不允许再建 user namespace',
  'userns-disabled': '内核关闭了非特权 user namespace',
  unsupported: '这个平台没有可用的命令沙箱',
  other: 'bwrap 起不来',
};

export function problemText(problem: SandboxProblem): string {
  return PROBLEM_TEXT[problem];
}

export function detectSandboxNow(options: DetectOptions = {}): SandboxDetection {
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? realProbe;
  const facts = options.facts ?? realFacts;
  if (platform === 'linux') {
    const system = findOnPath('bwrap', options.envPath ?? process.env.PATH);
    const bundledFile = options.bundled === null ? undefined : (options.bundled ?? bundledBwrapPath());
    let bundledProblem: string | undefined;
    let bundledOk: string | undefined;
    if (bundledFile) {
      const check = (options.verifyBundled ?? ((file: string) => verifyBundledBwrap(file)))(bundledFile);
      if (check.ok) bundledOk = bundledFile;
      else if (!check.missing) bundledProblem = check.reason;
    }
    const candidates: { bin: string; source: SandboxSource }[] = [];
    if (system) candidates.push({ bin: system, source: 'system' });
    if (bundledOk) candidates.push({ bin: bundledOk, source: 'bundled' });
    if (candidates.length === 0) {
      if (bundledProblem) return { available: false, kind: 'bwrap', problem: 'bundled-invalid', reason: `${PROBLEM_TEXT.missing}；${bundledProblem}` };
      return { available: false, kind: 'bwrap', problem: 'missing', reason: `${PROBLEM_TEXT.missing}，本机架构也没有自带版` };
    }
    const failures: string[] = [];
    for (const candidate of candidates) {
      const failure = probe(candidate.bin, BWRAP_PROBE_ARGS);
      if (!failure) return { available: true, kind: 'bwrap', bin: candidate.bin, source: candidate.source };
      failures.push(`${candidate.source === 'system' ? '系统' : '自带'} ${candidate.bin}：${failure}`);
    }
    const first = candidates[0];
    const problem = classifyBwrapFailure(facts);
    return {
      available: false,
      kind: 'bwrap',
      problem,
      reason: `${PROBLEM_TEXT[problem]}。${failures.join('；')}`,
      bin: first.bin,
      source: first.source,
      ...(bundledOk ? { bundled: bundledOk } : {}),
    };
  }
  if (platform === 'darwin') {
    if (!fs.existsSync(SEATBELT_BIN)) return { available: false, kind: 'seatbelt', problem: 'missing', reason: `没有找到 ${SEATBELT_BIN}` };
    const failure = probe(SEATBELT_BIN, ['-p', '(version 1)(allow default)', '/usr/bin/true']);
    if (failure) return { available: false, kind: 'seatbelt', problem: 'other', reason: `sandbox-exec 起不来：${failure}`, bin: SEATBELT_BIN };
    return { available: true, kind: 'seatbelt', bin: SEATBELT_BIN };
  }
  return { available: false, problem: 'unsupported', reason: `平台 ${platform} 没有可用的命令沙箱` };
}

let cached: { value: SandboxDetection; at: number } | undefined;

/**
 * 进程内缓存（每次探测要起子进程）。`maxAgeMs` 给健康检查用：超过这么久就重探一次；网页「重新检测」传 0。
 * 启动时第一次调用就是真探测。
 */
export function detectSandbox(options: { maxAgeMs?: number } = {}): SandboxDetection {
  const now = Date.now();
  if (!cached || (options.maxAgeMs !== undefined && now - cached.at >= options.maxAgeMs)) {
    cached = { value: detectSandboxNow(), at: now };
  }
  return cached.value;
}

/** 最近一次探测的时间。 */
export function sandboxCheckedAt(): number | undefined {
  return cached?.at;
}

/** 测试用：清掉缓存，或者直接钉一个结果。 */
export function setSandboxDetectionForTest(value: SandboxDetection | undefined): void {
  cached = value ? { value, at: Date.now() } : undefined;
}
