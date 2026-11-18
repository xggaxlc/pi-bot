import React from 'react';
import { GitCommit } from 'lucide-react';

interface ChangelogCardProps {
  changelog: unknown[];
}

export const ChangelogCard: React.FC<ChangelogCardProps> = ({ changelog }) => (
  <div className="space-y-2">
    <div className="flex items-center justify-between text-xs font-medium text-[var(--text-secondary)]">
      <span className="flex items-center gap-1.5">
        <GitCommit className="w-3.5 h-3.5 text-[var(--text-muted)]" />
        更新内容摘要 ({changelog.length})
      </span>
    </div>
    <div className="p-3 bg-zinc-950 text-zinc-200 rounded-[var(--radius-lg)] font-mono text-[11px] max-h-36 overflow-y-auto space-y-1.5 shadow-inner border border-[var(--border-subtle)]">
      {changelog.map((line, idx) => (
        <div key={idx} className="flex items-start gap-2 leading-relaxed">
          <span className="text-emerald-400 select-none">›</span>
          <span className="break-all">{typeof line === 'string' ? line : String(line)}</span>
        </div>
      ))}
    </div>
  </div>
);
