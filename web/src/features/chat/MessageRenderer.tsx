import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Components } from 'react-markdown';
// markdown / 高亮的重库**不在这里静态 import**：它们经 `lib/markdownRuntime` 按需加载（首屏瘦身），拿不到时按
// `React.lazy` 语义挂起，绝不先画纯文本再替换（替换那一下高度会跳，打断滚动跟随）。见 `lib/markdownRuntime.ts`。
import { readMarkdownRuntime } from '../../lib/markdownRuntime';
import { resolveSafeMarkdownHref, resolveSafeMarkdownImageSrc } from '../../lib/safeUrl';
import { formatProcessDuration } from '../../lib/processGroup';
import { Check, Copy, ChevronDown, ChevronRight, Maximize2, Sparkles, FileCode } from 'lucide-react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { BotConfig } from '../../types';
import { Hint } from '../../components/Tooltip';
import { api } from '../../lib/api';
import { thinkingPath } from '../../lib/entryThinking';
import { patchEntryThinking } from '../../app/appStore';
import { useCopyFeedback } from './ToolInvocationPanel';
import { copyText as writeClipboard } from '../../lib/clipboard';
import { ProcessStepDetailDialog } from './ProcessStepDetailDialog';
import { t as translate, useI18n } from '../../lib/i18n';

export interface MessageRendererProps {
  content: string;
  isStreaming?: boolean;
  allBots?: BotConfig[];
  onSelectBot?: (botId: string) => void;
  /** 是否展示思考过程折叠卡片。为 false 时剥离 <think> 并隐藏卡片。 */
  showThinking?: boolean;
  /**
   * 结构化思考（后端 `ThreadEntry.thinking` / `LiveStateView.partialThinking`，来自模型的 thinking block）。
   * 优先于正文里的 `<think>` 标签；历史消息只有标签，所以两条路径都留着。
   */
  thinking?: string;
  /** 思考正文被省略时的长度标记：有值就要画思考卡（D264）。 */
  thinkingChars?: number;
  /** 展开时按需拉取思考正文的条目 / 会话。 */
  thinkingEntryId?: string;
  thinkingConversationId?: string;
  /** 思考阶段耗时（毫秒，可选）。 */
  thinkingDurationMs?: number;
  /** 是否把正文开头的 `<think>` 当作思考块解析；纯 Markdown 文档预览传 `false` 原样渲染。默认 `true`。 */
  parseThink?: boolean;
  /**
   * Markdown 正文里的图片点击放大。提供时 `img` 包一层按钮、点开交给调用方的灯箱；不提供时保持原样。
   * 主对话的图片走 `AttachmentList` 自己的灯箱，这里刻意不引入第二套 —— 只有弹窗（任务 / 分身控制台）
   * 需要它，因为弹窗拿不到 `ChatArea` 那份灯箱状态，否则图片只有 `cursor-zoom-in` 的手感、点了没反应。
   */
  onOpenImage?: (url: string, alt?: string) => void;
}

/**
 * 历史兼容与结构化思考内容解析
 */
export function parseMessageContent(
  content: string,
  thinking?: string,
): {
  tagThinking: string | null;
  mainContent: string;
  reasoningText: string | null;
} {
  const thinkMatch = content.match(/^\s*<think>([\s\S]*?)<\/think>/);
  let tagThinking: string | null = null;
  let mainContent = content;

  if (thinkMatch) {
    const rawThinking = thinkMatch[1].trim();
    if (rawThinking.length > 0 && rawThinking !== '...' && rawThinking !== '……') {
      tagThinking = rawThinking;
    }
    mainContent = content.slice(thinkMatch[0].length).trim();
  } else if (content.trim().startsWith('<think>')) {
    const rawThinking = content.trim().replace(/^<think>/, '').trim();
    if (rawThinking.length > 0 && rawThinking !== '...' && rawThinking !== '……') {
      tagThinking = rawThinking;
    }
    mainContent = '';
  }

  const structuredThinking = typeof thinking === 'string' ? thinking.trim() : '';
  const reasoningText = (structuredThinking || tagThinking) ? (structuredThinking || tagThinking) : null;

  return { tagThinking, mainContent, reasoningText };
}

/**
 * 计算流式与思考状态，单一出口消灭双重“回复中”提示
 */
