/**
 * 「聊天里的工作区卡片」的契约：`share_workspace` → `app.workspace-share` entry → `role: 'workspace-card'`。
 *
 * 卡片只描述**打开了什么**（机器 + 绝对路径 + 一句备注），不描述怎么打开：链接一律由
 * `GET /api/editor/target?path=…&envId=…` 现算（和「工作区」区同一条后端逻辑），前端不拼 `vscode://`。
 *
 * 两条不变量：
 *   1. **只显示**：entry 是 `type: 'write'`（无 `model` / `head`），路径不进模型上下文；
 *   2. **路径可以在这个 Bot 的私有目录之外**（用户让 Bot 去别的项目改代码），所以这里既不是工作目录、
 *      也不参与 `resolveCwd`；平台不读目录内容，只记字符串。
 */

/** `app.workspace-share` 的 `data`（写入时的形状，只读于投影）。 */
export interface WorkspaceShareEntryData {
  /** 分享的 Bot：卡片只出现在它的主对话里，打开链接时也用它当 `botId`。 */
  botId: string;
  /** 分享时捕获的运行环境（`local` 或环境 id）：用户之后改 Bot 默认环境也不影响这张卡。 */
  envId: string;
  /** 环境显示名（远程机器名；本机省略）。卡片徽标用它，不拿裸 id 给用户看。 */
  envName?: string;
  /** 目标机器上的绝对路径（POSIX `/…`，远程也接受 Windows `C:\…`）。 */
  path: string;
  /** 一句备注（≤200 字），空则不带这个键。 */
  note?: string;
  /** 写入时间（ms）。 */
  at: number;
}

/** 投影给前端的字段（`at` 已由 `ThreadEntry.ts` 承载，这里不重复）。 */
export interface WorkspaceShareView {
  botId: string;
  envId: string;
  /** 远程机器名（写作时捕获）；本机 / 旧数据没有这个键，前端按「本机」画。 */
  envName?: string;
  path: string;
  note?: string;
}
