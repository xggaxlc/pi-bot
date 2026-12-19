import React, { useState } from 'react';
import { Bot, Cpu, MessageSquare, Skull, Sparkles } from 'lucide-react';
import type { AcpAgentStatus, ModelInfo, SwarmDetailView, SwarmMemberView, ThinkingLevel } from '../../types';
import { killSwarmMember } from '../../lib/api/swarms';
import { formatAcpPlatformLabel } from '../../lib/acpLabel';
import { formatThinkingLabel, getThinkingLabel } from '../../lib/modelThinking';
import { fetchSwarmDetail } from '../../store/swarmStore';
import { useSlice } from '../../store/useStore';
import { useI18n } from '../../lib/i18n';
import { resolveWorkModelLabel } from '../chat/handoff/handoffDescribe';
import { SwarmMemberTranscriptDialog } from './SwarmMemberTranscriptDialog';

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

/**
 * 成员卡读取的身份字段。`acpAgentId` 空串/缺省 = 原生模型成员；非空 = 外部 ACP 智能体成员。
 */
export type SwarmMemberIdentity = Pick<
  SwarmMemberView,
  'modelProvider' | 'modelId' | 'thinkingLevel' | 'acpAgentId'
>;

export interface MemberAcpDisplay {
  agentId: string;
  shortLabel: string;
  displayName: string;
}

/** 规范化的 ACP 智能体 id（空串 = 原生模型成员）。 */
export function resolveMemberAcpAgentId(member: SwarmMemberIdentity): string {
  return member.acpAgentId?.trim() ?? '';
}

/**
 * ACP 成员徽标展示：短标签走 `formatAcpPlatformLabel`（`antigravity` → `agy`，未知 id 原样返回），
 * 全名优先用已加载的 ACP 智能体配置里的展示名，取不到（含未知 id）就退回原始 id。
 */
export function resolveMemberAcpDisplay(
  member: SwarmMemberIdentity,
  acpAgents: readonly Pick<AcpAgentStatus, 'id' | 'name'>[],
): MemberAcpDisplay | null {
  const agentId = resolveMemberAcpAgentId(member);
  if (!agentId) return null;
  const matched = acpAgents.find((agent) => agent.id === agentId);
  return {
    agentId,
    shortLabel: formatAcpPlatformLabel(agentId) || agentId,
    displayName: matched?.name?.trim() || agentId,
  };
}

function resolveMemberModelDisplay(
  member: Pick<SwarmMemberView, 'modelProvider' | 'modelId'>,
  availableModels: readonly ModelInfo[],
): { label: string; title: string } | null {
  const provider = member.modelProvider?.trim() || '';
  const modelId = member.modelId?.trim() || '';
  if (!modelId) return null;
  if (!provider) return { label: modelId, title: modelId };
  return {
    label: resolveWorkModelLabel({ provider, modelId }, availableModels),
    title: `${provider}/${modelId}`,
  };
}

export const SwarmMembersTab: React.FC<{
  swarm: SwarmDetailView;
  availableModels: ModelInfo[];
}> = ({ swarm, availableModels }) => {
  const { t } = useI18n();
  const acpAgents = useSlice((state) => state.session.acpAgents);
  const [busyMember, setBusyMember] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [forceKillMember, setForceKillMember] = useState<string | null>(null);
  const [viewingMember, setViewingMember] = useState<SwarmMemberView | null>(null);

  const roleLabel = (role: string): string =>
    role === 'worker' || role === 'verifier' ? t(`swarm.role.${role}`) : role;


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


  const isSwarmMutable = swarm.status === 'active' || swarm.status === 'paused';

  return (
    <div className="flex flex-col h-full min-h-0 overflow-y-auto overscroll-contain px-3.5 sm:px-4 pt-2.5 sm:pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3 space-y-2.5">
      {error && (
        <div className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[11.5px] text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2 flex-wrap">
          <span className="break-words">{error}</span>
          {isSwarmMutable && forceKillMember && (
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
          const acpDisplay = resolveMemberAcpDisplay(member, acpAgents);
          // ACP 成员的身份由外部智能体决定：不展示原生模型与思考档位徽标，只展示 ACP 徽标。
          const modelDisplay = acpDisplay ? null : resolveMemberModelDisplay(member, availableModels);
          const thinkingLevel = acpDisplay ? undefined : (member.thinkingLevel?.trim() as ThinkingLevel | undefined);
          const canKill = isSwarmMutable && member.state !== 'killed';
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
                    onClick={() => setViewingMember(member)}
                    className="inline-flex items-center gap-1 min-h-7 px-2.5 sm:px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] whitespace-nowrap cursor-pointer"
                  >
                    <MessageSquare className="w-3 h-3 shrink-0" />
                    <span>{t('swarm.members.transcript')}</span>
                  </button>
                  {canKill && (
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

              <div className="flex items-center flex-wrap gap-x-2.5 gap-y-1 text-[11px] text-[var(--text-muted)] min-w-0">
                {acpDisplay ? (
                  <span
                    data-testid="swarm-member-acp-badge"
                    title={t('swarm.members.acpAgentTitle', { name: acpDisplay.displayName })}
                    aria-label={t('swarm.members.acpAgentTitle', { name: acpDisplay.displayName })}
                    className="text-[var(--text-secondary)] inline-flex items-center gap-1 whitespace-nowrap shrink-0 min-w-0 max-w-full"
                  >
                    <Bot className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                    <span className="truncate">{t('swarm.members.acpAgent', { agent: acpDisplay.shortLabel })}</span>
                  </span>
                ) : null}
                {modelDisplay ? (
                  <span
                    data-testid="swarm-member-model-badge"
                    title={modelDisplay.title}
                    className="text-[var(--text-secondary)] inline-flex items-center gap-1 min-w-0 max-w-full"
                  >
                    <Cpu className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                    <span className="truncate">{modelDisplay.label}</span>
                  </span>
                ) : null}
                {thinkingLevel ? (
                  <span
                    data-testid="swarm-member-thinking-badge"
                    title={t('ws.collab.thinkingTitle', { level: getThinkingLabel(thinkingLevel) })}
                    className="text-[var(--text-secondary)] inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                  >
                    <Sparkles className="w-3 h-3 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
                    <span>{formatThinkingLabel(thinkingLevel)}</span>
                  </span>
                ) : null}
                <span className="tabular-nums whitespace-nowrap shrink-0 ml-auto">
                  {t('swarm.members.stats', { wakes: member.wakeCount, seq: member.lastReadSeq })}
                </span>
              </div>
              {member.error && <p className="text-[11px] text-rose-600 dark:text-rose-400 break-words">{member.error}</p>}
            </div>
          );
        })
      )}

      {viewingMember && (
        <SwarmMemberTranscriptDialog
          member={viewingMember}
          onClose={() => setViewingMember(null)}
        />
      )}
    </div>
  );
};
