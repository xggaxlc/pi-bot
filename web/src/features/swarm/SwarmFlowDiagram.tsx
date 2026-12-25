import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  Clock,
  Loader2,
  MessageSquare,
  MinusCircle,
  PauseCircle,
  XCircle,
} from 'lucide-react';
import type { SwarmDetailView, SwarmMemberView } from '../../types';
import { useI18n, type MessageKey } from '../../lib/i18n';
import { isSwarmTerminal, memberStopReasonKey } from './swarmDisplay';
import {
  COORDINATOR_NODE_KEY,
  computeEdgeCurve,
  deconflictEdgeMarkers,
  formatMemberActivityText,
  memberNodeKey,
  type EdgeCurveGeometry,
  type FlowEdge,
  type FlowMemberItem,
  type NodeBoxRect,
  type SwarmFlowModel,
} from './swarmFlowLayout';

interface MeasuredGraph {
  width: number;
  height: number;
  curves: EdgeCurveGeometry[];
}

function memberStateBadge(
  member: SwarmMemberView,
  swarmStatus: SwarmDetailView['status'],
  terminal: boolean,
  t: (k: MessageKey, p?: Record<string, string | number>) => string,
): { icon: React.ReactNode; label: string; cardClass: string; badgeClass: string } {
  if (member.state === 'killed') {
    return {
      icon: <XCircle className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />,
      label: t('swarm.memberState.killed'),
      cardClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)] opacity-70',
      badgeClass: 'text-[var(--text-muted)]',
    };
  }
  if (terminal) {
    if (member.error?.trim()) {
      return {
        icon: <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />,
        label: t('swarm.memberGroup.failed_terminal'),
        cardClass: 'border-rose-500/35 bg-rose-500/[0.04]',
        badgeClass: 'text-rose-700 dark:text-rose-300 font-medium',
      };
    }
    return {
      icon: <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />,
      label: t('swarm.memberGroup.ended'),
      cardClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
      badgeClass: 'text-[var(--text-secondary)]',
    };
  }
  if (member.state === 'working') {
    return {
      icon: <Loader2 className="w-3.5 h-3.5 shrink-0 text-sky-600 dark:text-sky-400 motion-safe:animate-spin" aria-hidden="true" />,
      label: t('swarm.memberState.working'),
      cardClass: 'border-sky-500/45 bg-sky-500/[0.045] dark:bg-sky-500/[0.07]',
      badgeClass: 'text-sky-700 dark:text-sky-300 font-medium',
    };
  }
  if (member.state === 'stopped') {
    const reason = memberStopReasonKey(member, swarmStatus);
    const hasErr = Boolean(member.error?.trim());
    return {
      icon: hasErr ? (
        <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
      ) : reason === 'paused' ? (
        <PauseCircle className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
      ) : (
        <MinusCircle className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
      ),
      label: reason ? t(`swarm.stopReason.${reason}`) : t('swarm.memberState.stopped'),
      cardClass: hasErr
        ? 'border-rose-500/45 bg-rose-500/[0.05]'
        : 'border-[var(--border-strong)] bg-[var(--bg-surface)]',
      badgeClass: hasErr ? 'text-rose-700 dark:text-rose-300 font-medium' : 'text-[var(--text-secondary)]',
    };
  }
  return {
    icon: <Clock className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />,
    label: t('swarm.memberState.waiting'),
    cardClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
    badgeClass: 'text-[var(--text-muted)]',
  };
}

