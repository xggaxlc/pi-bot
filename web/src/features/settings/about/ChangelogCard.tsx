import React, { Suspense } from 'react';
import { GitCommit } from 'lucide-react';
import {
  EMPTY_CHANGELOG_MESSAGE,
  MISSING_CHANGELOG_MESSAGE,
  resolveRawChangelogText,
} from '../../../../../src/contracts/changelog.js';
import { ErrorBoundary } from '../../../components/ErrorBoundary';
import { MessageRenderer } from '../../chat/MessageRenderer';
import { useI18n } from '../../../lib/i18n';

export { MISSING_CHANGELOG_MESSAGE };

interface ChangelogCardProps {
  /** Markdown 原文（含全部版本或待更新区间说明，卡片负责渲染成标题 / 列表）。 */
  changelogText?: string;
  /** Fallback lines (raw text split, or git log on the branch path). */
  changelog?: unknown[];
  /** When true and the text is empty, show「该版本没有更新说明」instead of「暂无更新说明」. */
  hasUpdate?: boolean;
  /** True when an update is available without changelog entries, while local historical notes are shown below. */
  pendingMissing?: boolean;
  /** True while local changelog is still loading and no text is available yet. */
  loading?: boolean;
  /** Error message if loading local changelog failed and no text is available. */
  error?: string | null;
  /** Retry callback when loading local changelog failed. */
  onRetry?: () => void;
}

/**
 * 更新说明卡片：把 CHANGELOG 原文**按 Markdown 渲染**（`## v0.38.20` / `### 更新内容` / `- 条目`）。
 *
 * 为什么复用 `MessageRenderer` 而不是 `InlineMarkdown`：后者故意把标题降成行内加粗，而更新说明靠
 * `##` / `###` 分层（版本 → 更新内容 / 升级须知 / 技术细节），降级后整段挤成一坨、和原来塞 `<pre>` 里没区别。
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
  pendingMissing = false,
  loading = false,
  error = null,
  onRetry,
}) => {
  const { t } = useI18n();
  const text = resolveRawChangelogText(changelogText, changelog);

  return (
    <div className="space-y-2" data-testid="changelog-card">
      <div className="flex items-center justify-between text-xs font-medium text-[var(--text-secondary)]">
        <span className="flex items-center gap-1.5">
          <GitCommit className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          {t('settings.about.changelogTitle')}
        </span>
      </div>
      {pendingMissing && text && (
        <p data-testid="changelog-pending-missing" className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
          {t('settings.about.pendingMissing')}
        </p>
      )}
      {text ? (
        <div
          data-testid="changelog-text"
          // `[&_.prose]`：MessageRenderer 自带 14.5px 的聊天正文字号，卡片里要小一档，直接压它的 `.prose`。
          // 不改 `index.css` 的全局 `.prose` —— 那会连带改聊天正文。
          className="p-3.5 sm:p-4 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] text-[var(--text-primary)] leading-relaxed max-h-80 sm:max-h-96 overflow-y-auto detail-scrollbar [&_.prose]:text-[13px] [&_.prose_h2:not(:first-child)]:mt-5 [&_.prose_h2:not(:first-child)]:pt-4 [&_.prose_h2:not(:first-child)]:border-t [&_.prose_h2:not(:first-child)]:border-[var(--border-subtle)]"
        >
          <ErrorBoundary
            fallback={
              <p className="text-[13px] text-[var(--text-secondary)] leading-relaxed">
                {t('settings.about.changelogRenderErr')}
              </p>
            }
          >
            <Suspense
              fallback={
                <p className="text-[13px] text-[var(--text-secondary)] leading-relaxed">{t('settings.about.changelogLoading')}</p>
              }
            >
              <MessageRenderer content={text} showThinking={false} parseThink={false} />
            </Suspense>
          </ErrorBoundary>
        </div>
      ) : loading ? (
        <div
          data-testid="changelog-loading"
          className="p-3.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[12px] text-[var(--text-secondary)] leading-relaxed"
        >
          {t('settings.about.changelogLoading')}
        </div>
      ) : error ? (
        <div
          data-testid="changelog-error"
          className="flex items-center justify-between gap-3 p-3.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[12px] text-[var(--text-secondary)] leading-relaxed"
        >
          <span>{t('settings.about.changelogLoadErr', { error })}</span>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="shrink-0 px-2.5 py-1 rounded-[var(--radius-md)] text-[11px] font-medium text-[var(--text-primary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              {t('common.retry')}
            </button>
          )}
        </div>
      ) : (
        <p data-testid="changelog-missing" className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
          {hasUpdate ? MISSING_CHANGELOG_MESSAGE : EMPTY_CHANGELOG_MESSAGE}
        </p>
      )}
    </div>
  );
};
