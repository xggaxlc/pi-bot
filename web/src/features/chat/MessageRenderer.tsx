import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Components } from 'react-markdown';
// markdown / 高亮的重库**不在这里静态 import**：它们经 `lib/markdownRuntime` 按需加载（首屏瘦身），拿不到时按
// `React.lazy` 语义挂起，绝不先画纯文本再替换（替换那一下高度会跳，打断滚动跟随）。见 `lib/markdownRuntime.ts`。
import { readMarkdownRuntime } from '../../lib/markdownRuntime';
import { formatLeakedTranscriptLabel, splitLeakedToolTranscript } from '../../lib/leakedToolTranscript';
import { AlertTriangle, Check, Copy, ChevronDown, ChevronRight, Sparkles, FileCode } from 'lucide-react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { BotConfig } from '../../types';
import { Hint } from '../../components/Tooltip';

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
  isStreaming?: boolean;
  showThinking?: boolean;
}): {
  mainContent: string;
  reasoningText: string | null;
  showThinkingCard: boolean;
  showStreamingIndicator: boolean;
} {
  const { isStreaming = false, showThinking = true } = params;
  const { mainContent, reasoningText } = parseMessageContent(params.content, params.thinking);
  const showThinkingCard = Boolean(showThinking && reasoningText);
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
    (prev.showThinking ?? true) === (next.showThinking ?? true) &&
    (prev.isStreaming ?? false) === (next.isStreaming ?? false) &&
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
}: MessageRendererProps) {
  // 先取库再用任何 hook：没加载完就在这里挂起（throw promise），不会出现「hooks 只跑了一半」。
  const { ReactMarkdown, remarkPlugins } = readMarkdownRuntime();
  const {
    mainContent,
    reasoningText,
    showThinkingCard,
    showStreamingIndicator,
  } = resolveMessageStreamingState({
    content,
    thinking,
    isStreaming,
    showThinking,
  });

  const [thinkOpen, setThinkOpen] = useState(false);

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
  const components = useMemo(
    () => buildMarkdownComponents(allBots, (botId: string) => onSelectBotRef.current?.(botId)),
    // `allBots` is intentionally absent: `botsKey` is its content, and the array identity is unstable by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [botsKey],
  );
  const contentSegments = useMemo(
    () => (mainContent ? splitLeakedToolTranscript(mainContent) : []),
    [mainContent],
  );

  // 原来这里有两个死函数（W-w）：`renderStructuredPrefix` 会用 `/^(\[?[A-Z]\]?)\s+(...)/` 把模型正文的
  // 第一行抽成一张「[B] 标题」徽标卡（05-web 的一个未落地草案），`enhanceBotMentions` 是个直返空操作。
  // 两个都没接进 JSX：前者是「把模型自由文本当结构化指令」，也正是本批要禁的东西，直接删掉；
  // 模型想表达结构就走工具 / 结构化字段（entry.taskId、通知…），纯文本一律当显示内容。

  return (
    <div className="flex flex-col gap-2.5 w-full min-w-0 text-[14.5px] leading-[1.65] text-[var(--text-primary)] select-text">
      {/* 思考过程轻量折叠块（当开启思考过程展示时渲染） */}
      {showThinkingCard && reasoningText && (
        <div className="min-w-0">
          <button
            type="button"
            onClick={() => setThinkOpen(!thinkOpen)}
            className="inline-flex items-center gap-1.5 py-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer select-none"
          >
            <Sparkles className={`w-3.5 h-3.5 text-amber-500/90 ${isStreaming && !mainContent ? 'animate-spin' : ''}`} />
            <span className="font-medium">{isStreaming && !mainContent ? '正在深度思考…' : '已完成深度思考'}</span>
            {thinkOpen ? <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)]" /> : <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)]" />}
          </button>
          {thinkOpen && (
            <div className="mt-1.5 ml-1.5 pl-3 border-l-2 border-[var(--border-strong)] text-xs text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere] font-mono max-h-60 overflow-y-auto">
              {reasoningText}
            </div>
          )}
        </div>
      )}

      {/* 当关闭思考过程展示，或流式中尚未产生思考正文时，展示唯一呼吸等待指示器 */}
      {showStreamingIndicator && (
        <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] py-1">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brand)] animate-pulse shrink-0" />
          <span>处理中…</span>
        </div>
      )}

      {/* 主文本渲染。overflow-wrap:anywhere 加在这一层：只有盒子没有宽度上限时（flex 子项由 min-content
          驱动）才和 break-words 分胜负 —— 那时 break-word 不改自身 min-content，路径 / URL 这类无空格串
          仍会把气泡顶宽、把消息列撑出横滚；有 max-width 的盒子里两者逐值相同。anywhere 更稳，保留。
          `.prose` 的 max-width 由 index.css 给成 100%，这里不再用 utilities 覆盖（同特异性、后者胜，覆盖只是噪音）。
          代码块与表格自己内部横滚（CodeBlock / table 的 overflow-x-auto），不受这里影响。 */}
      {contentSegments.map((segment, idx) =>
        segment.type === 'leaked-tool-transcript' ? (
          <LeakedToolTranscriptBlock
            key={`leaked-${idx}`}
            raw={segment.raw}
            callCount={segment.callCount}
            resultCount={segment.resultCount}
          />
        ) : (
          <div
            key={`md-${idx}`}
            className="prose min-w-0 text-[var(--text-primary)] [overflow-wrap:anywhere]"
          >
            <ReactMarkdown
              remarkPlugins={remarkPlugins}
              components={components}
            >
              {segment.text}
            </ReactMarkdown>
          </div>
        ),
      )}
    </div>
  );
}

