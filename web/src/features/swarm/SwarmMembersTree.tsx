import React from 'react';
import {
  AlertCircle,
  Ban,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CirclePause,
  Clock,
  Cpu,
  Loader2,
  MessageSquare,
  Network,
  UserX,
  type LucideIcon,
} from 'lucide-react';
import type { AcpAgentStatus, ModelInfo, SwarmMemberView, SwarmStatus } from '../../types';
import { SwarmCoordinatorStrip, type SwarmCoordinatorMeta } from './SwarmCoordinatorStrip';
import { useI18n } from '../../lib/i18n';
import { formatAcpPlatformLabel } from '../../lib/acpLabel';
import { resolveWorkModelLabel } from '../chat/handoff/handoffDescribe';
import { SwarmMemberModelPicker } from './SwarmMemberModelPicker';
import {
  avatarInitials,
  isKnownSwarmMemberState,
  isSwarmTerminal,
  memberStopReasonKey,
  pickAvatarTone,
  type MemberTreeNode,
} from './swarmDisplay';

function nodeStatusVisual(
  member: SwarmMemberView,
  swarmStatus: SwarmStatus,
): { Icon: LucideIcon; iconClass: string; pillClass: string; rowClass: string } {
  const terminal = isSwarmTerminal(swarmStatus);
  const hasError = Boolean((member.error ?? '').trim());
  if (terminal) {
    if (member.state === 'killed') {
      return {
        Icon: Ban,
        iconClass: 'text-rose-600 dark:text-rose-300',
        pillClass: 'bg-rose-500/10 text-rose-700 border-rose-500/25 dark:bg-rose-500/15 dark:text-rose-200 dark:border-rose-400/30',
        rowClass: 'border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] opacity-75',
      };
    }
    if (hasError) {
      return {
        Icon: AlertCircle,
        iconClass: 'text-amber-700 dark:text-amber-300',
        pillClass: 'bg-amber-500/15 text-amber-800 border-amber-500/35 dark:bg-amber-500/20 dark:text-amber-200 dark:border-amber-400/40',
        rowClass: 'border-amber-500/30 bg-amber-500/10',
      };
    }
    return {
      Icon: CheckCircle2,
      iconClass: 'text-emerald-600 dark:text-emerald-400',
      pillClass: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
      rowClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
    };
  }
  switch (member.state) {
    case 'working':
      return {
        Icon: Loader2,
        iconClass: 'motion-safe:animate-spin text-sky-700 dark:text-sky-300',
        pillClass: 'bg-sky-500/15 text-sky-800 border-sky-500/35 dark:bg-sky-500/20 dark:text-sky-200 dark:border-sky-400/40',
        rowClass: 'border-sky-500/35 bg-sky-500/10',
      };
    case 'stopped':
      return {
        Icon: CirclePause,
        iconClass: 'text-amber-700 dark:text-amber-300',
        pillClass: 'bg-amber-500/15 text-amber-800 border-amber-500/35 dark:bg-amber-500/20 dark:text-amber-200 dark:border-amber-400/40',
        rowClass: 'border-amber-500/35 bg-amber-500/10',
      };
    case 'killed':
      return {
        Icon: Ban,
        iconClass: 'text-rose-600 dark:text-rose-300',
        pillClass: 'bg-rose-500/10 text-rose-700 border-rose-500/25 dark:bg-rose-500/15 dark:text-rose-200 dark:border-rose-400/30',
        rowClass: 'border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] opacity-75',
      };
    default:
      return {
        Icon: Clock,
        iconClass: 'text-[var(--text-muted)]',
        pillClass: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
        rowClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
      };
  }
}

