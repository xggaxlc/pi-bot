/**
 * 「在工作台一键用 VS Code 打开项目」的响应契约（`GET /api/editor/target`）。
 *
 * 只描述**要打开什么**，不描述怎么打开：本机与远程机器共用一种形状，前端只认
 * `vscodeUri` 改 `window.location.href` 交给系统协议处理器（不开新标签，避免留下空白页），其余字段用于展示与解释失败原因。
 *
 * **不得携带敏感字段**：`identityFile` 路径、密钥、known_hosts 一律不进这个结构，
 * `host` / `port` / `user` / `cwd` 可以（它们本来就在环境设置页可见）。
 */
export interface EditorOpenTarget {
  env: { id: string; name: string; isLocal: boolean; host?: string; port?: number; user?: string; cwd?: string };
  /** 要打开的目录（该机器上的绝对路径） */
  path: string;
  /** workspace = Bot 挂载的工作目录；bot-home = Bot 独立主目录；env-cwd = 远程环境默认目录 */
  pathSource: 'workspace' | 'bot-home' | 'env-cwd';
  /** 交给 VSCode 的 SSH 目标：user@host 或用户本机 ssh config 别名 */
  sshTarget: string;
  /** 浏览器可直接打开的 URI */
  vscodeUri: string;
  /** true = 端口非 22 或使用独立密钥，用户本机 ssh config 必须有别名，否则连不上 */
  requiresAlias: boolean;
  /** 需要用户处理的说明；正常为 null */
  hint: string | null;
}
