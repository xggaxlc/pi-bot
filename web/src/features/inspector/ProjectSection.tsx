import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy, ExternalLink, FolderGit2, FolderOpen, RefreshCw } from 'lucide-react';
import type { EditorOpenTarget } from '../../types';
import {
  classifyProjectLoadError,
  copyProjectLink,
  fetchEditorTarget,
  openEditorUri,
  projectPathSourceLabel,
  PROJECT_COMPACT_WIDTH,
  PROJECT_UNSUPPORTED_TEXT,
  resolveProjectOpenMode,
} from '../../lib/api';
import { InspectorSection } from './InspectorSection';

// 失败判定 / 空态抬头 / 打开方式 / 复制都已收进 `lib/api/editor.ts`（与 `App.tsx` 的命令面板共用一份），
// 这里 re-export 保持既有 import（测试与调用方）不断。
export {
  classifyProjectLoadError,
  copyProjectLink,
  PROJECT_COMPACT_WIDTH,
  PROJECT_UNSUPPORTED_TEXT,
  resolveProjectOpenMode,
};

/**
 * 工作台「项目」区：当前 Bot 在**当前运行环境**里的项目目录，一键交给本机 VS Code（Remote-SSH）。
 *
 * 三条纪律：
 * 1. **路径与链接只有一个来源**：`path` / `vscodeUri` / `hint` 全部来自 `GET /api/editor/target`（后端算）。
 *    这里不拼 `vscode://`、不猜 ssh 别名、不按字符串推断「本机还是远程」—— 只看 `env.isLocal`。
 * 2. **点一次只发一次请求**：取数只在挂载、`botId` / `conversationId` / `refetchKey` 变、或用户点「重试」时发（重试与首屏
 *    共用带请求序号 + `AbortController` 的那一条路径）；主按钮只做 `window.location.href = vscodeUri`
 *    （不开新标签、不进 iframe），复制只写剪贴板。
 * 3. **SSR 安全**：`window` / `navigator` 一律先判空；服务端渲染按「桌面 + 加载中/空态」出，不抛错。
 *
 * 结构分两层：`ProjectSection`（容器：取数、剪贴板、1.5s 反馈）与 `ProjectSectionView`（纯展示，SSR 可直接渲染）。
 * 拆开是因为本仓库没有 jsdom，`renderToStaticMarkup` 不跑 effect —— 要断言就绪/错误/空态只能渲染纯展示层。
 */

export const PROJECT_SECTION_ID = 'project';
/** 没选中 Bot 时的原因。 */
export const PROJECT_NO_BOT_REASON = '还没有选中智能体';
/** 触摸设备 / 窄屏时主按钮改成复制，旁边这句说明为什么。 */
export const MOBILE_COPY_HINT = '手机请复制链接到电脑打开';
/** 后端只说「要配别名」但没给 `hint` 时的默认句。 */
export const DEFAULT_ALIAS_HINT =
  '这台机器还没配 SSH 别名：先在 ~/.ssh/config 里给它加一个 Host 别名，VS Code 才能连上。';
/** 点完主按钮后「已尝试唤起…」保留多久（协议拉起是异步的，浏览器不会回报）。 */
export const LAUNCH_FEEDBACK_MS = 1500;
/** 复制成功/失败的反馈保留多久。 */
export const COPY_FEEDBACK_MS = 1500;
/** 这一块的四种形态。`empty` 与 `error` 的区别：前者是「本来就没有」，后者是「这次没读到，可以重试」。 */
export type ProjectLoadState =
  | { status: 'loading' }
  | { status: 'ready'; target: EditorOpenTarget }
  | { status: 'empty'; message: string }
  | { status: 'error'; message: string };

/** 环境徽标文案：只认 `env.isLocal`，不按 host 字符串猜。 */
export function projectEnvBadge(env: EditorOpenTarget['env']): '本机' | '远程' {
  return env.isLocal ? '本机' : '远程';
}

/** 黄色提示条该显示什么：`requiresAlias` 或后端给了 `hint` 才有条；没有 hint 时用默认句。 */
export function projectAliasHint(target: EditorOpenTarget | null | undefined): string | null {
  if (!target) return null;
  const hint = typeof target.hint === 'string' ? target.hint.trim() : '';
  if (!target.requiresAlias && !hint) return null;
  return hint || DEFAULT_ALIAS_HINT;
}

