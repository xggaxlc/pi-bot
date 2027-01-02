import React from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import type { SwarmView } from '../../types';
import {
  closeCoordinatorTranscript,
  fetchSwarmDetail,
  openSwarmBoardAtSeq,
  useSwarmSelector,
} from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';
import { DIALOG_HOST_EXIT_MS, usePresenceValue } from '../../lib/usePresence';
import { DialogShell } from '../../ui/DialogShell';
import { SwarmMemberTranscriptDialog } from './SwarmMemberTranscriptDialog';

function lookupSwarm(
  swarmId: string,
  details: Record<string, SwarmView>,
  byConversation: Record<string, SwarmView[]>,
): SwarmView | undefined {
  if (details[swarmId]) return details[swarmId];
  for (const list of Object.values(byConversation)) {
    const found = list.find((item) => item.id === swarmId);
    if (found) return found;
  }
  return undefined;
}

export const SwarmCoordinatorTranscriptHost: React.FC = () => {
  const { t } = useI18n();
  const swarmId = useSwarmSelector((s) => s.coordinatorTranscriptSwarmId);
  const swarm = useSwarmSelector((s) =>
    swarmId ? lookupSwarm(swarmId, s.details, s.byConversation) : undefined,
  );
  const hasDetail = useSwarmSelector((s) => (swarmId ? Boolean(s.details[swarmId]) : false));
  const detailError = useSwarmSelector((s) => (swarmId ? s.detailErrors[swarmId] : undefined));
  const presence = usePresenceValue(swarmId ? { swarmId, swarm, hasDetail, detailError } : null, DIALOG_HOST_EXIT_MS);
  const retained = presence.value;

  if (!presence.present || !retained) return null;

  const activeSwarmId = retained.swarmId;
  const activeSwarm = retained.swarm;
  const activeHasDetail = retained.hasDetail;
  const activeDetailError = retained.detailError;
  const workCid = activeSwarm?.coordinatorWorkConversationId?.trim() ?? '';
  if (workCid && activeSwarm) {
    return (
      <SwarmMemberTranscriptDialog
        open={presence.visible}
        conversationId={workCid}
        variant="coordinator"
        title={t('swarm.coordinator.transcriptTitle')}
        coordinatorStatus={activeSwarm.coordinatorStatus}
        wakeCount={activeSwarm.coordinatorWakeCount}
        lastDeliveredSeq={activeSwarm.coordinatorLastDeliveredSeq}
        onJumpToBoardSeq={(seq) => openSwarmBoardAtSeq(activeSwarm.id, seq)}
        onClose={closeCoordinatorTranscript}
      />
    );
  }

  return (
    <DialogShell
      open={presence.visible}
      onOpenChange={(open) => {
        if (!open) closeCoordinatorTranscript();
      }}
      title={t('swarm.coordinator.transcriptTitle')}
      maxWidthClassName="max-w-md"
      footer={
        <button
          type="button"
          onClick={closeCoordinatorTranscript}
          className="px-3 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          {t('swarm.closeDialog.cancelBtn')}
        </button>
      }
    >
      {activeHasDetail ? (
        <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          {t('swarm.coordinator.transcriptUnavailable')}
        </p>
      ) : activeDetailError ? (
        <div className="space-y-2.5 text-[12px] text-rose-600 dark:text-rose-400">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <p className="break-words">{t('swarm.drawer.loadError', { error: activeDetailError })}</p>
          </div>
          <button
            type="button"
            onClick={() => void fetchSwarmDetail(activeSwarmId)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <RefreshCw className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>{t('swarm.action.retry')}</span>
          </button>
        </div>
      ) : (
        <p className="text-[12.5px] text-[var(--text-muted)]">{t('swarm.coordinator.transcriptLoading')}</p>
      )}
    </DialogShell>
  );
};
