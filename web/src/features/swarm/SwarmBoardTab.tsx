import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, CheckCircle2, CornerDownRight, GitBranch, MessageSquare, X, XCircle } from 'lucide-react';
import type { SwarmDetailView, SwarmMessageView } from '../../types';
import { InlineMarkdown } from '../../components/InlineMarkdown';
import { postSwarmMessage } from '../../lib/api/swarms';
import {
  clearPendingBoardLocate,
  fetchSwarmDetail,
  fetchSwarmMessages,
  loadOlderSwarmMessages,
  openCoordinatorTranscript,
  upsertSwarmMessage,
  useSwarmSelector,
} from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';
import { SwarmBoardComposer } from './SwarmBoardComposer';
import { SwarmBoardFlow } from './SwarmBoardFlow';
import {
  avatarInitials,
  buildFlowSteps,
  formatShortClock,
  isKeyBoardMessage,
  isLongMessageBody,
  parseAutoFallbackBody,
  parseCloseSystemMessage,
  pickAvatarTone,
  stripMarkdownPreview,
  visibleBoardMentions,
} from './swarmDisplay';

type BoardViewMode = 'chat' | 'flow';

export const MAX_LOCATE_AUTO_PAGES = 10;

const HIGHLIGHT_RING_CLASS =
  'rounded-[var(--radius-xl)] ring-2 ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] p-1 -m-1';

const SYSTEM_HIGHLIGHT_RING_CLASS =
  'rounded-[var(--radius-md)] ring-2 ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] px-1.5 -mx-1.5';

const CollapsibleMessageBody: React.FC<{
  collapsed: boolean;
  children: React.ReactNode;
}> = ({ collapsed, children }) => {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (collapsed) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }, [collapsed]);
  return (
    <div
      ref={bodyRef}
      data-collapsed={collapsed ? 'true' : undefined}
      className={
        collapsed
          ? 'max-h-[11.5rem] overflow-hidden [mask-image:linear-gradient(to_bottom,black_68%,transparent)]'
          : undefined
      }
    >
      {children}
    </div>
  );
};

function bubbleToneClass(msg: SwarmMessageView, urgent: boolean): string {
  if (urgent) {
    return 'border-rose-500/35 bg-rose-500/[0.04] dark:bg-rose-500/[0.08]';
  }
  switch (msg.kind) {
    case 'brief':
      return 'border-[var(--border-subtle)] border-l-[3px] border-l-indigo-500/80 bg-[var(--bg-surface)]';
    case 'question':
      return 'border-amber-500/35 bg-amber-500/[0.04] dark:bg-amber-500/[0.07]';
    case 'verdict':
      return 'border-emerald-500/35 bg-emerald-500/[0.04] dark:bg-emerald-500/[0.07]';
    case 'handoff':
      return 'border-sky-500/30 bg-sky-500/[0.03] dark:bg-sky-500/[0.06]';
    default:
      return 'border-[var(--border-subtle)] bg-[var(--bg-surface)]';
  }
}

