import React, { useCallback, useEffect, useState } from 'react';
import { Check, GitBranch, RefreshCw, ShieldAlert, X } from 'lucide-react';
import type { ApprovalRequest, SwarmDetailView, SwarmMemberWorktreeStatus } from '../../types';
import { getSwarmChanges } from '../../lib/api/swarms';
import { useI18n } from '../../lib/i18n';

export const SwarmApprovalsChangesTab: React.FC<{
  swarm: SwarmDetailView;
  liveApprovals: ApprovalRequest[];
  onDecideApproval?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
}> = ({ swarm, liveApprovals, onDecideApproval }) => {
  const { t } = useI18n();
  const [changes, setChanges] = useState<SwarmMemberWorktreeStatus[]>([]);
  const [serverApprovals, setServerApprovals] = useState<ApprovalRequest[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [decidingId, setDecidingId] = useState<string | null>(null);

  const memberNameByConv = new Map(swarm.members.map((m) => [m.conversationId, m.name]));
  const memberConvIds = new Set(swarm.members.map((m) => m.conversationId));
  const pendingApprovals = liveApprovals.filter(
    (req) => req.status === 'pending' && memberConvIds.has(req.conversationId),
  );
  const displayedApprovals = pendingApprovals.length > 0 ? pendingApprovals : serverApprovals;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await getSwarmChanges(swarm.id);
      setChanges(Array.isArray(res.changes) ? res.changes : []);
      setServerApprovals(Array.isArray(res.approvals) ? res.approvals : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [swarm.id]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const decide = async (id: string, decision: 'allow' | 'deny') => {
    if (!onDecideApproval || decidingId) return;
    setDecidingId(id);
    setError('');
    try {
      await onDecideApproval(id, decision);
      setServerApprovals((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDecidingId(null);
    }
  };

  return (
    <div className="flex flex-col h-full min-h-0 overflow-y-auto px-4 py-3 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11.5px] text-[var(--text-muted)]">
          {swarm.repoPath
            ? t('swarm.changes.workspaceLabel', { env: swarm.envId || 'local', repo: swarm.repoPath })
            : t('swarm.changes.noRepo')}
        </span>
        <button
          type="button"
          disabled={loading}
          onClick={() => void refresh()}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50 shrink-0"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          <span>{t('swarm.changes.refresh')}</span>
        </button>
      </div>

      {error && <p className="text-[11.5px] text-rose-600 dark:text-rose-400 break-words">{error}</p>}

      <section className="space-y-2">
        <h3 className="text-[12px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <ShieldAlert className="w-3.5 h-3.5 text-amber-500" />
          <span>{t('swarm.changes.approvalsTitle', { count: displayedApprovals.length })}</span>
        </h3>
        {displayedApprovals.length === 0 ? (
          <p className="text-[11.5px] text-[var(--text-muted)] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5">
            {t('swarm.changes.noApprovals')}
          </p>
        ) : (
          displayedApprovals.map((req) => {
            const memberName = memberNameByConv.get(req.conversationId) ?? req.conversationId;
            const isBusy = decidingId === req.id;
            return (
              <div
                key={req.id}
                className="rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-[11.5px]">
                  <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                    <span className="font-semibold text-[var(--text-primary)]">{memberName}</span>
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)]">
                      {req.tool}
                    </span>
                  </div>
                  {onDecideApproval && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void decide(req.id, 'allow')}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] bg-emerald-600 text-white text-[11px] hover:opacity-90 cursor-pointer disabled:opacity-50"
                      >
                        <Check className="w-3 h-3" />
                        <span>{t('swarm.changes.allow')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void decide(req.id, 'deny')}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] border border-rose-500/30 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 text-[11px] cursor-pointer disabled:opacity-50"
                      >
                        <X className="w-3 h-3" />
                        <span>{t('swarm.changes.deny')}</span>
                      </button>
                    </div>
                  )}
                </div>
                {req.reason && (
                  <p className="text-[11.5px] text-[var(--text-secondary)] break-words">{req.reason}</p>
                )}
              </div>
            );
          })
        )}
      </section>

      <section className="space-y-2">
        <h3 className="text-[12px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <GitBranch className="w-3.5 h-3.5 text-[var(--accent-brand)]" />
          <span>{t('swarm.changes.worktreesTitle', { count: changes.length })}</span>
        </h3>
        {changes.length === 0 ? (
          <p className="text-[11.5px] text-[var(--text-muted)] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5">
            {t('swarm.changes.noWorktrees')}
          </p>
        ) : (
          changes.map((item) => (
            <div
              key={item.memberName}
              className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 space-y-1.5 text-[11.5px]"
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-semibold text-[var(--text-primary)]">{item.memberName}</span>
                  <span className="font-mono text-[10.5px] text-[var(--text-secondary)] truncate">
                    {item.workspaceBranch}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {!item.exists ? (
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-hover)] text-[var(--text-muted)] text-[10.5px]">
                      {t('swarm.changes.missing')}
                    </span>
                  ) : (
                    <>
                      {item.ahead > 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-sky-500/12 text-sky-700 dark:text-sky-300 text-[10.5px] tabular-nums">
                          {t('swarm.changes.ahead', { count: item.ahead })}
                        </span>
                      )}
                      {item.dirty ? (
                        <span className="px-1.5 py-0.5 rounded bg-amber-500/12 text-amber-700 dark:text-amber-300 text-[10.5px] tabular-nums">
                          {t('swarm.changes.dirty', { count: item.dirtyFiles.length })}
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 text-[10.5px]">
                          {t('swarm.changes.clean')}
                        </span>
                      )}
                    </>
                  )}
                </div>
              </div>
              <p className="font-mono text-[10.5px] text-[var(--text-muted)] break-all">{item.workspacePath}</p>
              {item.error && <p className="text-[11px] text-rose-600 dark:text-rose-400 break-words">{item.error}</p>}
              {item.dirtyFiles.length > 0 && (
                <pre className="rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-2 py-1.5 font-mono text-[10.5px] text-[var(--text-secondary)] max-h-28 overflow-y-auto whitespace-pre-wrap break-all">
                  {item.dirtyFiles.join('\n')}
                </pre>
              )}
            </div>
          ))
        )}
      </section>
    </div>
  );
};
