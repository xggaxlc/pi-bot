/**
 * 「小字行内」markdown：进展 / 状态这类**一行一拍**的正文按 markdown 渲染，但**不接管版式**。
 *
 * 为什么不直接套 `MessageRenderer`：那是聊天正文版式（`text-[14.5px]` 主色、段落间距、代码块高亮卡片）。
 * 用它画进展会把「灰色小字一行」变成一大块正文 —— 字号、颜色、行距全被冲掉。这里复用同一份**按需加载**的
 * `react-markdown`（`lib/markdownRuntime`；绝不静态 import 重库，那会把 `vendor-markdown` 拖回首屏），
 * 只换一份组件映射：
 *
 * - 只保留行内能力：粗体 / 斜体 / 行内代码 / 链接 / 删除线 / 换行 / 简单列表 / 引用 / 表格；
 * - 标题降级成加粗行内（进展正文里的 `#` 多半是模型随手写的，不该画出 30px 大字）；
 * - 代码块不做 Prism 高亮，退化成等宽小字块，且自己换行（不产生横向滚动）；
 * - 所有元素**不带自己的字号和颜色**，继承父级（典型是 `text-xs` + `--text-secondary`）。
 *
 * 宽容性（流式中间态必需）：未闭合的 `**粗体` / `` `code `` 被 CommonMark 当**字面量**输出 ——
 * 能渲染的渲染，渲染不了的按原文显示，绝不吞字，也不会让整段消失。
 *
 * 安全：不挂 `rehype-raw`，react-markdown 默认**不渲染**原始 HTML（`<img onerror=…>` 这类只会以文本出现），
 * 进展正文来自模型输出，不能执行脚本。链接走 `defaultUrlTransform`（`javascript:` 之类的协议被清空）。
 *
 * 性能：`React.memo` 按 `text` 比较 —— 进展是流式更新的（一拍一条新 entry），正文没变就不该重解析整棵树。
 */
import React from 'react';
import type { Components } from 'react-markdown';
// 注意：`react-markdown` 只能**类型** import（运行时统一从 markdownRuntime 按需取），否则首屏预算直接红。
import { readMarkdownRuntime } from '../lib/markdownRuntime';
import { t, useI18n } from '../lib/i18n';
import { resolveSafeMarkdownHref, resolveSafeMarkdownImageSrc } from '../lib/safeUrl';

/** 标题一律降级成加粗行内：不加字号、不加块间距。 */
const Heading: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
  <span className="font-semibold">{children}</span>
);