function coordinatorBadge(
  status: SwarmFlowModel['coordinatorStatus'],
  terminal: boolean,
  t: (k: MessageKey, p?: Record<string, string | number>) => string,
): { icon: React.ReactNode; label: string; cardClass: string; badgeClass: string } {
  if (terminal) {
    return {
      icon: <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />,
      label: t('swarm.memberGroup.ended'),
      cardClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
      badgeClass: 'text-[var(--text-secondary)]',
    };
  }
  if (status === 'failed') {
    return {
      icon: <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />,
      label: t('swarm.coordinator.status.failed'),
      cardClass: 'border-rose-500/45 bg-rose-500/[0.05]',
      badgeClass: 'text-rose-700 dark:text-rose-300 font-medium',
    };
  }
  if (status === 'working') {
    return {
      icon: <Loader2 className="w-3.5 h-3.5 shrink-0 text-sky-600 dark:text-sky-400 motion-safe:animate-spin" aria-hidden="true" />,
      label: t('swarm.coordinator.status.working'),
      cardClass: 'border-sky-500/45 bg-sky-500/[0.045] dark:bg-sky-500/[0.07]',
      badgeClass: 'text-sky-700 dark:text-sky-300 font-medium',
    };
  }
  return {
    icon: <Clock className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />,
    label: t('swarm.coordinator.status.idle'),
    cardClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
    badgeClass: 'text-[var(--text-muted)]',
  };
}

function edgeStrokeClass(edge: FlowEdge, highlighted: boolean): string {
  if (edge.activeFlow) {
    return highlighted
      ? 'stroke-sky-600 dark:stroke-sky-300'
      : 'stroke-sky-500/80 dark:stroke-sky-400/75';
  }
  if (edge.state === 'handed_off') {
    return highlighted
      ? 'stroke-[var(--text-primary)]'
      : 'stroke-[var(--text-muted)]';
  }
  if (edge.state === 'unknown') {
    return highlighted
      ? 'stroke-[var(--text-secondary)]'
      : 'stroke-[var(--border-strong)] opacity-60';
  }
  return highlighted
    ? 'stroke-[var(--text-secondary)]'
    : 'stroke-[var(--border-strong)]';
}

