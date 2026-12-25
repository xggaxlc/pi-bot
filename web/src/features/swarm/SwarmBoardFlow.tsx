import React, { Suspense, useState } from 'react';
import { ArrowRight, CheckCircle2, ChevronDown, ChevronUp, MessageSquare, XCircle } from 'lucide-react';
import type { SwarmDetailView, SwarmMessageKind } from '../../types';
import { InlineMarkdown } from '../../components/InlineMarkdown';
import { useI18n } from '../../lib/i18n';
import { SwarmMessageBadge } from './SwarmMessageBadge';
import {
  formatShortClock,
  formatSwarmDuration,
  isSwarmTerminal,
  type SwarmFlowStep,
} from './swarmDisplay';

function flowKindBadgeClass(kind: SwarmMessageKind, urgent: boolean): string {
  if (urgent || kind === 'question') {
    return 'bg-amber-500/15 text-amber-800 border-amber-500/30 dark:bg-amber-500/20 dark:text-amber-200 dark:border-amber-400/35';
  }
  if (kind === 'brief') {
    return 'bg-indigo-500/[0.12] text-indigo-700 border-indigo-500/25 dark:bg-indigo-500/20 dark:text-indigo-200 dark:border-indigo-400/30';
  }
  if (kind === 'verdict') {
    return 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-subtle)]';
  }
  if (kind === 'handoff') {
    return 'bg-sky-500/[0.12] text-sky-700 border-sky-500/25 dark:bg-sky-500/20 dark:text-sky-200 dark:border-sky-400/30';
  }
  return 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-subtle)]';
}

function flowDotClass(step: SwarmFlowStep): string {
  if (step.closeInfo?.outcome === 'completed') return 'bg-emerald-500';
  if (step.kind === 'verdict') {
    if (step.verdict === 'fail') return 'bg-orange-500';
    if (step.verdict === 'pass') return 'bg-emerald-500';
    return 'bg-[var(--text-muted)]';
  }
  if (step.closeInfo?.outcome === 'cancelled' || step.urgent) return 'bg-rose-500';
  if (step.kind === 'question') return 'bg-amber-500';
  if (step.kind === 'brief') return 'bg-indigo-500';
  if (step.kind === 'handoff') return 'bg-sky-500';
  if (step.isSystem) return 'bg-[var(--border-strong)]';
  return 'bg-[var(--text-muted)]';
}