/**
 * 异常回显的内部工具调用记录折叠块：默认收起，展开后以等宽纯文本 `<pre>` 显示，
 * 防止其中的 `git diff` 与 `<untrusted_data>` 被 Markdown 误解析成杂乱列表或代码块。
 */
const LeakedToolTranscriptBlock: React.FC<{
  raw: string;
  callCount: number;
  resultCount: number;
}> = ({ raw, callCount, resultCount }) => {
  const [expanded, setExpanded] = useState(false);
  const label = formatLeakedTranscriptLabel({ callCount, resultCount });

  return (
    <div
      data-leaked-tool-transcript=""
      className="my-1 rounded-[var(--radius-md)] border border-amber-500/25 bg-amber-500/[0.06] text-xs min-w-0 overflow-hidden"
    >
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="w-full flex items-center gap-1.5 px-2.5 py-1.5 text-left text-[11.5px] text-amber-800 dark:text-amber-300 hover:bg-amber-500/10 transition-colors cursor-pointer select-none min-w-0"
      >
        <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        <span className="font-medium truncate">{label}</span>
        <span className="ml-auto text-[10.5px] text-amber-700/80 dark:text-amber-400/80 shrink-0">
          {expanded ? '收起原文' : '查看原文'}
        </span>
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0 text-amber-700/80 dark:text-amber-400/80" aria-hidden="true" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0 text-amber-700/80 dark:text-amber-400/80" aria-hidden="true" />
        )}
      </button>
      {expanded && (
        <pre className="m-0 px-3 py-2 border-t border-amber-500/20 bg-[var(--bg-surface)]/80 text-[11.5px] leading-relaxed font-mono text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere] max-h-72 overflow-y-auto select-text">
          {raw}
        </pre>
      )}
    </div>
  );
};

/** memo 壳：比较逻辑在 {@link messageRendererPropsEqual}（导出的纯粹函数，根测试直接跑）。 */
export const MessageRenderer = React.memo(MessageRendererImpl, messageRendererPropsEqual);

/** 代码块容器的内联样式（`SyntaxHighlighter.customStyle` 与纯文本兜底的 `<pre>` 共用，保证两种渲染外观一致）。 */
const CODE_BLOCK_STYLE: React.CSSProperties = {
  margin: 0,
  padding: '13px 15px',
  backgroundColor: '#191816',
  fontSize: '12.5px',
  lineHeight: 1.55,
};

