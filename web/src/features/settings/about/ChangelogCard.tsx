import React, { Suspense } from 'react';
import { GitCommit } from 'lucide-react';
import { ErrorBoundary } from '../../../components/ErrorBoundary';
import { MessageRenderer } from '../../chat/MessageRenderer';

export const MISSING_CHANGELOG_MESSAGE = '该版本没有更新说明';

interface ChangelogCardProps {
  /** Raw CHANGELOG range text from the target tree（Markdown 原文，卡片负责渲染成标题 / 列表）。 */
  changelogText?: string;
  /** Fallback lines (raw text split, or git log on the branch path). */
  changelog?: unknown[];
  /** When true and the text is empty, show「该版本没有更新说明」instead of hiding the card. */
  hasUpdate?: boolean;
}

function resolveChangelogText(changelogText?: string, changelog: unknown[] = []): string {
  if (changelogText && changelogText.trim()) return changelogText;
  if (Array.isArray(changelog) && changelog.length > 0) {
    return changelog.map((line) => (typeof line === 'string' ? line : String(line))).join('\n');
  }
  return '';
}

/**
 * 更新说明卡片：把 CHANGELOG 区间原文**按 Markdown 渲染**（`## v0.38.20` / `### 用户可见` / `- 条目`）。
 *
 * 为什么复用 `MessageRenderer` 而不是 `InlineMarkdown`：后者故意把标题降成行内加粗，而更新说明靠
 * `##` / `###` 分层（版本 → 用户可见 / 升级须知 / 内部），降级后整段挤成一坨、和原来塞 `<pre>` 里没区别。
 * 它跟聊天正文、Markdown 文件预览走同一条渲染路径，安全策略（不开 raw HTML、`javascript:` 链接被清掉）
 * 也是同一套，不需要额外加净化库。
 *
 * Markdown 运行时是按需加载的（`lib/markdownRuntime.ts`）：库还没到时 `MessageRenderer` 会 throw promise。
 * 所以这里自带 `Suspense` + `ErrorBoundary`，**兜在卡片内部** —— 否则挂起 / 出错会把整个设置弹窗换成骨架。
 */
export const ChangelogCard: React.FC<ChangelogCardProps> = ({
  changelogText,
  changelog = [],
  hasUpdate = false,
}) => {
  const text = resolveChangelogText(changelogText, changelog);
  if (!text && !hasUpdate) return null;

  return (
    <div className="space-y-2" data-testid="changelog-card">
      <div className="flex items-center justify-between text-xs font-medium text-[var(--text-secondary)]">
        <span className="flex items-center gap-1.5">
          <GitCommit className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          更新说明
        </span>
      </div>
      {text ? (
        <div
          data-testid="changelog-text"
          // `[&_.prose]`：MessageRenderer 自带 14.5px 的聊天正文字号，卡片里要小一档，直接压它的 `.prose`。
          // 不改 `index.css` 的全局 `.prose` —— 那会连带改聊天正文。
          className="p-3 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] text-[var(--text-primary)] leading-relaxed max-h-72 overflow-y-auto [&_.prose]:text-[13px]"
        >
          <ErrorBoundary
            fallback={
              <p className="text-[13px] text-[var(--text-secondary)] leading-relaxed">
                更新说明渲染失败，请刷新页面重试。
              </p>
            }
          >
            <Suspense
              fallback={
                <p className="text-[13px] text-[var(--text-secondary)] leading-relaxed">正在加载更新说明…</p>
              }
            >
              <MessageRenderer content={text} showThinking={false} parseThink={false} />
            </Suspense>
          </ErrorBoundary>
        </div>
      ) : (
        <p data-testid="changelog-missing" className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
          {MISSING_CHANGELOG_MESSAGE}
        </p>
      )}
    </div>
  );
};
