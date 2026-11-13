import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@earendil-works/chord';
import { ExecutionError, err } from '@earendil-works/pi-durable/env';
import type { Result, ShellExecOptions, ShellExecResult } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { PATHS } from '../config.js';
import { protectedZones, realpathOrUndefined, resolveToolPath, scrubShellEnv, within, workspaceExemptFromData } from '../domain/hard-boundary.js';
import type { ProtectedZone } from '../domain/hard-boundary.js';
import { loadSecurityPolicy, sandboxModeOf } from '../domain/security.js';
import type { SandboxMode, SandboxStatus, SecurityPolicy } from '../contracts/settings.js';
import { verifyBundledBwrap } from './bundled-bwrap.js';
import type { BundledCheck } from './bundled-bwrap.js';
import { detectSandbox, sandboxCheckedAt } from './sandbox-detect.js';
import { sandboxFix } from './sandbox-fix.js';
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
  /**
   * 现在还不存在的禁区（规范化后的路径：最近存在的祖先取 realpath + 剩余段）。Seatbelt 照样 deny（连创建都挡住，
   * 免得 `mkdir -p ~/.ssh` 再写 `authorized_keys`）；bwrap 没法在不存在的路径上挂载，见 `precreateZoneDirs`。
   */
  missingDirs: string[];
  missingFiles: string[];
}

function existingReal(target: string): string | undefined {
  if (!fs.existsSync(target)) return undefined;
  return realpathOrUndefined(target);
}

/** 两种实现共用的「遮什么、放回什么」。 */
export function computeMasks(plan: SandboxPlan): Masks {
  const zones = plan.zones.filter((zone) => !(zone.ssh && plan.allowSsh));
  const dirs: string[] = [];
  const missingDirs: string[] = [];
  for (const zone of zones) {
    if (zone.kind !== 'dir') continue;
    const real = existingReal(zone.path);
    if (real && !dirs.includes(real)) dirs.push(real);
    if (!real) {
      const normalized = realpathOrUndefined(zone.path) ?? path.resolve(zone.path);
      if (!missingDirs.includes(normalized)) missingDirs.push(normalized);
    }
  }
  // 父目录已经遮了就不再单独遮子目录（例如 `PI_BOT_DATA` 指到 `~/.pi` 下面）。
  dirs.sort((a, b) => a.length - b.length);
  const topDirs = dirs.filter((dir, index) => !dirs.slice(0, index).some((parent) => within(parent, dir)));
  const files: string[] = [];
  const missingFiles: string[] = [];
  for (const zone of zones) {
    if (zone.kind !== 'file') continue;
    const real = existingReal(zone.path);
    if (real && !topDirs.some((dir) => within(dir, real)) && !files.includes(real)) files.push(real);
    if (!real) {
      const normalized = realpathOrUndefined(zone.path) ?? path.resolve(zone.path);
      if (!missingFiles.includes(normalized) && !topDirs.some((dir) => within(dir, normalized)) && !missingDirs.some((dir) => within(dir, normalized))) missingFiles.push(normalized);
    }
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
    missingDirs: missingDirs.filter((dir) => !topDirs.some((parent) => within(parent, dir))),
    missingFiles,
  };
}

/** 不存在时可以先建出来（空目录、0700）再遮的禁区：HOME 下这几个标准点目录，建个空的对它们的主人程序无害。 */
const PRECREATE_NAMES = new Set(['.ssh', '.aws', '.gnupg', '.pi']);

/**
 * bwrap 只能遮已经存在的路径；不存在的禁区如果不处理，沙箱里就能 `mkdir -p ~/.ssh` 再写 `authorized_keys`（落到真
 * 目录）。办法：执行前把 HOME 下缺的标准点目录建成空的 0700 目录，再照常遮掉。其他不存在的禁区（自定义位置的
 * `PI_MODELS_PATH` 文件、默认 `~/.pi-bot` 之类）不建 —— 凭空建出来可能改变别的程序的行为 —— 列为残余风险（D233）。
 * 返回实际建了的目录。
 */
export function precreateZoneDirs(plan: Pick<SandboxPlan, 'zones' | 'allowSsh'>, home: string = os.homedir()): string[] {
  const made: string[] = [];
  for (const zone of plan.zones) {
    if (zone.kind !== 'dir' || (zone.ssh && plan.allowSsh)) continue;
    if (path.dirname(path.resolve(zone.path)) !== path.resolve(home) || !PRECREATE_NAMES.has(path.basename(zone.path))) continue;
    if (fs.existsSync(zone.path)) continue;
    try {
      fs.mkdirSync(zone.path, { mode: 0o700 });
      made.push(zone.path);
    } catch {
      /* 建不了（只读 home 等）：沙箱里也一样建不了 */
    }
  }
  return made;
}