export function resolveMessageStreamingState(params: {
  content: string;
  thinking?: string;
  thinkingChars?: number;
  isStreaming?: boolean;
  showThinking?: boolean;
  parseThink?: boolean;
}): {
  mainContent: string;
  reasoningText: string | null;
  showThinkingCard: boolean;
  showStreamingIndicator: boolean;
} {
  const { isStreaming = false, showThinking = true, parseThink = true } = params;
  if (!parseThink) {
    return {
      mainContent: params.content,
      reasoningText: null,
      showThinkingCard: false,
      showStreamingIndicator: !params.content && isStreaming,
    };
  }
  const { mainContent, reasoningText } = parseMessageContent(params.content, params.thinking);
  const hasDeferredThinking =
    typeof params.thinkingChars === 'number' && Number.isFinite(params.thinkingChars) && params.thinkingChars > 0;
  const showThinkingCard = Boolean(showThinking && (reasoningText || hasDeferredThinking));
  // 当 !mainContent && isStreaming 时：若展示了思考卡片，则不展示呼吸指示器；否则展示唯一呼吸指示器
  const showStreamingIndicator = !mainContent && isStreaming && !showThinkingCard;

  return {
    mainContent,
    reasoningText,
    showThinkingCard,
    showStreamingIndicator,
  };
}

/**
 * `MessageRenderer` 的 memo 比较（W-c 第二刀，`07-spec-web-batch2` §2 第 2 条）。
 *
 * 这个组件以前是普通函数组件：父组件一重画（流式 token 是主路径，还有每 1.5s 的轮询），每条历史消息
 * 都要重新解析一遍 markdown —— 正文一个字都没变也一样。现在只有这四样内容 + 一份 `bots` 内容指纹变了
 * 才重画：
 *
 * - `content` / `thinking`：真正画出来的文字；
 * - `showThinking` / `isStreaming`：决定思考卡与呼吸指示器的分支；
 * - `allBots`：比**内容**（`botsSignature`），不比数组引用 —— 轮询会给出内容相同的新数组，用引用比
 *   等于没有 memo（和 markdown 元素映射同一个理由，见 `buildMarkdownComponents`）。
 *
 * `onSelectBot` **刻意不进比较**：回调身份不该拆 memo。它已经被 `onSelectBotRef` 接住（点击时读最新值），
 * 所以即使这次比较返回 true、组件没重画，点击也打得到当前的处理函数。
 */
export function messageRendererPropsEqual(
  prev: MessageRendererProps,
  next: MessageRendererProps,
): boolean {
  return (
    prev.content === next.content &&
    (prev.thinking ?? '') === (next.thinking ?? '') &&
    (prev.thinkingChars ?? 0) === (next.thinkingChars ?? 0) &&
    (prev.thinkingEntryId ?? '') === (next.thinkingEntryId ?? '') &&
    (prev.thinkingConversationId ?? '') === (next.thinkingConversationId ?? '') &&
    prev.thinkingDurationMs === next.thinkingDurationMs &&
    (prev.showThinking ?? true) === (next.showThinking ?? true) &&
    (prev.parseThink ?? true) === (next.parseThink ?? true) &&
    (prev.isStreaming ?? false) === (next.isStreaming ?? false) &&
    Boolean(prev.onOpenImage) === Boolean(next.onOpenImage) &&
    botsSignature(prev.allBots) === botsSignature(next.allBots)
  );
}

