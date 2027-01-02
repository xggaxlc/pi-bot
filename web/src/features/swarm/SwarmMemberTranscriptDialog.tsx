import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CalendarClock,
  ListChecks,
  MessageSquareText,
  Network,
  RefreshCw,
  StickyNote,
  Wrench,
} from 'lucide-react';
import type { SwarmMemberView, SwarmView, ThreadEntry } from '../../types';
import { api } from '../../lib/api';
import { formatTranscriptClock } from './swarmDisplay';
import { TranscriptWakeRow } from './TranscriptWakeRow';
import {
  alignSendFileEntries,
  buildFoldedProcessLayout,
  getToolLabel,
  type ProcessGroupLayout,
} from '../../lib/processGroup';
import { getToolInputSummary } from '../../lib/toolDisplay';
import { describeMessageBody } from '../../lib/taskExecutionView';
import { useI18n } from '../../lib/i18n';
import { DialogShell } from '../../ui/DialogShell';
import { AttachmentList } from '../chat/AttachmentList';
import { MessageRenderer } from '../chat/MessageRenderer';
import { ProcessStepGroup } from '../chat/ProcessStepGroup';
import { ToolExecutionCard } from '../chat/ToolExecutionCard';
import { useToolLabelsVersion } from '../../plugins';

export const TRANSCRIPT_PAGE_LIMIT = 100;

export type TranscriptRowKind =
  | 'skip'
  | 'tool'
  | 'message'
  | 'swarm-wake'
  | 'swarm-card'
  | 'summary';

interface TranscriptPageResponse {
  entries?: ThreadEntry[];
  nextCursor?: string | null;
}

const DIALOG_CONTENT_CLASS =
  'w-[min(92vw,42rem)] h-[min(85dvh,46rem)] max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:h-[90dvh] max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

function entryKey(entry: ThreadEntry): string {
  return entry.id || `seq:${entry.seq}`;
}

export function mergeTranscriptEntries(
  existing: readonly ThreadEntry[],
  incoming: readonly ThreadEntry[],
): ThreadEntry[] {
  const byKey = new Map<string, ThreadEntry>();
  for (const entry of existing) byKey.set(entryKey(entry), entry);
  for (const entry of incoming) byKey.set(entryKey(entry), entry);
  return [...byKey.values()].sort((a, b) => {
    const seqDiff = (a.seq ?? 0) - (b.seq ?? 0);
    if (seqDiff !== 0) return seqDiff;
    return entryKey(a).localeCompare(entryKey(b));
  });
}

function hasToolPayload(entry: ThreadEntry): boolean {
  if (entry.toolName) return true;
  if ((entry.text ?? '').trim().length > 0) return true;
  if ((entry.error ?? '').trim().length > 0) return true;
  if (typeof entry.textChars === 'number' && Number.isFinite(entry.textChars) && entry.textChars > 0) return true;
  if (entry.toolArgs && Object.keys(entry.toolArgs).length > 0) return true;
  if (entry.toolArgsPreview && Object.keys(entry.toolArgsPreview).length > 0) return true;
  if (typeof entry.toolArgsChars === 'number' && Number.isFinite(entry.toolArgsChars) && entry.toolArgsChars > 0) return true;
  return Boolean(entry.toolArgsTruncated);
}

