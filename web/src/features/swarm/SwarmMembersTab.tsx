import React, { useState } from 'react';
import {
  AlertCircle,
  Ban,
  Bot,
  ChevronDown,
  ChevronUp,
  CirclePause,
  Clock,
  Cpu,
  GitBranch,
  Loader2,
  MessageSquare,
  Skull,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import type { AcpAgentStatus, ModelInfo, SwarmDetailView, SwarmMemberView, ThinkingLevel } from '../../types';
import { killSwarmMember } from '../../lib/api/swarms';
import { formatAcpPlatformLabel } from '../../lib/acpLabel';
import { formatThinkingLabel, getThinkingLabel } from '../../lib/modelThinking';
import { fetchSwarmDetail } from '../../store/swarmStore';
import { useSlice } from '../../store/useStore';
import { useI18n } from '../../lib/i18n';
import { resolveWorkModelLabel } from '../chat/handoff/handoffDescribe';
import { SwarmMemberTranscriptDialog } from './SwarmMemberTranscriptDialog';

interface MemberStateMeta {
  pill: string;
  dot: string;
  card: string;
  name: string;
  Icon: LucideIcon;
  iconClass: string;
}

const STATE_ORDER: readonly SwarmMemberView['state'][] = ['working', 'stopped', 'waiting', 'killed'];

// Align semantic status hues with web/src/ui/StatusBadge.tsx & DESIGN.md (working=sky, waiting=neutral, stopped=amber, killed=rose).
// Border/text/dot use standard Tailwind v3 opacity stops (/10, /15, /20, /25, /30, /35, /40, /50); the subtle card
// tints additionally use arbitrary alpha values (bg-*/[0.03]…/[0.08]) which Tailwind v3 JIT compiles as-is.
const MEMBER_STATE_META: Record<SwarmMemberView['state'], MemberStateMeta> = {
  working: {
    pill: 'bg-sky-500/15 text-sky-800 border-sky-500/35 dark:bg-sky-500/20 dark:text-sky-200 dark:border-sky-400/40',
    dot: 'bg-sky-500 dark:bg-sky-400 motion-safe:animate-pulse',
    card: 'border-sky-500/30 dark:border-sky-400/35 border-l-[3px] border-l-sky-500 dark:border-l-sky-400 bg-sky-500/[0.04] dark:bg-sky-500/[0.08]',
    name: 'text-[var(--text-primary)]',
    Icon: Loader2,
    iconClass: 'motion-safe:animate-spin text-sky-700 dark:text-sky-300',
  },
  waiting: {
    pill: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
    dot: 'bg-[var(--text-muted)]',
    card: 'border-[var(--border-subtle)] border-l-[3px] border-l-[var(--border-strong)] bg-[var(--bg-surface)]',
    name: 'text-[var(--text-primary)]',
    Icon: Clock,
    iconClass: 'text-[var(--text-muted)]',
  },
  stopped: {
    pill: 'bg-amber-500/15 text-amber-800 border-amber-500/35 dark:bg-amber-500/20 dark:text-amber-200 dark:border-amber-400/40',
    dot: 'bg-amber-500 dark:bg-amber-400',
    card: 'border-amber-500/30 dark:border-amber-400/30 border-l-[3px] border-l-amber-500 dark:border-l-amber-400 bg-amber-500/[0.03] dark:bg-amber-500/[0.06]',
    name: 'text-[var(--text-primary)]',
    Icon: CirclePause,
    iconClass: 'text-amber-700 dark:text-amber-300',
  },
  killed: {
    pill: 'bg-rose-500/10 text-rose-700 border-rose-500/25 dark:bg-rose-500/15 dark:text-rose-200 dark:border-rose-400/30',
    dot: 'bg-rose-500 dark:bg-rose-400',
    card: 'border-dashed [border-left-style:solid] border-[var(--border-subtle)] border-l-[3px] border-l-rose-500/50 dark:border-l-rose-400/50 bg-[color-mix(in_srgb,var(--bg-surface-2)_55%,transparent)] opacity-75',
    name: 'text-[var(--text-muted)] line-through',
    Icon: Ban,
    iconClass: 'text-rose-600 dark:text-rose-300',
  },
};

/** 已知 state 判定（自有键，不查原型链）。 */
function isKnownMemberState(state: string): boolean {
  return Object.prototype.hasOwnProperty.call(MEMBER_STATE_META, state);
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
  const { t, tDynamic } = useI18n();
  const acpAgents = useSlice((state) => state.session.acpAgents);
  const [busyMember, setBusyMember] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [forceKillMember, setForceKillMember] = useState<string | null>(null);
  const [viewingMember, setViewingMember] = useState<SwarmMemberView | null>(null);
  const [expandedErrors, setExpandedErrors] = useState<Record<string, boolean>>({});

  const roleLabel = (role: string): string =>
    role === 'worker' || role === 'verifier' ? t(`swarm.role.${role}`) : role;

  const toggleErrorExpanded = (memberName: string) => {
    setExpandedErrors((prev) => ({ ...prev, [memberName]: !prev[memberName] }));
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

  const isSwarmMutable = swarm.status === 'active' || swarm.status === 'paused';

  const stateCounts: Record<SwarmMemberView['state'], number> = {
    working: 0,
    waiting: 0,
    stopped: 0,
    killed: 0,
  };
  for (const member of swarm.members) {
    // 只统计已知状态：后端将来新增 / 字段错位时不把 `stateCounts[unknown]` 加出 NaN。
    if (isKnownMemberState(member.state)) stateCounts[member.state] += 1;
  }

  return (
    <div className="flex flex-col h-full min-h-0 overflow-y-auto overscroll-contain px-3 sm:px-4 pt-2 sm:pt-2.5 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3 space-y-2">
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
        <>
          <div
            data-testid="swarm-members-summary"
            className="flex items-center flex-wrap gap-1.5 text-[10.5px] text-[var(--text-muted)]"
          >
            {STATE_ORDER.filter((state) => stateCounts[state] > 0).map((state) => {
              const meta = MEMBER_STATE_META[state];
              return (
                <span
                  key={state}
                  data-state={state}
                  className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 leading-none tabular-nums ${meta.pill}`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${meta.dot}`} aria-hidden="true" />
                  <span>{t(`swarm.memberState.${state}`)}</span>
                  <span className="font-semibold">{stateCounts[state]}</span>
                </span>
              );
            })}
          </div>

          <ul className="grid grid-cols-1 md:grid-cols-2 gap-1.5 sm:gap-2">
            {swarm.members.map((member) => {
              // 未知 state（后端将来新增 / 字段错位）退回 `waiting` 的图标与外观，不因取 meta 为 undefined 整块崩。
              const stateKnown = isKnownMemberState(member.state);
              const stateMeta = stateKnown
                ? MEMBER_STATE_META[member.state]
                : MEMBER_STATE_META.waiting;
              const StateIcon = stateMeta.Icon;
              const stateLabel = stateKnown
                ? t(`swarm.memberState.${member.state}`)
                : tDynamic(`swarm.memberState.${member.state}`, String(member.state));
              const acpDisplay = resolveMemberAcpDisplay(member, acpAgents);
              // ACP 成员的身份由外部智能体决定：不展示原生模型与思考档位徽标，只展示 ACP 徽标。
              const modelDisplay = acpDisplay ? null : resolveMemberModelDisplay(member, availableModels);
              const thinkingLevel = acpDisplay ? undefined : (member.thinkingLevel?.trim() as ThinkingLevel | undefined);
              const canKill = isSwarmMutable && member.state !== 'killed';
              const isBusy = busyMember === member.name;
              const isErrorExpanded = Boolean(expandedErrors[member.name]);

              return (
                <li
                  key={member.name}
                  data-testid="swarm-member-card"
                  data-state={member.state}
                  className={`rounded-[var(--radius-md)] border px-2.5 py-1.5 space-y-1 min-w-0 ${stateMeta.card}`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`text-[12.5px] font-semibold leading-tight truncate min-w-0 ${stateMeta.name}`}
                      title={member.name}
                    >
                      {member.name}
                    </span>
                    <span
                      data-testid="swarm-member-state-badge"
                      data-state={member.state}
                      className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none whitespace-nowrap shrink-0 ${stateMeta.pill}`}
                    >
                      <StateIcon className={`w-2.5 h-2.5 shrink-0 ${stateMeta.iconClass}`} aria-hidden={true} />
                      <span>{stateLabel}</span>
                    </span>
                    <span className="px-1 py-0.5 rounded-[var(--radius-xs)] bg-[var(--bg-hover)] text-[10px] leading-none text-[var(--text-secondary)] whitespace-nowrap shrink-0">
                      {roleLabel(member.role)}
                    </span>
                    <div className="flex items-center gap-1 shrink-0 ml-auto">
                      <button
                        type="button"
                        onClick={() => setViewingMember(member)}
                        aria-label={t('swarm.members.transcript')}
                        title={t('swarm.members.transcript')}
                        className="inline-flex items-center justify-center w-7 h-7 sm:w-6 sm:h-6 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        <MessageSquare className="w-3 h-3 shrink-0" aria-hidden="true" />
                      </button>
                      {canKill && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleKill(member)}
                          aria-label={t('swarm.members.kill')}
                          title={t('swarm.members.kill')}
                          className="inline-flex items-center justify-center w-7 h-7 sm:w-6 sm:h-6 rounded-[var(--radius-sm)] border border-rose-500/25 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 cursor-pointer disabled:opacity-50"
                        >
                          <Skull className="w-3 h-3 shrink-0" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5 text-[10.5px] leading-snug text-[var(--text-muted)] min-w-0">
                    {acpDisplay ? (
                      <span
                        data-testid="swarm-member-acp-badge"
                        title={t('swarm.members.acpAgentTitle', { name: acpDisplay.displayName })}
                        aria-label={t('swarm.members.acpAgentTitle', { name: acpDisplay.displayName })}
                        className="text-[var(--text-secondary)] inline-flex items-center gap-1 whitespace-nowrap shrink-0 min-w-0 max-w-[160px]"
                      >
                        <Bot className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                        <span className="truncate">{t('swarm.members.acpAgent', { agent: acpDisplay.shortLabel })}</span>
                      </span>
                    ) : null}
                    {modelDisplay ? (
                      <span
                        data-testid="swarm-member-model-badge"
                        title={modelDisplay.title}
                        className="text-[var(--text-secondary)] inline-flex items-center gap-1 min-w-0 max-w-[160px]"
                      >
                        <Cpu className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                        <span className="truncate">{modelDisplay.label}</span>
                      </span>
                    ) : null}
                    {thinkingLevel ? (
                      <span
                        data-testid="swarm-member-thinking-badge"
                        title={t('ws.collab.thinkingTitle', { level: getThinkingLabel(thinkingLevel) })}
                        className="text-[var(--text-secondary)] inline-flex items-center gap-0.5 whitespace-nowrap shrink-0"
                      >
                        <Sparkles className="w-2.5 h-2.5 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
                        <span>{formatThinkingLabel(thinkingLevel)}</span>
                      </span>
                    ) : null}
                    {member.forkedFrom && (
                      <span
                        className="text-[10px] text-[var(--text-muted)] truncate max-w-[120px]"
                        title={t('swarm.members.forkedFrom', { name: member.forkedFrom })}
                      >
                        {t('swarm.members.forkedFrom', { name: member.forkedFrom })}
                      </span>
                    )}
                    {member.workspaceMode === 'worktree' && member.workspaceBranch && (
                      <span
                        className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-mono text-[9.5px] leading-none min-w-0 max-w-[140px]"
                        title={member.workspacePath || member.workspaceBranch}
                      >
                        <GitBranch className="w-2.5 h-2.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                        <span className="truncate">{member.workspaceBranch}</span>
                      </span>
                    )}
                    <span className="tabular-nums whitespace-nowrap shrink-0 ml-auto">
                      {t('swarm.members.stats', { wakes: member.wakeCount, seq: member.lastReadSeq })}
                    </span>
                  </div>

                  {member.error && (
                    <button
                      type="button"
                      data-testid="swarm-member-error"
                      aria-expanded={isErrorExpanded}
                      onClick={() => toggleErrorExpanded(member.name)}
                      title={member.error}
                      className="w-full flex items-start gap-1 text-left text-[10.5px] leading-snug text-rose-600 dark:text-rose-400 hover:text-rose-700 dark:hover:text-rose-300 cursor-pointer min-w-0"
                    >
                      <AlertCircle className="w-3 h-3 shrink-0 mt-0.5" aria-hidden="true" />
                      <span className={isErrorExpanded ? 'break-words flex-1 min-w-0' : 'truncate flex-1 min-w-0'}>
                        {member.error}
                      </span>
                      {isErrorExpanded ? (
                        <ChevronUp className="w-3 h-3 shrink-0 mt-0.5 opacity-70" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="w-3 h-3 shrink-0 mt-0.5 opacity-70" aria-hidden="true" />
                      )}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </>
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