function MessageRendererImpl({
  content,
  isStreaming = false,
  allBots = [],
  onSelectBot,
  showThinking = true,
  thinking,
  thinkingChars,
  thinkingEntryId,
  thinkingConversationId,
  thinkingDurationMs,
  parseThink = true,
  onOpenImage,
}: MessageRendererProps) {
  // 先取库再用任何 hook：没加载完就在这里挂起（throw promise），不会出现「hooks 只跑了一半」。
  const { ReactMarkdown, remarkPlugins } = readMarkdownRuntime();
  const { locale, t } = useI18n();
  const {
    mainContent,
    reasoningText,
    showThinkingCard,
    showStreamingIndicator,
  } = resolveMessageStreamingState({
    content,
    thinking,
    thinkingChars,
    isStreaming,
    showThinking,
    parseThink,
  });

  const [thinkOpen, setThinkOpen] = useState(false);
  const [thinkZoomOpen, setThinkZoomOpen] = useState(false);
  const [thinkingLoading, setThinkingLoading] = useState(false);
  const [thinkingError, setThinkingError] = useState<string | null>(null);
  const [fetchedThinking, setFetchedThinking] = useState<string | null>(null);
  const [thinkingRetryNonce, setThinkingRetryNonce] = useState(0);
  const { copiedKey, failedKey, copyText } = useCopyFeedback();

  useEffect(() => {
    setFetchedThinking(null);
    setThinkingError(null);
    setThinkingLoading(false);
    setThinkingRetryNonce(0);
  }, [thinkingConversationId, thinkingEntryId]);

  useEffect(() => {
    if (!thinkOpen) return;
    if (reasoningText || fetchedThinking !== null) return;
    if (!thinkingConversationId || !thinkingEntryId) return;
    let cancelled = false;
    setThinkingLoading(true);
    setThinkingError(null);
    void api<{ thinking?: string }>(thinkingPath(thinkingConversationId, thinkingEntryId))
      .then((result) => {
        if (cancelled) return;
        const text = result?.thinking ?? '';
        setFetchedThinking(text);
        patchEntryThinking(thinkingEntryId, text, thinkingConversationId);
      })
      .catch(() => {
        if (!cancelled) setThinkingError(translate('chat.md.thinkingFailed'));
      })
      .finally(() => {
        if (!cancelled) setThinkingLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [thinkOpen, reasoningText, fetchedThinking, thinkingConversationId, thinkingEntryId, thinkingRetryNonce]);

  // The markdown element map must be **identity stable** across renders (C1/D122) — see `buildMarkdownComponents`.
  //
  // Keyed on `botsSignature` rather than the `allBots` identity: a polling parent hands down a freshly parsed array
  // every 1.5s with identical content, and identity-keying would rebuild the map — i.e. re-create the element types
  // and remount every code block — exactly the bug this replaced. The click handler goes through a ref so a new
  // closure neither invalidates the map nor gets lost (no stale handler, no forgotten dependency).
  const onSelectBotRef = useRef(onSelectBot);
  useEffect(() => {
    onSelectBotRef.current = onSelectBot;
  }, [onSelectBot]);
  const botsKey = botsSignature(allBots);
  // 图片放大同样走 ref：回调身份不参与 `components` 的 memo 键，点击时读最新值。
  const onOpenImageRef = useRef(onOpenImage);
  useEffect(() => {
    onOpenImageRef.current = onOpenImage;
  }, [onOpenImage]);
  const canOpenImage = Boolean(onOpenImage);
  const effectiveRemarkPlugins = useMemo(
    () => (botsKey ? [...remarkPlugins, createBotMentionRemarkPlugin(allBots)] : remarkPlugins),
    // `allBots` is intentionally absent: `botsKey` is its content, and the array identity is unstable by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [remarkPlugins, botsKey],
  );
  const components = useMemo(
    () =>
      buildMarkdownComponents(
        allBots,
        (botId: string) => onSelectBotRef.current?.(botId),
        canOpenImage ? (url: string, alt?: string) => onOpenImageRef.current?.(url, alt) : undefined,
      ),
    // `allBots` is intentionally absent: `botsKey` is its content, and the array identity is unstable by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [botsKey, canOpenImage, locale],
  );

  // 原来这里有两个死函数（W-w）：`renderStructuredPrefix` 会用 `/^(\[?[A-Z]\]?)\s+(...)/` 把模型正文的
  // 第一行抽成一张「[B] 标题」徽标卡（05-web 的一个未落地草案），`enhanceBotMentions` 是个直返空操作。
  // 两个都没接进 JSX：前者是「把模型自由文本当结构化指令」，也正是本批要禁的东西，直接删掉；
  // 模型想表达结构就走工具 / 结构化字段（entry.taskId、通知…），纯文本一律当显示内容。
  const thinkingStreaming = isStreaming && !mainContent;
  const thinkingDurationLabel = !thinkingStreaming ? formatProcessDuration(thinkingDurationMs) : '';

  return (
    <div className="flex flex-col gap-2.5 w-full min-w-0 text-[14.5px] leading-[1.65] text-[var(--text-primary)] select-text">
      {/* 思考过程轻量折叠块（当开启思考过程展示时渲染） */}
      {showThinkingCard && (
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1 max-w-full">
            <button
              type="button"
              onClick={() => setThinkOpen(!thinkOpen)}
              className="inline-flex items-center gap-1.5 py-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer select-none"
            >
              <Sparkles className={`w-3.5 h-3.5 text-amber-500/90 ${thinkingStreaming ? 'animate-spin' : ''}`} />
              <span className="font-medium">{thinkingStreaming ? t('chat.md.thinkingInProgress') : t('chat.md.thinkingDone')}</span>
              {thinkingDurationLabel && (
                <span className="text-[11px] font-normal text-[var(--text-muted)] tabular-nums">
                  · {thinkingDurationLabel}
                </span>
              )}
              {thinkOpen ? <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)]" /> : <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)]" />}
            </button>
            <button
              type="button"
              onClick={() => setThinkZoomOpen(true)}
              title={t('chat.md.enlargeAria')}
              aria-label={t('chat.md.enlargeAria')}
              className="inline-flex h-5 w-5 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer select-none"
            >
              <Maximize2 className="w-3 h-3" />
            </button>
          </div>
          {thinkOpen && (
            <div className="mt-1.5 ml-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden shadow-xs">
              <div className="flex items-center justify-between gap-2 px-3 py-1 border-b border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_65%,var(--bg-surface))] select-none">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">{t('chat.md.thinkingHeader')}</span>
                <div className="flex items-center gap-1">
                  {(reasoningText || fetchedThinking) && (
                    <button
                      type="button"
                      onClick={() => copyText(reasoningText || fetchedThinking || '', 'mr-thinking')}
                      title={failedKey === 'mr-thinking' ? t('common.copyFailedHint') : undefined}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                    >
                      {copiedKey === 'mr-thinking' ? (
                        <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                      ) : failedKey === 'mr-thinking' ? null : (
                        <Copy className="w-3 h-3" />
                      )}
                      <span>
                        {copiedKey === 'mr-thinking'
                          ? t('chat.copy.copied')
                          : failedKey === 'mr-thinking'
                            ? t('common.copyFailed')
                            : t('chat.md.copy')}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setThinkZoomOpen(true)}
                    aria-label={t('chat.md.enlargeAria')}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  >
                    <Maximize2 className="w-3 h-3" />
                    <span>{t('chat.md.enlarge')}</span>
                  </button>
                </div>
              </div>
              <div className="p-2.5 text-xs text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere] font-mono leading-relaxed max-h-60 overflow-y-auto detail-scrollbar overscroll-contain select-text">
                {thinkingError ? (
                  <span className="inline-flex items-center gap-2">
                    <span>{thinkingError}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setThinkingError(null);
                        setThinkingRetryNonce((n) => n + 1);
                      }}
                      className="underline text-[var(--accent-brand)] hover:opacity-80 cursor-pointer"
                    >
                      {t('chat.md.retry')}
                    </button>
                  </span>
                ) : reasoningText || fetchedThinking
                  ? (reasoningText || fetchedThinking)
                  : thinkingLoading
                    ? t('chat.md.loadingThinking')
                    : ''}
              </div>
            </div>
          )}
          {thinkZoomOpen && (
            <ProcessStepDetailDialog
              open={thinkZoomOpen}
              onOpenChange={setThinkZoomOpen}
              items={[
                {
                  key: thinkingEntryId || 'message-thinking',
                  kind: 'thinking',
                  text: reasoningText || fetchedThinking || '',
                  entryId: thinkingEntryId,
                  conversationId: thinkingConversationId,
                  thinkingChars,
                  durationMs: thinkingDurationMs,
                  status: thinkingStreaming ? 'running' : 'done',
                },
              ]}
            />
          )}
        </div>
      )}

      {/* 当关闭思考过程展示，或流式中尚未产生思考正文时，展示唯一呼吸等待指示器 */}
      {showStreamingIndicator && (
        <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] py-1">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brand)] animate-pulse shrink-0" />
          <span>{t('chat.md.processing')}</span>
        </div>
      )}

      {/* 主文本渲染。overflow-wrap:anywhere 加在这一层：只有盒子没有宽度上限时（flex 子项由 min-content
          驱动）才和 break-words 分胜负 —— 那时 break-word 不改自身 min-content，路径 / URL 这类无空格串
          仍会把气泡顶宽、把消息列撑出横滚；有 max-width 的盒子里两者逐值相同。anywhere 更稳，保留。
          `.prose` 的 max-width 由 index.css 给成 100%，这里不再用 utilities 覆盖（同特异性、后者胜，覆盖只是噪音）。
          代码块与表格自己内部横滚（CodeBlock / table 的 overflow-x-auto），不受这里影响。 */}
      {mainContent ? (
        <div className="prose min-w-0 text-[var(--text-primary)] [overflow-wrap:anywhere]">
          <ReactMarkdown
            remarkPlugins={effectiveRemarkPlugins}
            components={components}
          >
            {mainContent}
          </ReactMarkdown>
        </div>
      ) : null}
    </div>
  );
}

