import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@earendil-works/chord';
import type { ExecutionError, Result, ShellExecOptions, ShellExecResult } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { PATHS } from '../config.js';
import { protectedZones, realpathOrUndefined, scrubShellEnv, within, workspaceExemptFromData } from '../domain/hard-boundary.js';
import type { ProtectedZone } from '../domain/hard-boundary.js';
import { loadSecurityPolicy } from '../domain/security.js';
import type { SandboxStatus, SecurityPolicy } from '../contracts/settings.js';
import { detectSandbox } from './sandbox-detect.js';
import type { SandboxDetection } from './sandbox-detect.js';

/**
 * 黑名单式命令沙箱（D233）：本机 `bash` 的每条命令包一层，**网络放通、文件系统沿用现有权限**，只把硬禁区
 * （`domain/hard-boundary.ts`）遮掉。当前会话的工作区（在数据目录里时）读写放回，当前 Bot 的上传目录只读放回；
 * 打开 `sandbox.allowSsh` 的 Bot 不遮 `~/.ssh`。
 *
 * 一个接口两种实现：Linux 用 bubblewrap（`bwrap`），macOS 用 Seatbelt（`sandbox-exec`）。不可用时只清洗环境变量，
 * 不改成要审批（命令文本里的禁区路径仍由 `approvals.ts` 拒绝）。
 *
 * 这一层只遮文件，不隔离网络：工作区里的内容仍然能被命令发出去（残余风险写在 D233）。
 */

/** 生成沙箱参数需要的全部输入，纯数据，便于单测。 */
export interface SandboxPlan {
  /** 命令的工作目录。 */
  readonly cwd: string;
  /** 当前会话的工作区；在数据目录里且合格时读写放回。 */
  readonly workspace: string;
  /** 当前 Bot 的上传目录，只读放回。 */
  readonly uploads?: string;
  readonly allowSsh: boolean;
  readonly zones: readonly ProtectedZone[];
  readonly dataDir: string;
}

interface Masks {
  /** 要整个遮掉的目录（realpath，存在的）；`traverse` = 里面还要放回东西，只留穿行权限。 */
  dirs: Array<{ path: string; traverse: boolean }>;
  files: string[];
  /** 放回的目录（realpath）。 */
  rw: string[];
  ro: string[];
}

function existingReal(target: string): string | undefined {
  if (!fs.existsSync(target)) return undefined;
  return realpathOrUndefined(target);
}

/** 两种实现共用的「遮什么、放回什么」。 */
export function computeMasks(plan: SandboxPlan): Masks {
  const zones = plan.zones.filter((zone) => !(zone.ssh && plan.allowSsh));
  const dirs: string[] = [];
  for (const zone of zones) {
    if (zone.kind !== 'dir') continue;
    const real = existingReal(zone.path);
    if (real && !dirs.includes(real)) dirs.push(real);
  }
  // 父目录已经遮了就不再单独遮子目录（例如 `PI_BOT_DATA` 指到 `~/.pi` 下面）。
  dirs.sort((a, b) => a.length - b.length);
  const topDirs = dirs.filter((dir, index) => !dirs.slice(0, index).some((parent) => within(parent, dir)));
  const files: string[] = [];
  for (const zone of zones) {
    if (zone.kind !== 'file') continue;
    const real = existingReal(zone.path);
    if (real && !topDirs.some((dir) => within(dir, real)) && !files.includes(real)) files.push(real);
  }
  const dataReal = existingReal(plan.dataDir);
  const rw: string[] = [];
  const ro: string[] = [];
  const ws = existingReal(plan.workspace);
  if (ws && dataReal && within(dataReal, ws) && workspaceExemptFromData(ws, plan.dataDir)) rw.push(ws);
  const uploads = plan.uploads ? existingReal(plan.uploads) : undefined;
  if (uploads && dataReal && within(dataReal, uploads) && !rw.some((dir) => within(dir, uploads))) ro.push(uploads);
  const putBack = [...rw, ...ro];
  return {
    dirs: topDirs.map((dir) => ({ path: dir, traverse: putBack.some((inner) => within(dir, inner)) })),
    files,
    rw,
    ro,
  };
}