export const SwarmFlowDiagram: React.FC<{
  swarm: SwarmDetailView;
  model: SwarmFlowModel;
  nowTick: number;
  hasOlder: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  onOpenMemberTranscript: (member: SwarmMemberView) => void;
  onOpenCoordinatorTranscript: () => void;
  onJumpToBoardSeq: (seq: number) => void;
}> = ({
  swarm,
  model,
  nowTick,
  hasOlder,
  loadingOlder = false,
  onLoadOlder,
  onOpenMemberTranscript,
  onOpenCoordinatorTranscript,
  onJumpToBoardSeq,
}) => {
  const { t } = useI18n();
  const terminal = isSwarmTerminal(swarm.status);
  const desktopCanvasRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef<Map<string, HTMLElement>>(new Map());
  const [measured, setMeasured] = useState<MeasuredGraph | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);

  const registerNodeRef = useCallback(
    (key: string) => (el: HTMLElement | null) => {
      if (el) nodeRefs.current.set(key, el);
      else nodeRefs.current.delete(key);
    },
    [],
  );

  const measureEdges = useCallback(() => {
    const container = desktopCanvasRef.current;
    if (!container || typeof container.getBoundingClientRect !== 'function') return;
    const cRect = container.getBoundingClientRect();
    if (cRect.width <= 0 || cRect.height <= 0) return;

    const rects = new Map<string, NodeBoxRect>();
    for (const [key, el] of nodeRefs.current.entries()) {
      if (!el || typeof el.getBoundingClientRect !== 'function') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      rects.set(key, {
        x: r.left - cRect.left,
        y: r.top - cRect.top,
        width: r.width,
        height: r.height,
      });
    }

    let bypassCount = 0;
    const rawCurves: EdgeCurveGeometry[] = [];
    for (const edge of model.edges) {
      const from = rects.get(edge.fromKey);
      const to = rects.get(edge.toKey);
      if (!from || !to) continue;
      const bypassIndex = edge.isBypass ? bypassCount++ : 0;
      rawCurves.push(
        computeEdgeCurve(edge, from, to, {
          containerHeight: cRect.height,
          bypassLaneIndex: bypassIndex,
          useBottomArch: bypassIndex % 2 === 1,
        }),
      );
    }
    const curves = deconflictEdgeMarkers(rawCurves, cRect.height, 40);
    setMeasured((prev) => {
      if (
        prev &&
        Math.abs(prev.width - cRect.width) < 0.5 &&
        Math.abs(prev.height - cRect.height) < 0.5 &&
        prev.curves.length === curves.length &&
        prev.curves.every(
          (c, i) =>
            c.edge.id === curves[i]!.edge.id &&
            c.edge.state === curves[i]!.edge.state &&
            c.edge.activeFlow === curves[i]!.edge.activeFlow &&
            c.edge.latestSeq === curves[i]!.edge.latestSeq &&
            c.path === curves[i]!.path &&
            Math.abs(c.markerY - curves[i]!.markerY) < 0.5,
        )
      ) {
        return prev;
      }
      return { width: cRect.width, height: cRect.height, curves };
    });
  }, [model.edges]);

  useIsomorphicLayoutEffect(() => {
    measureEdges();
    const container = desktopCanvasRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measureEdges());
    ro.observe(container);
    return () => ro.disconnect();
  }, [measureEdges, model.workers.length, model.verifiers.length]);

  const coordVisual = coordinatorBadge(model.coordinatorStatus, terminal, t);
  const coordLabel = t('swarm.flow.coordinatorLabel');
  const hasBypass = model.edges.some((e) => e.isBypass);
  const hasCoordWorkSession = Boolean(swarm.coordinatorWorkConversationId?.trim());
  const coordLastError =
    !terminal && model.coordinatorStatus === 'failed' ? (swarm.coordinatorLastError?.trim() ?? '') : '';

  const mobileOutgoingEdges = useMemo(() => {
    const map = new Map<string, FlowEdge[]>();
    for (const edge of model.edges) {
      const list = map.get(edge.fromKey);
      if (list) list.push(edge);
      else map.set(edge.fromKey, [edge]);
    }
    return map;
  }, [model.edges]);

  const edgeTargetLabel = (key: string, fallback: string): string =>
    key === COORDINATOR_NODE_KEY ? coordLabel : fallback;

  const edgeJumpAriaLabel = (edge: FlowEdge): string => {
    const from = edge.fromLabel === COORDINATOR_NODE_KEY ? coordLabel : edge.fromLabel;
    const to = edgeTargetLabel(edge.toKey, edge.toLabel);
    return edge.state === 'handed_off'
      ? t('swarm.flow.edgeJumpHandoffAria', { from, to })
      : t('swarm.flow.edgeJumpAria', { from, to });
  };

  const getVisibleMobileEdges = (fromKey: string, role: SwarmMemberView['role']): FlowEdge[] => {
    const outgoing = mobileOutgoingEdges.get(fromKey) ?? [];
    if (outgoing.length === 0) return [];
    const singleVerifier = model.verifiers.length === 1;
    return outgoing.filter((edge) => {
      // 只有一个 verifier 且还没交接时省略这一行，手机端更紧凑。
      if (
        role !== 'verifier' &&
        singleVerifier &&
        edge.lane === 'worker-verifier' &&
        edge.state === 'pending' &&
        edge.latestSeq === undefined
      ) {
        return false;
      }
      return true;
    });
  };

  const renderMobileEdgeFooter = (edges: readonly FlowEdge[]) =>
    edges.map((edge) => {
      const target = edgeTargetLabel(edge.toKey, edge.toLabel);
      if (edge.latestSeq !== undefined) {
        const jumpLabel = edgeJumpAriaLabel(edge);
        return (
          <button
            key={edge.id}
            type="button"
            data-testid={`swarm-flow-mobile-edge-${edge.id}`}
            onClick={() => onJumpToBoardSeq(edge.latestSeq!)}
            aria-label={jumpLabel}
            title={jumpLabel}
            className={`w-full min-h-[40px] px-2.5 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2 text-left text-[11px] transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)] cursor-pointer ${
              edge.activeFlow
                ? 'text-sky-700 dark:text-sky-300 bg-sky-500/[0.04]'
                : 'text-[var(--text-secondary)]'
            }`}
          >
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <span
                aria-hidden="true"
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  edge.activeFlow
                    ? 'bg-sky-500 dark:bg-sky-400'
                    : edge.state === 'handed_off'
                      ? 'bg-[var(--text-muted)]'
                      : 'border border-[var(--border-strong)]'
                }`}
              />
              <span className="truncate">
                {edge.state === 'handed_off'
                  ? t('swarm.flow.mobileHandedOff', { target })
                  : t('swarm.flow.mobileMessaged', { target })}
              </span>
            </span>
            <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-60" aria-hidden="true" />
          </button>
        );
      }
      const pendingText =
        edge.state === 'unknown'
          ? t('swarm.flow.edgeUnknown')
          : model.verifiers.length > 1 || edge.lane === 'verifier-coordinator'
            ? t('swarm.flow.mobilePendingTarget', { target })
            : t('swarm.flow.mobilePending');
      return (
        <div
          key={edge.id}
          className="w-full px-2.5 py-1.5 border-t border-[var(--border-subtle)] flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]"
        >
          <span className="truncate">{pendingText}</span>
        </div>
      );
    });

  const renderMemberCard = (item: FlowMemberItem, mode: 'desktop' | 'mobile') => {
    const { member, indentDepth, orphanParent, verdictCount } = item;
    const visual = memberStateBadge(member, swarm.status, terminal, t);
    const activityText =
      !terminal && member.state === 'working'
        ? formatMemberActivityText(member.activity, nowTick, t)
        : '';
    const summary = member.summary?.trim() ?? '';
    const errorText = !terminal && member.state === 'stopped' ? (member.error?.trim() ?? '') : '';
    const roleLabel = member.role === 'verifier' ? t('swarm.role.verifier') : t('swarm.role.worker');
    const ariaParts = [
      t('swarm.flow.nodeAria', { role: roleLabel, name: member.name, state: visual.label }),
      summary,
      activityText,
      verdictCount > 0 ? t('swarm.flow.verdictCount', { count: verdictCount }) : '',
    ].filter(Boolean);

    const indentPx = indentDepth === 0 ? 0 : indentDepth === 1 ? 14 : 26;
    const mobileEdges =
      mode === 'mobile' ? getVisibleMobileEdges(memberNodeKey(member.name), member.role) : [];
    const cardBody = (
      <>
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5 min-w-0">
            {visual.icon}
            <span className="text-[12.5px] font-semibold text-[var(--text-primary)] truncate">
              {member.name}
            </span>
          </span>
          <span className={`text-[11px] whitespace-nowrap shrink-0 ${visual.badgeClass}`}>
            {visual.label}
          </span>
        </div>
        {(indentDepth > 0 || orphanParent) && (
          <div className="mt-0.5 text-[11px] text-[var(--text-muted)] truncate">
            {orphanParent
              ? t('swarm.members.orphanParent', { name: orphanParent })
              : t('swarm.flow.parentTag', { parent: member.parentName?.trim() ?? '' })}
          </div>
        )}
        {summary && (
          <p className="mt-1 text-[11.5px] leading-snug text-[var(--text-secondary)] line-clamp-2 [overflow-wrap:anywhere]">
            {summary}
          </p>
        )}
        {activityText && (
          <p
            data-testid={`swarm-flow-activity-${member.name}`}
            className="mt-1 text-[11px] leading-snug text-sky-700 dark:text-sky-300 truncate"
          >
            {activityText}
          </p>
        )}
        {errorText && (
          <p className="mt-1 text-[11px] leading-snug text-rose-700 dark:text-rose-300 line-clamp-1 [overflow-wrap:anywhere]">
            {errorText}
          </p>
        )}
        {member.role === 'verifier' && verdictCount > 0 && (
          <p
            data-testid={`swarm-flow-verdict-count-${member.name}`}
            className="mt-1 text-[11px] leading-snug text-[var(--text-secondary)] tabular-nums"
          >
            {t('swarm.flow.verdictCount', { count: verdictCount })}
          </p>
        )}
      </>
    );

    const cardNode =
      mode === 'mobile' && mobileEdges.length > 0 ? (
        <div className={`w-full min-w-0 rounded-[var(--radius-md)] border overflow-hidden ${visual.cardClass}`}>
          <button
            type="button"
            data-testid={`swarm-flow-node-${member.name}`}
            aria-label={ariaParts.join(' · ')}
            onClick={() => onOpenMemberTranscript(member)}
            className="w-full min-w-0 min-h-[44px] text-left px-2.5 py-1.5 transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)] cursor-pointer"
          >
            {cardBody}
          </button>
          {renderMobileEdgeFooter(mobileEdges)}
        </div>
      ) : (
        <button
          type="button"
          ref={mode === 'desktop' ? registerNodeRef(memberNodeKey(member.name)) : undefined}
          data-testid={`swarm-flow-node-${member.name}`}
          aria-label={ariaParts.join(' · ')}
          onClick={() => onOpenMemberTranscript(member)}
          className={`w-full min-w-0 text-left rounded-[var(--radius-md)] border px-2.5 ${
            mode === 'mobile' ? 'py-1.5 min-h-[44px]' : 'py-2'
          } transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] cursor-pointer ${visual.cardClass}`}
        >
          {cardBody}
        </button>
      );

    if (indentDepth === 0) return <div key={member.name} className="min-w-0">{cardNode}</div>;

    return (
      <div
        key={member.name}
        className="relative min-w-0"
        style={{ paddingLeft: `${indentPx}px` }}
      >
        <span
          aria-hidden="true"
          className="absolute top-0 bottom-0 border-l border-[var(--border-strong)] opacity-60"
          style={{ left: `${indentPx - 8}px` }}
        />
        <span
          aria-hidden="true"
          className="absolute top-5 w-2 border-t border-[var(--border-strong)] opacity-60"
          style={{ left: `${indentPx - 8}px` }}
        />
        {cardNode}
      </div>
    );
  };

  const renderCoordinatorCard = (mode: 'desktop' | 'mobile') => (
    <button
      type="button"
      ref={mode === 'desktop' ? registerNodeRef(COORDINATOR_NODE_KEY) : undefined}
      data-testid="swarm-flow-node-coordinator"
      aria-label={t('swarm.flow.coordinatorAria', { state: coordVisual.label })}
      onClick={onOpenCoordinatorTranscript}
      className={`w-full min-w-0 text-left rounded-[var(--radius-md)] border px-2.5 py-2 transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] cursor-pointer ${
        mode === 'mobile' ? 'min-h-[44px]' : ''
      } ${coordVisual.cardClass}`}
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <span className="inline-flex items-center gap-1.5 min-w-0">
          {coordVisual.icon}
          <span className="text-[12.5px] font-semibold text-[var(--text-primary)] truncate">
            {coordLabel}
          </span>
        </span>
        <span className={`text-[11px] whitespace-nowrap shrink-0 ${coordVisual.badgeClass}`}>
          {coordVisual.label}
        </span>
      </div>
      <p className="mt-1 text-[11px] text-[var(--text-muted)] truncate">
        {t(hasCoordWorkSession ? 'swarm.flow.coordinatorWorkSession' : 'swarm.flow.coordinatorMainChat')}
      </p>
      {coordLastError && (
        <p className="mt-1 text-[11px] leading-snug text-rose-700 dark:text-rose-300 line-clamp-2 [overflow-wrap:anywhere]">
          {coordLastError}
        </p>
      )}
    </button>
  );



  const hasMembers = model.workers.length > 0 || model.verifiers.length > 0;

  return (
    <section
      data-testid="swarm-flow-diagram"
      aria-label={t('swarm.flow.title')}
      className="space-y-2 min-w-0"
    >
      {hasOlder && model.hasUnknownEdges && (
        <div
          data-testid="swarm-flow-partial-hint"
          className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 flex items-center justify-between gap-2 flex-wrap text-[11px] text-[var(--text-secondary)]"
        >
          <span className="min-w-0 flex-1 break-words">{t('swarm.flow.partialHint')}</span>
          {onLoadOlder && (
            <button
              type="button"
              disabled={loadingOlder}
              onClick={onLoadOlder}
              className="min-h-[32px] px-2.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              {t('swarm.flow.loadOlderBtn')}
            </button>
          )}
        </div>
      )}

      {/* Desktop: HTML cards + SVG Bezier edges */}
      <div className="hidden sm:block rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_55%,transparent)] px-3.5 py-3 min-w-0">
        {!hasMembers ? (
          <div className="py-6 flex items-center justify-center gap-3 text-[12px] text-[var(--text-muted)]">
            <span>{t('swarm.flow.noMembersYet')}</span>
            <ArrowRight className="w-4 h-4 shrink-0 opacity-60" aria-hidden="true" />
            <div className="w-[210px] shrink-0">{renderCoordinatorCard('desktop')}</div>
          </div>
        ) : (
          <>
            <div
              className={`grid gap-x-[68px] mb-2 text-[11px] font-medium text-[var(--text-muted)] ${
                model.hasVerifiers
                  ? 'grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,0.95fr)]'
                  : 'grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]'
              }`}
            >
              <span className="flex items-center justify-between gap-2 px-0.5">
                <span>{t('swarm.flow.colWorkers')}</span>
                <span className="tabular-nums">{model.workers.length}</span>
              </span>
              {model.hasVerifiers && (
                <span className="flex items-center justify-between gap-2 px-0.5">
                  <span>{t('swarm.flow.colVerifiers')}</span>
                  <span className="tabular-nums">{model.verifiers.length}</span>
                </span>
              )}
              <span className="px-0.5">{t('swarm.flow.colCoordinator')}</span>
            </div>

            <div
              ref={desktopCanvasRef}
              className={`relative ${hasBypass ? 'py-7' : 'py-1'}`}
            >
              {measured && measured.curves.length > 0 && (
                <svg
                  className="pointer-events-none absolute inset-0 w-full h-full overflow-hidden"
                  width={measured.width}
                  height={measured.height}
                  viewBox={`0 0 ${measured.width} ${measured.height}`}
                  aria-hidden="true"
                >
                  {measured.curves.map((curve) => {
                    const { edge } = curve;
                    const highlighted = hoveredEdgeId === edge.id;
                    const isSolid = edge.state === 'handed_off';
                    const dash = isSolid
                      ? undefined
                      : edge.state === 'unknown'
                        ? '2 4'
                        : '5 4';
                    return (
                      <g key={edge.id}>
                        <path
                          d={curve.path}
                          fill="none"
                          strokeWidth={highlighted ? 2.25 : edge.activeFlow ? 2 : isSolid ? 1.6 : 1.25}
                          strokeDasharray={dash}
                          strokeLinecap="round"
                          className={`transition-colors ${edgeStrokeClass(edge, highlighted)}`}
                        />
                        {edge.activeFlow && (
                          <path
                            d={curve.path}
                            fill="none"
                            pathLength={100}
                            strokeWidth={highlighted ? 3 : 2.5}
                            strokeLinecap="round"
                            className="swarm-edge-flowing stroke-sky-700 dark:stroke-sky-100"
                          />
                        )}
                      </g>
                    );
                  })}
                </svg>
              )}

              {/* Clickable midpoint markers >= 32px (icon only, no confusing seq numbers) */}
              {measured?.curves.map((curve) => {
                const { edge } = curve;
                if (edge.latestSeq === undefined) return null;
                const jumpLabel = edgeJumpAriaLabel(edge);
                const highlighted = hoveredEdgeId === edge.id;
                return (
                  <button
                    key={`marker:${edge.id}`}
                    type="button"
                    data-testid={`swarm-flow-edge-${edge.id}`}
                    aria-label={jumpLabel}
                    title={jumpLabel}
                    onMouseEnter={() => setHoveredEdgeId(edge.id)}
                    onMouseLeave={() => setHoveredEdgeId((prev) => (prev === edge.id ? null : prev))}
                    onFocus={() => setHoveredEdgeId(edge.id)}
                    onBlur={() => setHoveredEdgeId((prev) => (prev === edge.id ? null : prev))}
                    onClick={() => onJumpToBoardSeq(edge.latestSeq!)}
                    style={{
                      left: `${curve.markerX}px`,
                      top: `${curve.markerY}px`,
                      transform: 'translate(-50%, -50%)',
                    }}
                    className={`absolute z-10 w-8 h-8 min-w-[32px] min-h-[32px] p-0 rounded-full border inline-flex items-center justify-center shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] cursor-pointer ${
                      edge.activeFlow || highlighted
                        ? 'border-sky-500/60 bg-[var(--bg-elevated)] text-sky-700 dark:text-sky-300'
                        : edge.state === 'handed_off'
                          ? 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                          : 'border-dashed border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                    }`}
                  >
                    <MessageSquare className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  </button>
                );
              })}

              <div
                className={`relative z-[1] grid gap-x-[68px] items-stretch ${
                  model.hasVerifiers
                    ? 'grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,0.95fr)]'
                    : 'grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]'
                }`}
              >
                <div className="flex flex-col justify-center gap-2 min-w-0">
                  {model.workers.map((item) => renderMemberCard(item, 'desktop'))}
                </div>
                {model.hasVerifiers && (
                  <div className="flex flex-col justify-center gap-2.5 min-w-0">
                    {model.verifiers.map((item) => renderMemberCard(item, 'desktop'))}
                  </div>
                )}
                <div className="flex flex-col justify-center min-w-0">
                  {renderCoordinatorCard('desktop')}
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Mobile: compact vertical timeline with single left rail (>= 40px targets, no horizontal scroll) */}
      <div className="sm:hidden relative pl-4 space-y-2 min-w-0">
        <span
          aria-hidden="true"
          className="absolute left-[5px] top-2 bottom-2 w-px bg-[var(--border-strong)]"
        />

        {model.workers.length > 0 && (
          <div className="relative space-y-1.5 min-w-0">
            <span
              aria-hidden="true"
              className="absolute -left-[15px] top-1 w-2.5 h-2.5 rounded-full border-2 border-[var(--bg-elevated)] bg-[var(--text-secondary)]"
            />
            <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-muted)]">
              <span>{t('swarm.flow.colWorkersShort')}</span>
              <span className="tabular-nums">{model.workers.length}</span>
            </div>
            <div className="space-y-1.5 min-w-0">
              {model.workers.map((item) => renderMemberCard(item, 'mobile'))}
            </div>
          </div>
        )}

        {model.hasVerifiers && (
          <div className="relative space-y-1.5 min-w-0 pt-0.5">
            <span
              aria-hidden="true"
              className="absolute -left-[15px] top-1.5 w-2.5 h-2.5 rounded-full border-2 border-[var(--bg-elevated)] bg-[var(--text-secondary)]"
            />
            <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-muted)]">
              <span>{t('swarm.flow.colVerifiersShort')}</span>
              <span className="tabular-nums">{model.verifiers.length}</span>
            </div>
            <div className="space-y-1.5 min-w-0">
              {model.verifiers.map((item) => renderMemberCard(item, 'mobile'))}
            </div>
          </div>
        )}

        <div className="relative space-y-1.5 min-w-0 pt-0.5">
          <span
            aria-hidden="true"
            className="absolute -left-[15px] top-1.5 w-2.5 h-2.5 rounded-full border-2 border-[var(--bg-elevated)] bg-[var(--accent-brand)]"
          />
          <div className="text-[11px] font-medium text-[var(--text-muted)]">
            {t('swarm.flow.colCoordinatorShort')}
          </div>
          {!hasMembers && (
            <p className="text-[11.5px] text-[var(--text-muted)]">{t('swarm.flow.noMembersYet')}</p>
          )}
          {renderCoordinatorCard('mobile')}
        </div>
      </div>

      {/* Screen-reader equivalent text list for the flow graph */}
      <ul className="sr-only" data-testid="swarm-flow-sr-list">
        {model.edges.map((edge) => {
          const from = edge.fromLabel === COORDINATOR_NODE_KEY ? coordLabel : edge.fromLabel;
          const to = edgeTargetLabel(edge.toKey, edge.toLabel);
          const status =
            edge.state === 'handed_off'
              ? t('swarm.flow.srHandedOff')
              : edge.state === 'unknown'
                ? t('swarm.flow.srUnknown')
                : t('swarm.flow.srPending');
          return <li key={edge.id}>{t('swarm.flow.srEdge', { from, to, status })}</li>;
        })}
      </ul>
    </section>
  );
};