/**
 * bwrap 参数（不含 bwrap 本身与要跑的命令）。`--bind / /` 保留整棵树的现有权限与网络，然后：
 * - 禁区目录换成一个空 tmpfs，权限 0000（没有要放回的）或 0111（只能穿过去，列不出、读不到原文件）；
 * - 禁区文件用 `/dev/null` 只读盖住；
 * - 工作区 / 上传目录按原路径 bind 回来。
 * 不加 `--new-session`：`NodeExecutionEnv` 超时靠杀进程组，新会话会让组里的子进程漏掉。
 * 永远 `--cap-drop ALL`：pi-bot 以 root 跑（常见于容器）时 bwrap 默认把 root 的能力带进沙箱，CAP_DAC_OVERRIDE 无视
 * 0000/0111，CAP_SYS_ADMIN 甚至能 `umount` 掉遮罩看到原文件；非 root 时本来就没有能力，这个参数不影响。
 */
export function bwrapArgs(plan: SandboxPlan): string[] {
  const masks = computeMasks(plan);
  const args = ['--cap-drop', 'ALL', '--bind', '/', '/', '--die-with-parent'];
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
  const denied = [
    ...masks.dirs.map((dir) => `(subpath ${sbplString(dir.path)})`),
    ...masks.missingDirs.map((dir) => `(subpath ${sbplString(dir)})`),
    ...masks.files.map((file) => `(literal ${sbplString(file)})`),
    ...masks.missingFiles.map((file) => `(literal ${sbplString(file)})`),
  ];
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
  /** 测试注入；默认读 `security.yaml` 的 `sandbox`（缺省 `auto`）。 */
  readonly sandboxMode?: () => SandboxMode;
  /** 测试注入；默认 `process.env`。 */
  readonly sourceEnv?: () => NodeJS.ProcessEnv;
  readonly zones?: () => readonly ProtectedZone[];
  readonly dataDir?: string;
  /** 测试注入；默认 `os.homedir()`（bwrap 前补建缺的 `~/.ssh` 等）。 */
  readonly home?: string;
  /** 测试注入；默认 `verifyBundledBwrap`（每条命令前对自带 bwrap 再校验一次）。 */
  readonly verifyBundled?: (file: string) => BundledCheck;
}

/** 网页安全页、`/health`、启动日志用的现状：模式 + 本机能不能起 + 起不来时怎么修。 */
export function sandboxStatus(policy: SecurityPolicy = loadSecurityPolicy(), detection: SandboxDetection = detectSandbox(), checkedAt: number | undefined = sandboxCheckedAt()): SandboxStatus {
  const mode = sandboxModeOf(policy);
  const status: SandboxStatus = { mode, enabled: mode !== 'off', available: detection.available, blocking: mode === 'required' && !detection.available };
  if (detection.kind) status.kind = detection.kind;
  if (detection.source) status.source = detection.source;
  if (detection.bin) status.bin = detection.bin;
  if (checkedAt !== undefined) status.checkedAt = checkedAt;
  if (!detection.available) {
    status.problem = detection.problem;
    status.reason = detection.reason;
    const fix = sandboxFix(detection);
    if (fix) status.fix = fix;
  }
  return status;
}

/** 启动时说一次：可用 → info；关着、起不来 → warn；`required` 且起不来 → error（本机 bash 会全部拒绝）。 */
export function sandboxStartupLine(status: SandboxStatus): { level: 'info' | 'warn' | 'error'; text: string } {
  if (status.mode === 'off') return { level: 'warn', text: '命令沙箱已在 security.yaml 里关闭（sandbox: off）：本机 shell 只剩命令文本里的硬禁区拦截与环境变量清洗' };
  if (!status.available) {
    const why = `${status.reason ?? '原因未知'}（修复办法见网页「设置 → 安全」或 pi-bot doctor）`;
    if (status.mode === 'required') return { level: 'error', text: `命令沙箱不可用，而 security.yaml 要求必须有沙箱（sandbox: required）：本机 bash 将全部拒绝执行。${why}` };
    return { level: 'warn', text: `命令沙箱不可用，本机 shell 只剩命令文本里的硬禁区拦截与环境变量清洗：${why}` };
  }
  const which = status.kind === 'bwrap' ? `bwrap，${status.source === 'bundled' ? '自带' : '系统'}` : status.kind;
  return { level: 'info', text: `命令沙箱已启用（${which}${status.mode === 'required' ? '，必须' : ''}）：本机 shell 看不到数据目录、~/.pi、~/.ssh、~/.aws、~/.gnupg` };
}

