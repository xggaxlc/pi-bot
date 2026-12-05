/**
 * 「用 VS Code 打开项目」的目标解析：纯函数，路由（`src/routes/editor.ts`）与单测共用。
 *
 * 这里只做三件事，都不碰文件系统、不连网：
 *   1. 把「本机 / 远程」两条分支折叠成同一个 `EditorOpenTarget`（路径、路径来源、SSH 目标）；
 *   2. 构造 VS Code Remote-SSH 的 URI（逐段编码，`/` 保留）；
 *   3. 从请求头推本机主机名。
 *
 * 不再有「别名 / 需要配 ssh config」这类分支（2026-12-05）：卡片只负责把目录交给编辑器，
 * 连接方式统一是 `user@host`，由用户自己的 ssh config / VS Code 处理。
 *
 * 不变量：结果里不出现 `identityFile`、密钥、known_hosts。
 */
import type { EditorOpenTarget } from '../contracts/editor.js';
import type { RemoteEnvironmentConfig } from '../contracts/environments.js';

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

export interface EditorLocalInput {
  /** 本次解析出的环境 id（本机为 `local`）。 */
  envId: string;
  /** 展示用的机器名：本机就是这台服务器的 hostname（前端标题里显示它，徽标另写「本机」）。 */
  name: string;
  /** `platform.store.resolveCwd(bot)`：永远是 Bot 自己的私有工作区 `bots/<id>/home`。 */
  cwd: string;
  /** `系统用户@请求主机名`。 */
  sshTarget: string;
  /**
   * 调用方显式给的分享路径（聊天里的工作区卡片）：给了就**用它**，不再用 Bot 的私有工作区。
   * 路径与存在性校验在路由里（`checkSharePath` + 本机目录检查），这里只认字符串。
   */
  sharedPath?: string;
}

/**
 * 本机分支：默认路径是 Bot 的 cwd（本机唯一的工作区来源 = Bot 自己的私有工作区）。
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
  };
}

export interface EditorRemoteInput {
  /** `getEnvironment(envId)` 拿到的远程机器配置。 */
  env: RemoteEnvironmentConfig;
  /** 调用方显式给的分享路径（聊天里的工作区卡片）：给了就用它，`pathSource` 变成 `shared-path`。 */
  sharedPath?: string;
}

/**
 * 远程分支：路径固定是环境的 `cwd`（或分享时给的绝对路径），SSH 目标固定是 `user@host`。
 * 端口与密钥由用户自己的 ssh config 决定，这里不做判断、也不提示。
 */
export function remoteEditorTarget(input: EditorRemoteInput): EditorOpenTarget {
  const { env } = input;
  const sshTarget = `${env.user}@${env.host}`;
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
  };
}
