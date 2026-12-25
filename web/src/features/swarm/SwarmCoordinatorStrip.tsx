import React from 'react';
import { AlertTriangle, Bot, Cpu, MessageSquare, Network, Sparkles } from 'lucide-react';
import type { AcpAgentStatus, ModelInfo, SwarmView, ThinkingLevel } from '../../types';
import { useI18n } from '../../lib/i18n';
import { formatAcpPlatformLabel } from '../../lib/acpLabel';
import { formatThinkingLabel, getThinkingLabel } from '../../lib/modelThinking';
import { resolveWorkModelLabel } from '../chat/handoff/handoffDescribe';

export type SwarmCoordinatorMeta = Pick<
  SwarmView,
  | 'coordinatorWorkConversationId'
  | 'coordinatorStatus'
  | 'coordinatorLastError'
  | 'coordinatorWakeCount'
  | 'coordinatorLastDeliveredSeq'
  | 'coordinatorAcpAgentId'
  | 'coordinatorModelProvider'
  | 'coordinatorModelId'
  | 'coordinatorModelName'
  | 'coordinatorThinkingLevel'
> & {
  status?: SwarmView['status'];
};

type CoordinatorAcpAgent = Pick<AcpAgentStatus, 'id' | 'name'> & { models?: AcpAgentStatus['models'] };