/** memo 壳：比较逻辑在 {@link messageRendererPropsEqual}（导出的纯粹函数，根测试直接跑）。 */
export const MessageRenderer = React.memo(MessageRendererImpl, messageRendererPropsEqual);

/** 代码块容器的内联样式（`SyntaxHighlighter.customStyle` 与纯文本兜底的 `<pre>` 共用，保证两种渲染外观一致）。 */
const CODE_BLOCK_STYLE: React.CSSProperties = {
  margin: 0,
  padding: '13px 15px',
  backgroundColor: 'var(--bg-code,#191816)',
  color: 'var(--text-code,#e7e5e4)',
  fontSize: '12.5px',
  lineHeight: 1.55,
};

/**
 * Strip hardcoded background hexes from Prism theme objects so code blocks follow `--bg-code` / `--text-code`
 * across all theme presets without conflicting shorthand `background` + longhand `backgroundColor` styles.
 */
function buildThemedCodeStyle(baseStyle: Record<string, React.CSSProperties>): Record<string, React.CSSProperties> {
  const preStyle = baseStyle['pre[class*="language-"]'] ?? {};
  const codeTagStyle = baseStyle['code[class*="language-"]'] ?? {};
  const { background: _preBg, backgroundColor: _preBgColor, ...preRest } = preStyle;
  const { background: _codeBg, backgroundColor: _codeBgColor, ...codeRest } = codeTagStyle;
  return {
    ...baseStyle,
    'pre[class*="language-"]': {
      ...preRest,
      color: 'var(--text-code,#e7e5e4)',
    },
    'code[class*="language-"]': {
      ...codeRest,
      backgroundColor: 'transparent',
      color: 'var(--text-code,#e7e5e4)',
    },
  };
}