/**
 * bwrap 参数（不含 bwrap 本身与要跑的命令）。`--bind / /` 保留整棵树的现有权限与网络，然后：
 * - 禁区目录换成一个空 tmpfs，权限 0000（没有要放回的）或 0111（只能穿过去，列不出、读不到原文件）；
 * - 禁区文件用 `/dev/null` 只读盖住；
 * - 工作区 / 上传目录按原路径 bind 回来。
 * 不加 `--new-session`：`NodeExecutionEnv` 超时靠杀进程组，新会话会让组里的子进程漏掉。
 */
export function bwrapArgs(plan: SandboxPlan): string[] {
  const masks = computeMasks(plan);
  const args = ['--bind', '/', '/', '--die-with-parent'];
  for (const dir of masks.dirs) args.push('--perms', dir.traverse ? '0111' : '0000', '--tmpfs', dir.path);
  for (const file of masks.files) args.push('--ro-bind', '/dev/null', file);
  for (const dir of masks.rw) args.push('--bind', dir, dir);
  for (const dir of masks.ro) args.push('--ro-bind', dir, dir);
  args.push('--chdir', plan.cwd);
  return args;
}

function sbplString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Seatbelt profile。默认全放（`allow default`），禁区 `deny file-read* file-write*`；放回的目录在后面 `allow`
 * （Seatbelt 后写的规则优先）。从禁区根到放回目录之间的每一级只给 `file-read-metadata`，够 `cd` / `realpath`，
 * 列不出目录内容。**macOS 未实测**，只有生成结果的单测。
 */
export function seatbeltProfile(plan: SandboxPlan): string {
  const masks = computeMasks(plan);
  const lines = ['(version 1)', '(allow default)'];
  const denied = [...masks.dirs.map((dir) => `(subpath ${sbplString(dir.path)})`), ...masks.files.map((file) => `(literal ${sbplString(file)})`)];
  if (denied.length > 0) lines.push(`(deny file-read* file-write* ${denied.join(' ')})`);
  const ancestors = new Set<string>();
  for (const inner of [...masks.rw, ...masks.ro]) {
    const zone = masks.dirs.find((dir) => within(dir.path, inner));
    if (!zone) continue;
    for (let at = path.dirname(inner); within(zone.path, at); at = path.dirname(at)) {
      ancestors.add(at);
      if (at === zone.path) break;
    }
  }
  if (ancestors.size > 0) lines.push(`(allow file-read-metadata ${[...ancestors].map((dir) => `(literal ${sbplString(dir)})`).join(' ')})`);
  if (masks.rw.length > 0) lines.push(`(allow file-read* file-write* ${masks.rw.map((dir) => `(subpath ${sbplString(dir)})`).join(' ')})`);
  if (masks.ro.length > 0) lines.push(`(allow file-read* ${masks.ro.map((dir) => `(subpath ${sbplString(dir)})`).join(' ')})`);
  return lines.join('\n');
}

/** 字符串命令用哪个 shell 跑：与 `NodeExecutionEnv` 在 Linux / macOS 上的选择一致（`/bin/bash` 优先）。 */
export function defaultShell(): string {
  return fs.existsSync('/bin/bash') ? '/bin/bash' : 'sh';
}

/** 把一条命令改写成「沙箱里跑」的 argv。 */
export function sandboxArgv(detection: Extract<SandboxDetection, { available: true }>, plan: SandboxPlan, command: string | readonly string[], shell = defaultShell()): string[] {
  const inner = typeof command === 'string' ? [shell, '-c', command] : [...command];
  if (detection.kind === 'bwrap') return [detection.bin, ...bwrapArgs(plan), ...inner];
  return [detection.bin, '-p', seatbeltProfile(plan), ...inner];
}

/** 本机 shell 的守卫参数：属于哪个 Bot、上传目录、是否放行 SSH。 */
export interface LocalGuard {
  readonly botId?: string;
  readonly uploads?: string;
  readonly allowSsh?: boolean;
}

