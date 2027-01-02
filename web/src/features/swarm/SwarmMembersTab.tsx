import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Ban,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CirclePause,
  Clock,
  CornerDownRight,
  Cpu,
  GitFork,
  Layers,
  Loader2,
  MessageSquare,
  Sparkles,
  UserX,
  type LucideIcon,
} from 'lucide-react';
import type {
  AcpAgentStatus,
  ModelInfo,
  SwarmDetailView,
  SwarmMemberView,
  SwarmMessageView,
  ThinkingLevel,
} from '../../types';
import { killSwarmMember, patchSwarmMemberModel, retrySwarmCoordinator } from '../../lib/api/swarms';
import { formatAcpPlatformLabel } from '../../lib/acpLabel';
import { formatThinkingLabel, getThinkingLabel } from '../../lib/modelThinking';
import { fetchSwarmDetail, openCoordinatorTranscript, useSwarmSelector } from '../../store/swarmStore';
import { useSlice } from '../../store/useStore';
import { useI18n } from '../../lib/i18n';
import { DIALOG_HOST_EXIT_MS, usePresenceValue } from '../../lib/usePresence';
import { resolveWorkModelLabel } from '../chat/handoff/handoffDescribe';
import { SwarmMemberModelPicker } from './SwarmMemberModelPicker';
import { SwarmMemberTranscriptDialog } from './SwarmMemberTranscriptDialog';
import { SwarmCoordinatorStrip } from './SwarmCoordinatorStrip';
import { SwarmMembersTree } from './SwarmMembersTree';
import {
  ACTIVE_MEMBER_GROUP_ORDER,
  TERMINAL_MEMBER_GROUP_ORDER,
  ancestorMemberNames,
  avatarInitials,
  buildMemberActivityMap,
  buildMemberTree,
  countAliveDescendants,
  formatShortClock,
  hasMemberHierarchy,
  isKnownSwarmMemberState,
  isSwarmTerminal,
  memberStopReasonKey,
  pickAvatarTone,
  resolveMemberDisplayGroup,
  type MemberDisplayGroupKey,
} from './swarmDisplay';

interface MemberVisualMeta {
  pill: string;
  card: string;
  name: string;
  Icon: LucideIcon;
  iconClass: string;
}

const EMPTY_MESSAGES: SwarmMessageView[] = [];

const MEMBER_STATE_META: Record<SwarmMemberView['state'], MemberVisualMeta> = {
  working: {
    pill: 'bg-sky-500/15 text-sky-800 border-sky-500/35 dark:bg-sky-500/20 dark:text-sky-200 dark:border-sky-400/40',
    card: 'border-sky-500/30 dark:border-sky-400/35 border-l-[3px] border-l-sky-500 dark:border-l-sky-400 bg-sky-500/[0.04] dark:bg-sky-500/[0.08]',
    name: 'text-[var(--text-primary)]',
    Icon: Loader2,
    iconClass: 'motion-safe:animate-spin text-sky-700 dark:text-sky-300',
  },
  waiting: {
    pill: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
    card: 'border-[var(--border-subtle)] border-l-[3px] border-l-[var(--border-strong)] bg-[var(--bg-surface)]',
    name: 'text-[var(--text-primary)]',
    Icon: Clock,
    iconClass: 'text-[var(--text-muted)]',
  },
  stopped: {
    pill: 'bg-amber-500/15 text-amber-800 border-amber-500/35 dark:bg-amber-500/20 dark:text-amber-200 dark:border-amber-400/40',
    card: 'border-amber-500/30 dark:border-amber-400/30 border-l-[3px] border-l-amber-500 dark:border-l-amber-400 bg-amber-500/[0.03] dark:bg-amber-500/[0.06]',
    name: 'text-[var(--text-primary)]',
    Icon: CirclePause,
    iconClass: 'text-amber-700 dark:text-amber-300',
  },
  killed: {
    pill: 'bg-rose-500/10 text-rose-700 border-rose-500/25 dark:bg-rose-500/15 dark:text-rose-200 dark:border-rose-400/30',
    card: 'border-dashed [border-left-style:solid] border-[var(--border-subtle)] border-l-[3px] border-l-rose-500/50 dark:border-l-rose-400/50 bg-[color-mix(in_srgb,var(--bg-surface-2)_55%,transparent)] opacity-75',
    name: 'text-[var(--text-muted)] line-through',
    Icon: Ban,
    iconClass: 'text-rose-600 dark:text-rose-300',
  },
};