const CodeBlock: React.FC<{ language: string; value: string }> = ({ language, value }) => {
  // 只会在 `MessageRenderer` 已经拿到库之后渲染，这里必然是同步返回。
  const { SyntaxHighlighter, codeStyle, resolveCodeLanguage } = readMarkdownRuntime();
  const { t } = useI18n();
  const themedCodeStyle = useMemo(() => buildThemedCodeStyle(codeStyle), [codeStyle]);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 只有已注册语言才交给 refractor；判不出来（mermaid / toml / text / 空标签…）走纯文本，不抛异常（W-b）。
  const resolvedLanguage = resolveCodeLanguage(language);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const onCopy = async () => {
    // 走公共 `copyText`：局域网 http 也能复制，写不进去就如实显示「复制失败」。
    const ok = await writeClipboard(value);
    setCopyState(ok ? 'copied' : 'failed');
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopyState('idle');
      copyTimerRef.current = null;
    }, ok ? 2000 : 1800);
  };

  return (
    // `data-code-block`：给 CSS 的锚点。react-markdown 会在块级 `code` 外面再套一层 `<pre>`，那是 `.prose`
    // 的直接子级、会被当作「裸 pre」画上边框与 `margin`（双层边框 + 一圈缝）；`index.css` 里靠这个标记把它
    // 还原成透明容器。改这里等于改代码块外框，先看 `.prose > pre:has(> [data-code-block])`。
    <div
      data-code-block=""
      className="relative my-2.5 first:mt-0 last:mb-0 rounded-[var(--radius-lg)] overflow-hidden border border-[var(--border-code,rgba(255,255,255,0.1))] bg-[var(--bg-code,#191816)] text-[var(--text-code,#e7e5e4)] text-xs shadow-xs"
    >
      <div className="flex items-center justify-between px-3.5 py-1.5 bg-[var(--bg-code-header,#22201d)] border-b border-[var(--border-code,rgba(255,255,255,0.1))] text-[var(--text-code-muted,#a8a29e)] select-none">
        <span className="text-[11px] font-mono tracking-wider lowercase text-[var(--text-code-muted,#a8a29e)] flex items-center gap-1.5">
          <FileCode className="w-3.5 h-3.5 text-[var(--text-code-muted,#a8a29e)]" />
          {language || 'code'}
        </span>
        <Hint label={copyState === 'failed' ? t('common.copyFailedHint') : t('chat.md.copyCode')}>
          <button
            aria-label={copyState === 'failed' ? t('common.copyFailed') : t('chat.md.copyCode')}
            type="button"
            onClick={onCopy}
            className="flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-[11px] hover:bg-white/10 text-[var(--text-code-muted,#a8a29e)] hover:text-[var(--text-code,#e7e5e4)] transition-colors cursor-pointer"
          >
            {copyState === 'copied' ? (
              <>
                <Check className="w-3 h-3 text-[var(--text-code,#e7e5e4)]" />
                <span className="text-[var(--text-code,#e7e5e4)] font-medium">{t('chat.copy.copied')}</span>
              </>
            ) : copyState === 'failed' ? (
              <span className="font-medium">{t('common.copyFailed')}</span>
            ) : (
              <>
                <Copy className="w-3 h-3" />
                <span>{t('chat.md.copy')}</span>
              </>
            )}
          </button>
        </Hint>
      </div>

      <div className="overflow-x-auto text-[12.5px] font-mono">
        {resolvedLanguage ? (
          <SyntaxHighlighter
            language={resolvedLanguage}
            style={themedCodeStyle}
            customStyle={CODE_BLOCK_STYLE}
            wrapLongLines={false}
          >
            {value}
          </SyntaxHighlighter>
        ) : (
          <pre style={CODE_BLOCK_STYLE}>
            <code>{value}</code>
          </pre>
        )}
      </div>
    </div>
  );
};