export function classifyTranscriptEntry(entry: ThreadEntry): TranscriptRowKind {
  if (entry.role === 'divider') return 'skip';

  if (entry.role === 'tool') {
    return hasToolPayload(entry) ? 'tool' : 'skip';
  }

  if (entry.role === 'swarm-wake') {
    return entry.swarmWake || (entry.text ?? '').trim() ? 'swarm-wake' : 'skip';
  }

  if (entry.role === 'swarm-card') {
    return entry.swarmCard?.title || (entry.text ?? '').trim() ? 'swarm-card' : 'skip';
  }

  if (entry.role === 'user') {
    const hasText = (entry.text ?? '').trim().length > 0;
    const hasSlash = Boolean(entry.slashCommand?.raw?.trim());
    const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
    return hasText || hasSlash || hasAttachments ? 'message' : 'skip';
  }

  if (entry.role === 'assistant' || entry.role === 'bot-file') {
    const body = describeMessageBody(entry, { showThinking: true });
    const hasError = (entry.error ?? '').trim().length > 0;
    const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
    return body.renderer || hasError || hasAttachments ? 'message' : 'skip';
  }

  if (entry.role === 'task-card') {
    return (entry.text ?? '').trim() || entry.taskId || entry.toolName ? 'summary' : 'skip';
  }

  if (entry.role === 'scheduled-report') {
    return (entry.text ?? '').trim() || (entry.title ?? '').trim() || entry.toolName ? 'summary' : 'skip';
  }

  const hasText = Boolean((entry.text ?? '').trim() || (entry.error ?? '').trim() || (entry.title ?? '').trim());
  return hasText || Boolean(entry.toolName) ? 'summary' : 'skip';
}

export interface TranscriptView {
  visibleEntries: ThreadEntry[];
  processLayout: ProcessGroupLayout & { thinkingFolded: Set<number> };
}

/**
 * Filter hidden entries and fold consecutive thinking/tool steps into ProcessStepGroups,
 * matching buildRunTranscriptView / TopicHistoryDialog while keeping swarm-specific rows
 * (swarm-wake, swarm-card, scheduled-report, slash-only user entries) in exact seq order
 * so process groups never merge across wake boundaries.
 */
export function buildTranscriptView(
  entries: readonly ThreadEntry[],
  fallbackConversationId?: string,
): TranscriptView {
  const kept = entries
    .filter((entry) => classifyTranscriptEntry(entry) !== 'skip')
    .map((entry) =>
      fallbackConversationId && !entry.conversationId
        ? { ...entry, conversationId: fallbackConversationId }
        : entry,
    );
  const visibleEntries = alignSendFileEntries(kept);
  const processLayout = buildFoldedProcessLayout(visibleEntries, {
    showThinking: true,
    showTools: true,
  });
  return { visibleEntries, processLayout };
}

const TranscriptScrollSync: React.FC<{
  entries: readonly ThreadEntry[];
  onCommit: () => void;
}> = ({ entries, onCommit }) => {
  useLayoutEffect(() => {
    onCommit();
  }, [entries, onCommit]);
  return null;
};

function buildSummaryContent(
  entry: ThreadEntry,
  t: ReturnType<typeof useI18n>["t"],
): { icon: React.ComponentType<{ className?: string }>; text: string } {
  const text = (entry.text ?? '').trim();
  const error = (entry.error ?? '').trim();
  const title = (entry.title ?? '').trim();

  if (entry.toolName) {
    const summaryArgs = entry.toolArgs ?? entry.toolArgsPreview;
    const label = getToolLabel(entry.toolName, summaryArgs);
    const argPreview = getToolInputSummary(entry.toolName, summaryArgs);
    const parts = [label, argPreview, text || error].filter((part): part is string => Boolean(part));
    return { icon: Wrench, text: parts.join(' · ') };
  }
  if (entry.role === 'bot-message') {
    const head =
      entry.direction === 'reply'
        ? t('sidebar.topicDialog.reply')
        : t('sidebar.topicDialog.sentTo', { to: entry.to ?? '' }).trim();
    return { icon: MessageSquareText, text: [head, text || error].filter(Boolean).join(' · ') };
  }
  if (entry.role === 'task-card') {
    return { icon: ListChecks, text: text || entry.taskId || t('sidebar.topicDialog.task') };
  }
  if (entry.role === 'scheduled-report') {
    const head = title
      ? t('sidebar.topicDialog.scheduleNamed', { title })
      : t('sidebar.topicDialog.scheduleFallback');
    return { icon: CalendarClock, text: [head, text || error].filter(Boolean).join(' · ') };
  }
  return { icon: StickyNote, text: text || error || title };
}

