import type { EditorOpenTarget } from '../../types';
import { api } from './client';
import { t } from '../i18n';

/**
 * 「工作区」区与命令面板「在 VS Code 中打开当前工作区」的取数与跳转（同目录其它 `api/*` 的写法：薄封装 + JSDoc）。
 *
 * 业务口径全在后端（`GET /api/editor/target`）：路径怎么选（bot-home → env-cwd）、`vscodeUri`
 * 怎么拼，前端都不重算 —— 前端只把 `vscodeUri` 交给浏览器。
 *
 * 这个模块同时是这条链路上**用户可见文案的唯一来源**：目录来源怎么说、失败怎么说、404 算空态还是错误，
 * 工作台「工作区」区与命令面板都从这里取（同一个 404 不许在两处说成两种话）。
 */

export interface EditorTargetQuery {
  botId: string;
  /** 当前会话（可选）：后端据此判断这个 Bot 实际跑在哪个环境里。 */
  conversationId?: string | null;
  /**
   * 要打开的**分享路径**（可选，绝对路径）：聊天里的工作区卡片用它。给了它就不再打开 Bot 私有工作区 ——
   * 后端把 `pathSource` 标成 `shared-path`，并在本机校验目录存在。
   */
  path?: string | null;
  /** 分享时捕获的运行环境（可选）：给了就用它，不再按会话 / Bot 默认环境推。 */
  envId?: string | null;
  signal?: AbortSignal;
}

/** `GET /api/editor/target` 的路径（含查询串）。抽出来是为了让「参数怎么编码」可被单测钉住。 */
export function editorTargetPath(
  query: Pick<EditorTargetQuery, 'botId' | 'conversationId' | 'path' | 'envId'>,
): string {
  const params = new URLSearchParams();
  params.set('botId', query.botId);
  const conversationId = query.conversationId?.trim();
  if (conversationId) params.set('conversationId', conversationId);
  // 分享路径原样交给 `URLSearchParams`：空格、中文、`#`、`?`、`%` 都由它转义（手拼会把 `#` 当 fragment，
  // 路径被截断、打开到上层目录）。
  const path = query.path?.trim();
  if (path) params.set('path', path);
  const envId = query.envId?.trim();
  if (envId) params.set('envId', envId);
  return `/api/editor/target?${params.toString()}`;
}

/**
 * 读当前 Bot 在它运行环境里的工作区目录。
 *
 * 404 有两种（`Bot 不存在` / `运行环境不存在或已停用`），文案由服务端定；调用方按 404 走「当前没有可打开的工作区目录」
 * 空态，别的错走「读取失败 + 重试」—— 判定只在 `classifyProjectLoadError` 一处。
 */
export function fetchEditorTarget(query: EditorTargetQuery): Promise<EditorOpenTarget> {
  return api<EditorOpenTarget>(editorTargetPath(query), { signal: query.signal });
}

/** 没有可打开目录时的抬头（工作台空态与命令面板提示共用同一句）。 */
export const PROJECT_UNSUPPORTED_TEXT = '当前没有可打开的工作区目录';

/**
 * 取数失败归一：404 是「没有这个 Bot / 环境」→ 空态；其它（5xx、断网、超时）→ 错误态 + 重试。
 * 文案用服务端原话（`Bot 不存在` / `运行环境不存在或已停用`），前端只补「读取失败」这层抬头；
 * `TypeError` 是 `fetch` 连不上（断网 / 服务没起），不给用户看 `Failed to fetch`。
 */
export function classifyProjectLoadError(error: unknown): { status: 'empty' | 'error'; message: string } {
  const status =
    typeof (error as { status?: unknown } | null)?.status === 'number' ? (error as { status: number }).status : 0;
  return { status: status === 404 ? 'empty' : 'error', message: editorTargetErrorMessage(error) };
}

/**
 * 取数失败给用户看的一句话：服务端原话优先（`Bot 不存在` / `运行环境不存在或已停用`），
 * `fetch` 连不上（`TypeError`，断网 / 服务没起）翻成中文，绝不空着。
 * 工作台「工作区」区与命令面板的失败提示共用这一句（不在两处各写一套翻译）。
 */
export function editorTargetErrorMessage(error: unknown): string {
  if (error instanceof TypeError) return t('dialogs.editor.networkError');
  if (error instanceof Error && error.message) return error.message;
  return t('dialogs.editor.loadFailed');
}

/**
 * `pathSource` 的用户可见说法（两个值一个来源）：工作台「工作区」区路径下方的小字、命令面板打开成功后的提示都用它，
 * 不在两处各写一套中文（否则以后加一个来源值必然漏一处）。
 *
 * 本机只有一种来源：Bot 自己的私有工作区（`bots/<id>/home`）—— 没有「挂载外部工作目录」这回事了。
 */