export const SwarmBoardFlow: React.FC<{
  swarm: SwarmDetailView;
  steps: SwarmFlowStep[];
  hasAnyMessages: boolean;
  authorLabel: (name: string) => string;
  msgKindLabel: (kind: string) => string;
  onLocateInChat: (seq: number) => void;
}> = ({ swarm, steps, hasAnyMessages, authorLabel, msgKindLabel, onLocateInChat }) => {
  const { t } = useI18n();
  const [expandedSeq, setExpandedSeq] = useState<number | null>(null);
  const terminal = isSwarmTerminal(swarm.status);
  const durationMs =
    swarm.closedAt && swarm.createdAt ? Math.max(0, swarm.closedAt - swarm.createdAt) : Math.max(0, swarm.updatedAt - swarm.createdAt);

  if (steps.length === 0) {
    return (
      <p className="text-[12px] text-[var(--text-muted)] text-center py-8">
        {t(hasAnyMessages ? 'swarm.board.emptyFiltered' : 'swarm.board.empty')}
      </p>
    );
  }

  return (
    <div data-testid="swarm-board-flow" className="space-y-0.5 py-1">
      {steps.map((step, idx) => {
        const isExpanded = expandedSeq === step.seq;
        const isLast = idx === steps.length - 1;
        const clock = formatShortClock(step.createdAt);

        if (step.closeInfo) {
          const isOk = step.closeInfo.outcome === 'completed';
          return (
            <div key={step.seq} className="relative flex gap-2.5 pl-1 pt-2">
              <div className="flex flex-col items-center shrink-0 w-10 pt-0.5">
                <span className="text-[10px] text-[var(--text-muted)] tabular-nums">{clock}</span>
              </div>
              <div className="flex flex-col items-center shrink-0 w-3.5 pt-1">
                {isOk ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                ) : (
                  <XCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
                )}
              </div>
              <div
                className={`flex-1 min-w-0 rounded-[var(--radius-md)] border px-2.5 py-2 text-[11.5px] ${
                  isOk
                    ? 'border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-900 dark:text-emerald-100'
                    : 'border-rose-500/25 bg-rose-500/[0.06] text-rose-900 dark:text-rose-100'
                }`}
              >
                <div className="font-medium">
                  {t(isOk ? 'swarm.board.flowDone' : 'swarm.board.flowCancelled', {
                    duration: formatSwarmDuration(durationMs),
                    count: swarm.boardSeq || steps.length,
                  })}
                </div>
                {step.closeInfo.summary && (
                  <div className="mt-1 text-[11.5px] text-[var(--text-secondary)] leading-relaxed [overflow-wrap:anywhere]">
                    <Suspense fallback={<span className="whitespace-pre-wrap">{step.closeInfo.summary}</span>}>
                      <InlineMarkdown text={step.closeInfo.summary} />
                    </Suspense>
                  </div>
                )}
              </div>
            </div>
          );
        }

        if (step.isSystem) {
          return (
            <div key={step.seq} className="relative flex gap-2.5 pl-1">
              <div className="flex flex-col items-center shrink-0 w-10 pt-1">
                <span className="text-[10px] text-[var(--text-muted)] tabular-nums">{clock}</span>
              </div>
              <div className="flex flex-col items-center shrink-0 w-3.5">
                <span className="w-1.5 h-1.5 mt-2 rounded-full bg-[var(--border-strong)] shrink-0" />
                {!isLast && <span className="flex-1 w-px bg-[var(--border-subtle)] my-0.5" />}
              </div>
              <div className="flex-1 min-w-0 py-1 text-[11px] text-[var(--text-muted)] [overflow-wrap:anywhere]">
                {step.preview || step.cleanBody}
              </div>
            </div>
          );
        }

        const targetsText =
          step.targets.length > 0 ? step.targets.map((name) => authorLabel(name)).join(', ') : '';

        return (
          <div key={step.seq} className="relative flex gap-2.5 pl-1">
            <div className="flex flex-col items-center shrink-0 w-10 pt-1.5">
              <span className="text-[10px] text-[var(--text-muted)] tabular-nums">{clock}</span>
            </div>
            <div className="flex flex-col items-center shrink-0 w-3.5">
              <span className={`w-2 h-2 mt-2 rounded-full shrink-0 ${flowDotClass(step)}`} />
              {!isLast && <span className="flex-1 w-px bg-[var(--border-subtle)] my-0.5" />}
            </div>
            <div className="flex-1 min-w-0 pb-2">
              <button
                type="button"
                onClick={() => setExpandedSeq(isExpanded ? null : step.seq)}
                aria-expanded={isExpanded}
                className="w-full text-left rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[color-mix(in_srgb,var(--bg-hover)_60%,transparent)] px-2.5 py-2 transition-colors cursor-pointer"
              >
                <div className="flex items-center flex-wrap gap-1.5 text-[11.5px] min-w-0">
                  <span className="font-semibold text-[var(--text-primary)] break-all">
                    {authorLabel(step.author)}
                  </span>
                  {step.kind === 'verdict' && !step.isAutoFallback && step.verdict ? (
                    <SwarmMessageBadge msg={step} t={t} compact />
                  ) : (
                    <span
                      className={`px-1.5 py-0.5 rounded-full border text-[10px] font-medium leading-none whitespace-nowrap shrink-0 ${flowKindBadgeClass(step.kind, step.urgent)}`}
                    >
                      {step.isAutoFallback ? t('swarm.board.autoSummary') : msgKindLabel(step.kind)}
                    </span>
                  )}
                  {step.urgent && (
                    <span className="px-1.5 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-300 text-[10px] font-medium leading-none whitespace-nowrap shrink-0">
                      {t('swarm.board.urgent')}
                    </span>
                  )}
                  {targetsText && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] min-w-0">
                      <ArrowRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                      <span className="truncate">{targetsText}</span>
                    </span>
                  )}
                  <span className="ml-auto text-[var(--text-muted)] shrink-0">
                    {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                  </span>
                </div>
                {!isExpanded && step.preview && (
                  <p className="mt-1 text-[11.5px] text-[var(--text-muted)] line-clamp-1 [overflow-wrap:anywhere]">
                    {step.preview}
                  </p>
                )}
              </button>

              {isExpanded && (
                <div className="mt-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-2 space-y-2 text-[12px] text-[var(--text-primary)] leading-relaxed [overflow-wrap:anywhere]">
                  {step.cleanBody ? (
                    <Suspense fallback={<div className="whitespace-pre-wrap">{step.cleanBody}</div>}>
                      <InlineMarkdown text={step.cleanBody} />
                    </Suspense>
                  ) : step.isAutoFallback ? (
                    <div className="text-[11.5px] text-[var(--text-muted)] italic">{t('swarm.board.autoSummary')}</div>
                  ) : null}
                  <div className="flex justify-end pt-0.5 border-t border-[color-mix(in_srgb,var(--border-subtle)_70%,transparent)]">
                    <button
                      type="button"
                      onClick={() => onLocateInChat(step.seq)}
                      className="inline-flex items-center gap-1 text-[11px] text-[var(--accent-brand)] hover:opacity-80 cursor-pointer pt-1"
                    >
                      <MessageSquare className="w-3 h-3" aria-hidden="true" />
                      <span>{t('swarm.board.locateInChat')}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })}
      {terminal && !steps.some((s) => s.closeInfo) && (
        <div className="flex items-center gap-2 pt-2 text-[11px] text-[var(--text-muted)]">
          <span className="flex-1 h-px bg-[var(--border-subtle)]" />
          <span>
            {t(swarm.status === 'cancelled' ? 'swarm.board.flowCancelled' : 'swarm.board.flowDone', {
              duration: formatSwarmDuration(durationMs),
              count: swarm.boardSeq || steps.length,
            })}
          </span>
          <span className="flex-1 h-px bg-[var(--border-subtle)]" />
        </div>
      )}
    </div>
  );
};