const TERMINAL_ENDED_META: MemberVisualMeta = {
  pill: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
  card: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
  name: 'text-[var(--text-primary)]',
  Icon: CheckCircle2,
  iconClass: 'text-emerald-600/80 dark:text-emerald-400/80',
};

const GROUP_DOT_CLASS: Record<MemberDisplayGroupKey, string> = {
  working: 'bg-sky-500 dark:bg-sky-400 motion-safe:animate-pulse',
  stopped: 'bg-amber-500 dark:bg-amber-400',
  waiting: 'bg-[var(--text-muted)]',
  unknown: 'bg-[var(--text-muted)]',
  killed: 'bg-rose-500/80 dark:bg-rose-400/80',
  failed_terminal: 'bg-rose-500 dark:bg-rose-400',
  ended: 'bg-emerald-500/80 dark:bg-emerald-400/80',
  killed_terminal: 'bg-rose-500/70 dark:bg-rose-400/70',
};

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
  messages?: SwarmMessageView[];
}> = ({ swarm, availableModels, messages = EMPTY_MESSAGES }) => {
  const { t, tDynamic } = useI18n();
  const acpAgents = useSlice((state) => state.session.acpAgents);
  const hasOlder = useSwarmSelector((state) => state.hasOlderBySwarm[swarm.id] === true);
  const [busyMember, setBusyMember] = useState<string | null>(null);
  const [retryingCoordinator, setRetryingCoordinator] = useState(false);
  const [error, setError] = useState('');
  const [viewingMemberName, setViewingMemberName] = useState<string | null>(null);
  const [expandedErrors, setExpandedErrors] = useState<Record<string, boolean>>({});
  const [showKilled, setShowKilled] = useState(false);
  const [viewMode, setViewMode] = useState<'grouped' | 'tree'>('grouped');
  const [expandedTreeNodes, setExpandedTreeNodes] = useState<Record<string, boolean>>({});
  const [highlightedMember, setHighlightedMember] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);

  const viewingMember = useMemo(
    () => (viewingMemberName ? swarm.members.find((m) => m.name === viewingMemberName) ?? null : null),
    [swarm.members, viewingMemberName],
  );
  const viewingMemberPresence = usePresenceValue(viewingMember, DIALOG_HOST_EXIT_MS);

  useEffect(() => {
    setHighlightedMember(null);
    setViewingMemberName(null);
    if (highlightTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    return () => {
      if (highlightTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [swarm.id]);

  const hasHierarchy = useMemo(() => hasMemberHierarchy(swarm.members), [swarm.members]);
  const effectiveViewMode = hasHierarchy ? viewMode : 'grouped';
  const terminal = isSwarmTerminal(swarm.status);
  const isSwarmMutable = swarm.status === 'active' || swarm.status === 'paused';

  const roleLabel = (role: string): string =>
    role === 'worker' || role === 'verifier' ? t(`swarm.role.${role}`) : role;

  const toggleErrorExpanded = (memberName: string) => {
    setExpandedErrors((prev) => ({ ...prev, [memberName]: !prev[memberName] }));
  };

  const handleSelectMemberModel = async (memberName: string, modelRef: string) => {
    if (!isSwarmMutable) return;
    setBusyMember(memberName);
    setError('');
    try {
      await patchSwarmMemberModel(swarm.id, memberName, { model: modelRef });
      await fetchSwarmDetail(swarm.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMember(null);
    }
  };

  const handleRetryCoordinator = async () => {
    if (retryingCoordinator) return;
    setRetryingCoordinator(true);
    setError('');
    try {
      await retrySwarmCoordinator(swarm.id);
      await fetchSwarmDetail(swarm.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetryingCoordinator(false);
    }
  };

  const handleKill = async (member: SwarmMemberView) => {
    const aliveSubCount = countAliveDescendants(swarm.members, member.name);
    const confirmText =
      aliveSubCount > 0
        ? t('swarm.confirm.killCascade', { name: member.name, count: aliveSubCount })
        : t('swarm.confirm.kill', { name: member.name });
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      if (!window.confirm(confirmText)) return;
    }
    setBusyMember(member.name);
    setError('');
    try {
      await killSwarmMember(swarm.id, member.name);
      await fetchSwarmDetail(swarm.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMember(null);
    }
  };

  const activityByMember = useMemo(() => buildMemberActivityMap(messages), [messages]);
  const treeRoots = useMemo(
    () => (hasHierarchy ? buildMemberTree(swarm.members, swarm.status) : []),
    [hasHierarchy, swarm.members, swarm.status],
  );

  const jumpToMemberInTree = (memberName: string) => {
    const ancestors = ancestorMemberNames(swarm.members, memberName);
    setExpandedTreeNodes((prev) => {
      const next = { ...prev };
      for (const name of ancestors) next[name] = true;
      return next;
    });
    setHighlightedMember(memberName);
    setViewMode('tree');
    if (highlightTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(highlightTimerRef.current);
    }
    if (typeof window !== 'undefined') {
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedMember(null);
        highlightTimerRef.current = null;
      }, 2000);
    }
    const scrollToTarget = () => {
      scrollRafRef.current = null;
      const root = containerRef.current ?? (typeof document !== 'undefined' ? document : null);
      if (!root || typeof root.querySelectorAll !== 'function') return;
      const nodes = root.querySelectorAll<HTMLElement>('[data-member]');
      for (const el of nodes) {
        if (el.getAttribute('data-member') === memberName && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          break;
        }
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafRef.current);
      }
      scrollRafRef.current = requestAnimationFrame(scrollToTarget);
    } else if (typeof window !== 'undefined') {
      window.setTimeout(scrollToTarget, 0);
    }
  };

  const toggleTreeNode = (memberName: string) => {
    const findNode = (nodes: typeof treeRoots): (typeof treeRoots)[number] | undefined => {
      for (const n of nodes) {
        if (n.member.name === memberName) return n;
        const hit = findNode(n.children);
        if (hit) return hit;
      }
      return undefined;
    };
    const node = findNode(treeRoots);
    const defaultExpanded = node ? node.workingDescendantCount > 0 || node.attentionDescendantCount > 0 : true;
    setExpandedTreeNodes((prev) => {
      const current = Object.prototype.hasOwnProperty.call(prev, memberName) ? Boolean(prev[memberName]) : defaultExpanded;
      return { ...prev, [memberName]: !current };
    });
  };

  const groupedSections = useMemo(() => {
    const order = terminal ? TERMINAL_MEMBER_GROUP_ORDER : ACTIVE_MEMBER_GROUP_ORDER;
    const buckets = new Map<MemberDisplayGroupKey, SwarmMemberView[]>();
    for (const member of swarm.members) {
      const groupKey = resolveMemberDisplayGroup(member, swarm.status);
      const list = buckets.get(groupKey);
      if (list) list.push(member);
      else buckets.set(groupKey, [member]);
    }
    return order
      .map((key) => ({ key, members: buckets.get(key) ?? [] }))
      .filter((section) => section.members.length > 0);
  }, [swarm.members, swarm.status, terminal]);

  const renderMemberCard = (member: SwarmMemberView) => {
    const stateKnown = isKnownSwarmMemberState(member.state);
    const hasError = Boolean((member.error ?? '').trim());
    const stopReason = memberStopReasonKey(member, swarm.status);

    let stateMeta: MemberVisualMeta;
    let stateLabel: string;
    if (terminal) {
      if (member.state === 'killed') {
        stateMeta = MEMBER_STATE_META.killed;
        stateLabel = t('swarm.memberState.killed');
      } else if (hasError) {
        stateMeta = MEMBER_STATE_META.stopped;
        stateLabel = t('swarm.memberGroup.failed_terminal');
      } else {
        stateMeta = TERMINAL_ENDED_META;
        stateLabel = t('swarm.memberGroup.ended');
      }
    } else {
      stateMeta = stateKnown ? MEMBER_STATE_META[member.state] : MEMBER_STATE_META.waiting;
      if (member.state === 'stopped' && stopReason) {
        stateLabel = t(`swarm.stopReason.${stopReason}`);
      } else {
        stateLabel = stateKnown
          ? t(`swarm.memberState.${member.state}`)
          : tDynamic(`swarm.memberState.${member.state}`, String(member.state));
      }
    }

    const StateIcon = stateMeta.Icon;
    const acpDisplay = resolveMemberAcpDisplay(member, acpAgents);
    // ACP 成员的身份由外部智能体决定：不展示原生模型与思考档位徽标，只展示 ACP 徽标。
    const modelDisplay = acpDisplay ? null : resolveMemberModelDisplay(member, availableModels);
    const thinkingLevel = acpDisplay ? undefined : (member.thinkingLevel?.trim() as ThinkingLevel | undefined);
    const canKill = isSwarmMutable && member.state !== 'killed';
    const canSwitchModel =
      isSwarmMutable && !acpDisplay && member.state !== 'killed' && availableModels.length > 0;
    const isBusy = busyMember === member.name;
    const isErrorExpanded = Boolean(expandedErrors[member.name]);
    const activity = activityByMember.get(member.name);
    const activityText =
      activity && activity.messageCount > 0
        ? activity.lastActiveAt
          ? t('swarm.members.activity', {
              count: activity.messageCount,
              time: formatShortClock(activity.lastActiveAt),
            })
          : t('swarm.members.activityCount', { count: activity.messageCount })
        : t('swarm.members.noActivity');

    return (
      <li
        key={member.name}
        data-testid="swarm-member-card"
        data-state={member.state}
        className={`rounded-[var(--radius-md)] border px-2.5 py-2 space-y-1.5 min-w-0 ${stateMeta.card}`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <div
            aria-hidden="true"
            className={`w-6 h-6 rounded-full flex items-center justify-center text-[9.5px] font-semibold shrink-0 ${pickAvatarTone(member.name)}`}
          >
            {avatarInitials(member.name)}
          </div>
          <span
            className={`flex-1 text-[12.5px] font-semibold leading-tight truncate min-w-0 ${stateMeta.name}`}
            title={member.name}
          >
            {member.name}
          </span>
          <div className="flex items-center gap-1 shrink-0 ml-auto">
            <button
              type="button"
              onClick={() => setViewingMemberName(member.name)}
              aria-label={t('swarm.members.transcript')}
              title={t('swarm.members.transcript')}
              className="inline-flex items-center gap-1 min-h-7 sm:min-h-6 px-2 sm:px-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] whitespace-nowrap cursor-pointer"
            >
              <MessageSquare className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span>{t('swarm.members.recordBtn')}</span>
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
                <UserX className="w-3 h-3 shrink-0" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {member.summary?.trim() && (
          <p
            data-testid="swarm-member-summary"
            title={member.summary}
            className="pl-[30px] text-[11px] leading-snug text-[var(--text-secondary)] truncate min-w-0"
          >
            {member.summary}
          </p>
        )}

        <div className="flex items-center flex-wrap gap-1.5 pl-[30px] min-w-0">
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
        </div>

        <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5 pl-[30px] text-[10.5px] leading-snug text-[var(--text-muted)] min-w-0">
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
          {canSwitchModel && (
            <SwarmMemberModelPicker
              member={member}
              availableModels={availableModels}
              disabled={isBusy}
              onSelectModel={handleSelectMemberModel}
            />
          )}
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
          {member.parentName?.trim() && (
            <button
              type="button"
              data-testid="swarm-member-parent-link"
              onClick={() => jumpToMemberInTree(member.name)}
              className="inline-flex items-center gap-0.5 text-[10px] text-[var(--accent-brand)] hover:opacity-80 cursor-pointer truncate max-w-[140px]"
              title={t('swarm.members.parentLink', { name: member.parentName })}
            >
              <CornerDownRight className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{member.parentName}</span>
            </button>
          )}
          {member.forkedFrom && (
            <span
              className="text-[10px] text-[var(--text-muted)] truncate max-w-[120px]"
              title={t('swarm.members.forkedFrom', { name: member.forkedFrom })}
            >
              {t('swarm.members.forkedFrom', { name: member.forkedFrom })}
            </span>
          )}
          <span className="tabular-nums whitespace-nowrap shrink-0 ml-auto">{activityText}</span>
        </div>

        {member.error && (
          <button
            type="button"
            data-testid="swarm-member-error"
            aria-expanded={isErrorExpanded}
            onClick={() => toggleErrorExpanded(member.name)}
            title={member.error}
            className="w-full flex items-start gap-1 pl-[30px] text-left text-[10.5px] leading-snug text-rose-600 dark:text-rose-400 hover:text-rose-700 dark:hover:text-rose-300 cursor-pointer min-w-0"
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
  };

  return (
    <div ref={containerRef} className="flex flex-col h-full min-h-0 overflow-y-auto overscroll-contain px-3 sm:px-4 pt-2.5 sm:pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3 space-y-3">
      {error && (
        <div className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[11.5px] text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2 flex-wrap">
          <span className="break-words">{error}</span>
        </div>
      )}

      {swarm.members.length === 0 ? (
        <div className="space-y-3">
          <SwarmCoordinatorStrip
            coordinator={swarm}
            variant="strip"
            availableModels={availableModels}
            acpAgents={acpAgents}
            onOpenTranscript={() => openCoordinatorTranscript(swarm.id)}
            onRetry={() => void handleRetryCoordinator()}
            retrying={retryingCoordinator}
          />
          <p className="text-[12px] text-[var(--text-muted)] text-center py-8">{t('swarm.members.empty')}</p>
        </div>
      ) : (
        <div className="space-y-3">
          {hasHierarchy && (
            <div className="flex items-center justify-end">
              <div
                className="inline-flex items-center rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 shrink-0"
                role="group"
              >
                <button
                  type="button"
                  data-testid="swarm-members-view-grouped"
                  aria-pressed={effectiveViewMode === 'grouped'}
                  onClick={() => {
                    setHighlightedMember(null);
                    setViewMode('grouped');
                  }}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] font-medium whitespace-nowrap cursor-pointer transition-colors ${
                    effectiveViewMode === 'grouped'
                      ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-subtle)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)] border border-transparent'
                  }`}
                >
                  <Layers className="w-3 h-3" aria-hidden="true" />
                  <span>{t('swarm.members.viewGrouped')}</span>
                </button>
                <button
                  type="button"
                  data-testid="swarm-members-view-tree"
                  aria-pressed={effectiveViewMode === 'tree'}
                  onClick={() => setViewMode('tree')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] font-medium whitespace-nowrap cursor-pointer transition-colors ${
                    effectiveViewMode === 'tree'
                      ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-subtle)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)] border border-transparent'
                  }`}
                >
                  <GitFork className="w-3 h-3" aria-hidden="true" />
                  <span>{t('swarm.members.viewTree')}</span>
                </button>
              </div>
            </div>
          )}
          {effectiveViewMode === 'tree' ? (
            <SwarmMembersTree
              swarmStatus={swarm.status}
              roots={treeRoots}
              acpAgents={acpAgents}
              availableModels={availableModels}
              expandedNodes={expandedTreeNodes}
              onToggleNode={toggleTreeNode}
              highlightedMember={highlightedMember}
              busyMember={busyMember}
              canKillMembers={isSwarmMutable}
              onViewTranscript={(m) => setViewingMemberName(m.name)}
              onKillMember={(m) => void handleKill(m)}
              onSelectModel={isSwarmMutable && availableModels.length > 0 ? handleSelectMemberModel : undefined}
              coordinator={swarm}
              onOpenCoordinatorTranscript={() => openCoordinatorTranscript(swarm.id)}
              onRetryCoordinator={() => void handleRetryCoordinator()}
              retryingCoordinator={retryingCoordinator}
            />
          ) : (
            <div className="space-y-3">
              <SwarmCoordinatorStrip
                coordinator={swarm}
                variant="strip"
                availableModels={availableModels}
                acpAgents={acpAgents}
                onOpenTranscript={() => openCoordinatorTranscript(swarm.id)}
                onRetry={() => void handleRetryCoordinator()}
                retrying={retryingCoordinator}
              />
              {groupedSections.map((section) => {
            const isKilledGroup = section.key === 'killed' || section.key === 'killed_terminal';
            const expanded = !isKilledGroup || showKilled;
            return (
              <section
                key={section.key}
                data-testid="swarm-member-group"
                data-group={section.key}
                className="space-y-1.5"
              >
                {isKilledGroup ? (
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setShowKilled((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)] cursor-pointer tabular-nums"
                  >
                    {expanded ? (
                      <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${GROUP_DOT_CLASS[section.key]}`} aria-hidden="true" />
                    <span>{t(`swarm.memberGroup.${section.key}`)}</span>
                    <span className="text-[var(--text-muted)]">{section.members.length}</span>
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)] tabular-nums px-0.5">
                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${GROUP_DOT_CLASS[section.key]}`} aria-hidden="true" />
                    <span>{t(`swarm.memberGroup.${section.key}`)}</span>
                    <span className="text-[var(--text-muted)]">{section.members.length}</span>
                  </div>
                )}
                {expanded && (
                  <ul className="grid grid-cols-1 md:grid-cols-2 gap-1.5 sm:gap-2">
                    {section.members.map(renderMemberCard)}
                  </ul>
                )}
              </section>
            );
          })}
            </div>
          )}
          {hasOlder && (
            <div className="flex items-center flex-wrap justify-end gap-x-3 gap-y-0.5 text-[10.5px] text-[var(--text-muted)] px-0.5 pt-0.5">
              <span data-testid="swarm-members-loaded-hint">{t('swarm.members.loadedMessagesHint')}</span>
            </div>
          )}
        </div>
      )}

      {viewingMemberPresence.present && viewingMemberPresence.value && (
        <SwarmMemberTranscriptDialog
          open={viewingMemberPresence.visible}
          member={viewingMemberPresence.value}
          onClose={() => setViewingMemberName(null)}
        />
      )}
    </div>
  );
};