export const PROJECT_PATH_SOURCE_LABELS: Record<EditorOpenTarget['pathSource'], string> = {
  'bot-home': 'Bot 私有工作区',
  'env-cwd': '运行环境默认目录',
  'shared-path': '分享的目录',
};

/** 目录来源的一句话；缺值（老接口 / 测试桩）时给空串，调用方不显示这一行。 */
export function getProjectUnsupportedText(): string {
  return t('dialogs.editor.unsupported');
}

export function projectPathSourceLabel(source: EditorOpenTarget['pathSource'] | null | undefined): string {
  if (source === 'bot-home') return t('dialogs.editor.sourceBotHome');
  if (source === 'env-cwd') return t('dialogs.editor.sourceEnvCwd');
  if (source === 'shared-path') return t('dialogs.editor.sourceSharedPath');
  return '';
}

/** 命令面板入口的底部提示留多久：失败 6s（够看清原因），成功 1.5s（只是确认一下，不挡后续操作）。 */
export const VSCODE_OPEN_NOTICE_MS = { error: 6000, info: 1500 } as const;

/** 命令面板入口打开成功的那一句（含目录来源，和「工作区」区路径下方那行同源）。 */
export function vscodeOpenSuccessText(source: EditorOpenTarget['pathSource'] | null | undefined): string {
  const label = projectPathSourceLabel(source);
  return label ? t('dialogs.editor.openedWith', { label }) : t('dialogs.editor.opened');
}

/**
 * 命令面板入口失败的那一句：404 说成和「工作区」区空态一样的话（同一个 404 两处不许两种呈现），
 * 其余才说「无法在 VS Code 中打开工作区」+ 服务端原话。
 */
export function vscodeOpenFailureText(error: unknown): string {
  const result = classifyProjectLoadError(error);
  if (result.status === 'empty') {
    const base = getProjectUnsupportedText();
    return result.message ? `${base}：${result.message}` : base;
  }
  return t('dialogs.editor.openFailed', { reason: result.message });
}

/** 只认 `vscode:` 协议：别的 scheme（`http:` / `javascript:` / 相对路径）一律不交给 `location.href`。 */
const VSCODE_URI_PATTERN = /^vscode:\/\//i;

/**
 * 用系统里注册的 VS Code 打开这条 `vscode://` 链接。
 *
 * 只改 `window.location.href`：不用 `window.open` / `target="_blank"`，也不进 iframe —— 浏览器把自定义协议交给
 * 系统处理器（VS Code）就够了，多开一个标签页只会留下一个空白页。`/^vscode:\/\//i` 之外的 uri 不跳（守卫）。
 * SSR 下（没有 `window`）安静返回 `false`。
 *
 * 返回 `false` 表示「这次没跳」（服务端渲染 / 空 uri / 协议不对），不代表 VS Code 一定起来了：协议拉起是异步的，
 * 浏览器不会回报结果，所以 UI 只说「已尝试唤起…」。
 */
export function openEditorUri(
  uri: string,
  target: { href: string } | undefined = typeof window !== 'undefined' ? window.location : undefined,
): boolean {
  if (!uri || !target) return false;
  if (!VSCODE_URI_PATTERN.test(uri.trim())) return false;
  target.href = uri;
  return true;
}

/** 窄于这个宽度就按移动端出（主按钮改为复制）。工作台「工作区」区与命令面板共用这一个阈值。 */
export const PROJECT_COMPACT_WIDTH = 640;

/**
 * 主按钮该「直接打开」还是「只给复制」：触摸设备或窄屏一律复制（手机点 `vscode://` 打不开）。
 * 命令面板与工作台「工作区」区走同一个判定，免得手机上一边降级一边误报「已打开」。
 */
export function resolveProjectOpenMode(options: { touch?: boolean; width?: number } = {}): 'open' | 'copy' {
  if (options.touch) return 'copy';
  if (typeof options.width === 'number' && Number.isFinite(options.width) && options.width > 0) {
    return options.width < PROJECT_COMPACT_WIDTH ? 'copy' : 'open';
  }
  return 'open';
}

/**
 * 写剪贴板：先 `navigator.clipboard`，失败再退回 `document.execCommand('copy')`（老浏览器 / 非安全上下文）。
 * 仍失败就返回 `false`，由调用方把链接摊出来让用户手动复制 —— 不弹浏览器原生弹窗。
 */
export async function copyProjectLink(uri: string): Promise<boolean> {
  if (!uri) return false;

  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  try {
    if (nav?.clipboard?.writeText) {
      await nav.clipboard.writeText(uri);
      return true;
    }
  } catch {
    // 继续走 execCommand 兜底
  }

  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  try {
    const area = document.createElement('textarea');
    area.value = uri;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
