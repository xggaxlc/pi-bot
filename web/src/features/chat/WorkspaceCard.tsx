/**
 * 聊天里的「工作区」卡片（`app.workspace-share` → `role: 'workspace-card'`，V-1）。
 *
 * 这张卡只做一件事：把「刚才那个目录」交给用户的编辑器。三处容易写错的地方：
 *
 * 1. **链接只有一个来源**：`vscode://` 一律由 `GET /api/editor/target?path=…&envId=…` 现算（与工作台「工作区」区
 *    同一条后端逻辑，本机 / 远程、ssh 别名、提示都由后端给），前端只把 `vscodeUri` 交给浏览器。这里不拼协议、
 *    也不按字符串猜「本机还是远程」。
 * 2. **点一次只发一次请求**：取数放在点击里（不在挂载时），在飞时按钮禁用；失败留在卡片内显示服务端原话
 *    （目录不存在 / 环境停用 / 连不上），不写假链接、不弹窗。
 * 3. **手机优先复制**：`vscode://` 在手机上打不开，触摸 / 窄屏按 `resolveProjectOpenMode` 退化成「复制路径」
 *    （与工作台「工作区」区同一个判定与同一句提示）。
 *
 * 结构分两层：`WorkspaceCardView` 是纯展示（SSR 可直接渲染、用例断言文案与按钮），`WorkspaceCard` 是容器
 * （取数、剪贴板、状态机）。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, FolderGit2 } from 'lucide-react';
import type { EditorOpenTarget, ThreadEntry } from '../../types';
import {
  copyProjectLink,
  DEFAULT_ALIAS_HINT,
  editorTargetErrorMessage,
  fetchEditorTarget,
  openEditorUri,
  resolveProjectOpenMode,
} from '../../lib/api';

/** 触摸 / 窄屏时主按钮改成复制，旁边这句说明为什么。 */
export const WORKSPACE_CARD_MOBILE_HINT = '手机请复制路径到电脑打开';
/** 复制成功 / 失败的反馈保留多久（与工作台「工作区」区同一个节奏）。 */
export const WORKSPACE_CARD_COPY_FEEDBACK_MS = 1500;
/** 卡片抬头。 */
export const WORKSPACE_CARD_TITLE = '工作区';

/** 打开按钮的四种形态：还没点 / 正在取链接 / 打开失败（服务端原话）。 */
export type WorkspaceOpenState = { status: 'idle' } | { status: 'opening' } | { status: 'error'; message: string };

/**
 * 环境徽标：优先用写作时捕获的环境名（远程机器名），没有就退回 id；`local` / 空串都算本机
 * （与后端 `isLocalEnvId` 同一口径）。裸 id（`env-3f9a`）不该出现在用户眼前。
 */
export function workspaceEnvLabel(envId: string | undefined, envName?: string | null): string {
  const name = (envName ?? '').trim();
  if (name) return name;
  const value = (envId ?? '').trim();
  return !value || value === 'local' ? '本机' : value;
}

/** 唤起失败时的原话（浏览器不认 `vscode://` 协议处理器时不会报错，只会「点了没反应」）。 */
export const WORKSPACE_LAUNCH_FAILED =
  '没能唤起 VS Code：请先安装 VS Code 并允许浏览器打开 vscode:// 链接，或复制路径手动打开。';

function readViewportWidth(): number | undefined {
  if (typeof window === 'undefined') return undefined;
  const width = window.innerWidth;
  return typeof width === 'number' && Number.isFinite(width) ? width : undefined;
}

function detectCoarsePointer(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.matchMedia?.('(pointer: coarse)')?.matches === true;
  } catch {
    return false;
  }
}