/**
 * The markdown element map for {@link MessageRenderer} — built **once per bots signature**, never inline (C1/D122).
 *
 * `react-markdown` treats every entry of this map as an **element type**. An object literal in the render body makes
 * `code` (and `span`) a new function identity on every render, so React sees a different type for each code block and
 * unmounts + remounts it: `CodeBlock` re-mounts, `SyntaxHighlighter` re-tokenizes the whole snippet, one blank frame
 * per poll (1.5s in the task dialog), and the `copied` flag resets on the way. The map must therefore be identity
 * stable; content still flows through props.
 *
 * `onSelectBot` is read through a live ref by the caller, so a fresh closure never invalidates the map and the
 * handler is never stale.
 */
function buildMarkdownComponents(
  allBots: BotConfig[],
  onSelectBot?: (botId: string) => void,
  onOpenImage?: (url: string, alt?: string) => void,
): Components {
  const botsById = new Map(allBots.map((bot) => [bot.id, bot]));
  return {
    // 代码块高亮与一键复制
    code({ inline, className, children, ...props }: any) {
      const match = /language-(\w+)/.exec(className || '');
      const codeString = String(children).replace(/\n$/, '');
      const hasMultipleLines = codeString.includes('\n');

      // 只有明确指定语言或者有多行时才渲染全宽代码块，否则作为轻量紧凑代码块
      if (!inline && (match || hasMultipleLines)) {
        return <CodeBlock language={match ? match[1] : 'text'} value={codeString} />;
      }

      // 紧凑行内代码
      return (
        <code
          className="px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] font-mono text-[0.875em] border border-[var(--border-subtle)] [overflow-wrap:anywhere]"
          {...props}
        >
          {children}
        </code>
      );
    },
    // react-markdown v9 不会调用 components.text；Bot 提及由 createBotMentionRemarkPlugin
    // 提前拆成带 `data-bot-mention-id` 的 span，再在此渲染为可点击的小药丸。
    span({ node: _node, children, ...props }: any) {
      const botId = props['data-bot-mention-id'];
      if (typeof botId !== 'string') return <span {...props}>{children}</span>;
      const bot = botsById.get(botId);
      if (!bot) return <>{children}</>;
      return (
        <button
          type="button"
          onClick={() => onSelectBot?.(bot.id)}
          className="inline-flex items-center gap-1 mx-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)] border border-[color-mix(in_srgb,var(--accent-brand)_25%,transparent)] hover:brightness-95 transition-colors font-medium text-xs align-baseline cursor-pointer"
        >
          <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="sm" className="w-3.5 h-3.5 text-[8px]" />
          <span>{bot.name}</span>
        </button>
      );
    },
    blockquote({ children }) {
      return (
        <blockquote className="border-l-[2.5px] border-[color-mix(in_srgb,var(--accent-brand)_60%,transparent)] pl-3.5 my-2.5 first:mt-0 last:mb-0 text-[var(--text-secondary)] bg-[color-mix(in_srgb,var(--bg-surface-2)_50%,transparent)] py-1.5 rounded-r-[var(--radius-sm)]">
          {children}
        </blockquote>
      );
    },
    table({ children }) {
      return (
        <div className="my-3 first:mt-0 last:mb-0 rounded-[var(--radius-md)] border border-[var(--border-subtle)] overflow-hidden bg-[var(--bg-surface)]">
          <div className="overflow-x-auto">
            <table className="w-full min-w-max text-left text-xs border-collapse">
              {children}
            </table>
          </div>
        </div>
      );
    },
    th({ children }) {
      return (
        <th className="bg-[var(--bg-surface-2)] px-3 py-2 font-semibold text-[var(--text-primary)] whitespace-nowrap">
          {children}
        </th>
      );
    },
    td({ children }) {
      return (
        <td className="px-3 py-2 text-[var(--text-secondary)] min-w-[6.5rem] max-w-[22rem] align-top">
          {children}
        </td>
      );
    },
    a({ href, children }) {
      const safeHref = resolveSafeMarkdownHref(href);
      if (!safeHref) return <>{children}</>;
      return (
        <a
          href={safeHref}
          target="_blank"
          rel="noreferrer noopener"
          className="text-[var(--accent-brand)] hover:underline font-medium"
        >
          {children}
        </a>
      );
    },
    img({ src, alt }: any) {
      const safeSrc = resolveSafeMarkdownImageSrc(src);
      if (!safeSrc) {
        return typeof alt === 'string' && alt ? <span className="text-[var(--text-secondary)]">{alt}</span> : null;
      }
      // 默认 img 没有任何宽度约束，bot 贴一张 1200px 宽的图会直接撑破气泡，
      // 把整列顶成可横滚。max-w-full + h-auto 把图缩到气泡内，比例不变。
      const image = (
        <img
          src={safeSrc}
          alt={typeof alt === 'string' ? alt : ''}
          loading="lazy"
          className="my-2 first:mt-0 last:mb-0 h-auto max-w-full rounded-[var(--radius-md)]"
        />
      );
      if (!onOpenImage) return image;
      // 只有调用方提供灯箱时才包按钮（弹窗路径）；主对话保持原来的裸 img，点开走自己的附件灯箱。
      const altText = typeof alt === 'string' ? alt : '';
      return (
        <button
          type="button"
          onClick={() => onOpenImage(safeSrc, altText)}
          aria-label={altText ? translate('chat.md.viewImageAria', { alt: altText }) : translate('chat.md.viewImage')}
          className="inline-block max-w-full align-top cursor-zoom-in"
        >
          {image}
        </button>
      );
    },
    p({ children }) {
      return <p className="mb-2.5 last:mb-0 leading-[1.65]">{children}</p>;
    },
    ul({ children }) {
      return <ul className="list-disc pl-5 mb-2.5 last:mb-0 space-y-1">{children}</ul>;
    },
    ol({ children }) {
      return <ol className="list-decimal pl-5 mb-2.5 last:mb-0 space-y-1">{children}</ol>;
    },
  };
}