const CodeBlock: React.FC<{ language: string; value: string }> = ({ language, value }) => {
  // 只会在 `MessageRenderer` 已经拿到库之后渲染，这里必然是同步返回。
  const { SyntaxHighlighter, codeStyle, resolveCodeLanguage } = readMarkdownRuntime();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 只有已注册语言才交给 refractor；判不出来（mermaid / toml / text / 空标签…）走纯文本，不抛异常（W-b）。
  const resolvedLanguage = resolveCodeLanguage(language);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      // ignore
    }
  };

  return (
    <div className="relative my-2.5 rounded-[var(--radius-lg)] overflow-hidden border border-stone-800/80 dark:border-[var(--border-subtle)] bg-[#191816] text-stone-200 text-xs shadow-xs">
      <div className="flex items-center justify-between px-3.5 py-1.5 bg-[#22201d] border-b border-stone-800/80 text-stone-400 select-none">
        <span className="text-[11px] font-mono tracking-wider lowercase text-stone-400 flex items-center gap-1.5">
          <FileCode className="w-3.5 h-3.5 text-stone-500" />
          {language || 'code'}
        </span>
        <Hint label="复制代码">
          <button
            aria-label="复制代码"
            type="button"
            onClick={onCopy}
            className="flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-[11px] hover:bg-stone-700/60 text-stone-400 hover:text-stone-100 transition-colors cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="w-3 h-3 text-emerald-400" />
                <span className="text-emerald-400 font-medium">已复制</span>
              </>
            ) : (
              <>
                <Copy className="w-3 h-3" />
                <span>复制</span>
              </>
            )}
          </button>
        </Hint>
      </div>

      <div className="overflow-x-auto text-[12.5px] font-mono">
        {resolvedLanguage ? (
          <SyntaxHighlighter
            language={resolvedLanguage}
            style={codeStyle}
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
 * `code` (and `text`) a new function identity on every render, so React sees a different type for each code block and
 * unmounts + remounts it: `CodeBlock` re-mounts, `SyntaxHighlighter` re-tokenizes the whole snippet, one blank frame
 * per poll (1.5s in the task dialog), and the `copied` flag resets on the way. The map must therefore be identity
 * stable; content still flows through props.
 *
 * `onSelectBot` is read through a live ref by the caller, so a fresh closure never invalidates the map and the
 * handler is never stale.
 */
function buildMarkdownComponents(allBots: BotConfig[], onSelectBot?: (botId: string) => void): Components {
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
    // 文本节点如果匹配到已知 Bot（如 @VPS），渲染为小药丸
    text({ children }) {
      const str = String(children);
      for (const bot of allBots) {
        const pattern = new RegExp(`(@?${bot.name})`, 'gi');
        if (pattern.test(str)) {
          const parts = str.split(pattern);
          return (
            <>
              {parts.map((part, i) => {
                if (part.toLowerCase() === bot.name.toLowerCase() || part.toLowerCase() === `@${bot.name.toLowerCase()}`) {
                  return (
                    <button
                      key={i}
                      type="button"
                      onClick={() => onSelectBot?.(bot.id)}
                      className="inline-flex items-center gap-1 mx-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--accent-brand-soft)] text-[var(--accent-brand)] border border-[var(--accent-brand)]/25 hover:brightness-95 transition-colors font-medium text-xs align-baseline cursor-pointer"
                    >
                      <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="sm" className="w-3.5 h-3.5 text-[8px]" />
                      <span>{bot.name}</span>
                    </button>
                  );
                }
                return part;
              })}
            </>
          );
        }
      }
      return <>{str}</>;
    },
    blockquote({ children }) {
      return (
        <blockquote className="border-l-[2.5px] border-[var(--accent-brand)]/60 pl-3.5 my-2.5 text-[var(--text-secondary)] bg-[var(--bg-surface-2)]/50 py-1.5 rounded-r-[var(--radius-sm)]">
          {children}
        </blockquote>
      );
    },
    table({ children }) {
      return (
        <div className="my-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] overflow-hidden bg-[var(--bg-surface)]">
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
      return (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="text-[var(--accent-brand)] hover:underline font-medium"
        >
          {children}
        </a>
      );
    },
    img({ src, alt }: any) {
      // 默认 img 没有任何宽度约束，bot 贴一张 1200px 宽的图会直接撑破气泡，
      // 把整列顶成可横滚。max-w-full + h-auto 把图缩到气泡内，比例不变。
      return (
        <img
          src={typeof src === 'string' ? src : undefined}
          alt={alt ?? ''}
          loading="lazy"
          className="my-2 h-auto max-w-full rounded-[var(--radius-md)]"
        />
      );
    },
    p({ children }) {
      return <p className="mb-2.5 last:mb-0 leading-[1.65]">{children}</p>;
    },
    ul({ children }) {
      return <ul className="list-disc pl-5 mb-2.5 space-y-1">{children}</ul>;
    },
    ol({ children }) {
      return <ol className="list-decimal pl-5 mb-2.5 space-y-1">{children}</ol>;
    },
  };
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
  return allBots.map((bot) => `${bot.id}\u0000${bot.name}`).join('\u0001');
}
