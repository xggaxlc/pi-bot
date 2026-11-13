import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PATHS } from '../config.js';
import { loadEnvironments, expandHome } from './environments.js';
import { isInside } from './security.js';
import { bundledBwrapDir } from '../runtime/bundled-bwrap.js';

/**
 * 硬禁区（D233）：无论哪个安全预设（`open` 也算）、Bot 是否「不审批」，模型发起的工具调用都不许直接碰的路径。
 *
 * 不是审批规则，是边界：命中就拒绝，不弹审批卡、不进审批队列、「始终允许」也放不开。和 `ALWAYS_ASK`（D219）
 * 是两回事 —— 那个是「永远要问」，这个是「问都不问，直接拒」。
 *
 * 只管**模型发起的工具调用**（`read` / `write` / `edit` / `list_dir` 的路径、`bash` 的命令文本、本机 shell 子进程
 * 的沙箱）。服务自己的代码（读 `security.yaml`、远程机器用私钥建 SSH 连接、记忆与技能专用工具、`platform`
 * 工具改 `bot.yaml`）不经过这里。
 */

/** 一块禁区。`kind: 'dir'` 整个子树都算；`file` 只是这一个文件。 */
export interface ProtectedZone {
  readonly path: string;
  readonly kind: 'dir' | 'file';
  /** 给模型和日志看的名字，不含绝对路径之外的东西。 */
  readonly label: string;
  /** `~/.ssh`：打开 `sandbox.allowSsh` 的 Bot 放行。 */
  readonly ssh?: boolean;
  /** pi-bot 的数据目录：当前会话的工作区、当前 Bot 的上传目录可以从里面豁免。 */
  readonly data?: boolean;
}

export interface ZoneOptions {
  /** 测试注入；生产用 `os.homedir()`。 */
  readonly home?: string;
  /** 测试注入；生产用 `PATHS.data`。 */
  readonly dataDir?: string;
  /** 远程机器私钥文件（`environments.yaml` 的 `identityFile`）；默认现读。 */
  readonly identityFiles?: readonly string[];
  /** 环境变量来源；默认 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 自带 bwrap 的目录；默认 `vendor/bwrap`，`null` = 不加（测试）。 */
  readonly bundledDir?: string | null;
}

function identityFilesFromEnvironments(): string[] {
  try {
    return Object.values(loadEnvironments())
      .map((env) => (env.identityFile ? expandHome(env.identityFile) : ''))
      .filter((file) => file !== '' && path.isAbsolute(file));
  } catch {
    return [];
  }
}

/**
 * 当前的禁区清单。每次现算（文件小、调用少），所以手改 `environments.yaml` 或换了 `PI_MODELS_PATH` 不用重启。
 * 不存在的路径也列出来：文件工具按「将来会在这里」判，沙箱那边再跳过不存在的挂载点。
 */
export function protectedZones(options: ZoneOptions = {}): ProtectedZone[] {
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const dataDir = path.resolve(options.dataDir ?? PATHS.data);
  const zones: ProtectedZone[] = [
    { path: dataDir, kind: 'dir', label: 'pi-bot 数据目录', data: true },
    { path: path.join(home, '.pi'), kind: 'dir', label: '~/.pi（模型厂商密钥）' },
    { path: path.join(home, '.ssh'), kind: 'dir', label: '~/.ssh', ssh: true },
    { path: path.join(home, '.aws'), kind: 'dir', label: '~/.aws' },
    { path: path.join(home, '.gnupg'), kind: 'dir', label: '~/.gnupg' },
  ];
  // 换过位置的生产数据目录之外，默认的 `~/.pi-bot` 也一起挡：开发实例（`PI_BOT_DATA=<临时目录>`）的 Bot 不该摸到生产数据。
  const defaultData = path.join(home, '.pi-bot');
  if (defaultData !== dataDir) zones.push({ path: defaultData, kind: 'dir', label: '~/.pi-bot' });
  const modelsPath = env.PI_MODELS_PATH?.trim();
  if (modelsPath) zones.push({ path: path.resolve(modelsPath), kind: 'file', label: 'models.json（模型厂商密钥）' });
  const mcpPath = env.PI_MCP_CONFIG_PATH?.trim();
  if (mcpPath) zones.push({ path: path.resolve(mcpPath), kind: 'file', label: 'mcp.json' });
  for (const file of options.identityFiles ?? identityFilesFromEnvironments()) {
    zones.push({ path: path.resolve(file), kind: 'file', label: '远程机器私钥' });
  }
  // D233 补充：自带的 bwrap 不能被模型改掉（执行前另有 SHA256 校验，这里是第一道）。
  const bundled = options.bundledDir === undefined ? bundledBwrapDir() : options.bundledDir;
  if (bundled) zones.push({ path: path.resolve(bundled), kind: 'dir', label: 'pi-bot 自带的 bwrap' });
  return zones;
}