export const SwarmMembersTree: React.FC<{
  swarmStatus: SwarmStatus;
  roots: MemberTreeNode[];
  acpAgents: readonly (Pick<AcpAgentStatus, 'id' | 'name'> & { models?: AcpAgentStatus['models'] })[];
  availableModels: readonly ModelInfo[];
  expandedNodes: Record<string, boolean>;
  onToggleNode: (memberName: string) => void;
  highlightedMember: string | null;
  busyMember: string | null;
  canKillMembers: boolean;
  onViewTranscript: (member: SwarmMemberView) => void;
  onKillMember: (member: SwarmMemberView) => void;
  onSelectModel?: (memberName: string, modelRef: string) => Promise<void>;
  coordinator?: SwarmCoordinatorMeta;
  onOpenCoordinatorTranscript?: () => void;
  onRetryCoordinator?: () => void;
  retryingCoordinator?: boolean;
}> = ({
  swarmStatus,
  roots,
  acpAgents,
  availableModels,
  expandedNodes,
  onToggleNode,
  highlightedMember,
  busyMember,
  canKillMembers,
  onViewTranscript,
  onKillMember,
  onSelectModel,
  coordinator,
  onOpenCoordinatorTranscript,
  onRetryCoordinator,
  retryingCoordinator,
}) => {
  const { t, tDynamic } = useI18n();
  const terminal = isSwarmTerminal(swarmStatus);

  const labelForMember = (member: SwarmMemberView): string => {
    if (terminal) {
      if (member.state === 'killed') return t('swarm.memberState.killed');
      return (member.error ?? '').trim()
        ? t('swarm.memberGroup.failed_terminal')
        : t('swarm.memberGroup.ended');
    }
    if (member.state === 'stopped') {
      const reason = memberStopReasonKey(member, swarmStatus);
      if (reason) return t(`swarm.stopReason.${reason}`);
    }
    return isKnownSwarmMemberState(member.state)
      ? t(`swarm.memberState.${member.state}`)
      : tDynamic(`swarm.memberState.${member.state}`, String(member.state));
  };

  const renderNode = (node: MemberTreeNode): React.ReactNode => {
    const { member, children, orphanParent } = node;
    const hasChildren = children.length > 0;
    const defaultExpanded = node.workingDescendantCount > 0 || node.attentionDescendantCount > 0;
    const isExpanded = Object.prototype.hasOwnProperty.call(expandedNodes, member.name)
      ? Boolean(expandedNodes[member.name])
      : defaultExpanded;
    const visual = nodeStatusVisual(member, swarmStatus);
    const StateIcon = visual.Icon;
    const isHighlighted = highlightedMember === member.name;
    const canKill = canKillMembers && member.state !== 'killed';
    const isBusy = busyMember === member.name;

    const acpId = member.acpAgentId?.trim() ?? '';
    const acpLabel = acpId ? formatAcpPlatformLabel(acpId) || acpId : '';
    const acpName = acpId ? acpAgents.find((a) => a.id === acpId)?.name?.trim() || acpId : '';
    const modelLabel =
      !acpId && member.modelId?.trim()
        ? member.modelProvider?.trim()
          ? resolveWorkModelLabel(
              { provider: member.modelProvider.trim(), modelId: member.modelId.trim() },
              availableModels,
            )
          : member.modelId.trim()
        : '';

    const summaryHint =
      node.workingDescendantCount > 0
        ? t('swarm.members.childrenWorking', { count: node.workingDescendantCount })
        : node.attentionDescendantCount > 0
          ? t('swarm.members.childrenAttention', { count: node.attentionDescendantCount })
          : terminal || node.aliveDescendantCount === 0
            ? t('swarm.members.childrenEnded')
            : '';

    return (
      <li key={member.name} data-testid="swarm-tree-node" data-member={member.name} className="relative pl-4 min-w-0">
        <span
          aria-hidden="true"
          className="absolute left-0 top-[18px] w-3 h-px bg-[var(--border-subtle)]"
        />
        <div
          data-testid="swarm-member-card"
          data-state={member.state}
          className={`rounded-[var(--radius-md)] border px-2.5 py-2 space-y-1 min-w-0 ${visual.rowClass} ${
            isHighlighted ? 'ring-2 ring-[var(--accent-brand)]' : ''
          }`}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            {hasChildren ? (
              <button
                type="button"
                aria-expanded={isExpanded}
                aria-label={member.name}
                onClick={() => onToggleNode(member.name)}
                className="w-5 h-5 -ml-1 rounded-[var(--radius-xs)] flex items-center justify-center text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
              >
                {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              </button>
            ) : null}
            <div
              aria-hidden="true"
              className={`w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-semibold shrink-0 ${pickAvatarTone(member.name)}`}
            >
              {avatarInitials(member.name)}
            </div>
            <span
              className={`text-[12.5px] font-semibold truncate min-w-0 ${
                member.state === 'killed' ? 'text-[var(--text-muted)] line-through' : 'text-[var(--text-primary)]'
              }`}
              title={member.name}
            >
              {member.name}
            </span>
            <span
              data-testid="swarm-member-state-badge"
              data-state={member.state}
              className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none whitespace-nowrap shrink-0 ${visual.pillClass}`}
            >
              <StateIcon className={`w-2.5 h-2.5 shrink-0 ${visual.iconClass}`} aria-hidden={true} />
              <span>{labelForMember(member)}</span>
            </span>
            <div className="flex items-center gap-1 shrink-0 ml-auto">
              <button
                type="button"
                onClick={() => onViewTranscript(member)}
                aria-label={t('swarm.members.transcript')}
                title={t('swarm.members.transcript')}
                className="inline-flex items-center gap-1 min-h-6 px-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] whitespace-nowrap cursor-pointer"
              >
                <MessageSquare className="w-3 h-3 shrink-0" aria-hidden="true" />
                <span>{t('swarm.members.recordBtn')}</span>
              </button>
              {canKill && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => onKillMember(member)}
                  aria-label={t('swarm.members.kill')}
                  title={t('swarm.members.kill')}
                  className="inline-flex items-center justify-center w-6 h-6 rounded-[var(--radius-sm)] border border-rose-500/25 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 cursor-pointer disabled:opacity-50"
                >
                  <UserX className="w-3 h-3 shrink-0" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {member.summary?.trim() && (
            <p
              data-testid="swarm-member-summary"
              title={member.summary}
              className="text-[11px] leading-snug text-[var(--text-secondary)] truncate min-w-0"
            >
              {member.summary}
            </p>
          )}

          <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5 text-[10.5px] text-[var(--text-muted)] min-w-0">
            {acpId ? (
              <span
                data-testid="swarm-member-acp-badge"
                title={t('swarm.members.acpAgentTitle', { name: acpName })}
                aria-label={t('swarm.members.acpAgentTitle', { name: acpName })}
                className="inline-flex items-center gap-1 text-[var(--text-secondary)] whitespace-nowrap shrink-0"
              >
                <Bot className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                <span>{t('swarm.members.acpAgent', { agent: acpLabel })}</span>
              </span>
            ) : modelLabel ? (
              <span
                data-testid="swarm-member-model-badge"
                title={member.modelProvider ? `${member.modelProvider}/${member.modelId}` : modelLabel}
                className="inline-flex items-center gap-1 text-[var(--text-secondary)] min-w-0 max-w-[160px]"
              >
                <Cpu className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                <span className="truncate">{modelLabel}</span>
              </span>
            ) : null}
            {!acpId && canKill && onSelectModel && availableModels.length > 0 && (
              <SwarmMemberModelPicker
                member={member}
                availableModels={availableModels}
                disabled={isBusy}
                onSelectModel={onSelectModel}
              />
            )}
            {hasChildren && (
              <span className="tabular-nums whitespace-nowrap shrink-0">
                {t('swarm.members.childrenCount', { count: node.descendantCount })}
                {summaryHint ? ` · ${summaryHint}` : ''}
              </span>
            )}
            {orphanParent && (
              <span className="text-amber-700 dark:text-amber-300 truncate">
                {t('swarm.members.orphanParent', { name: orphanParent })}
              </span>
            )}
          </div>
          {member.error && (
            <p className="text-[10.5px] text-rose-600 dark:text-rose-400 break-words leading-snug">
              {member.error}
            </p>
          )}
        </div>

        {hasChildren && isExpanded && (
          <ul className="mt-1.5 ml-3 border-l border-[var(--border-subtle)] space-y-1.5">
            {children.map(renderNode)}
          </ul>
        )}
      </li>
    );
  };

  return (
    <div data-testid="swarm-members-tree" className="space-y-1.5 min-w-0">
      {coordinator && onOpenCoordinatorTranscript ? (
        <SwarmCoordinatorStrip
          coordinator={coordinator.status ? coordinator : { ...coordinator, status: swarmStatus }}
          variant="tree-root"
          availableModels={availableModels}
          acpAgents={acpAgents}
          onOpenTranscript={onOpenCoordinatorTranscript}
          onRetry={onRetryCoordinator}
          retrying={retryingCoordinator}
        />
      ) : (
        <div className="flex items-center gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[12px] font-semibold text-[var(--text-primary)]">
          <Network className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
          <span className="truncate">{t('swarm.members.rootCoordinator')}</span>
        </div>
      )}
      <ul className="ml-3 border-l border-[var(--border-subtle)] space-y-1.5 pt-0.5">
        {roots.map(renderNode)}
      </ul>
    </div>
  );
};