export interface SwarmTranscriptMemberProps {
  open?: boolean;
  member: SwarmMemberView;
  onClose: () => void;
  onJumpToBoardSeq?: (seq: number) => void;
}

export interface SwarmTranscriptCustomProps {
  open?: boolean;
  member?: undefined;
  conversationId: string;
  title: string;
  subtitle?: string;
  variant?: 'member' | 'coordinator';
  coordinatorStatus?: SwarmView['coordinatorStatus'];
  wakeCount?: number;
  lastDeliveredSeq?: number;
  onJumpToBoardSeq?: (seq: number) => void;
  onClose: () => void;
}

export type SwarmMemberTranscriptDialogProps = SwarmTranscriptMemberProps | SwarmTranscriptCustomProps;

export const SwarmMemberTranscriptDialog: React.FC<SwarmMemberTranscriptDialogProps> = (props) => {
  const { open = true, onClose, onJumpToBoardSeq } = props;
  const member = props.member;
  const isCoordinator = !member && props.variant === 'coordinator';
  const conversationId = member ? member.conversationId : props.conversationId;
  const coordinatorStatus = !member ? props.coordinatorStatus : undefined;
  const coordinatorWakeCount = !member ? props.wakeCount : undefined;
  const coordinatorLastDeliveredSeq = !member ? props.lastDeliveredSeq : undefined;
  const memberVersion = member
    ? `${member.state}|${member.wakeCount}|${member.lastReadSeq}|${member.updatedAt}`
    : `${coordinatorStatus ?? ''}|${coordinatorWakeCount ?? ''}|${coordinatorLastDeliveredSeq ?? ''}`;

  const { t, locale } = useI18n();
  const toolLabelsVersion = useToolLabelsVersion();
  const [entries, setEntries] = useState<ThreadEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [loadEarlierError, setLoadEarlierError] = useState('');
  const memberVersionRef = useRef(memberVersion);
  const refreshTimerRef = useRef<number | null>(null);
  const hasLoadedRef = useRef(false);

  const listRef = useRef<HTMLDivElement | null>(null);
  const requestIdRef = useRef(0);
  const shouldScrollBottomRef = useRef(true);
  const pendingPrependRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  const transcriptRoleLabel = useCallback(
    (entry: ThreadEntry): string => {
      switch (entry.role) {
        case 'user':
          return isCoordinator
            ? t('swarm.coordinator.transcriptRoleSystemInput')
            : t('swarm.transcriptRole.user');
        case 'assistant':
          return isCoordinator
            ? t('swarm.coordinator.transcriptRoleAssistant')
            : t('swarm.transcriptRole.assistant');
        case 'bot-file':
          return `${
            isCoordinator
              ? t('swarm.coordinator.transcriptRoleAssistant')
              : t('swarm.transcriptRole.assistant')
          }${t('ws.sched.fileTag')}`;
        case 'tool':
          return t('swarm.transcriptRole.tool');
        case 'system':
          return t('swarm.transcriptRole.system');
        default:
          return entry.role;
      }
    },
    [isCoordinator, t],
  );

  const loadInitial = useCallback(async () => {
    const reqId = ++requestIdRef.current;
    shouldScrollBottomRef.current = true;
    pendingPrependRef.current = null;
    hasLoadedRef.current = false;
    setLoading(true);
    setRefreshing(false);
    setLoadingEarlier(false);
    setError('');
    setRefreshError('');
    setLoadEarlierError('');
    setEntries([]);
    setNextCursor(null);
    try {
      const data = await api<TranscriptPageResponse>(
        `/api/threads/${encodeURIComponent(conversationId)}/entries?limit=${TRANSCRIPT_PAGE_LIMIT}`,
        { cache: 'no-store' },
      );
      if (requestIdRef.current !== reqId) return;
      const incoming = Array.isArray(data.entries) ? data.entries : [];
      setEntries(mergeTranscriptEntries([], incoming));
      setNextCursor(typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null);
      hasLoadedRef.current = true;
    } catch (err) {
      if (requestIdRef.current !== reqId) return;
      setEntries([]);
      setNextCursor(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestIdRef.current === reqId) setLoading(false);
    }
  }, [conversationId]);

  const refreshLatest = useCallback(async () => {
    if (!hasLoadedRef.current) {
      await loadInitial();
      return;
    }
    const reqId = ++requestIdRef.current;
    const el = listRef.current;
    if (el) {
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      shouldScrollBottomRef.current = dist < 80;
    }
    setRefreshing(true);
    setRefreshError('');
    try {
      const data = await api<TranscriptPageResponse>(
        `/api/threads/${encodeURIComponent(conversationId)}/entries?limit=${TRANSCRIPT_PAGE_LIMIT}`,
        { cache: 'no-store' },
      );
      if (requestIdRef.current !== reqId) return;
      const incoming = Array.isArray(data.entries) ? data.entries : [];
      setEntries((prev) => mergeTranscriptEntries(prev, incoming));
      setError('');
      setNextCursor((prevCursor) =>
        prevCursor !== null ? prevCursor : (typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null),
      );
    } catch (err) {
      if (requestIdRef.current !== reqId) return;
      setRefreshError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestIdRef.current === reqId) setRefreshing(false);
    }
  }, [conversationId, loadInitial]);

  const loadEarlier = useCallback(async () => {
    if (!nextCursor || loading || loadingEarlier) return;
    const reqId = requestIdRef.current;
    const cursorToFetch = nextCursor;
    setLoadingEarlier(true);
    setLoadEarlierError('');
    try {
      const data = await api<TranscriptPageResponse>(
        `/api/threads/${encodeURIComponent(conversationId)}/entries?limit=${TRANSCRIPT_PAGE_LIMIT}&cursor=${encodeURIComponent(cursorToFetch)}`,
        { cache: 'no-store' },
      );
      if (requestIdRef.current !== reqId) return;
      const el = listRef.current;
      if (el) {
        pendingPrependRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
      }
      const incoming = Array.isArray(data.entries) ? data.entries : [];
      setEntries((prev) => mergeTranscriptEntries(prev, incoming));
      setNextCursor(typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null);
    } catch (err) {
      if (requestIdRef.current !== reqId) return;
      setLoadEarlierError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestIdRef.current === reqId) setLoadingEarlier(false);
    }
  }, [conversationId, loading, loadingEarlier, nextCursor]);

  useEffect(() => {
    void loadInitial();
    return () => {
      requestIdRef.current += 1;
      if (refreshTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [loadInitial]);

  useEffect(() => {
    if (memberVersion === memberVersionRef.current) return;
    memberVersionRef.current = memberVersion;
    if (!hasLoadedRef.current || typeof window === 'undefined') return;
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void refreshLatest();
    }, 600);
  }, [memberVersion, refreshLatest]);

  const handleTranscriptCommit = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const pending = pendingPrependRef.current;
    if (pending) {
      pendingPrependRef.current = null;
      el.scrollTop = pending.scrollTop + (el.scrollHeight - pending.scrollHeight);
      return;
    }
    if (shouldScrollBottomRef.current) {
      shouldScrollBottomRef.current = false;
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const { visibleEntries, processLayout } = useMemo(
    () => buildTranscriptView(entries, conversationId),
    [entries, conversationId, locale, toolLabelsVersion],
  );

  return (
    <DialogShell
      open={open}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={
        <div className="min-w-0">
          <span className="block truncate">
            {member ? `${member.name} · ${t('swarm.members.transcript')}` : props.title}
          </span>
          <span className="block text-[11px] font-normal text-[var(--text-muted)] tabular-nums truncate">
            {member
              ? t('swarm.members.stats', { wakes: member.wakeCount, seq: member.lastReadSeq })
              : props.subtitle ??
                (() => {
                  if (!isCoordinator) return t('swarm.coordinator.readOnly');
                  const parts = [t('swarm.coordinator.workSession')];
                  const hasWakes = typeof coordinatorWakeCount === 'number' && Number.isFinite(coordinatorWakeCount);
                  const hasDelivered =
                    typeof coordinatorLastDeliveredSeq === 'number' && Number.isFinite(coordinatorLastDeliveredSeq);
                  if (hasWakes && hasDelivered) {
                    parts.push(
                      t('swarm.coordinator.stats', {
                        wakes: coordinatorWakeCount,
                        seq: coordinatorLastDeliveredSeq,
                      }),
                    );
                  } else if (hasWakes) {
                    parts.push(t('swarm.coordinator.statsWakes', { wakes: coordinatorWakeCount }));
                  } else if (hasDelivered) {
                    parts.push(t('swarm.coordinator.statsDelivered', { seq: coordinatorLastDeliveredSeq }));
                  } else {
                    parts.push(t('swarm.coordinator.readOnly'));
                  }
                  return parts.join(' · ');
                })()}
          </span>
        </div>
      }
      subheader={
        <div
          data-testid="swarm-transcript-toolbar"
          className={`flex gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 sm:px-4 py-1.5 text-[11px] text-[var(--text-muted)] ${
            isCoordinator ? 'flex-col sm:flex-row sm:items-center sm:justify-between' : 'items-center justify-between'
          }`}
        >
          <div className={`flex gap-x-2 gap-y-1 min-w-0 ${isCoordinator ? 'items-start sm:items-center flex-wrap' : 'items-center'}`}>
            {member ? (
              <>
                <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] font-medium whitespace-nowrap">
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                      member.state === 'working'
                        ? 'bg-sky-500 motion-safe:animate-pulse'
                        : member.state === 'stopped'
                          ? 'bg-amber-500'
                          : member.state === 'killed'
                            ? 'bg-rose-500'
                            : 'bg-[var(--text-muted)]'
                    }`}
                    aria-hidden="true"
                  />
                  <span>{t(`swarm.memberState.${member.state}`)}</span>
                </span>
                {member.state === 'working' && (
                  <span className="truncate">{t('swarm.members.transcriptLiveHint')}</span>
                )}
              </>
            ) : (
              <>
                {coordinatorStatus && (
                  <span
                    data-testid="swarm-transcript-coordinator-status"
                    className={`inline-flex items-center gap-1.5 font-medium whitespace-nowrap shrink-0 ${
                      coordinatorStatus === 'failed'
                        ? 'text-rose-700 dark:text-rose-300'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        coordinatorStatus === 'working'
                          ? 'bg-sky-500 motion-safe:animate-pulse'
                          : coordinatorStatus === 'failed'
                            ? 'bg-rose-500'
                            : 'bg-[var(--text-muted)]'
                      }`}
                      aria-hidden="true"
                    />
                    <span>{t(`swarm.coordinator.status.${coordinatorStatus}`)}</span>
                  </span>
                )}
                {isCoordinator && (
                  <span data-testid="swarm-transcript-rule" className="leading-snug break-words">
                    {t('swarm.coordinator.transcriptRule')}
                  </span>
                )}
              </>
            )}
          </div>
          <button
            type="button"
            data-testid="swarm-transcript-refresh"
            disabled={loading || refreshing}
            onClick={() => void refreshLatest()}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer ${
              isCoordinator ? 'self-end sm:self-auto' : ''
            }`}
          >
            <RefreshCw className={`w-3 h-3 shrink-0 ${refreshing ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
            <span>{t('swarm.members.refreshTranscript')}</span>
          </button>
        </div>
      }
      maxWidthClassName="max-w-2xl"
      contentClassName={DIALOG_CONTENT_CLASS}
      headerClassName="px-3.5 sm:px-4 py-2.5 sm:py-3"
      bodyClassName="p-0 overflow-hidden"
    >
      <div
        ref={listRef}
        className="h-full min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain px-3.5 sm:px-4 pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3 space-y-2 text-[12px]"
      >
        {refreshError && (
          <div className="rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2">
            <span className="break-words">{t('swarm.members.transcriptLoadError', { error: refreshError })}</span>
            <button
              type="button"
              onClick={() => void refreshLatest()}
              className="underline shrink-0 cursor-pointer"
            >
              {t('swarm.action.retry')}
            </button>
          </div>
        )}
        {loading ? (
          <p className="py-6 text-center text-[var(--text-muted)]">{t('swarm.members.loadingTranscript')}</p>
        ) : error ? (
          <div className="flex min-h-[140px] flex-col items-center justify-center gap-2 text-center px-2">
            <AlertCircle className="h-4 w-4 text-rose-500 shrink-0" />
            <p className="text-[12px] text-rose-600 dark:text-rose-400 break-words">
              {t('swarm.members.transcriptLoadError', { error })}
            </p>
            <button
              type="button"
              onClick={() => void loadInitial()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <RefreshCw className="w-3 h-3 shrink-0" />
              <span>{t('swarm.action.retry')}</span>
            </button>
          </div>
        ) : visibleEntries.length === 0 ? (
          <p className="py-6 text-center text-[var(--text-muted)]">
            {t(isCoordinator ? 'swarm.coordinator.emptyTranscript' : 'swarm.members.emptyTranscript')}
          </p>
        ) : (
          <>
            {(nextCursor || loadEarlierError) && (
              <div className="flex flex-col items-center gap-1.5 pb-1">
                {nextCursor && (
                  <button
                    type="button"
                    disabled={loadingEarlier}
                    onClick={() => void loadEarlier()}
                    className="px-2.5 py-1 rounded-full border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                  >
                    {loadingEarlier ? t('swarm.board.loadingOlder') : t('swarm.board.loadOlder')}
                  </button>
                )}
                {loadEarlierError && (
                  <div className="flex items-center justify-center gap-1.5 text-[11px] text-rose-600 dark:text-rose-400 flex-wrap">
                    <span className="break-words">{t('swarm.members.transcriptLoadError', { error: loadEarlierError })}</span>
                    {nextCursor && (
                      <button
                        type="button"
                        disabled={loadingEarlier}
                        onClick={() => void loadEarlier()}
                        className="underline hover:opacity-80 cursor-pointer shrink-0 disabled:opacity-50"
                      >
                        {t('swarm.action.retry')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            <Suspense
              fallback={
                <p className="py-6 text-center text-[var(--text-muted)]">{t('swarm.members.loadingTranscript')}</p>
              }
            >
              <div className="space-y-2 min-w-0">
                {visibleEntries.map((entry, index) => {
                  if (processLayout.hidden.has(index)) return null;

                  const processGroup = processLayout.anchors.get(index);
                  if (processGroup) {
                    return <ProcessStepGroup key={processGroup.id} group={processGroup} flush />;
                  }

                  const kind = classifyTranscriptEntry(entry);
                  if (kind === 'skip') return null;

                  const key = entryKey(entry);
                  const entryConvId = entry.conversationId || conversationId;
                  const clock = formatTranscriptClock(entry.ts);

                  if (kind === 'tool') {
                    return (
                      <div key={key} className="min-w-0">
                        <ToolExecutionCard
                          toolName={entry.toolName}
                          text={entry.text || entry.error || ''}
                          textChars={entry.textChars}
                          toolArgs={entry.toolArgs}
                          toolArgsPreview={entry.toolArgsPreview}
                          toolArgsChars={entry.toolArgsChars}
                          toolArgsTruncated={entry.toolArgsTruncated}
                          durationMs={entry.durationMs}
                          entryId={entry.id}
                          conversationId={entryConvId}
                          status={entry.failed ? 'error' : 'success'}
                        />
                      </div>
                    );
                  }

                  if (kind === 'swarm-wake') {
                    return (
                      <TranscriptWakeRow
                        key={key}
                        entry={entry}
                        clock={clock}
                        onJumpToBoardSeq={onJumpToBoardSeq}
                      />
                    );
                  }

                  if (kind === 'swarm-card') {
                    const cardText = entry.swarmCard?.title || (entry.text ?? '').trim();
                    return (
                      <div
                        key={key}
                        className="flex min-w-0 items-center gap-1.5 px-2.5 py-1 text-[11px] text-[var(--text-muted)]"
                      >
                        <Network className="w-3 h-3 shrink-0 opacity-75" />
                        <span className="min-w-0 flex-1 truncate">{cardText}</span>
                        {clock && <span className="text-[10px] tabular-nums shrink-0">{clock}</span>}
                      </div>
                    );
                  }

                  if (kind === 'summary') {
                    const { icon: Icon, text } = buildSummaryContent(entry, t);
                    if (!text) return null;
                    return (
                      <div
                        key={key}
                        className="flex min-w-0 items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_70%,transparent)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]"
                      >
                        <Icon className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
                        <span className="min-w-0 flex-1 truncate">{text}</span>
                        <span className="text-[10px] text-[var(--text-muted)] tabular-nums shrink-0">
                          #{entry.seq}
                          {clock ? ` · ${clock}` : ''}
                        </span>
                      </div>
                    );
                  }

                  const isUser = entry.role === 'user';
                  const showEntryThinking = !isUser && !processLayout.thinkingFolded.has(index);
                  const body = isUser ? null : describeMessageBody(entry, { showThinking: showEntryThinking });
                  const messageError = !isUser ? (entry.error ?? '').trim() : '';
                  const attachments = entry.attachments ?? [];
                  const slashRaw = isUser ? entry.slashCommand?.raw?.trim() : '';
                  const showRenderer = isUser ? (entry.text ?? '').trim().length > 0 : Boolean(body?.renderer);

                  return (
                    <div
                      key={key}
                      className={
                        isUser && !isCoordinator
                          ? 'rounded-[var(--radius-md)] border border-[color-mix(in_srgb,var(--accent-brand)_28%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand)_6%,transparent)] px-3 py-2 space-y-1.5 min-w-0'
                          : isUser
                            ? 'rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-hover)_50%,transparent)] px-3 py-2 space-y-1.5 min-w-0'
                            : 'rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 space-y-1.5 min-w-0'
                      }
                    >
                      <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)] min-w-0">
                        <span className="truncate min-w-0">
                          {transcriptRoleLabel(entry)} #{entry.seq}
                        </span>
                        {clock && <span className="tabular-nums shrink-0">{clock}</span>}
                      </div>

                      {slashRaw && (
                        <span className="inline-block max-w-full truncate rounded-[var(--radius-xs)] bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                          {slashRaw}
                        </span>
                      )}

                      {attachments.length > 0 && (
                        <AttachmentList
                          attachments={attachments}
                          align="start"
                          variant={entry.role === 'bot-file' ? 'bot' : 'default'}
                          entryId={entry.id}
                          conversationId={entryConvId}
                          deletable={false}
                        />
                      )}

                      {messageError && (
                        <div className="flex items-start gap-1.5 rounded-[var(--radius-sm)] border border-rose-500/20 bg-rose-500/10 px-2.5 py-1.5 text-[11.5px] text-rose-700 dark:text-rose-300 min-w-0 break-words [overflow-wrap:anywhere]">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span className="min-w-0">{messageError}</span>
                        </div>
                      )}

                      {showRenderer && (
                        <div className="min-w-0 max-w-full break-words text-[12.5px] leading-relaxed text-[var(--text-primary)]">
                          {isUser ? (
                            <MessageRenderer
                              content={entry.text ?? ''}
                              showThinking={false}
                              parseThink={false}
                            />
                          ) : (
                            <MessageRenderer
                              content={entry.text ?? ''}
                              thinking={entry.thinking}
                              thinkingChars={entry.thinkingChars}
                              thinkingEntryId={entry.id}
                              thinkingConversationId={entryConvId}
                              thinkingDurationMs={entry.telemetry?.thinkingDurationMs}
                              showThinking={showEntryThinking}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              <TranscriptScrollSync entries={entries} onCommit={handleTranscriptCommit} />
            </Suspense>
          </>
        )}
      </div>
    </DialogShell>
  );
};
