import React, { useState } from 'react';
import { AlertTriangle, GitCommit } from 'lucide-react';
import type { UpgradeNotesView } from '../../../types';

export interface ReleaseNotesSectionsProps {
  releaseNotes: UpgradeNotesView[];
  /** Default hidden; the「内部」section is not shown in the main UI. */
  showInternal?: boolean;
  allowRevealInternal?: boolean;
}

export const ReleaseNotesSections: React.FC<ReleaseNotesSectionsProps> = ({
  releaseNotes,
  showInternal = false,
  allowRevealInternal = true,
}) => {
  const [revealInternal, setRevealInternal] = useState(false);
  const includeInternal = showInternal || revealInternal;
  const hasUpgradeNotes = releaseNotes.some((entry) => entry.upgrade.length > 0);
  const hasInternal = releaseNotes.some((entry) => entry.internal.length > 0);

  return (
    <div className="space-y-3">
      {hasUpgradeNotes && (
        <div
          data-testid="upgrade-notes"
          className="p-3 rounded-[var(--radius-lg)] bg-amber-500/10 border border-amber-500/25 space-y-2"
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            升级须知
          </div>
          {releaseNotes.map((entry) =>
            entry.upgrade.length === 0 ? null : (
              <div key={`upgrade-${entry.version}`} className="space-y-1">
                <div className="text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                  v{entry.version.replace(/^v/, '')}
                </div>
                <ul className="space-y-1 text-[11px] text-amber-900 dark:text-amber-100 leading-relaxed">
                  {entry.upgrade.map((line) => (
                    <li key={line} className="break-words">
                      {line}
                    </li>
                  ))}
                </ul>
              </div>
            ),
          )}
        </div>
      )}

      {releaseNotes.map((entry) =>
        entry.user.length === 0 ? null : (
          <div key={`user-${entry.version}`} className="space-y-1.5">
            <div className="text-xs font-medium text-[var(--text-secondary)]">
              用户可见（v{entry.version.replace(/^v/, '')}）
            </div>
            <ul className="space-y-1 text-[11px] text-[var(--text-primary)] leading-relaxed">
              {entry.user.map((line) => (
                <li key={line} className="break-words pl-3 relative before:content-['•'] before:absolute before:left-0 before:text-[var(--text-muted)]">
                  {line}
                </li>
              ))}
            </ul>
          </div>
        ),
      )}

      {hasInternal && allowRevealInternal && (
        <div>
          {!includeInternal ? (
            <button
              type="button"
              className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] cursor-pointer"
              onClick={() => setRevealInternal(true)}
            >
              显示内部说明
            </button>
          ) : (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-[var(--text-muted)]">内部说明</div>
              {releaseNotes.map((entry) =>
                entry.internal.length === 0 ? null : (
                  <ul key={`internal-${entry.version}`} className="space-y-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
                    {entry.internal.map((line) => (
                      <li key={line} className="break-words">
                        {line}
                      </li>
                    ))}
                  </ul>
                ),
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

interface ChangelogCardProps {
  releaseNotes?: UpgradeNotesView[];
  changelog?: unknown[];
}

export const ChangelogCard: React.FC<ChangelogCardProps> = ({ releaseNotes, changelog = [] }) => {
  const hasNotes = Array.isArray(releaseNotes) && releaseNotes.some((entry) => entry.user.length + entry.upgrade.length > 0);
  if (!hasNotes && (!Array.isArray(changelog) || changelog.length === 0)) return null;

  return (
    <div className="space-y-2" data-testid="changelog-card">
      <div className="flex items-center justify-between text-xs font-medium text-[var(--text-secondary)]">
        <span className="flex items-center gap-1.5">
          <GitCommit className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          更新内容
        </span>
      </div>
      {hasNotes ? (
        <div className="p-3 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <ReleaseNotesSections releaseNotes={releaseNotes!} />
        </div>
      ) : (
        <div className="p-3 bg-zinc-950 text-zinc-200 rounded-[var(--radius-lg)] font-mono text-[11px] max-h-36 overflow-y-auto space-y-1.5 shadow-inner border border-[var(--border-subtle)]">
          {changelog.map((line, idx) => (
            <div key={idx} className="flex items-start gap-2 leading-relaxed">
              <span className="text-emerald-400 select-none">›</span>
              <span className="break-all">{typeof line === 'string' ? line : String(line)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
