/**
 * 「用 VS Code 打开项目」的目标解析：纯函数，路由（`src/routes/editor.ts`）与单测共用。
 *
 * 这里只做三件事，都不碰文件系统、不连网：
 *   1. 把「本机 / 远程」两条分支折叠成同一个 `EditorOpenTarget`（路径、路径来源、SSH 目标、提示）；
 *   2. 构造 VS Code Remote-SSH 的 URI（逐段编码，`/` 保留）；
 *   3. 解析设置里的 `envId=别名` 列表与请求主机名。
 *
 * 不变量：结果里不出现 `identityFile`、密钥、known_hosts —— `identityFile` 只用来判断
 * 「用户本机 ssh config 必须有别名」，本身不出口。
 */
import type { EditorOpenTarget } from '../contracts/editor.js';
import type { RemoteEnvironmentConfig } from '../contracts/environments.js';

/** 远程机器不是 22 端口或使用独立密钥、又没配别名时给用户的说明（可以照做的一句话）。 */
const ALIAS_HINT =
  '这台机器不是 22 端口或使用独立密钥：请在你电脑的 ssh config 里加一个 Host 别名，并在设置里按「环境ID=别名」填好，否则链接可能连不上。';

/** 用户本机 / 端口转发访问 pi-bot 时，回环地址拼出来的 target 在对方电脑上连不到。 */
const LOOPBACK_HINT =
  '你是通过本机地址或端口转发访问 pi-bot 的：请在设置里填「VS Code 远程目标（本机）」，否则链接里的 localhost 在你自己电脑上连不到这台机器。';

/**
 * ssh config 的 Host 别名允许的字符集。别名会被直接拼进 `vscode://vscode-remote/ssh-remote+<alias>`：
 * 空格会在 URI 里留裸空格，`/` 会把路径多切一段（打开错目录），`#` / `?` 会截断 URI。
 */
const SSH_ALIAS_RE = /^[\w.@:-]+$/;

/**
 * `vscode://vscode-remote/ssh-remote+<target>/<path>`。
 *
 * 路径**逐段** `encodeURIComponent`：`/` 是 URI 的路径分隔符必须原样保留，其余字符（空格、中文、`#`、`?`、`%`）
 * 都要转义，否则浏览器会把 `#` 当 fragment、把 `?` 当 query，路径被截断。`target` 不编码：`user@host` 的 `@`
 * 在 authority 段合法，且它不应包含 `/`。
 */
export function buildVscodeRemoteUri(target: string, absPath: string): string {
  // Windows 远端的 `C:\\Users\\user` 也归一成 `/C:/Users/user`：URI 的路径必须以 `/` 开头、段分隔只用 `/`。
  const normalized = absPath.replace(/\\/g, '/');
  const absolute = normalized.startsWith('/') ? normalized : `/${normalized}`;
  const encodedPath = absolute
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `vscode://vscode-remote/ssh-remote+${target}${encodedPath}`;
}

/**
 * 解析设置 `editor.sshAliases`：`envId=别名` 一条，换行 / 逗号 / 分号都能分隔。
 *
 * 设置页的 `type: 'string'` 是单行输入（`SettingControl` 渲染 `<input>`），所以不能只认换行：
 * 多台机器写在一行里也必须能用（`a=x, b=y`）。别名本身不含逗号/分号，按它们再切一次是安全的。
 *
 * 忽略空行、`#` 注释、没有 `=` 或某一边为空的行；同一 `envId` 出现多次时**后者覆盖前者**（用户后写的为准）。
 * 按第一个 `=` 切，值里再出现 `=` 也留在别名里（别名本身通常不会含 `=`，这样也不会把 `user=foo` 之类的行吃坏）。
 */
export function parseSshAliases(raw: string): Record<string, string> {
  const aliases: Record<string, string> = {};
  const entries = raw
    .split(/\r?\n/)
    .flatMap((line) => line.split(/[,;]/));
  for (const line of entries) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const envId = trimmed.slice(0, eq).trim();
    const alias = trimmed.slice(eq + 1).trim();
    if (!envId || !alias || !SSH_ALIAS_RE.test(alias)) continue;
    aliases[envId] = alias;
  }
  return aliases;
}

/**
 * 从请求头推本机主机名：`x-forwarded-host` 优先（反向代理后面的域名才是用户访问的地址），其次 `host`；
 * 去掉 `:port`，都为空时用 `localhost`。`x-forwarded-host` 可能是代理链（逗号分隔），取第一个。
 */
export function resolveRequestHostname(forwardedHost?: string, host?: string): string {
  const raw = (forwardedHost ?? '').trim() || (host ?? '').trim();
  const first = raw.split(',')[0]?.trim() ?? '';
  if (!first) return 'localhost';
  // IPv6 字面量 `[::1]:3210`：端口在 `]` 后面，不能按最后一个 `:` 切。
  if (first.startsWith('[')) {
    const end = first.indexOf(']');
    if (end > 0) return first.slice(0, end + 1);
  }
  const colon = first.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(first.slice(colon + 1))) return first.slice(0, colon);
  return first;
}