/** 只在浏览器里跟踪「是否该退化成复制」：窗口尺寸变了（含手机转向）重新算一次。 */
function useCopyOnlyMode(forced: boolean): boolean {
  const [copyOnly, setCopyOnly] = useState<boolean>(
    () => forced || resolveProjectOpenMode({ touch: detectCoarsePointer(), width: readViewportWidth() }) === 'copy',
  );

  useEffect(() => {
    if (forced || typeof window === 'undefined') return undefined;
    const sync = () => {
      setCopyOnly(resolveProjectOpenMode({ touch: detectCoarsePointer(), width: readViewportWidth() }) === 'copy');
    };
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, [forced]);

  return forced || copyOnly;
}

/**
 * 一次「打开」的完整过程：取链接 → 交给浏览器 → 算提示。
 *
 * 抽成纯函数是为了能直接钉住三件事（容器层拿到 DOM 才能测，代价太大）：**一次点击只发一次请求**、
 * 请求里带的是**分享时捕获的 `envId`**（不是当前会话 / Bot 默认环境）、失败时拿到的是服务端原话。
 * 对象的形状也刻意与 `fetchEditorTarget` / `openEditorUri` 一致，容器默认真身、测试注入假实现。
 */
export interface WorkspaceOpenOutcome {
  state: WorkspaceOpenState;
  /** 后端给的提示（`requiresAlias` 或 `hint`）；没有就不显示。 */
  hint?: string;
}

export async function openWorkspaceTarget(
  request: { botId: string; path: string; envId: string },
  deps: { fetchTarget?: typeof fetchEditorTarget; openUri?: (uri: string) => boolean } = {},
): Promise<WorkspaceOpenOutcome> {
  const fetchTarget = deps.fetchTarget ?? fetchEditorTarget;
  const openUri = deps.openUri ?? openEditorUri;
  let target: EditorOpenTarget;
  try {
    target = await fetchTarget(request);
  } catch (error) {
    return { state: { status: 'error', message: editorTargetErrorMessage(error) } };
  }
  const hint = workspaceTargetHint(target);
  // 打开失败（浏览器不认协议处理器）也要说清，不能「点了没反应」。
  return { state: openUri(target.vscodeUri) ? { status: 'idle' } : { status: 'error', message: WORKSPACE_LAUNCH_FAILED }, ...(hint ? { hint } : {}) };
}

/** 提示条该说什么：与工作台「工作区」区同一条口径（`requiresAlias` 或后端 `hint` 才有条）。 */
export function workspaceTargetHint(target: EditorOpenTarget | null | undefined): string | null {
  if (!target) return null;
  const hint = typeof target.hint === 'string' ? target.hint.trim() : '';
  if (!target.requiresAlias && !hint) return null;
  return hint || DEFAULT_ALIAS_HINT;
}

export interface WorkspaceCardViewProps {
  path: string;
  note?: string;
  envId?: string;
  /** 环境显示名（远程机器名）；本机 / 缺省时按 `envId` 画「本机」。 */
  envName?: string;
  /** 后端给的黄色提示条（要配 ssh 别名之类）；容器取到 target 之后才可能有。 */
  hint?: string;
  /** 打开按钮的状态（容器持有；纯展示只看它画什么）。 */
  openState?: WorkspaceOpenState;
  /** 剪贴板反馈。 */
  copied?: boolean;
  copyFailed?: boolean;
  /** 触摸 / 窄屏：主按钮改成「复制路径」。 */
  copyOnly?: boolean;
  onOpen?: () => void;
  onCopy?: () => void;
}

/**
 * 纯展示层：路径（等宽、可选中、可换行）、备注、两个按钮、失败原话。
 *
 * 路径用 `<code>` 而不是 `<input readonly>`：手机长按可直接选中复制，桌面另有「复制路径」按钮。
 */
export const WorkspaceCardView: React.FC<WorkspaceCardViewProps> = ({
  path,
  note,
  envId,
  envName,
  hint,
  openState = { status: 'idle' },
  copied = false,
  copyFailed = false,
  copyOnly = false,
  onOpen,
  onCopy,
}) => {
  const opening = openState.status === 'opening';
  const errorMessage = openState.status === 'error' ? openState.message : '';

  return (
    <div className="my-2 pl-11 flex justify-start max-w-full min-w-0" data-workspace-card="">
      <div className="w-full max-w-xl min-w-0 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-xs overflow-hidden">
        <div className="flex items-center gap-1.5 px-3 pt-2 text-[11px] text-[var(--text-muted)]">
          <FolderGit2 className="w-3.5 h-3.5 shrink-0" />
          <span className="font-medium text-[var(--text-primary)]">{WORKSPACE_CARD_TITLE}</span>
          <span
            className="inline-flex items-center px-1 py-0 rounded-full text-[9px] font-medium border border-[var(--border-subtle)] text-[var(--text-muted)]"
            data-workspace-env=""
          >
            {workspaceEnvLabel(envId, envName)}
          </span>
        </div>

        <div className="px-3 pt-1.5 space-y-1.5">
          <code className="block font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] break-all whitespace-pre-wrap [overflow-wrap:anywhere]">
            {path}
          </code>
          {note ? (
            <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words">
              {note}
            </p>
          ) : null}
        </div>

        <div className="px-3 py-2 space-y-1.5">
          <div className="flex items-center gap-1.5">
            {copyOnly ? (
              <button
                type="button"
                onClick={onCopy}
                data-ui="workspace-copy"
                className="w-full inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-sm)] border border-[color-mix(in_srgb,var(--accent-brand)_28%,transparent)] text-[11px] font-medium bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill,var(--accent-brand))] hover:bg-[var(--accent-brand-fill,var(--accent-brand))] hover:text-[var(--accent-brand-fg)] hover:border-transparent transition-colors cursor-pointer"
              >
                {copied ? <Check className="w-3 h-3 shrink-0" /> : <Copy className="w-3 h-3 shrink-0" />}
                <span>{copied ? '已复制' : '复制路径'}</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={onOpen}
                  disabled={opening}
                  data-ui="workspace-open"
                  className="flex-1 min-w-0 inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-sm)] border border-[color-mix(in_srgb,var(--accent-brand)_28%,transparent)] text-[11px] font-medium bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill,var(--accent-brand))] hover:bg-[var(--accent-brand-fill,var(--accent-brand))] hover:text-[var(--accent-brand-fg)] hover:border-transparent transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-default"
                >
                  <ExternalLink className="w-3 h-3 shrink-0" />
                  <span className="truncate">{opening ? '正在获取链接…' : '在 VS Code 中打开'}</span>
                </button>
                <button
                  type="button"
                  onClick={onCopy}
                  data-ui="workspace-copy"
                  className="shrink-0 inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11px] font-medium text-[var(--text-primary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-active)] hover:border-[var(--border-strong)] transition-colors cursor-pointer whitespace-nowrap"
                >
                  {copied ? <Check className="w-3 h-3 shrink-0 text-emerald-500" /> : <Copy className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />}
                  <span>{copied ? '已复制' : '复制路径'}</span>
                </button>
              </>
            )}
          </div>

          {copyOnly ? (
            <p data-ui="workspace-mobile-hint" className="text-[10px] text-[var(--text-muted)] leading-relaxed">
              {WORKSPACE_CARD_MOBILE_HINT}
            </p>
          ) : null}

          {/* 后端的提示（通常是「这台机器还没配 ssh 别名」）：与工作台「工作区」区同一句话。 */}
          {hint ? (
            <p data-ui="workspace-alias-hint" className="text-[10px] text-amber-700 dark:text-amber-300 leading-relaxed break-words">
              {hint}
            </p>
          ) : null}

          {/* 失败原话（目录不存在 / 环境停用 / 连不上）：留在卡片里，不写假链接、不弹原生弹窗。 */}
          {errorMessage ? (
            <p data-ui="workspace-open-error" className="text-[10.5px] text-rose-600 dark:text-rose-400 leading-relaxed break-words">
              {errorMessage}
            </p>
          ) : null}
          {copyFailed ? (
            <p data-ui="workspace-copy-fallback" className="text-[10px] text-amber-700 dark:text-amber-300 leading-relaxed">
              自动复制失败，请长按或手动选中上面的路径复制
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
};

export interface WorkspaceCardProps {
  entry: ThreadEntry;
  /** 测试注入：强制移动端形态（默认按 `(pointer: coarse)` / 视口宽度判）。 */
  forceCopyOnly?: boolean;
  /** 测试注入：默认走真实接口。 */
  fetchTarget?: typeof fetchEditorTarget;
  /** 测试注入：默认 `window.location.href = uri`。 */
  openUri?: (uri: string) => boolean;
}

/**
 * 容器层：状态机 + 取数 + 剪贴板。
 *
 * 取数只在点击时发生：卡片是聊天记录的一部分，滚动过去不该给服务端打一次请求；失败也只在用户点了之后才有意义。
 */
export const WorkspaceCard: React.FC<WorkspaceCardProps> = ({
  entry,
  forceCopyOnly = false,
  fetchTarget = fetchEditorTarget,
  openUri = openEditorUri,
}) => {
  const workspace = entry.workspace;
  const [openState, setOpenState] = useState<WorkspaceOpenState>({ status: 'idle' });
  const [hint, setHint] = useState('');
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyOnly = useCopyOnlyMode(forceCopyOnly);
  const timersRef = useRef<{ copy: ReturnType<typeof setTimeout> | null }>({ copy: null });

  useEffect(
    () => () => {
      if (timersRef.current.copy) clearTimeout(timersRef.current.copy);
    },
    [],
  );

  const onOpen = useCallback(() => {
    if (!workspace) return;
    setOpenState({ status: 'opening' });
    // 一次点击一次请求（按钮在飞时禁用）。`envId` 用分享时捕获的值：改过 Bot 默认环境也不该打开错机器。
    void openWorkspaceTarget(
      { botId: workspace.botId, path: workspace.path, envId: workspace.envId },
      { fetchTarget, openUri },
    ).then((outcome) => {
      setOpenState(outcome.state);
      setHint(outcome.hint ?? '');
    });
  }, [fetchTarget, openUri, workspace]);

  const onCopy = useCallback(() => {
    if (!workspace) return;
    void copyProjectLink(workspace.path).then((ok) => {
      setCopied(ok);
      setCopyFailed(!ok);
      if (timersRef.current.copy) clearTimeout(timersRef.current.copy);
      timersRef.current.copy = setTimeout(() => {
        setCopied(false);
        setCopyFailed(false);
      }, WORKSPACE_CARD_COPY_FEEDBACK_MS);
    });
  }, [workspace]);

  if (!workspace) return null;

  return (
    <WorkspaceCardView
      path={workspace.path}
      note={workspace.note}
      envId={workspace.envId}
      envName={workspace.envName}
      hint={hint}
      openState={openState}
      copied={copied}
      copyFailed={copyFailed}
      copyOnly={copyOnly}
      onOpen={onOpen}
      onCopy={onCopy}
    />
  );
};