/** 把 children 拍平成字符串 —— 只为判断一段 `code` 是不是代码块（带语言 / 含换行）。 */
function flatten(children: React.ReactNode): string {
  if (typeof children === 'string') return children;
  if (typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(flatten).join('');
  if (React.isValidElement(children)) return flatten((children.props as { children?: React.ReactNode }).children);
  return '';
}

/**
 * 组件映射（模块级常量，**身份稳定**）：进展行一拍一条、条条重画，映射每次新建会换掉元素类型，
 * 让 React 把每个节点当新元素卸载重挂。
 */
const INLINE_COMPONENTS: Components = {
  // 段内单换行保留，而列表/引用/表格外层禁用 pre-wrap，避免 mdast 插入的节点换行符把列表序号顶到单独一行。
  p: ({ children }) => <p className="m-0 whitespace-pre-wrap">{children}</p>,
  h1: Heading,
  h2: Heading,
  h3: Heading,
  h4: Heading,
  h5: Heading,
  h6: Heading,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="line-through opacity-80">{children}</del>,
  a: ({ href, children }) => {
    const safeHref = resolveSafeMarkdownHref(href);
    if (!safeHref) return <>{children}</>;
    return (
      <a
        href={safeHref}
        target="_blank"
        rel="noreferrer noopener"
        className="underline decoration-dotted underline-offset-2 hover:text-[var(--text-primary)] [overflow-wrap:anywhere]"
      >
        {children}
      </a>
    );
  },
  code: ({ className, children }) => {
    const isBlock = /language-/.test(className ?? '') || flatten(children).includes('\n');
    if (isBlock) {
      // 块级代码的样式在 `pre` 上（等宽小字 + 自己换行），这里不再包一层行内底色。
      return <code className="font-mono">{children}</code>;
    }
    return (
      <code className="rounded-[var(--radius-xs)] bg-[var(--bg-surface-2)] px-1 py-[1px] font-mono text-[11px] [overflow-wrap:anywhere]">
        {children}
      </code>
    );
  },
  pre: ({ children }) => (
    <pre className="my-1 max-w-full whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_70%,transparent)] px-2 py-1.5 font-mono text-[11px] leading-[1.5] [overflow-wrap:anywhere]">
      {children}
    </pre>
  ),
  ul: ({ children }) => <ul className="my-1 list-disc pl-4 whitespace-normal space-y-0.5">{children}</ul>,
  ol: ({ children }) => <ol className="my-1 list-decimal pl-4 whitespace-normal space-y-0.5">{children}</ol>,
  li: ({ children }) => <li className="m-0 whitespace-normal [&>p]:m-0">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-0.5 border-l-2 border-[var(--border-strong)] pl-2 text-[var(--text-muted)] whitespace-normal">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-1 border-0 border-t border-[var(--border-subtle)]" />,
  // 图片不内联（一张图能把一行撑出横向滚动），有效链接退化成可点文本，无效来源只保留纯文本占位。
  img: ({ src, alt }) => {
    const safeSrc = resolveSafeMarkdownImageSrc(src);
    const label = alt || safeSrc || t('dialogs.inlineMd.imageAlt');
    if (!safeSrc) return <span>{label}</span>;
    return (
      <a href={safeSrc} target="_blank" rel="noreferrer noopener" className="underline decoration-dotted underline-offset-2">
        {label}
      </a>
    );
  },
  table: ({ children }) => (
    <div className="my-1 max-w-full overflow-x-auto whitespace-normal">
      <table className="w-full border-collapse text-[11px]">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border border-[var(--border-subtle)] px-1.5 py-0.5 text-left font-semibold">{children}</th>,
  td: ({ children }) => <td className="border border-[var(--border-subtle)] px-1.5 py-0.5">{children}</td>,
};

export interface InlineMarkdownProps {
  text: string;
  /**
   * 行内模式：段落之间不用块级盒子隔开（`p` 渲染成 span），给「单行预览 + `line-clamp`」这类场景用。
   * 默认 `false`：正常段落 / 列表 / 代码块各自成块。
   */
  inline?: boolean;
}

/** 行内模式下的段落：只留一个空格间隔，保持单行盒模型（`line-clamp` 才能正常算行数）。 */
const InlineComponents: Components = {
  ...INLINE_COMPONENTS,
  p: ({ children }) => <span className="mr-1">{children}</span>,
};

function InlineMarkdownImpl({ text, inline = false }: InlineMarkdownProps) {
  // 先取库再用任何 hook：库没到就在这里按 `React.lazy` 语义挂起（和 `MessageRenderer` 一致），
  // 绝不「先画纯文本，库到了再换 markdown」—— 替换那一下高度会跳，打断滚动跟随。
  const { ReactMarkdown, remarkPlugins } = readMarkdownRuntime();
  useI18n();
  return (
    <ReactMarkdown remarkPlugins={remarkPlugins} components={inline ? InlineComponents : INLINE_COMPONENTS}>
      {text}
    </ReactMarkdown>
  );
}

/** memo：正文（和模式）没变就不重解析 —— 进展是流式更新的，一拍一条。 */
export const InlineMarkdown = React.memo(
  InlineMarkdownImpl,
  (prev, next) => prev.text === next.text && (prev.inline ?? false) === (next.inline ?? false),
);