/** 回环地址：用户通过本机 / 端口转发访问 pi-bot 时，`localhost` 拼出来的 target 在对方电脑上连不到。 */
export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (value === 'localhost' || value === '::1' || value === '[::1]') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

/** 本机分支的 SSH 目标：设置里填了就用它，否则用「当前系统用户@用户访问本机时用的主机名」。 */
export function resolveLocalSshTarget(setting: string, user: string, host: string): string {
  const trimmed = setting.trim();
  return trimmed || `${user}@${host}`;
}

export interface EditorLocalInput {
  /** 本次解析出的环境 id（本机为 `local`）。 */
  envId: string;
  /** 展示用的机器名：本机就是这台服务器的 hostname（前端标题里显示它，徽标另写「本机」）。 */
  name: string;
  /** `platform.store.resolveCwd(bot)`：永远是 Bot 自己的私有工作区 `bots/<id>/home`。 */
  cwd: string;
  /** 设置 `editor.localSshTarget`，或「系统用户@请求主机名」。 */
  sshTarget: string;
  /** 请求主机名是回环地址（localhost / 127.0.0.1 / [::1]）：默认 target 在用户本机连不到。 */
  loopbackHost?: boolean;
  /** 设置里显式填了 `editor.localSshTarget`（填了就不必再提醒）。 */
  explicitSshTarget?: boolean;
  /**
   * 调用方显式给的分享路径（聊天里的工作区卡片）：给了就**用它**，不再用 Bot 的私有工作区。
   * 路径与存在性校验在路由里（`checkSharePath` + 本机目录检查），这里只认字符串。
   */
  sharedPath?: string;
}

/**
 * 本机分支：默认路径是 Bot 的 cwd（本机唯一的工作区来源 = Bot 自己的私有工作区），永远不需要别名。
 * 只有聊天里的工作区卡片会显式给一条 `sharedPath`：那是用户在看的**某个具体目录**，可以在私有工作区之外，
 * 此时 `pathSource` 是 `shared-path`。没有「挂载外部工作目录」这一说。
 */
export function localEditorTarget(input: EditorLocalInput): EditorOpenTarget {
  const shared = input.sharedPath?.trim() ?? '';
  const path = shared || input.cwd;
  return {
    env: { id: input.envId, name: input.name, isLocal: true, cwd: input.cwd },
    path,
    pathSource: shared ? 'shared-path' : 'bot-home',
    sshTarget: input.sshTarget,
    vscodeUri: buildVscodeRemoteUri(input.sshTarget, path),
    requiresAlias: false,
    hint: input.loopbackHost && !input.explicitSshTarget ? LOOPBACK_HINT : null,
  };
}

export interface EditorRemoteInput {
  /** `getEnvironment(envId)` 拿到的远程机器配置；`identityFile` 只参与 `requiresAlias` 判断。 */
  env: RemoteEnvironmentConfig;
  /** 设置 `editor.sshAliases` 里这台机器的别名；没配就不传。 */
  alias?: string;
  /** 调用方显式给的分享路径（聊天里的工作区卡片）：给了就用它，`pathSource` 变成 `shared-path`。 */
  sharedPath?: string;
}

/**
 * 远程分支：路径固定是环境的 `cwd`。`sshTarget` 优先用用户配的别名，否则 `user@host`；
 * 非 22 端口或带独立密钥又没别名时，用户本机的 ssh config 必须自己补一条，否则 Remote-SSH 连不上，
 * 所以标 `requiresAlias` 并给一句可操作的话。
 */
export function remoteEditorTarget(input: EditorRemoteInput): EditorOpenTarget {
  const { env } = input;
  const rawAlias = input.alias?.trim() ?? '';
  // 别名会直接拼进 URI：带空格 / `/` / `#` / `?` 的别名会让链接指错机器或指错目录，一律回退到 `user@host`。
  const alias = SSH_ALIAS_RE.test(rawAlias) ? rawAlias : '';
  const sshTarget = alias || `${env.user}@${env.host}`;
  const requiresAlias = !alias && (env.port !== 22 || Boolean(env.identityFile));
  const shared = input.sharedPath?.trim() ?? '';
  const path = shared || env.cwd;
  return {
    env: {
      id: env.id,
      name: env.name,
      isLocal: false,
      host: env.host,
      port: env.port,
      user: env.user,
      cwd: env.cwd,
    },
    path,
    pathSource: shared ? 'shared-path' : 'env-cwd',
    sshTarget,
    vscodeUri: buildVscodeRemoteUri(sshTarget, path),
    requiresAlias,
    hint: requiresAlias ? ALIAS_HINT : null,
  };
}