/**
 * 请求序号守卫：连点「重试」时，先发的那一发的响应不得覆盖后发的（`next()` 之后旧序号一律算作废）。
 * 一个「项目」区实例一个，测试直接驱动它校验先后顺序。
 */
export interface ProjectLoadGuard {
  /** 开一次新请求，返回它的序号（同时把之前所有序号作废）。 */
  next(): number;
  isCurrent(seq: number): boolean;
}

export function createProjectLoadGuard(): ProjectLoadGuard {
  let current = 0;
  return {
    next() {
      current += 1;
      return current;
    },
    isCurrent(seq: number) {
      return seq === current;
    },
  };
}

/** 取数依赖（`ProjectSection` 与测试共用的那一份）。 */
export interface ProjectLoadDeps {
  botId?: string | null;
  conversationId?: string | null;
  /** 卸载 / 切 Bot 时 abort：被 abort 的请求不许再写 UI。 */
  signal?: AbortSignal;
  /** 重试时不切回骨架：错误卡片留在原地，只有按钮变成「重试中…」。 */
  keepState?: boolean;
  fetchTarget: (query: { botId: string; conversationId?: string | null; signal?: AbortSignal }) => Promise<EditorOpenTarget>;
  guard: ProjectLoadGuard;
  onState: (state: ProjectLoadState) => void;
}

/**
 * 发一次取数（首屏、换 Bot / 换会话、点「重试」都走这里）：**请求序号 + AbortSignal 同一套**。
 * 只有当前序号、且没被 abort 的那一发能把结果写进 state —— 连点两次时先发的响应不覆盖后发的。
 * 抽成纯函数是为了在 SSR（不跑 effect）里也能用延迟承诺验证这个顺序。
 */
export function runProjectLoad(deps: ProjectLoadDeps): Promise<void> {
  const { botId, conversationId, signal, keepState = false, fetchTarget, guard, onState } = deps;
  const seq = guard.next();
  const isCurrent = () => guard.isCurrent(seq) && signal?.aborted !== true;

  if (!botId) {
    if (isCurrent()) onState({ status: 'empty', message: PROJECT_NO_BOT_REASON });
    return Promise.resolve();
  }

  if (!keepState) onState({ status: 'loading' });

  return fetchTarget({ botId, conversationId: conversationId ?? null, signal }).then(
    (target) => {
      if (isCurrent()) onState({ status: 'ready', target });
    },
    (error: unknown) => {
      if (!isCurrent()) return;
      const result = classifyProjectLoadError(error);
      onState(
        result.status === 'empty'
          ? { status: 'empty', message: result.message }
          : { status: 'error', message: result.message },
      );
    },
  );
}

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

function envBadgeClass(badge: '本机' | '远程'): string {
  return badge === '本机'
    ? 'inline-flex items-center px-1 py-0 rounded-full text-[9px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25'
    : 'inline-flex items-center px-1 py-0 rounded-full text-[9px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25';
}

function sectionSubtitle(state: ProjectLoadState): React.ReactNode {
  if (state.status === 'ready') {
    const badge = projectEnvBadge(state.target.env);
    return (
      <span className="inline-flex items-center gap-1 min-w-0 max-w-full">
        <span className="truncate">{state.target.env.name}</span>
        <span className={`${envBadgeClass(badge)} whitespace-nowrap shrink-0`} data-ui="project-env-badge">
          {badge}
        </span>
      </span>
    );
  }
  if (state.status === 'loading') return '正在读取当前环境…';
  if (state.status === 'empty') return '没有可用目录';
  return '读取失败';
}

function collapsedSummaryText(state: ProjectLoadState): React.ReactNode {
  if (state.status === 'ready') {
    return <span className="font-mono text-[10px] text-[var(--text-secondary)]">{state.target.path}</span>;
  }
  if (state.status === 'loading') return '读取中…';
  if (state.status === 'empty') return PROJECT_UNSUPPORTED_TEXT;
  return '读取失败';
}

export interface ProjectSectionViewProps {
  state: ProjectLoadState;
  /** 移动端形态：主按钮就是「复制链接」，下面补一句说明。 */
  copyOnly?: boolean;
  /** 刚点过「在 VS Code 中打开」（1.5s 内文案是「已尝试唤起…」）。 */
  launched?: boolean;
  /** 刚复制成功（1.5s 内文案是「已复制」）。 */
  copied?: boolean;
  /** 自动复制失败：把链接摊出来让用户手动复制。 */
  copyFailed?: boolean;
  /** 已点「重试」、请求还在飞：按钮禁用，避免连点打多次。 */
  retrying?: boolean;
  onOpen?: () => void;
  onCopy?: () => void;
  onRetry?: () => void;
  defaultOpen?: boolean;
}

