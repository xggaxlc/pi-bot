import React from 'react';
import type { Components } from 'react-markdown';
import { readMarkdownRuntime } from '../../../lib/markdownRuntime';
import { resolveSafeMarkdownHref, resolveSafeMarkdownImageSrc } from '../../../lib/safeUrl';
import { cn } from '../../../lib/utils';
import { t as translate } from '../../../lib/i18n';

const renderDecisionLink: Components['a'] = ({ href, children }) => {
  const safeHref = resolveSafeMarkdownHref(href);
  if (!safeHref) return <>{children}</>;
  return (
    <a href={safeHref} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
};

const renderDecisionImage: Components['img'] = ({ src, alt }) => {
  const safeSrc = resolveSafeMarkdownImageSrc(src);
  if (!safeSrc) {
    return typeof alt === 'string' && alt ? <span className="text-[var(--text-secondary)]">{alt}</span> : null;
  }
  return (
    <img
      src={safeSrc}
      alt={typeof alt === 'string' ? alt : ''}
      loading="lazy"
      className="my-2 h-auto max-w-full rounded-[var(--radius-md)]"
    />
  );
};

const INLINE_MARKDOWN_COMPONENTS: Components = {
  p: ({ children }) => <>{children}</>,
  a: renderDecisionLink,
  img: renderDecisionImage,
};

const OPTION_MARKDOWN_COMPONENTS: Components = {
  p: ({ children }) => <>{children}</>,
  // 选项外层本身是 <button>，里面不渲染嵌套 <a>；只有有效外链才保留下划线提示，文件引用等只留普通文本
  a: ({ href, children }) =>
    resolveSafeMarkdownHref(href) ? <span className="underline">{children}</span> : <>{children}</>,
  img: ({ src, alt }) => {
    const safeSrc = resolveSafeMarkdownImageSrc(src);
    return <span>{alt || safeSrc || translate('ws.decision.imageFallback')}</span>;
  },
};

const BLOCK_MARKDOWN_COMPONENTS: Components = {
  p: ({ children }) => <p className="mb-1.5 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="list-disc pl-5 mb-1.5 last:mb-0 space-y-0.5">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-5 mb-1.5 last:mb-0 space-y-0.5">{children}</ol>,
  a: renderDecisionLink,
  img: renderDecisionImage,
};

export const DecisionMarkdown: React.FC<{
  content: string;
  inline?: boolean;
  bare?: boolean;
  inButton?: boolean;
  className?: string;
  dataPrompt?: boolean;
}> = ({ content, inline = false, bare = false, inButton = false, className, dataPrompt = false }) => {
  if (!content) return null;
  const { ReactMarkdown, remarkPlugins } = readMarkdownRuntime();
  if (inline) {
    const md = (
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        components={inButton ? OPTION_MARKDOWN_COMPONENTS : INLINE_MARKDOWN_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    );
    if (bare) return md;
    return (
      <span
        className={cn('prose min-w-0 [overflow-wrap:anywhere]', className)}
        style={{ color: 'inherit', lineHeight: 'inherit' }}
      >
        {md}
      </span>
    );
  }
  return (
    <div
      {...(dataPrompt ? { 'data-decision-prompt': '' } : {})}
      className={cn('min-w-0 [overflow-wrap:anywhere]', className)}
    >
      <div
        className="prose min-w-0 [overflow-wrap:anywhere]"
        style={{ color: 'inherit', lineHeight: 'inherit' }}
      >
        <ReactMarkdown remarkPlugins={remarkPlugins} components={BLOCK_MARKDOWN_COMPONENTS}>
          {content}
        </ReactMarkdown>
      </div>
    </div>
  );
};