const MENTION_SKIP_NODE_TYPES = new Set([
  'code',
  'inlineCode',
  'link',
  'linkReference',
  'image',
  'imageReference',
  'html',
  'definition',
  'botMention',
]);

interface MdastNodeLike {
  type: string;
  value?: string;
  children?: MdastNodeLike[];
  data?: {
    hName?: string;
    hProperties?: Record<string, string>;
  };
}

function splitMdastBotMentions(node: MdastNodeLike, allBots: readonly BotConfig[]): void {
  if (!Array.isArray(node.children) || MENTION_SKIP_NODE_TYPES.has(node.type)) return;
  let changed = false;
  const nextChildren: MdastNodeLike[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const segments = splitBotMentions(child.value, allBots);
      if (segments.length === 1 && segments[0]?.type === 'text') {
        nextChildren.push(child);
        continue;
      }
      changed = true;
      for (const seg of segments) {
        if (seg.type === 'mention') {
          nextChildren.push({
            type: 'botMention',
            data: {
              hName: 'span',
              hProperties: { 'data-bot-mention-id': seg.bot.id },
            },
            children: [{ type: 'text', value: seg.raw }],
          });
        } else {
          nextChildren.push({ type: 'text', value: seg.text });
        }
      }
      continue;
    }
    splitMdastBotMentions(child, allBots);
    nextChildren.push(child);
  }
  if (changed) {
    node.children = nextChildren;
  }
}