/**
 * 文件工具的 `path` 实际落到哪里 —— **逐字对齐** pi-durable `NodeExecutionEnv` 的 `resolvePath`
 * （`dist/env/node.js`，没有导出，只有异步的 `absolutePath` 包了它）：`~` / `~/x` 展开成 `os.homedir()`，
 * `file://` 走 `fileURLToPath`（解析失败就当普通路径），然后相对 `cwd` 求绝对路径。
 *
 * 审批（`capabilityOf`）和硬禁区（`hardBoundaryOf`）都必须用它：按普通相对路径判，`file:///…/models.json` 和
 * `~/x` 会被当成「工作区里的文件」，而工具真正读写的是工作区外（评审发现的绕过）。
 * `test/hard-boundary.test.ts` 拿真的 `NodeExecutionEnv.absolutePath` 逐条对照，上游改了会挂。
 *
 * `home` 传 `null`：不知道 home 在哪（远程会话），`~` 开头的路径返回 `undefined`，调用方按「工作区外」处理。
 */
export function resolveToolPath(cwd: string, raw: string, home: string | null = os.homedir(), platform: NodeJS.Platform = process.platform): string | undefined {
  let normalized = raw;
  if (normalized === '~' || normalized.startsWith('~/') || (platform === 'win32' && normalized.startsWith('~\\'))) {
    if (home === null) return undefined;
    normalized = normalized === '~' ? home : path.join(home, normalized.slice(2));
  } else if (normalized.startsWith('file://')) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // 和上游一样：坏 URL 当普通路径。
    }
  }
  return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(cwd, normalized);
}

/** 一次判定的上下文：这次调用属于哪个 Bot、它的工作区和上传目录、是否放行 SSH。 */
export interface BoundaryScope {
  /** 当前会话解析出的工作目录（`resolveCwd`）。 */
  readonly workspace: string;
  /** 当前 Bot 的上传目录（`botUploadsDir`），只读豁免。 */
  readonly uploads?: string;
  readonly botId?: string;
  readonly allowSsh?: boolean;
  readonly zones?: readonly ProtectedZone[];
  readonly dataDir?: string;
}

export function realpathOrUndefined(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    if (parent === target) return undefined;
    const real = realpathOrUndefined(parent);
    return real === undefined ? undefined : path.join(real, path.basename(target));
  }
}

/** `isInside` 的同一把尺子，只是根不存在时也能比（按「最近存在的祖先 + 剩余段」展开）。 */
export function within(root: string, target: string): boolean {
  return isInside(root, target, realpathOrUndefined);
}

/**
 * 工作区在数据目录里面时，能不能从数据目录禁区里豁免出来。
 *
 * 只认「数据目录下至少两层、且不是某个 Bot 的根目录」的目录：`bots/<id>/home`、`workspaces/<x>` 可以；
 * 数据目录本身、`bots/`、`bots/<id>/`（里面有 `bot.yaml`）不行 —— 否则把工作区指到上面一层就等于没有禁区。
 */
