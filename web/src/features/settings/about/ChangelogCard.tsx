import React from 'react';
import { GitCommit } from 'lucide-react';

export const MISSING_CHANGELOG_MESSAGE = '该版本没有更新说明';

interface ChangelogCardProps {
  /** Raw CHANGELOG range text from the target tree. */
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
        <pre
          data-testid="changelog-text"
          className="p-3 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-primary)] leading-relaxed whitespace-pre-wrap break-words font-sans max-h-72 overflow-y-auto"
        >
          {text}
        </pre>
      ) : (
        <p data-testid="changelog-missing" className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
          {MISSING_CHANGELOG_MESSAGE}
        </p>
      )}
    </div>
  );
};