/**
 * Remark plugin that splits plain-text bot mentions into synthetic span nodes so react-markdown v9
 * can render clickable pills via `components.span`. Runs after `remarkGfm`, so autolinks and emails
 * are already `link` nodes and skipped alongside code, images, and link labels.
 */
function createBotMentionRemarkPlugin(allBots: readonly BotConfig[]) {
  return () => (tree: MdastNodeLike) => {
    splitMdastBotMentions(tree, allBots);
  };
}

export type BotMentionSegment =
  | { type: 'text'; text: string }
  | { type: 'mention'; bot: BotConfig; raw: string };

const ASCII_WORD_RE = /[A-Za-z0-9_]/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Splits a text node into plain text and matched bot mentions using one escaped, length-sorted regex.
 * ASCII word-boundary guards avoid false positives like `ai` inside `email` or `@bot` inside `foo@bot.com`,
 * while still matching CJK-adjacent mentions (`问@助手`) and names containing regex metacharacters (`C++`).
 */
export function splitBotMentions(text: string, allBots: readonly BotConfig[]): BotMentionSegment[] {
  if (!text || !allBots.length) return [{ type: 'text', text }];
  const byName = new Map<string, BotConfig>();
  const sorted = [...allBots]
    .filter((bot) => bot.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);
  const escapedNames: string[] = [];
  for (const bot of sorted) {
    const key = bot.name.toLowerCase();
    if (byName.has(key)) continue;
    byName.set(key, bot);
    escapedNames.push(escapeRegExp(bot.name));
  }
  if (!escapedNames.length) return [{ type: 'text', text }];

  const pattern = new RegExp(`@?(?:${escapedNames.join('|')})`, 'gi');
  const segments: BotMentionSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    const firstChar = raw[0] ?? '';
    const lastChar = raw[raw.length - 1] ?? '';
    if ((firstChar === '@' || ASCII_WORD_RE.test(firstChar)) && start > 0 && ASCII_WORD_RE.test(text[start - 1]!)) {
      continue;
    }
    if (ASCII_WORD_RE.test(lastChar) && end < text.length && ASCII_WORD_RE.test(text[end]!)) {
      continue;
    }
    const lookup = raw.startsWith('@') ? raw.slice(1).toLowerCase() : raw.toLowerCase();
    const bot = byName.get(lookup);
    if (!bot) continue;
    if (start > cursor) {
      segments.push({ type: 'text', text: text.slice(cursor, start) });
    }
    segments.push({ type: 'mention', bot, raw });
    cursor = end;
  }
  if (segments.length === 0) return [{ type: 'text', text }];
  if (cursor < text.length) {
    segments.push({ type: 'text', text: text.slice(cursor) });
  }
  return segments;
}

/**
 * Memo key for {@link buildMarkdownComponents}: the **content** of `allBots`, not its array identity.
 *
 * Callers hand `allBots` down from a polled response (`setLiveTask(updated)`), so a parent may rebuild the array on
 * every tick with identical content. Keying the memo on identity would churn the element types exactly like the old
 * inline literal did; keying it on this signature does not.
 */
export function botsSignature(allBots: readonly BotConfig[] | undefined): string {
  if (!allBots?.length) return '';
  return allBots.map((bot) => `${bot.id}\u0000${bot.name}\u0000${bot.avatar ?? ''}`).join('\u0001');
}