export interface GuardedEnvDeps {
  /** 测试注入；默认 `detectSandbox()`。 */
  readonly detect?: () => SandboxDetection;
  /** 测试注入；默认读 `security.yaml` 的 `sandbox`（缺省开）。 */
  readonly sandboxEnabled?: () => boolean;
  /** 测试注入；默认 `process.env`。 */
  readonly sourceEnv?: () => NodeJS.ProcessEnv;
  readonly zones?: () => readonly ProtectedZone[];
  readonly dataDir?: string;
}

/** 网页安全页与启动日志用的现状：开关 + 本机能不能起。 */
export function sandboxStatus(policy: SecurityPolicy = loadSecurityPolicy(), detection: SandboxDetection = detectSandbox()): SandboxStatus {
  const status: SandboxStatus = { enabled: policy.sandbox !== false, available: detection.available };
  if (detection.kind) status.kind = detection.kind;
  if (!detection.available) status.reason = detection.reason;
  return status;
}

/** 启动时说一次：开着且可用 → info；关着或起不来 → warn（运行时只剩命令文本拦截）。 */
export function sandboxStartupLine(status: SandboxStatus): { level: 'info' | 'warn'; text: string } {
  if (!status.enabled) return { level: 'warn', text: '命令沙箱已在 security.yaml 里关闭（sandbox: false）：本机 shell 只剩命令文本里的硬禁区拦截与环境变量清洗' };
  if (!status.available) return { level: 'warn', text: `命令沙箱不可用，本机 shell 只剩命令文本里的硬禁区拦截与环境变量清洗：${status.reason ?? '原因未知'}` };
  return { level: 'info', text: `命令沙箱已启用（${status.kind}）：本机 shell 看不到数据目录、~/.pi、~/.ssh、~/.aws、~/.gnupg` };
}

/** 全局开关：`security.yaml` 里 `sandbox: false` 才关（排障用）；缺省开。 */
export function sandboxEnabledByPolicy(): boolean {
  return loadSecurityPolicy().sandbox !== false;
}

/**
 * 本机执行环境（D233）。文件操作原样交给 `NodeExecutionEnv`（文件工具的禁区在 `approvals.ts` 判），只改 `exec`：
 * 1. 环境变量走白名单（`inheritEnv: false` + 清洗过的一份），API key 一类拿不到；
 * 2. 沙箱可用且没被关掉时，命令改成在 bwrap / sandbox-exec 里跑。
 */
export class GuardedLocalEnv extends NodeExecutionEnv {
  private readonly guard: LocalGuard;
  private readonly deps: GuardedEnvDeps;

  constructor(cwd: string, guard: LocalGuard = {}, deps: GuardedEnvDeps = {}) {
    super({ cwd });
    this.guard = guard;
    this.deps = deps;
  }

  /** 这条命令实际交给 `NodeExecutionEnv` 的命令与选项；单独拆出来便于测试。 */
  prepareExec(command: string | readonly string[], options: ShellExecOptions | undefined): { command: string | readonly string[]; options: ShellExecOptions } {
    const source = (this.deps.sourceEnv ?? (() => process.env))();
    const env = { ...scrubShellEnv(source, { allowSsh: this.guard.allowSsh === true }), ...options?.env };
    const nextOptions: ShellExecOptions = { ...options, env, inheritEnv: false };
    const enabled = (this.deps.sandboxEnabled ?? sandboxEnabledByPolicy)();
    const detection = enabled ? (this.deps.detect ?? detectSandbox)() : undefined;
    if (!detection || !detection.available) return { command, options: nextOptions };
    const cwd = options?.cwd ? path.resolve(this.cwd, options.cwd) : this.cwd;
    const dataDir = this.deps.dataDir ?? PATHS.data;
    const plan: SandboxPlan = {
      cwd,
      workspace: this.cwd,
      uploads: this.guard.uploads,
      allowSsh: this.guard.allowSsh === true,
      zones: (this.deps.zones ?? (() => protectedZones({ dataDir })))(),
      dataDir,
    };
    return { command: sandboxArgv(detection, plan, command), options: nextOptions };
  }

  override async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const prepared = this.prepareExec(command, options);
    return await super.exec(prepared.command, prepared.options, context);
  }
}