/** `security.yaml` 的 `sandbox` 现读（手改不用重启）。 */
export function sandboxModeByPolicy(): SandboxMode {
  return sandboxModeOf(loadSecurityPolicy());
}

/** `required` 模式下沙箱不可用时拒绝的话（模型和日志都看这句）。 */
export function sandboxRequiredMessage(reason: string): string {
  return `命令沙箱不可用，而安全设置要求必须有沙箱（security.yaml 里 sandbox: required），本机 bash 拒绝执行，不会退回命令文本拦截。原因：${reason}。请让管理员在网页「设置 → 安全」按提示修复，或把沙箱改回「自动」。`;
}

/**
 * 这一刻的沙箱：缓存的探测结果；用的是自带 bwrap 时再校验一次 SHA256（被换掉就当不可用）。
 * 模式是 `off` 时 `detection` 为空。
 */
export function currentSandbox(deps: Pick<GuardedEnvDeps, 'detect' | 'sandboxMode' | 'verifyBundled'> = {}): { mode: SandboxMode; detection?: SandboxDetection } {
  const mode = (deps.sandboxMode ?? sandboxModeByPolicy)();
  if (mode === 'off') return { mode };
  const detection = (deps.detect ?? detectSandbox)();
  if (detection.available && detection.source === 'bundled') {
    const check = (deps.verifyBundled ?? ((file: string) => verifyBundledBwrap(file)))(detection.bin);
    if (!check.ok) {
      return { mode, detection: { available: false, kind: 'bwrap', problem: 'bundled-invalid', reason: check.reason, bin: detection.bin, source: 'bundled' } };
    }
  }
  return { mode, detection };
}

/**
 * 本机执行环境（D233 / D234）。文件操作原样交给 `NodeExecutionEnv`（文件工具的禁区在 `approvals.ts` 判），只改 `exec`：
 * 1. 环境变量经 `scrubShellEnv` 清洗（`inheritEnv: false`，剔除 `PI_*` 与未放行的 `SSH_AUTH_SOCK`，其余宿主变量原样保留）；
 * 2. 沙箱可用且没被关掉时，命令改成在 bwrap / sandbox-exec 里跑；
 * 3. `required` 模式下沙箱不可用：不执行，直接返回错误（审批层已经先拒了，这里是兜底）。
 */
export class GuardedLocalEnv extends NodeExecutionEnv {
  private readonly guard: LocalGuard;
  private readonly deps: GuardedEnvDeps;

  constructor(cwd: string, guard: LocalGuard = {}, deps: GuardedEnvDeps = {}) {
    super({ cwd });
    this.guard = guard;
    this.deps = deps;
  }

  /** 这条命令实际交给 `NodeExecutionEnv` 的命令与选项；单独拆出来便于测试。`refused` 有值 = 不许执行。 */
  prepareExec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
  ): { command: string | readonly string[]; options: ShellExecOptions; refused?: string } {
    const source = (this.deps.sourceEnv ?? (() => process.env))();
    const env = { ...scrubShellEnv(source, { allowSsh: this.guard.allowSsh === true }), ...options?.env };
    const nextOptions: ShellExecOptions = { ...options, env, inheritEnv: false };
    const { mode, detection } = currentSandbox(this.deps);
    if (!detection || !detection.available) {
      if (mode === 'required') return { command, options: nextOptions, refused: sandboxRequiredMessage(detection?.reason ?? '原因未知') };
      return { command, options: nextOptions };
    }
    const cwd = options?.cwd ? (resolveToolPath(this.cwd, options.cwd) ?? this.cwd) : this.cwd;
    const dataDir = this.deps.dataDir ?? PATHS.data;
    const plan: SandboxPlan = {
      cwd,
      workspace: this.cwd,
      uploads: this.guard.uploads,
      allowSsh: this.guard.allowSsh === true,
      zones: (this.deps.zones ?? (() => protectedZones({ dataDir })))(),
      dataDir,
    };
    if (detection.kind === 'bwrap') precreateZoneDirs(plan, this.deps.home);
    return { command: sandboxArgv(detection, plan, command), options: nextOptions };
  }

  override async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const prepared = this.prepareExec(command, options);
    if (prepared.refused) return err(new ExecutionError('shell_unavailable', prepared.refused));
    return await super.exec(prepared.command, prepared.options, context);
  }
}