const KNOWN_THINKING_LEVELS = new Set<string>(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function statusVisual(status: NonNullable<SwarmView['coordinatorStatus']>): {
  dotClass: string;
  pillClass: string;
} {
  switch (status) {
    case 'working':
      return {
        dotClass: 'bg-sky-500 motion-safe:animate-pulse',
        pillClass:
          'bg-sky-500/15 text-sky-800 border-sky-500/35 dark:bg-sky-500/20 dark:text-sky-200 dark:border-sky-400/40',
      };
    case 'failed':
      return {
        dotClass: 'bg-rose-500',
        pillClass:
          'bg-rose-500/15 text-rose-700 border-rose-500/35 dark:bg-rose-500/20 dark:text-rose-200 dark:border-rose-400/40',
      };
    case 'idle':
      return {
        dotClass: 'bg-[var(--text-muted)]',
        pillClass: 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
      };
  }
}

export const SwarmCoordinatorStrip: React.FC<{
  coordinator: SwarmCoordinatorMeta;
  variant: 'strip' | 'tree-root';
  availableModels?: readonly ModelInfo[];
  acpAgents?: readonly CoordinatorAcpAgent[];
  onOpenTranscript: () => void;
  onRetry?: () => void;
  retrying?: boolean;
}> = ({ coordinator, variant, availableModels = [], acpAgents = [], onOpenTranscript, onRetry, retrying }) => {
  const { t } = useI18n();
  const hasWorkSession = Boolean(coordinator.coordinatorWorkConversationId?.trim());
  const rawStatus = coordinator.coordinatorStatus;
  const allowFailure = coordinator.status === undefined || coordinator.status === 'active';
  const status = !allowFailure && rawStatus === 'failed' ? 'idle' : rawStatus;
  const isFailed = status === 'failed';
  const lastError = isFailed ? (coordinator.coordinatorLastError?.trim() ?? '') : '';
  const hasWakes = typeof coordinator.coordinatorWakeCount === 'number' && Number.isFinite(coordinator.coordinatorWakeCount);
  const hasDelivered =
    typeof coordinator.coordinatorLastDeliveredSeq === 'number' && Number.isFinite(coordinator.coordinatorLastDeliveredSeq);

  const acpId = coordinator.coordinatorAcpAgentId?.trim() ?? '';
  const acpLabel = acpId ? formatAcpPlatformLabel(acpId) || acpId : '';
  const acpName = acpId ? acpAgents.find((a) => a.id === acpId)?.name?.trim() || acpId : '';
  const rawModelProvider = coordinator.coordinatorModelProvider?.trim() ?? '';
  const rawModelId = coordinator.coordinatorModelId?.trim() ?? '';
  const explicitModelId = rawModelId && rawModelId !== 'default' ? rawModelId : '';
  const pinnedModelName = coordinator.coordinatorModelName?.trim() ?? '';
  const acpListForLabel = acpAgents as readonly AcpAgentStatus[];
  const modelDisplay = explicitModelId
    ? {
        label:
          pinnedModelName ||
          (rawModelProvider
            ? resolveWorkModelLabel(
                { provider: rawModelProvider, modelId: explicitModelId },
                availableModels,
                rawModelProvider.startsWith('acp:') ? acpListForLabel : undefined,
              )
            : explicitModelId),
        title: rawModelProvider ? `${rawModelProvider}/${explicitModelId}` : explicitModelId,
        isDefault: false,
      }
    : {
        label: t('swarm.coordinator.defaultModel'),
        title: t('swarm.coordinator.defaultModelTitle'),
        isDefault: true,
      };
  const rawThinking = coordinator.coordinatorThinkingLevel?.trim() ?? '';
  const isKnownThinking = KNOWN_THINKING_LEVELS.has(rawThinking);
  const thinkingLabel = rawThinking
    ? isKnownThinking
      ? formatThinkingLabel(rawThinking as ThinkingLevel)
      : rawThinking
    : '';
  const thinkingTitle = rawThinking
    ? t('ws.collab.thinkingTitle', {
        level: isKnownThinking ? getThinkingLabel(rawThinking as ThinkingLevel) : rawThinking,
      })
    : '';

  const label =
    variant === 'tree-root'
      ? hasWorkSession
        ? t('swarm.coordinator.rootWorkSession')
        : t('swarm.members.rootCoordinator')
      : hasWorkSession
        ? t('swarm.coordinator.noteWorkSession')
        : t('swarm.members.coordinatorNote');

  const statsText =
    hasWakes && hasDelivered
      ? t('swarm.coordinator.stats', {
          wakes: coordinator.coordinatorWakeCount!,
          seq: coordinator.coordinatorLastDeliveredSeq!,
        })
      : hasWakes
        ? t('swarm.coordinator.statsWakes', { wakes: coordinator.coordinatorWakeCount! })
        : hasDelivered
          ? t('swarm.coordinator.statsDelivered', { seq: coordinator.coordinatorLastDeliveredSeq! })
          : '';

  const visual = status ? statusVisual(status) : null;

  return (
    <div
      data-testid={variant === 'tree-root' ? 'swarm-coordinator-root' : 'swarm-coordinator-strip'}
      className={`rounded-[var(--radius-md)] border px-2.5 py-2 space-y-1 min-w-0 ${
        isFailed
          ? 'border-rose-500/35 bg-rose-500/10'
          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
      }`}
    >
      <div className="flex items-center flex-wrap gap-x-2 gap-y-1.5 min-w-0">
        {isFailed ? (
          <AlertTriangle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" aria-hidden="true" />
        ) : (
          <Network className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
        )}
        <span className="text-[12px] font-semibold text-[var(--text-primary)] break-words min-w-0">
          {label}
        </span>
        {status && visual && (
          <span
            data-testid="swarm-coordinator-status"
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border text-[10.5px] font-medium whitespace-nowrap shrink-0 ${visual.pillClass}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${visual.dotClass}`} aria-hidden="true" />
            <span>{t(`swarm.coordinator.status.${status}`)}</span>
          </span>
        )}
        {variant === 'strip' && (
          <span className="text-[10.5px] text-[var(--text-muted)] whitespace-nowrap">
            {hasWorkSession ? t('swarm.coordinator.notMemberCount') : t('swarm.coordinator.noWorkSessionHint')}
          </span>
        )}
        {statsText && (
          <span
            data-testid="swarm-coordinator-stats"
            className="text-[10.5px] text-[var(--text-muted)] tabular-nums whitespace-nowrap"
          >
            {statsText}
          </span>
        )}
        {coordinator.status === 'active' && isFailed && onRetry && (
          <button
            type="button"
            data-testid="swarm-coordinator-retry-btn"
            disabled={retrying}
            onClick={onRetry}
            className="inline-flex items-center gap-1 min-h-7 sm:min-h-6 px-2 sm:px-1.5 rounded-[var(--radius-sm)] border border-rose-500/35 bg-rose-500/10 text-[10.5px] font-medium text-rose-700 dark:text-rose-200 hover:bg-rose-500/20 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <span>{t('swarm.action.retryCoordinator')}</span>
          </button>
        )}
        {hasWorkSession && (
          <button
            type="button"
            data-testid="swarm-coordinator-transcript-btn"
            onClick={onOpenTranscript}
            aria-label={t('swarm.coordinator.openTranscript')}
            title={t('swarm.coordinator.openTranscript')}
            className="inline-flex items-center gap-1 min-h-7 sm:min-h-6 px-2 sm:px-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] whitespace-nowrap shrink-0 ml-auto cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)]"
          >
            <MessageSquare className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>{t('swarm.members.recordBtn')}</span>
          </button>
        )}
      </div>
      <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5 pl-[22px] text-[10.5px] leading-snug text-[var(--text-muted)] min-w-0">
        {acpId && (
          <span
            data-testid="swarm-coordinator-acp-badge"
            title={t('swarm.members.acpAgentTitle', { name: acpName })}
            aria-label={t('swarm.members.acpAgentTitle', { name: acpName })}
            className="inline-flex items-center gap-1 text-[var(--text-secondary)] whitespace-nowrap shrink-0 max-w-[140px]"
          >
            <Bot className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
            <span className="truncate">{t('swarm.members.acpAgent', { agent: acpLabel })}</span>
          </span>
        )}
        <span
          data-testid="swarm-coordinator-model-badge"
          data-default={modelDisplay.isDefault ? 'true' : undefined}
          title={modelDisplay.title}
          className={`inline-flex items-center gap-1 min-w-0 max-w-[160px] ${
            modelDisplay.isDefault ? 'text-[var(--text-muted)]' : 'text-[var(--text-secondary)]'
          }`}
        >
          <Cpu className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
          <span className="truncate">{modelDisplay.label}</span>
        </span>
        {thinkingLabel && (
          <span
            data-testid="swarm-coordinator-thinking-badge"
            title={thinkingTitle}
            className="text-[var(--text-secondary)] inline-flex items-center gap-0.5 whitespace-nowrap shrink-0"
          >
            <Sparkles className="w-2.5 h-2.5 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
            <span>{thinkingLabel}</span>
          </span>
        )}
      </div>
      {isFailed && lastError && (
        <p
          data-testid="swarm-coordinator-error"
          className="text-[10.5px] leading-snug text-rose-700 dark:text-rose-300 break-words [overflow-wrap:anywhere] pl-[22px]"
        >
          {lastError}
        </p>
      )}
    </div>
  );
};
