import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, MessageSquare, RotateCcw } from 'lucide-react';
import type { SwarmDetailView, SwarmMemberView } from '../../types';
import { useI18n } from '../../lib/i18n';
import { isSwarmTerminal } from './swarmDisplay';
import {
  COORDINATOR_NODE_KEY,
  computeEdgeCurve,
  deconflictEdgeMarkers,
  memberNodeKey,
  type EdgeCurveGeometry,
  type FlowEdge,
  type NodeBoxRect,
  type SwarmFlowModel,
} from './swarmFlowLayout';
import { SwarmFlowCoordinatorNode, SwarmFlowMemberNode } from './SwarmFlowNode';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface MeasuredGraph {
  width: number;
  height: number;
  curves: EdgeCurveGeometry[];
}

function edgeStrokeClass(edge: FlowEdge, highlighted: boolean): string {
  if (edge.activeReject) {
    return highlighted
      ? 'stroke-orange-600 dark:stroke-orange-300'
      : 'stroke-orange-500/85 dark:stroke-orange-400/80';
  }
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
  messagesLoaded?: boolean;
  messagesError?: string;
  onRetryMessages?: () => void;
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
  messagesLoaded = true,
  messagesError,
  onRetryMessages,
  loadingOlder = false,
  onLoadOlder,
  onOpenMemberTranscript,
  onOpenCoordinatorTranscript,
  onJumpToBoardSeq,
}) => {
  const { t } = useI18n();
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

    const verifierRects: NodeBoxRect[] = model.verifiers
      .map((v) => rects.get(memberNodeKey(v.member.name)))
      .filter((r): r is NodeBoxRect => Boolean(r));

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
          obstacleRects: edge.isBypass ? verifierRects : undefined,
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
            c.edge.activeReject === curves[i]!.edge.activeReject &&
            c.edge.rejectCount === curves[i]!.edge.rejectCount &&
            c.edge.latestSeq === curves[i]!.edge.latestSeq &&
            c.path === curves[i]!.path &&
            c.edge.activeReject === curves[i]!.edge.activeReject &&
            c.edge.rejectCount === curves[i]!.edge.rejectCount &&
            Math.abs(c.markerX - curves[i]!.markerX) < 0.5 &&
            Math.abs(c.markerY - curves[i]!.markerY) < 0.5,
        )
      ) {
        return prev;
      }
      return { width: cRect.width, height: cRect.height, curves };
    });
  }, [model.edges, model.verifiers]);

  useIsomorphicLayoutEffect(() => {
    measureEdges();
    const container = desktopCanvasRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measureEdges());
    ro.observe(container);
    for (const el of nodeRefs.current.values()) ro.observe(el);
    return () => ro.disconnect();
  }, [measureEdges, model.workers, model.verifiers, swarm.status, swarm.coordinatorStatus]);

  const mobileOutgoingEdges = useMemo(() => {
    const map = new Map<string, FlowEdge[]>();
    for (const edge of model.edges) {
      const list = map.get(edge.fromKey);
      if (list) list.push(edge);
      else map.set(edge.fromKey, [edge]);
    }
    return map;
  }, [model.edges]);

  const coordLabel = t('swarm.flow.coordinatorLabel');
  const hasMembers = model.workers.length > 0 || model.verifiers.length > 0;
  const hasBypass = model.edges.some((e) => e.isBypass);
  const hasActiveRejectEdge = model.edges.some((e) => Boolean(e.activeReject && e.rejectCount));
  const gridGapClass = hasActiveRejectEdge ? 'gap-x-[84px]' : 'gap-x-[68px]';
  const edgeTargetLabel = (toKey: string, toLabel: string) =>
    toKey === COORDINATOR_NODE_KEY ? coordLabel : toLabel;

  const edgeJumpAriaLabel = (edge: FlowEdge): string => {
    const from = edge.fromLabel === COORDINATOR_NODE_KEY ? coordLabel : edge.fromLabel;
    const to = edgeTargetLabel(edge.toKey, edge.toLabel);
    if (edge.activeReject && edge.rejectCount) {
      return t('swarm.flow.edgeReturnedAria', { from, to, count: edge.rejectCount });
    }
    return edge.state === 'handed_off'
      ? t('swarm.flow.edgeJumpHandoffAria', { from, to })
      : t('swarm.flow.edgeJumpAria', { from, to });
  };

  const getVisibleMobileEdges = (fromKey: string, role: SwarmMemberView['role']): FlowEdge[] => {
    const outgoing = mobileOutgoingEdges.get(fromKey) ?? [];
    if (outgoing.length === 0) return [];
    const singleVerifier = model.verifiers.length === 1;
    return outgoing.filter((edge) => {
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

  const bypassPaddingClass = hasBypass ? 'py-12' : 'py-1';
  const terminal = isSwarmTerminal(swarm.status);

  return (
    <section
      data-testid="swarm-flow-diagram"
      aria-label={t('swarm.flow.title')}
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 sm:p-4 space-y-3 min-w-0"
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
          {t('swarm.flow.title')}
        </span>
        {!messagesLoaded && messagesError && onRetryMessages ? (
          <button
            type="button"
            data-testid="swarm-flow-retry-messages"
            onClick={onRetryMessages}
            className="text-[11.5px] font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer whitespace-nowrap"
          >
            {t('swarm.action.retry')}
          </button>
        ) : (
          messagesLoaded && model.hasUnknownEdges && hasOlder && onLoadOlder && (
            <button
              type="button"
              data-testid="swarm-flow-load-older"
              disabled={loadingOlder}
              onClick={onLoadOlder}
              className="text-[11.5px] font-medium text-[var(--accent-brand)] hover:opacity-80 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {loadingOlder ? t('common.loading') : t('swarm.flow.loadOlderBtn')}
            </button>
          )
        )}
      </div>

      {!messagesLoaded && messagesError ? (
        <p
          data-testid="swarm-flow-messages-error"
          className="text-[11px] leading-snug text-rose-600 dark:text-rose-400"
        >
          {t('swarm.flow.messagesLoadError')}
        </p>
      ) : !messagesLoaded ? (
        <p
          data-testid="swarm-flow-loading-hint"
          className="text-[11px] leading-snug text-[var(--text-muted)]"
        >
          {t('swarm.flow.messagesLoadingHint')}
        </p>
      ) : (
        model.hasUnknownEdges && hasOlder && (
          <p
            data-testid="swarm-flow-partial-hint"
            className="text-[11px] leading-snug text-[var(--text-muted)]"
          >
            {t('swarm.flow.partialHint')}
          </p>
        )
      )}

      {/* Desktop: fixed columns worker -> verifier -> coordinator */}
      <div className="hidden sm:block min-w-0">
        {!hasMembers ? (
          <div className="flex items-center justify-between gap-4 py-1">
            <p className="text-[12px] text-[var(--text-muted)]">{t('swarm.flow.noMembersYet')}</p>
            <div className="w-[220px] shrink-0">
              <SwarmFlowCoordinatorNode
                swarm={swarm}
                model={model}
                nowTick={nowTick}
                mode="desktop"
                registerNodeRef={registerNodeRef}
                onOpenCoordinatorTranscript={onOpenCoordinatorTranscript}
                t={t}
              />
            </div>
          </div>
        ) : (
          <>
            <div
              className={`grid ${gridGapClass} text-[11px] font-medium text-[var(--text-muted)] mb-2 ${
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

            <div ref={desktopCanvasRef} className={`relative ${bypassPaddingClass}`}>
              {measured && measured.curves.length > 0 && (
                <svg
                  className="pointer-events-none absolute inset-0 w-full h-full overflow-visible"
                  width={measured.width}
                  height={measured.height}
                  viewBox={`0 0 ${measured.width} ${measured.height}`}
                  aria-hidden="true"
                >
                  {measured.curves.map((curve) => {
                    const { edge } = curve;
                    const highlighted = hoveredEdgeId === edge.id;
                    const isSolid = edge.state === 'handed_off' || edge.activeReject === true;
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
                          strokeWidth={highlighted ? 2.25 : edge.activeFlow || edge.activeReject ? 2 : isSolid ? 1.6 : 1.25}
                          strokeDasharray={dash}
                          strokeLinecap="round"
                          className={`transition-colors ${edgeStrokeClass(edge, highlighted)}`}
                        />
                        {edge.activeFlow && !edge.activeReject && (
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

              {measured?.curves.map((curve) => {
                const { edge } = curve;
                const jumpSeq = edge.activeReject ? (edge.latestRejectSeq ?? edge.latestSeq) : edge.latestSeq;
                if (jumpSeq === undefined) return null;
                const jumpLabel = edgeJumpAriaLabel(edge);
                const highlighted = hoveredEdgeId === edge.id;
                const isRejectMarker = Boolean(edge.activeReject && edge.rejectCount);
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
                    onClick={() => onJumpToBoardSeq(jumpSeq)}
                    style={{
                      left: `${curve.markerX}px`,
                      top: `${curve.markerY}px`,
                      transform: 'translate(-50%, -50%)',
                    }}
                    className={`absolute z-10 h-8 min-w-[32px] min-h-[32px] rounded-full border inline-flex items-center justify-center gap-0.5 shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] cursor-pointer ${
                      isRejectMarker ? 'px-1.5 text-[10px] font-medium whitespace-nowrap' : 'w-8 p-0'
                    } ${
                      isRejectMarker
                        ? 'border-orange-500/70 bg-[var(--bg-elevated)] text-orange-700 dark:text-orange-300'
                        : edge.activeFlow || highlighted
                          ? 'border-sky-500/60 bg-[var(--bg-elevated)] text-sky-700 dark:text-sky-300'
                          : edge.state === 'handed_off'
                            ? 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                            : 'border-dashed border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {isRejectMarker ? (
                      <>
                        <RotateCcw className="w-3 h-3 shrink-0" aria-hidden="true" />
                        <span className="tabular-nums">{t('swarm.flow.edgeReturnedBadge', { count: edge.rejectCount ?? 0 })}</span>
                      </>
                    ) : edge.state === 'handed_off' ? (
                      <ArrowRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <MessageSquare className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    )}
                  </button>
                );
              })}

              <div
                className={`relative z-[1] grid ${gridGapClass} items-stretch ${
                  model.hasVerifiers
                    ? 'grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,0.95fr)]'
                    : 'grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]'
                }`}
              >
                <div className="flex flex-col justify-center gap-2 min-w-0">
                  {model.workers.map((item) => (
                    <SwarmFlowMemberNode
                      key={item.member.name}
                      item={item}
                      swarmStatus={swarm.status}
                      nowTick={nowTick}
                      mode="desktop"
                      mobileEdges={[]}
                      edgeTargetLabel={edgeTargetLabel}
                      edgeJumpAriaLabel={edgeJumpAriaLabel}
                      registerNodeRef={registerNodeRef}
                      onOpenMemberTranscript={onOpenMemberTranscript}
                      onJumpToBoardSeq={onJumpToBoardSeq}
                      t={t}
                    />
                  ))}
                </div>
                {model.hasVerifiers && (
                  <div className="flex flex-col justify-center gap-2.5 min-w-0">
                    {model.verifiers.map((item) => (
                      <SwarmFlowMemberNode
                        key={item.member.name}
                        item={item}
                        swarmStatus={swarm.status}
                        nowTick={nowTick}
                        mode="desktop"
                        mobileEdges={[]}
                        edgeTargetLabel={edgeTargetLabel}
                        edgeJumpAriaLabel={edgeJumpAriaLabel}
                        registerNodeRef={registerNodeRef}
                        onOpenMemberTranscript={onOpenMemberTranscript}
                        onJumpToBoardSeq={onJumpToBoardSeq}
                        t={t}
                      />
                    ))}
                  </div>
                )}
                <div className="flex flex-col justify-center min-w-0">
                  <SwarmFlowCoordinatorNode
                    swarm={swarm}
                    model={model}
                    nowTick={nowTick}
                    mode="desktop"
                    registerNodeRef={registerNodeRef}
                    onOpenCoordinatorTranscript={onOpenCoordinatorTranscript}
                    t={t}
                  />
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Mobile: compact vertical timeline (review badges on worker cards, no crossing lines) */}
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
              {model.workers.map((item) => (
                <SwarmFlowMemberNode
                  key={item.member.name}
                  item={item}
                  swarmStatus={swarm.status}
                  nowTick={nowTick}
                  mode="mobile"
                  mobileEdges={terminal ? [] : getVisibleMobileEdges(memberNodeKey(item.member.name), item.member.role)}
                  edgeTargetLabel={edgeTargetLabel}
                  edgeJumpAriaLabel={edgeJumpAriaLabel}
                  onOpenMemberTranscript={onOpenMemberTranscript}
                  onJumpToBoardSeq={onJumpToBoardSeq}
                  t={t}
                />
              ))}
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
              {model.verifiers.map((item) => (
                <SwarmFlowMemberNode
                  key={item.member.name}
                  item={item}
                  swarmStatus={swarm.status}
                  nowTick={nowTick}
                  mode="mobile"
                  mobileEdges={terminal ? [] : getVisibleMobileEdges(memberNodeKey(item.member.name), item.member.role)}
                  edgeTargetLabel={edgeTargetLabel}
                  edgeJumpAriaLabel={edgeJumpAriaLabel}
                  onOpenMemberTranscript={onOpenMemberTranscript}
                  onJumpToBoardSeq={onJumpToBoardSeq}
                  t={t}
                />
              ))}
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
          <SwarmFlowCoordinatorNode
            swarm={swarm}
            model={model}
            nowTick={nowTick}
            mode="mobile"
            onOpenCoordinatorTranscript={onOpenCoordinatorTranscript}
            t={t}
          />
        </div>
      </div>

      {/* Screen-reader equivalent text list for the flow graph */}
      <ul className="sr-only" data-testid="swarm-flow-sr-list">
        {model.edges.map((edge) => {
          const from = edge.fromLabel === COORDINATOR_NODE_KEY ? coordLabel : edge.fromLabel;
          const to = edgeTargetLabel(edge.toKey, edge.toLabel);
          const status = edge.activeReject && edge.rejectCount
            ? t('swarm.review.rejectCount', { count: edge.rejectCount })
            : edge.state === 'handed_off'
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