export function workspaceExemptFromData(workspace: string, dataDir: string = PATHS.data): boolean {
  const realData = realpathOrUndefined(dataDir) ?? path.resolve(dataDir);
  const realWs = realpathOrUndefined(workspace) ?? path.resolve(workspace);
  const rel = path.relative(realData, realWs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const segments = rel.split(path.sep).filter(Boolean);
  if (segments.length < 2) return false;
  if (segments.length === 2 && segments[0] === 'bots') return false;
  return true;
}

export interface BoundaryHit {
  readonly zone: ProtectedZone;
  readonly target: string;
}

/**
 * 一个路径撞没撞禁区。`access: 'read'` 时当前 Bot 的上传目录豁免；工作区（合格的那种）读写都豁免。
 * 豁免只对数据目录那一块生效；`~/.ssh` 只有 `allowSsh` 能放开；其余禁区没有豁免。
 */
export function pathHit(target: string, access: 'read' | 'write', scope: BoundaryScope): BoundaryHit | undefined {
  const zones = scope.zones ?? protectedZones({ dataDir: scope.dataDir });
  const dataDir = scope.dataDir ?? PATHS.data;
  for (const zone of zones) {
    if (zone.ssh && scope.allowSsh) continue;
    const hit = zone.kind === 'dir' ? within(zone.path, target) : sameFile(zone.path, target);
    if (!hit) continue;
    if (zone.data) {
      if (scope.workspace && workspaceExemptFromData(scope.workspace, dataDir) && within(scope.workspace, target)) continue;
      if (access === 'read' && scope.uploads && within(scope.uploads, target)) continue;
    }
    return { zone, target };
  }
  return undefined;
}

function sameFile(a: string, b: string): boolean {
  const ra = realpathOrUndefined(a) ?? path.resolve(a);
  const rb = realpathOrUndefined(b) ?? path.resolve(b);
  return ra === rb;
}

/** 给模型看的拒绝句：说清是边界不是审批，以及正路在哪。 */
export function hardDenyMessage(hit: BoundaryHit, via: 'file' | 'command'): string {
  const what = via === 'file' ? `路径 ${hit.target}` : `命令里的路径 ${hit.target}`;
  const ssh = hit.zone.ssh ? '需要 SSH 的 Bot 请让用户在 Bot 设置里打开「允许使用 SSH」。' : '';
  return `硬禁区：${what} 属于受保护位置（${hit.zone.label}），任何安全预设下 Bot 的工具都不能直接读写，也不会弹审批。改设置请让用户到网页设置页操作。${ssh}`;
}

/** 命令文本里一段路径的目录名命中这些就算（没法解析成绝对路径时的兜底，比如 `cd ~ && cat .ssh/id_rsa`）。 */
// `.pi` 只认 `.pi/agent`：仓库里的 `.pi/` 是 pi 的项目级设置目录，工作区里读写它是正常操作。
const ZONE_SEGMENTS: ReadonlyArray<{ segment: string; next?: string; ssh?: boolean }> = [
  { segment: '.ssh', ssh: true },
  { segment: '.pi', next: 'agent' },
  { segment: '.pi-bot' },
  { segment: '.aws' },
  { segment: '.gnupg' },
];

/** 数据目录里一看名字就知道不该碰的文件：配置、密钥、数据库（含 WAL / SHM）。 */
const SENSITIVE_DATA_NAME = /\.(db|db-wal|db-shm|db-journal|sqlite3?)$|^(bot|security|settings|environments|schedules|groups)\.ya?ml$|^(models|mcp|auth)\.json$|^\.env/i;

/**
 * 工作区在数据目录里时（`bots/<id>/home` 之类），命令里的 `..`、`../lib/foo.js` 会解析到工作区的上级，也就是数据目录
 * 禁区里 —— 但那多半只是 `cd sub && … && cd ..`、heredoc 里的相对 import，不是要读平台数据（D233 评审：误伤）。
 *
 * 只对**相对路径**、只对**数据目录**这一块放宽；以下仍然拦：
 * - 文件名一看就敏感（`bot.db`、`bot.yaml`、`security.yaml`、`models.json` …），存不存在都拦；
 * - 解析后的目标在数据目录里真实存在，且不是当前工作区的祖先目录本身（别的 Bot 的目录、`../bot.yaml` 这类）。
 * 其他禁区（`~/.ssh` 等）、绝对路径都不放宽。
 */
function relativeDataFalsePositive(token: string, target: string, hit: BoundaryHit, scope: BoundaryScope): boolean {
  if (!hit.zone.data || path.isAbsolute(token) || !scope.workspace) return false;
  if (SENSITIVE_DATA_NAME.test(path.basename(target))) return false;
  let exists = true;
  try {
    fs.lstatSync(target);
  } catch {
    exists = false;
  }
  if (!exists) return true;
  // `..`、`../..`：工作区自己的上级目录，`cd ..` 回来、`ls ..` 这一类。
  return within(target, scope.workspace);
}

/**
 * 从命令文本里认出撞禁区的路径（没有沙箱时的兜底，有沙箱时也先跑一遍，给模型一个清楚的错误）。
 *
 * 做法：先把 `${HOME}` / `$HOME` / 词首的 `~` 展开、去掉引号，再按空白和 shell 元字符切词；每个像路径的词按
 * 会话工作目录解析成绝对路径去比禁区，另外看它的目录段里有没有 `.ssh` / `.pi` 这类名字。
 *
 * **这是文本匹配，绕得过去**（变量拼接、glob、`base64 -d | sh`、脚本文件里再读）。真正的边界是沙箱；
 * 这一层只挡「照着网页原样敲」的那一类。
 */
export function commandHit(command: string, scope: BoundaryScope & { home?: string }): BoundaryHit | undefined {
  const home = scope.home ?? os.homedir();
  const expanded = command
    .replace(/\$\{HOME\}|\$HOME\b/g, home)
    .replace(/(^|[\s=:;|&(<>'"`])~(?=\/|$|[\s;|&)'"`])/g, `$1${home}`)
    .replace(/['"\\]/g, '');
  const tokens = expanded.split(/[\s;|&<>()`,=]+/).filter(Boolean);
  for (const raw of tokens) {
    const token = raw.replace(/^[{[]+|[}\]]+$/g, '');
    if (!token) continue;
    const looksLikePath = token.startsWith('/') || token.startsWith('.') || token.includes('/');
    if (looksLikePath) {
      const target = path.resolve(scope.workspace || '/', token);
      const hit = pathHit(target, 'read', scope);
      if (hit && !relativeDataFalsePositive(token, target, hit, scope)) return hit;
    }
    const segments = token.split('/');
    for (const { segment, next, ssh } of ZONE_SEGMENTS) {
      if (ssh && scope.allowSsh) continue;
      const at = segments.indexOf(segment);
      if (at >= 0 && (next === undefined || segments[at + 1] === next)) {
        const zone = (scope.zones ?? protectedZones({ dataDir: scope.dataDir })).find((z) => path.basename(z.path) === segment) ?? {
          path: path.join(home, segment),
          kind: 'dir' as const,
          label: segment,
          ssh,
        };
        return { zone, target: token };
      }
    }
  }
  return undefined;
}

/** 本机 shell 子进程能拿到的环境变量（D233）：系统运行需要的这些照给，其余一律不给。 */
const ENV_ALLOW_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TERM',
  'COLORTERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'PWD',
  'NO_COLOR',
  'FORCE_COLOR',
  'EDITOR',
  'VISUAL',
  'PAGER',
  'HOSTNAME',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

/** 名字里像密钥的一律不给，哪怕它同时像工具链路径。 */
const ENV_SECRET = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE)/i;
/** 工具链位置（`JAVA_HOME`、`GOPATH`、`CARGO_HOME`、`NVM_DIR`…）：只是路径，给。 */
const ENV_TOOLCHAIN = /^[A-Z][A-Z0-9_]*_(HOME|PATH|ROOT|DIR)$|^GOPATH$|^GOROOT$/;

/**
 * 白名单清洗：`PI_*`（含 `PI_BOT_*`、`PI_MODELS_PATH`）和名字像密钥的全部剔掉；`SSH_AUTH_SOCK` 只在 Bot 打开
 * `sandbox.allowSsh` 时给。返回新对象，不改入参。
 */
export function scrubShellEnv(source: NodeJS.ProcessEnv, options: { allowSsh?: boolean } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (name === 'SSH_AUTH_SOCK') {
      if (options.allowSsh) out[name] = value;
      continue;
    }
    if (name.startsWith('PI_')) continue;
    if (ENV_ALLOW_EXACT.has(name) || name.startsWith('LC_')) {
      out[name] = value;
      continue;
    }
    if (ENV_SECRET.test(name)) continue;
    if (ENV_TOOLCHAIN.test(name)) out[name] = value;
  }
  return out;
}