export const SwarmBoardTab: React.FC<{
  swarm: SwarmDetailView;
  messages: SwarmMessageView[];
}> = ({ swarm, messages }) => {
  const { t } = useI18n();
  const [filterMode, setFilterMode] = useState<string>('all');
  const [viewMode, setViewMode] = useState<BoardViewMode>('chat');
  const [expandedSeqs, setExpandedSeqs] = useState<Record<number, boolean>>({});
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [locateRequest, setLocateRequest] = useState<{
    swarmId: string;
    seq: number;
    pagesLoaded: number;
    lastMinSeq?: number;
  } | null>(null);
  const [locateHint, setLocateHint] = useState('');
  const [draft, setDraft] = useState('');
  const [urgent, setUrgent] = useState(false);
  const [autoResume, setAutoResume] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [dismissedMessagesError, setDismissedMessagesError] = useState<string | null>(null);
  const [showNewHint, setShowNewHint] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const prevLastSeqRef = useRef(0);
  const highlightTimerRef = useRef<number | null>(null);
  const prevSwarmIdRef = useRef(swarm.id);
  const hasOlder = useSwarmSelector((s) => s.hasOlderBySwarm[swarm.id] === true);
  const loadingOlder = useSwarmSelector((s) => s.loadingOlderBySwarm[swarm.id] === true);
  const messagesError = useSwarmSelector((s) => s.messagesErrors[swarm.id]);

  const scrollToBottom = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    nearBottomRef.current = true;
    setShowNewHint(false);
  }, []);

  const highlightMessage = useCallback((seq: number) => {
    setHighlightedSeq(seq);
    if (highlightTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(highlightTimerRef.current);
    }
    if (typeof window !== 'undefined') {
      highlightTimerRef.current = window.setTimeout(() => setHighlightedSeq(null), 1600);
    }
    const target = listRef.current?.querySelector<HTMLElement>(`[data-swarm-msg-seq="${seq}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, []);

  const pendingBoardLocate = useSwarmSelector((s) => s.pendingBoardLocate);
  const loadedInitial = useSwarmSelector((s) => s.loadedInitialBySwarm[swarm.id] === true);

  const handleLocateInChat = useCallback((seq: number) => {
    setLocateHint('');
    setViewMode('chat');
    setFilterMode('all');
    setLocateRequest({ swarmId: swarm.id, seq, pagesLoaded: 0 });
  }, [swarm.id]);

  useEffect(() => {
    if (prevSwarmIdRef.current !== swarm.id) {
      prevSwarmIdRef.current = swarm.id;
      prevLastSeqRef.current = 0;
      nearBottomRef.current = true;
      setFilterMode('all');
      setShowNewHint(false);
      setExpandedSeqs({});
      setHighlightedSeq(null);
      setLocateRequest(null);
      setLocateHint('');
      setUrgent(false);
      setDismissedMessagesError(null);
    }
    return () => {
      if (highlightTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, [swarm.id]);

  useEffect(() => {
    if (!pendingBoardLocate) return;
    if (pendingBoardLocate.swarmId !== swarm.id) {
      clearPendingBoardLocate();
      return;
    }
    if (!loadedInitial && messages.length === 0) return;
    handleLocateInChat(pendingBoardLocate.seq);
    clearPendingBoardLocate();
  }, [pendingBoardLocate, swarm.id, loadedInitial, handleLocateInChat]);

  useEffect(() => {
    if (!locateRequest || locateRequest.swarmId !== swarm.id || viewMode !== 'chat' || filterMode !== 'all') return;
    const found = messages.some((m) => m.seq === locateRequest.seq);
    if (found) {
      setLocateRequest(null);
      setLocateHint('');
      highlightMessage(locateRequest.seq);
      return;
    }
    if (!loadedInitial && messages.length === 0) return;
    if (hasOlder && locateRequest.pagesLoaded < MAX_LOCATE_AUTO_PAGES) {
      if (loadingOlder) return;
      const currentMinSeq = messages[0]?.seq;
      if (
        locateRequest.pagesLoaded > 0 &&
        (currentMinSeq === undefined ||
          (locateRequest.lastMinSeq !== undefined && currentMinSeq >= locateRequest.lastMinSeq))
      ) {
        setLocateRequest(null);
        setLocateHint(t('swarm.board.locateNeedOlder', { seq: locateRequest.seq }));
        return;
      }
      setLocateHint(t('swarm.board.locateLoadingOlder', { seq: locateRequest.seq }));
      setLocateRequest({
        swarmId: locateRequest.swarmId,
        seq: locateRequest.seq,
        pagesLoaded: locateRequest.pagesLoaded + 1,
        lastMinSeq: currentMinSeq,
      });
      void loadOlderSwarmMessages(swarm.id);
      return;
    }
    if (loadingOlder) return;
    setLocateRequest(null);
    setLocateHint(
      t(hasOlder ? 'swarm.board.locateNeedOlder' : 'swarm.board.locateNotLoaded', { seq: locateRequest.seq }),
    );
  }, [locateRequest, loadedInitial, viewMode, filterMode, messages, hasOlder, loadingOlder, swarm.id, highlightMessage, t]);

  const lastSeq = messages[messages.length - 1]?.seq ?? 0;
  useEffect(() => {
    const prevLast = prevLastSeqRef.current;
    if (lastSeq === prevLast) return;
    prevLastSeqRef.current = lastSeq;
    if (prevLast === 0 || nearBottomRef.current) {
      scrollToBottom();
    } else if (lastSeq > prevLast) {
      setShowNewHint(true);
    }
  }, [lastSeq, scrollToBottom]);

  const authorLabel = useCallback(
    (name: string): string => {
      if (name === 'coordinator') return t('swarm.board.coordinator');
      if (name === 'user') return t('swarm.board.user');
      return name;
    },
    [t],
  );

  const msgKindLabel = useCallback(
    (kind: string): string => {
      switch (kind) {
        case 'brief':
        case 'update':
        case 'question':
        case 'handoff':
        case 'verdict':
        case 'user_note':
        case 'system':
        case 'model_switch':
          return t(`swarm.msgKind.${kind}`);
        default:
          return kind;
      }
    },
    [t],
  );

  const messageBySeq = useMemo(() => {
    const map = new Map<number, SwarmMessageView>();
    for (const msg of messages) map.set(msg.seq, msg);
    return map;
  }, [messages]);

  // Include coordinator + swarm members even before they post; hide unused `user` and always hide `system`.
  const activeAuthors = useMemo(() => {
    const names = new Set<string>(['coordinator']);
    for (const member of swarm.members) {
      const name = member.name.trim();
      if (name && name !== 'system' && name !== 'user') names.add(name);
    }
    let hasUserMessage = false;
    for (const msg of messages) {
      if (msg.author === 'system') continue;
      if (msg.author === 'user') {
        hasUserMessage = true;
        continue;
      }
      if (msg.author.trim()) names.add(msg.author);
    }
    if (hasUserMessage) names.add('user');
    if (filterMode !== 'all' && filterMode !== 'key' && !names.has(filterMode)) {
      names.add(filterMode);
    }
    return [...names];
  }, [swarm.members, messages, filterMode]);

  const filtered = useMemo(() => {
    if (filterMode === 'all') return messages;
    if (filterMode === 'key') return messages.filter(isKeyBoardMessage);
    return messages.filter((msg) => msg.author === filterMode || msg.mentions.includes(filterMode));
  }, [messages, filterMode]);

  const flowSteps = useMemo(() => buildFlowSteps(filtered), [filtered]);
  const canPost = swarm.status === 'active' || swarm.status === 'paused';
  const aliveMembers = useMemo(
    () => swarm.members.filter((m) => m.state !== 'killed'),
    [swarm.members],
  );
  const visibleMessagesError =
    messagesError && dismissedMessagesError !== messagesError ? messagesError : '';

  useEffect(() => {
    if (!messagesError) setDismissedMessagesError(null);
  }, [messagesError]);

  const handleSend = async () => {
    if (!canPost || sending) return;
    const body = draft.trim();
    if (!body) return;
    setSending(true);
    setError('');
    try {
      const res = await postSwarmMessage(swarm.id, {
        body,
        ...(urgent ? { urgent: true } : {}),
        autoResume: swarm.status === 'paused' ? autoResume : false,
      });
      if (res.entry) upsertSwarmMessage(swarm.id, res.entry);
      setDraft('');
      setUrgent(false);
      nearBottomRef.current = true;
      await Promise.all([fetchSwarmDetail(swarm.id), fetchSwarmMessages(swarm.id)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const chipClass = (active: boolean) =>
    `min-h-6 px-2.5 sm:px-2 py-1 sm:py-0.5 rounded-full text-[11px] border whitespace-nowrap shrink-0 cursor-pointer transition-colors focus-visible:outline-offset-[-2px] ${
      active
        ? 'bg-[var(--accent-brand)] text-white border-[var(--accent-brand)]'
        : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
    }`;

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center justify-between gap-2 px-3.5 sm:px-4 py-1.5 sm:py-2 border-b border-[var(--border-subtle)] shrink-0">
        <div className="flex items-center gap-1.5 flex-nowrap overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden min-w-0 flex-1">
          <button
            type="button"
            aria-pressed={filterMode === 'all'}
            onClick={() => setFilterMode('all')}
            className={chipClass(filterMode === 'all')}
          >
            {t('swarm.board.allFilter')}
          </button>
          <button
            type="button"
            aria-pressed={filterMode === 'key'}
            onClick={() => setFilterMode('key')}
            className={chipClass(filterMode === 'key')}
          >
            {t('swarm.board.keyFilter')}
          </button>
          {activeAuthors.map((name) => (
            <button
              key={name}
              type="button"
              aria-pressed={filterMode === name}
              onClick={() => setFilterMode(name)}
              className={chipClass(filterMode === name)}
            >
              {authorLabel(name)}
            </button>
          ))}
        </div>

        <div
          className="inline-flex items-center rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 shrink-0"
          role="group"
        >
          <button
            type="button"
            data-testid="swarm-board-view-chat"
            aria-pressed={viewMode === 'chat'}
            onClick={() => setViewMode('chat')}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[calc(var(--radius-sm)-2px)] text-[10.5px] font-medium whitespace-nowrap cursor-pointer transition-colors ${
              viewMode === 'chat'
                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <MessageSquare className="w-3 h-3" aria-hidden="true" />
            <span>{t('swarm.board.viewChat')}</span>
          </button>
          <button
            type="button"
            data-testid="swarm-board-view-flow"
            aria-pressed={viewMode === 'flow'}
            onClick={() => setViewMode('flow')}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[calc(var(--radius-sm)-2px)] text-[10.5px] font-medium whitespace-nowrap cursor-pointer transition-colors ${
              viewMode === 'flow'
                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <GitBranch className="w-3 h-3" aria-hidden="true" />
            <span>{t('swarm.board.viewFlow')}</span>
          </button>
        </div>
      </div>

      <div className="relative flex-1 min-h-0">
        <div
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            nearBottomRef.current = dist < 80;
            if (nearBottomRef.current) setShowNewHint(false);
          }}
          className={`h-full overflow-y-auto overscroll-contain px-3.5 sm:px-4 pt-2.5 sm:pt-3 ${
            viewMode === 'chat' ? 'space-y-3' : 'space-y-2'
          } ${canPost ? 'pb-2.5 sm:pb-3' : 'pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3'}`}
        >
          {visibleMessagesError && (
            <div
              role="alert"
              data-testid="swarm-board-messages-error"
              className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-300"
            >
              <span className="flex-1 min-w-0 break-words">{visibleMessagesError}</span>
              <button
                type="button"
                data-testid="swarm-board-messages-retry"
                onClick={() => {
                  setDismissedMessagesError(null);
                  void fetchSwarmMessages(swarm.id);
                }}
                className="shrink-0 px-2 py-0.5 rounded-[var(--radius-xs)] border border-rose-500/30 text-[10.5px] font-medium hover:bg-rose-500/10 cursor-pointer"
              >
                {t('swarm.action.retry')}
              </button>
              <button
                type="button"
                aria-label={t('swarm.board.dismissError')}
                onClick={() => setDismissedMessagesError(visibleMessagesError)}
                className="shrink-0 text-rose-600 dark:text-rose-400 hover:opacity-80 cursor-pointer"
              >
                <X className="w-3 h-3" aria-hidden="true" />
              </button>
            </div>
          )}
          {locateHint && (
            <div
              role="status"
              data-testid="swarm-board-locate-hint"
              className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]"
            >
              <span className="break-words">{locateHint}</span>
              <button
                type="button"
                aria-label={t('chat.preview.close')}
                onClick={() => setLocateHint('')}
                className="shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="w-3 h-3" aria-hidden="true" />
              </button>
            </div>
          )}
          {hasOlder && (
            <div className="flex justify-center">
              <button
                type="button"
                disabled={loadingOlder}
                onClick={() => void loadOlderSwarmMessages(swarm.id)}
                className="px-2.5 py-1 rounded-full border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
              >
                {loadingOlder ? t('swarm.board.loadingOlder') : t('swarm.board.loadOlder')}
              </button>
            </div>
          )}

          {viewMode === 'flow' ? (
            <SwarmBoardFlow
              swarm={swarm}
              steps={flowSteps}
              hasAnyMessages={messages.length > 0}
              authorLabel={authorLabel}
              msgKindLabel={msgKindLabel}
              onLocateInChat={handleLocateInChat}
            />
          ) : filtered.length === 0 ? (
            <p className="text-[12px] text-[var(--text-muted)] text-center py-8">
              {messages.length === 0 ? t('swarm.board.empty') : t('swarm.board.emptyFiltered')}
            </p>
          ) : (
            filtered.map((msg) => {
              const clock = formatShortClock(msg.createdAt);
              const isHighlighted = highlightedSeq === msg.seq;
              const closeInfo = parseCloseSystemMessage(msg);

              if (closeInfo) {
                const isOk = closeInfo.outcome === 'completed';
                return (
                  <div
                    key={msg.seq}
                    data-swarm-msg-seq={msg.seq}
                    className={`space-y-2 pt-1 ${isHighlighted ? HIGHLIGHT_RING_CLASS : ''}`}
                  >
                    <div className="flex items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                      <span className="flex-1 h-px bg-[var(--border-subtle)]" />
                      <span className="inline-flex items-center gap-1 whitespace-nowrap">
                        {isOk ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <XCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
                        )}
                        <span>{t(isOk ? 'swarm.status.completed' : 'swarm.status.cancelled')}</span>
                        {clock && <span className="tabular-nums">· {clock}</span>}
                      </span>
                      <span className="flex-1 h-px bg-[var(--border-subtle)]" />
                    </div>
                    {closeInfo.summary && (
                      <div
                        className={`rounded-[var(--radius-md)] border px-3 py-2 text-[12px] leading-relaxed [overflow-wrap:anywhere] ${
                          isOk
                            ? 'border-emerald-500/25 bg-emerald-500/[0.06] text-[var(--text-primary)]'
                            : 'border-rose-500/25 bg-rose-500/[0.06] text-[var(--text-primary)]'
                        }`}
                      >
                        <Suspense fallback={<div className="whitespace-pre-wrap">{closeInfo.summary}</div>}>
                          <InlineMarkdown text={closeInfo.summary} />
                        </Suspense>
                      </div>
                    )}
                  </div>
                );
              }

              if (msg.author === 'system' || msg.kind === 'system' || msg.kind === 'model_switch') {
                const sysPreview = stripMarkdownPreview(msg.body, 140);
                const isSysLong = Array.from(msg.body.trim()).length > 140 || msg.body.includes('\n');
                const isSysExpanded = Boolean(expandedSeqs[msg.seq]);
                return (
                  <div
                    key={msg.seq}
                    data-swarm-msg-seq={msg.seq}
                    className={`flex items-center gap-2 py-0.5 text-[10.5px] text-[var(--text-muted)] ${isHighlighted ? SYSTEM_HIGHLIGHT_RING_CLASS : ''}`}
                  >
                    <span className="flex-1 h-px bg-[color-mix(in_srgb,var(--border-subtle)_80%,transparent)]" />
                    {isSysLong ? (
                      isSysExpanded ? (
                        <div className="max-w-[88%] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_80%,transparent)] px-3 py-2 text-left text-[11px] text-[var(--text-secondary)] leading-relaxed [overflow-wrap:anywhere]">
                          <div className="whitespace-pre-wrap">{msg.body}</div>
                          <div className="mt-1 flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
                            {clock ? <span className="tabular-nums">{clock}</span> : <span />}
                            <button
                              type="button"
                              aria-expanded={true}
                              title={msg.body}
                              onClick={() =>
                                setExpandedSeqs((prev) => ({ ...prev, [msg.seq]: false }))
                              }
                              className="font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer"
                            >
                              {t('swarm.board.collapseMessage')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          aria-expanded={false}
                          title={msg.body}
                          onClick={() =>
                            setExpandedSeqs((prev) => ({ ...prev, [msg.seq]: true }))
                          }
                          className="max-w-[78%] text-center leading-snug [overflow-wrap:anywhere] hover:text-[var(--text-secondary)] cursor-pointer"
                        >
                          {sysPreview}
                          {clock ? ` · ${clock}` : ''}
                          <span className="ml-1 text-[var(--accent-brand)] font-medium">
                            {t('swarm.board.expandMessage')}
                          </span>
                        </button>
                      )
                    ) : (
                      <span
                        title={msg.body}
                        className="max-w-[78%] text-center leading-snug [overflow-wrap:anywhere]"
                      >
                        {sysPreview}
                        {clock ? ` · ${clock}` : ''}
                      </span>
                    )}
                    <span className="flex-1 h-px bg-[color-mix(in_srgb,var(--border-subtle)_80%,transparent)]" />
                  </div>
                );
              }

              const parsed = parseAutoFallbackBody(msg.body);
              const isUser = msg.author === 'user';
              const isLong = isLongMessageBody(parsed.cleanBody);
              const isExpanded = Boolean(expandedSeqs[msg.seq]);
              const replyTarget = msg.replyToSeq !== undefined ? messageBySeq.get(msg.replyToSeq) : undefined;
              const visibleTargets = visibleBoardMentions(msg, parsed);
              const replyIsSystem =
                replyTarget !== undefined &&
                (replyTarget.author === 'system' || replyTarget.kind === 'system' || replyTarget.kind === 'model_switch');
              const replyParsed = replyTarget && !replyIsSystem ? parseAutoFallbackBody(replyTarget.body) : null;
              const replyPreview = replyTarget
                ? stripMarkdownPreview(replyParsed ? replyParsed.cleanBody : replyTarget.body, 48) ||
                  (replyParsed?.isAutoFallback ? t('swarm.board.autoSummary') : '')
                : '';

              if (isUser) {
                return (
                  <div
                    key={msg.seq}
                    data-swarm-msg-seq={msg.seq}
                    className={`flex flex-col items-end gap-1 ${isHighlighted ? HIGHLIGHT_RING_CLASS : ''}`}
                  >
                    <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)] px-1">
                      <span>{t('swarm.board.user')}</span>
                      {clock && <span className="tabular-nums">{clock}</span>}
                    </div>
                    <div className="max-w-[88%] rounded-[var(--radius-xl)] rounded-tr-[var(--radius-xs)] border border-[color-mix(in_srgb,var(--accent-brand)_30%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand)_9%,transparent)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)] [overflow-wrap:anywhere]">
                      <Suspense fallback={<div className="whitespace-pre-wrap">{parsed.cleanBody}</div>}>
                        <InlineMarkdown text={parsed.cleanBody} />
                      </Suspense>
                    </div>
                  </div>
                );
              }

              return (
                <div
                  key={msg.seq}
                  data-swarm-msg-seq={msg.seq}
                  className={`flex items-start gap-2 min-w-0 ${isHighlighted ? HIGHLIGHT_RING_CLASS : ''}`}
                >
                  <div
                    aria-hidden="true"
                    className={`w-6 h-6 rounded-full flex items-center justify-center text-[9.5px] font-semibold shrink-0 mt-0.5 ${pickAvatarTone(msg.author)}`}
                  >
                    {avatarInitials(msg.author)}
                  </div>
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="flex items-center flex-wrap gap-1.5 text-[11px] text-[var(--text-muted)] leading-none">
                      {msg.author === 'coordinator' && swarm.coordinatorWorkConversationId?.trim() ? (
                        <button
                          type="button"
                          data-testid="swarm-board-coordinator-link"
                          onClick={() => openCoordinatorTranscript(swarm.id)}
                          title={t('swarm.coordinator.openTranscript')}
                          className="font-semibold text-[var(--text-primary)] hover:text-[var(--accent-brand)] hover:underline break-all cursor-pointer"
                        >
                          {authorLabel(msg.author)}
                        </button>
                      ) : (
                        <span className="font-semibold text-[var(--text-primary)] break-all">
                          {authorLabel(msg.author)}
                        </span>
                      )}
                      <span className="px-1.5 py-0.5 rounded bg-[var(--bg-hover)] text-[10px] text-[var(--text-secondary)] whitespace-nowrap shrink-0">
                        {parsed.isAutoFallback ? t('swarm.board.autoSummary') : msgKindLabel(msg.kind)}
                      </span>
                      {msg.urgent && (
                        <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-600 dark:text-rose-300 text-[10px] font-medium whitespace-nowrap shrink-0">
                          {t('swarm.board.urgent')}
                        </span>
                      )}
                      {visibleTargets.length > 0 && (
                        <span className="text-[10.5px] text-[var(--accent-brand)] truncate max-w-full">
                          → {visibleTargets.map((name) => `@${authorLabel(name)}`).join(' ')}
                        </span>
                      )}
                      {clock && <span className="ml-auto tabular-nums shrink-0 text-[10.5px]">{clock}</span>}
                    </div>

                    <div
                      className={`relative rounded-[var(--radius-xl)] rounded-tl-[var(--radius-xs)] border px-3 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)] [overflow-wrap:anywhere] ${bubbleToneClass(msg, msg.urgent)}`}
                    >
                      {msg.replyToSeq !== undefined && (
                        <button
                          type="button"
                          data-testid="swarm-reply-jump"
                          onClick={() => handleLocateInChat(msg.replyToSeq!)}
                          className="mb-1.5 w-full flex items-center gap-1 rounded-[var(--radius-sm)] bg-[color-mix(in_srgb,var(--bg-hover)_70%,transparent)] px-2 py-1 text-left text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] cursor-pointer min-w-0"
                        >
                          <CornerDownRight className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">
                            {replyTarget
                              ? t('swarm.board.replyTo', {
                                  author: authorLabel(replyTarget.author),
                                  preview: replyPreview,
                                })
                              : t('swarm.board.replyToSeq', { seq: msg.replyToSeq })}
                          </span>
                        </button>
                      )}

                      {parsed.cleanBody ? (
                        <CollapsibleMessageBody collapsed={isLong && !isExpanded}>
                          <Suspense fallback={<div className="whitespace-pre-wrap">{parsed.cleanBody}</div>}>
                            <InlineMarkdown text={parsed.cleanBody} />
                          </Suspense>
                        </CollapsibleMessageBody>
                      ) : parsed.isAutoFallback ? (
                        <p className="text-[11.5px] text-[var(--text-muted)] italic">
                          {t('swarm.board.autoSummary')}
                        </p>
                      ) : null}

                      {isLong && (
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          onClick={() =>
                            setExpandedSeqs((prev) => ({ ...prev, [msg.seq]: !isExpanded }))
                          }
                          className="mt-1.5 inline-flex items-center text-[11px] font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer"
                        >
                          {t(isExpanded ? 'swarm.board.collapseMessage' : 'swarm.board.expandMessage')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
        {showNewHint && viewMode === 'chat' && (
          <button
            type="button"
            onClick={scrollToBottom}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 inline-flex items-center gap-1 px-3 py-1 rounded-full bg-[var(--accent-brand)] text-white text-[11px] shadow-md cursor-pointer"
          >
            <ArrowDown className="w-3 h-3" />
            <span>{t('swarm.board.newMessages')}</span>
          </button>
        )}
      </div>

      {canPost && (
        <SwarmBoardComposer
          swarmStatus={swarm.status}
          aliveMembers={aliveMembers}
          noMentionTitle={swarm.coordinatorWorkConversationId?.trim() ? t('swarm.coordinator.noMentionWorkSessionTitle') : undefined}
          draft={draft}
          onDraftChange={setDraft}
          urgent={urgent}
          onUrgentChange={setUrgent}
          autoResume={autoResume}
          onAutoResumeChange={setAutoResume}
          sending={sending}
          error={error}
          onSend={() => void handleSend()}
        />
      )}
    </div>
  );
};
