import React, { useState } from 'react';
import { MessageSquare, Skull, X } from 'lucide-react';
import type { ModelInfo, SwarmDetailView, SwarmMemberView, ThreadEntry } from '../../types';
import { api } from '../../lib/api';
import { killSwarmMember, switchSwarmMemberModel } from '../../lib/api/swarms';
import { fetchSwarmDetail } from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';

function stateDotClass(state: SwarmMemberView['state']): string {
  switch (state) {
    case 'working':
      return 'bg-emerald-500 animate-pulse';
    case 'waiting':
      return 'bg-sky-500';
    case 'stopped':
      return 'bg-amber-500';
    case 'killed':
      return 'bg-[var(--text-muted)]';
  }
}

export const SwarmMembersTab: React.FC<{
  swarm: SwarmDetailView;
  availableModels: ModelInfo[];
}> = ({ swarm, availableModels }) => {
  const { t } = useI18n();
  const [busyMember, setBusyMember] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [forceKillMember, setForceKillMember] = useState<string | null>(null);
  const [viewingMember, setViewingMember] = useState<SwarmMemberView | null>(null);
  const [transcript, setTranscript] = useState<ThreadEntry[]>([]);
  const [loadingTranscript, setLoadingTranscript] = useState(false);

  const handleModelChange = async (member: SwarmMemberView, modelValue: string) => {
    setBusyMember(member.name);
    setError('');
    try {
      await switchSwarmMemberModel(swarm.id, member.name, { model: modelValue });
      await fetchSwarmDetail(swarm.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMember(null);
    }
  };

  const roleLabel = (role: string): string =>
    role === 'worker' || role === 'verifier' ? t(`swarm.role.${role}`) : role;

  const transcriptRoleLabel = (role: string): string => {
    switch (role) {
      case 'user':
      case 'assistant':
      case 'tool':
      case 'system':
        return t(`swarm.transcriptRole.${role}`);
      default:
        return role;
    }
  };

  const handleKill = async (member: SwarmMemberView, force = false) => {
    if (!force && typeof window !== 'undefined' && typeof window.confirm === 'function') {
      if (!window.confirm(t('swarm.confirm.kill', { name: member.name }))) return;
    }
    setBusyMember(member.name);
    setError('');
    try {
      await killSwarmMember(swarm.id, member.name, undefined, force);
      setForceKillMember(null);
      await fetchSwarmDetail(swarm.id);
    } catch (err) {
      const body = (err as { body?: { blockedByChanges?: boolean } })?.body;
      if (body?.blockedByChanges) setForceKillMember(member.name);
      else setForceKillMember(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMember(null);
    }
  };

  const openTranscript = async (member: SwarmMemberView) => {
    setViewingMember(member);
    setLoadingTranscript(true);
    setTranscript([]);
    try {
      const data = await api<{ entries?: ThreadEntry[] }>(
        `/api/threads/${encodeURIComponent(member.conversationId)}/entries?limit=50`,
        { cache: 'no-store' },
      );
      setTranscript(Array.isArray(data.entries) ? data.entries : []);
    } catch {
      setTranscript([]);
    } finally {
      setLoadingTranscript(false);
    }
  };

  return (
    <div className="flex flex-col h-full min-h-0 overflow-y-auto overscroll-contain px-3.5 sm:px-4 pt-2.5 sm:pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3 space-y-2.5">
      {error && (
        <div className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[11.5px] text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2 flex-wrap">
          <span className="break-words">{error}</span>
          {forceKillMember && (
            <button
              type="button"
              disabled={busyMember === forceKillMember}
              onClick={() => {
                const target = swarm.members.find((m) => m.name === forceKillMember);
                if (target) void handleKill(target, true);
              }}
              className="px-2 py-0.5 rounded-[var(--radius-sm)] bg-rose-600 text-white text-[11px] hover:opacity-90 cursor-pointer shrink-0"
            >
              {t('swarm.members.forceKill')}
            </button>
          )}
        </div>
      )}
      {swarm.members.length === 0 ? (
        <p className="text-[12px] text-[var(--text-muted)] text-center py-8">{t('swarm.members.empty')}</p>
      ) : (
        swarm.members.map((member) => {
          const currentModel = member.modelProvider && member.modelId ? `${member.modelProvider}/${member.modelId}` : '';
          const canEdit = member.state === 'waiting' || member.state === 'stopped';
          const isBusy = busyMember === member.name;
          return (
            <div
              key={member.name}
              className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 sm:px-3.5 py-2.5 space-y-2 min-w-0"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between min-w-0">
                <div className="flex items-center gap-x-2 gap-y-1 flex-wrap min-w-0">
                  <span className={`w-2 h-2 rounded-full shrink-0 ${stateDotClass(member.state)}`} />
                  <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate max-w-full">{member.name}</span>
                  <span className="px-1.5 py-0.5 rounded bg-[var(--bg-hover)] text-[10.5px] text-[var(--text-secondary)] whitespace-nowrap shrink-0">
                    {roleLabel(member.role)}
                  </span>
                  <span className="text-[11px] text-[var(--text-muted)] whitespace-nowrap shrink-0">{t(`swarm.memberState.${member.state}`)}</span>
                  {member.forkedFrom && (
                    <span className="text-[10.5px] text-[var(--text-muted)] whitespace-nowrap shrink-0">{t('swarm.members.forkedFrom', { name: member.forkedFrom })}</span>
                  )}
                  {member.workspaceMode === 'worktree' && member.workspaceBranch && (
                    <span className="px-1.5 py-0.5 rounded bg-sky-500/12 text-sky-700 dark:text-sky-300 font-mono text-[10px] truncate max-w-full sm:max-w-[180px]" title={member.workspacePath}>
                      {member.workspaceBranch}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 flex-wrap sm:flex-nowrap shrink-0">
                  <button
                    type="button"
                    onClick={() => void openTranscript(member)}
                    className="inline-flex items-center gap-1 min-h-7 px-2.5 sm:px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] whitespace-nowrap cursor-pointer"
                  >
                    <MessageSquare className="w-3 h-3 shrink-0" />
                    <span>{t('swarm.members.transcript')}</span>
                  </button>
                  {member.state !== 'killed' && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleKill(member)}
                      className="inline-flex items-center gap-1 min-h-7 px-2.5 sm:px-2 py-1 rounded-[var(--radius-sm)] border border-rose-500/25 text-[11px] text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 whitespace-nowrap cursor-pointer disabled:opacity-50"
                    >
                      <Skull className="w-3 h-3 shrink-0" />
                      <span>{t('swarm.members.kill')}</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-2 text-[11px] text-[var(--text-muted)] min-w-0">
                <div className="flex items-center gap-2 min-w-0 w-full sm:w-auto sm:max-w-full">
                  <select
                    value={currentModel}
                    disabled={!canEdit || isBusy || availableModels.length === 0}
                    onChange={(e) => void handleModelChange(member, e.target.value)}
                    className="min-w-0 flex-1 max-w-full sm:flex-none sm:max-w-[360px] rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 sm:py-0.5 text-[11px] text-[var(--text-primary)] disabled:opacity-60"
                  >
                    {!currentModel && <option value="">{t('swarm.members.defaultModel')}</option>}
                    {availableModels.map((m) => {
                      const val = `${m.provider}/${m.id}`;
                      return (
                        <option key={val} value={val}>
                          {val}
                        </option>
                      );
                    })}
                  </select>
                  {member.thinkingLevel && (
                    <span className="whitespace-nowrap shrink-0">{t('swarm.members.thinking', { level: member.thinkingLevel })}</span>
                  )}
                </div>
                <span className="tabular-nums whitespace-nowrap shrink-0">
                  {t('swarm.members.stats', { wakes: member.wakeCount, seq: member.lastReadSeq })}
                </span>
              </div>
              {member.error && <p className="text-[11px] text-rose-600 dark:text-rose-400 break-words">{member.error}</p>}
            </div>
          );
        })
      )}

      {viewingMember && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-2.5 sm:p-4">
          <div className="w-full max-w-2xl max-h-[85dvh] sm:max-h-[80vh] flex flex-col rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-xl">
            <div className="flex items-center justify-between gap-2 px-3.5 sm:px-4 py-2.5 sm:py-3 border-b border-[var(--border-subtle)]">
              <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate min-w-0">
                {viewingMember.name} · {t('swarm.members.transcript')}
              </span>
              <button
                type="button"
                aria-label={t('chat.preview.close')}
                onClick={() => setViewingMember(null)}
                className="w-7 h-7 rounded-[var(--radius-sm)] flex items-center justify-center text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3.5 sm:px-4 pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3 space-y-2 text-[12px]">
              {loadingTranscript ? (
                <p className="text-[var(--text-muted)]">{t('swarm.members.loadingTranscript')}</p>
              ) : transcript.length === 0 ? (
                <p className="text-[var(--text-muted)]">{t('swarm.members.emptyTranscript')}</p>
              ) : (
                transcript.map((item) => (
                  <div key={item.id} className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)] mb-1">{transcriptRoleLabel(item.role)} #{item.seq}</div>
                    <div className="whitespace-pre-wrap break-words text-[var(--text-primary)]">
                      {item.text || item.error || '—'}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