/**
 * 纯展示层（SSR 可渲染）：只看 props 决定画什么，不取数、不读 `window`。
 * 交互状态（`launched` / `copied` / `copyFailed` / `copyOnly`）由容器传进来，测试也直接喂。
 */
export const ProjectSectionView: React.FC<ProjectSectionViewProps> = ({
  state,
  copyOnly = false,
  launched = false,
  copied = false,
  copyFailed = false,
  retrying = false,
  onOpen,
  onCopy,
  onRetry,
  defaultOpen = true,
}) => {
  const target = state.status === 'ready' ? state.target : null;
  const aliasHint = projectAliasHint(target);
  const pathSourceLabel = projectPathSourceLabel(target?.pathSource);

  return (
    <InspectorSection
      id={PROJECT_SECTION_ID}
      icon={FolderGit2}
      title="项目"
      subtitle={sectionSubtitle(state)}
      collapsedSummary={collapsedSummaryText(state)}
      defaultOpen={defaultOpen}
    >
      {state.status === 'loading' ? (
        <div
          data-ui="project-loading"
          role="status"
          aria-busy="true"
          aria-label="正在读取项目目录"
          className="space-y-2"
        >
          <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 space-y-1.5">
            <div className="h-3.5 w-4/5 rounded-[var(--radius-xs)] bg-[var(--bg-surface-2)] animate-pulse" />
            <div className="h-3 w-2/5 rounded-[var(--radius-xs)] bg-[var(--bg-surface-2)] animate-pulse" />
          </div>
          <div className="flex items-center gap-1.5">
            <div className="h-7 flex-1 rounded-[var(--radius-sm)] bg-[var(--bg-surface-2)] animate-pulse" />
            <div className="h-7 w-20 rounded-[var(--radius-sm)] bg-[var(--bg-surface-2)] animate-pulse" />
          </div>
        </div>
      ) : null}

      {state.status === 'empty' ? (
        <div data-ui="project-empty" className="space-y-1 py-0.5">
          <p className="text-[11px] font-medium text-[var(--text-secondary)]">{PROJECT_UNSUPPORTED_TEXT}</p>
          {state.message ? (
            <p className="text-[10.5px] text-[var(--text-muted)] leading-relaxed break-words">{state.message}</p>
          ) : null}
        </div>
      ) : null}

      {state.status === 'error' ? (
        <div
          data-ui="project-error"
          role="alert"
          className="flex items-start justify-between gap-2 rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-2"
        >
          <div className="min-w-0">
            <p className="text-[11px] font-medium text-rose-700 dark:text-rose-300">读取项目目录失败</p>
            {state.message ? (
              <p className="text-[10.5px] text-rose-700/90 dark:text-rose-300/90 leading-relaxed break-words">
                {state.message}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onRetry}
            disabled={retrying}
            aria-busy={retrying ? true : undefined}
            data-ui="project-retry"
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11px] font-medium text-[var(--text-primary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-active)] hover:border-[var(--border-strong)] transition-colors cursor-pointer shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
          >
            <RefreshCw className={`w-3 h-3 shrink-0${retrying ? ' animate-spin' : ''}`} />
            <span>{retrying ? '重试中…' : '重试'}</span>
          </button>
        </div>
      ) : null}

      {target ? (
        <div data-ui="project-ready" className="space-y-2">
          {/* 1. 目录路径与来源槽（收进 --bg-surface 凹槽里统一左对齐，消除缩进孤行） */}
          <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 space-y-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <FolderOpen className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />
              <span
                data-ui="project-path"
                title={target.path}
                className="font-mono text-[11px] font-medium text-[var(--text-primary)] truncate min-w-0"
              >
                {target.path}
              </span>
            </div>

            {/* 1.5 路径来路：`workspace` / `bot-home` / `env-cwd` 翻成一句人话（排在路径下面、别名提示上面） */}
            {pathSourceLabel ? (
              <p
                data-ui="project-path-source"
                className="text-[10.5px] text-[var(--text-muted)] leading-snug"
              >
                {pathSourceLabel}
              </p>
            ) : null}
          </div>

          {/* 2. 配别名的黄色提示（后端 hint 原话优先） */}
          {aliasHint ? (
            <div
              data-ui="project-alias-hint"
              className="flex items-start gap-1.5 rounded-[var(--radius-md)] border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-amber-800 dark:text-amber-200"
            >
              <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-amber-500" />
              <span className="min-w-0 text-[10.5px] leading-relaxed break-words">{aliasHint}</span>
            </div>
          ) : null}

          {/* 3. 按钮：桌面「打开 + 复制」铺满整行，触摸/窄屏全宽「复制链接」 */}
          <div className="flex items-center gap-1.5">
            {copyOnly ? (
              <button
                type="button"
                onClick={onCopy}
                data-ui="project-copy"
                className="w-full inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-sm)] border border-[color-mix(in_srgb,var(--accent-brand)_28%,transparent)] text-[11px] font-medium bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill,var(--accent-brand))] hover:bg-[var(--accent-brand-fill,var(--accent-brand))] hover:text-[var(--accent-brand-fg)] hover:border-transparent transition-colors cursor-pointer"
              >
                {copied ? <Check className="w-3 h-3 shrink-0" /> : <Copy className="w-3 h-3 shrink-0" />}
                <span>{copied ? '已复制' : '复制链接'}</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={onOpen}
                  data-ui="project-open"
                  className="flex-1 min-w-0 inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-sm)] border border-[color-mix(in_srgb,var(--accent-brand)_28%,transparent)] text-[11px] font-medium bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill,var(--accent-brand))] hover:bg-[var(--accent-brand-fill,var(--accent-brand))] hover:text-[var(--accent-brand-fg)] hover:border-transparent transition-colors cursor-pointer"
                >
                  <ExternalLink className="w-3 h-3 shrink-0" />
                  <span className="truncate">{launched ? '已尝试唤起…' : '在 VS Code 中打开'}</span>
                </button>
                <button
                  type="button"
                  onClick={onCopy}
                  data-ui="project-copy"
                  className="shrink-0 inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11px] font-medium text-[var(--text-primary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-active)] hover:border-[var(--border-strong)] transition-colors cursor-pointer whitespace-nowrap"
                >
                  {copied ? <Check className="w-3 h-3 shrink-0 text-emerald-500" /> : <Copy className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />}
                  <span>{copied ? '已复制' : '复制链接'}</span>
                </button>
              </>
            )}
          </div>

          {copyOnly ? (
            <p data-ui="project-mobile-hint" className="text-[10px] text-[var(--text-muted)] leading-relaxed">
              {MOBILE_COPY_HINT}
            </p>
          ) : null}

          {/* 4. 自动复制失败：摊出链接让用户手动复制（不弹原生弹窗） */}
          {copyFailed ? (
            <div data-ui="project-copy-fallback" className="space-y-1">
              <p className="text-[10px] text-amber-700 dark:text-amber-300 leading-relaxed">
                自动复制失败，请手动复制下面的链接
              </p>
              <input
                readOnly
                value={target.vscodeUri}
                aria-label="VS Code 打开链接"
                onFocus={(event) => event.currentTarget.select()}
                className="w-full px-1.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px] font-mono text-[var(--text-secondary)] outline-none focus:border-[var(--border-strong)]"
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </InspectorSection>
  );
};

export interface ProjectSectionProps {
  botId?: string | null;
  /** 当前会话：后端据此判断这个 Bot 实际跑在哪个环境里。 */
  conversationId?: string | null;
  /**
   * 影响「打开哪个目录」的外部配置（Bot 的 `workspace` / `defaultEnv`）：变了就重新取一次。
   * 传成一个字符串 key，调用方不用把整个 Bot 对象塞进来。
   */
  refetchKey?: string;
  defaultOpen?: boolean;
  /** 测试注入：默认走真实接口 `fetchEditorTarget`。 */
  fetchTarget?: (query: {
    botId: string;
    conversationId?: string | null;
    signal?: AbortSignal;
  }) => Promise<EditorOpenTarget>;
  /** 测试注入：强制移动端形态（默认按 `(pointer: coarse)` / 视口宽度判）。 */
  forceCopyOnly?: boolean;
}

/**
 * 容器层：取数 + 剪贴板 + 1.5s 反馈。`RightTaskPanel` 只给 `botId` / `conversationId` / `refetchKey`，其余都在这里。
 *
 * 取数时机只有四个：挂载、`botId`/`conversationId` 变、`refetchKey` 变（改了 Bot 的工作目录 / 默认环境）、用户点「重试」。
 * 点「在 VS Code 中打开」不取数（链接已在手），所以一次点击最多一次请求，连点也不会多打。
 */
export const ProjectSection: React.FC<ProjectSectionProps> = ({
  botId,
  conversationId,
  refetchKey,
  defaultOpen = true,
  fetchTarget = fetchEditorTarget,
  forceCopyOnly = false,
}) => {
  const [state, setState] = useState<ProjectLoadState>(() =>
    botId ? { status: 'loading' } : { status: 'empty', message: PROJECT_NO_BOT_REASON },
  );
  const [launched, setLaunched] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const copyOnly = useCopyOnlyMode(forceCopyOnly);
  /** 请求序号（连点「重试」只有最后一次能写 UI）与在飞请求的 abort 手柄，一个实例共用一份。 */
  const guardRef = useRef<ProjectLoadGuard | null>(null);
  if (!guardRef.current) guardRef.current = createProjectLoadGuard();
  const abortRef = useRef<AbortController | null>(null);
  const timersRef = useRef<{ launch: ReturnType<typeof setTimeout> | null; copy: ReturnType<typeof setTimeout> | null }>({
    launch: null,
    copy: null,
  });

  const load = useCallback(
    (signal?: AbortSignal, options: { keepState?: boolean } = {}) => {
      // guard 在 render 阶段就建好（见上方 `if (!guardRef.current)`），这里的判空只是给类型收窄。
      const guard = guardRef.current;
      if (!guard) return Promise.resolve();
      return runProjectLoad({
        botId,
        conversationId,
        signal,
        keepState: options.keepState,
        fetchTarget,
        guard,
        onState: setState,
      });
    },
    [botId, conversationId, fetchTarget],
  );

  useEffect(() => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    abortRef.current?.abort();
    abortRef.current = controller;
    load(controller?.signal);
    return () => controller?.abort();
  }, [load, refetchKey]);

  // 换 Bot / 换会话时把上一次的反馈（已尝试唤起 / 已复制 / 复制失败 / 重试中）清掉，别把 A 的状态挂在 B 上。
  useEffect(() => {
    setLaunched(false);
    setCopied(false);
    setCopyFailed(false);
    setRetrying(false);
  }, [botId, conversationId]);

  useEffect(
    () => () => {
      if (timersRef.current.launch) clearTimeout(timersRef.current.launch);
      if (timersRef.current.copy) clearTimeout(timersRef.current.copy);
      // 卸载别把在飞请求放着跑：abort 后它的响应也写不进 state（序号 + signal 两道）。
      abortRef.current?.abort();
    },
    [],
  );

  const handleOpen = useCallback(() => {
    if (state.status !== 'ready') return;
    setLaunched(true);
    openEditorUri(state.target.vscodeUri);
    if (timersRef.current.launch) clearTimeout(timersRef.current.launch);
    timersRef.current.launch = setTimeout(() => {
      timersRef.current.launch = null;
      setLaunched(false);
    }, LAUNCH_FEEDBACK_MS);
  }, [state]);

  const handleCopy = useCallback(() => {
    if (state.status !== 'ready') return;
    void copyProjectLink(state.target.vscodeUri).then((ok) => {
      setCopied(ok);
      setCopyFailed(!ok);
      if (!ok) return;
      if (timersRef.current.copy) clearTimeout(timersRef.current.copy);
      timersRef.current.copy = setTimeout(() => {
        timersRef.current.copy = null;
        setCopied(false);
      }, COPY_FEEDBACK_MS);
    });
  }, [state]);

  const handleRetry = useCallback(() => {
    // 连点「重试」：上一发作废（abort + 序号自增），只有最后这一次的响应能落到 UI。
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    abortRef.current?.abort();
    abortRef.current = controller;
    setRetrying(true);
    void load(controller?.signal, { keepState: true }).then(() => {
      if (abortRef.current === controller) setRetrying(false);
    });
  }, [load]);

  return (
    <ProjectSectionView
      state={state}
      copyOnly={copyOnly}
      launched={launched}
      copied={copied}
      copyFailed={copyFailed}
      retrying={retrying}
      onOpen={handleOpen}
      onCopy={handleCopy}
      onRetry={handleRetry}
      defaultOpen={defaultOpen}
    />
  );
};
