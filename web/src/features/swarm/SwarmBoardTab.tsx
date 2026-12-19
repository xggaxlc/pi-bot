import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Send } from 'lucide-react';
import type { SwarmDetailView, SwarmMessageView } from '../../types';
import { postSwarmMessage } from '../../lib/api/swarms';
import {
  fetchSwarmDetail,
  fetchSwarmMessages,
  loadOlderSwarmMessages,
  upsertSwarmMessage,
  useSwarmSelector,
} from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';

function highlightMentions(text: string): React.ReactNode {
  const parts = text.split(/(@[a-z0-9][a-z0-9_-]{0,23})/gi);
  return parts.map((part, idx) =>
    part.startsWith('@') && part.length > 1 ? (
      <span key={idx} className="font-medium text-[var(--accent-brand)]">
        {part}
      </span>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    ),
  );
}

export const SwarmBoardTab: React.FC<{
  swarm: SwarmDetailView;
  messages: SwarmMessageView[];
}> = ({ swarm, messages }) => {
  const { t } = useI18n();
  const [filterAuthor, setFilterAuthor] = useState<string>('all');
  const [draft, setDraft] = useState('');
  const [autoResume, setAutoResume] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [showNewHint, setShowNewHint] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const prevLastSeqRef = useRef(0);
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

  useEffect(() => {
    prevLastSeqRef.current = 0;
    nearBottomRef.current = true;
    setShowNewHint(false);
  }, [swarm.id]);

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

  const msgKindLabel = (kind: string): string => {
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
  };

  const authors = useMemo(() => {
    const names = new Set<string>(['coordinator', 'user']);
    for (const m of swarm.members) names.add(m.name);
    for (const msg of messages) names.add(msg.author);
    return [...names];
  }, [swarm.members, messages]);

  const filtered = useMemo(() => {
    if (filterAuthor === 'all') return messages;
    return messages.filter((msg) => msg.author === filterAuthor || msg.mentions.includes(filterAuthor));
  }, [messages, filterAuthor]);

  const canPost = swarm.status === 'active' || swarm.status === 'paused';

  const insertMention = (name: string) => {
    setDraft((prev) => {
      const prefix = prev && !prev.endsWith(' ') ? `${prev} ` : prev;
      return `${prefix}@${name} `;
    });
  };

  const handleSend = async () => {
    if (!canPost || sending) return;
    const body = draft.trim();
    if (!body) return;
    setSending(true);
    setError('');
    try {
      const res = await postSwarmMessage(swarm.id, {
        body,
        autoResume: swarm.status === 'paused' ? autoResume : false,
      });
      if (res.entry) upsertSwarmMessage(swarm.id, res.entry);
      setDraft('');
      nearBottomRef.current = true;
      await Promise.all([fetchSwarmDetail(swarm.id), fetchSwarmMessages(swarm.id)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center gap-1.5 flex-nowrap overflow-x-auto sm:flex-wrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden px-3.5 sm:px-4 py-1.5 sm:py-2 border-b border-[var(--border-subtle)] shrink-0">
        <button
          type="button"
          onClick={() => setFilterAuthor('all')}
          className={`min-h-6 px-2.5 sm:px-2 py-1 sm:py-0.5 rounded-full text-[11px] border whitespace-nowrap shrink-0 cursor-pointer transition-colors focus-visible:outline-offset-[-2px] ${
            filterAuthor === 'all'
              ? 'bg-[var(--accent-brand)] text-white border-[var(--accent-brand)]'
              : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
          }`}
        >
          {t('swarm.board.allFilter')}
        </button>
        {authors.map((name) => (
          <button
            key={name}
            type="button"
            onClick={() => setFilterAuthor(name)}
            className={`min-h-6 px-2.5 sm:px-2 py-1 sm:py-0.5 rounded-full text-[11px] border whitespace-nowrap shrink-0 cursor-pointer transition-colors focus-visible:outline-offset-[-2px] ${
              filterAuthor === name
                ? 'bg-[var(--accent-brand)] text-white border-[var(--accent-brand)]'
                : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {name}
          </button>
        ))}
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
        className={`h-full overflow-y-auto overscroll-contain px-3.5 sm:px-4 pt-2.5 sm:pt-3 space-y-2 sm:space-y-2.5 ${canPost ? 'pb-2.5 sm:pb-3' : 'pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3'}`}
      >
        {messagesError && (
          <p className="text-[11px] text-rose-600 dark:text-rose-400 break-words">{messagesError}</p>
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
        {filtered.length === 0 ? (
          <p className="text-[12px] text-[var(--text-muted)] text-center py-8">{t('swarm.board.empty')}</p>
        ) : (
          filtered.map((msg) => (
            <div
              key={msg.seq}
              className={`rounded-[var(--radius-md)] border px-3 py-2 text-[12px] ${
                msg.author === 'user'
                  ? 'border-[color-mix(in_srgb,var(--accent-brand)_35%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand)_5%,transparent)]'
                  : msg.author === 'system'
                    ? 'border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-hover)_50%,transparent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
              }`}
            >
              <div className="flex items-start sm:items-center justify-between gap-2 text-[11px] text-[var(--text-muted)] mb-1">
                <div className="flex items-center gap-1.5 min-w-0 flex-1 flex-wrap">
                  <span className="font-mono text-[10.5px]">#{msg.seq}</span>
                  <span className="font-semibold text-[var(--text-primary)] break-all">{msg.author}</span>
                  <span className="px-1.5 py-0.5 rounded bg-[var(--bg-hover)] text-[10px] whitespace-nowrap shrink-0">{msgKindLabel(msg.kind)}</span>
                  {msg.urgent && (
                    <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-600 dark:text-rose-300 text-[10px] whitespace-nowrap shrink-0">
                      {t('swarm.board.urgent')}
                    </span>
                  )}
                  {msg.mentions.length > 0 && (
                    <span className="text-[var(--accent-brand)] max-w-full truncate">→ @{msg.mentions.join(' @')}</span>
                  )}
                </div>
                <span className="tabular-nums shrink-0">
                  {new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                </span>
              </div>
              <div className="whitespace-pre-wrap break-words leading-relaxed text-[var(--text-primary)]">
                {highlightMentions(msg.body)}
              </div>
            </div>
          ))
        )}
      </div>
      {showNewHint && (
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
        <div className="border-t border-[var(--border-subtle)] px-3.5 sm:px-4 pt-2 sm:pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3 bg-[var(--bg-surface)] shrink-0">
          <div className="flex items-center gap-1.5 flex-nowrap overflow-x-auto sm:flex-wrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden mb-1.5 sm:mb-2">
            <span className="text-[10.5px] text-[var(--text-muted)] whitespace-nowrap shrink-0">{t('swarm.board.quickMention')}</span>
            {['coordinator', 'all', ...swarm.members.filter((m) => m.state !== 'killed').map((m) => m.name)].map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => insertMention(name)}
                className="min-h-6 px-2 sm:px-1.5 py-1 sm:py-0.5 rounded bg-[var(--bg-hover)] hover:bg-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-offset-[-2px]"
              >
                @{name}
              </button>
            ))}
          </div>
          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={t('swarm.board.inputPlaceholder')}
              className="flex-1 min-w-0 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[13px] sm:text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] resize-none"
            />
            <button
              type="button"
              disabled={sending || !draft.trim()}
              onClick={() => void handleSend()}
              className="inline-flex items-center gap-1 min-h-9 px-3 py-2 rounded-[var(--radius-md)] bg-[var(--accent-brand)] text-white text-[12px] font-medium hover:opacity-90 disabled:opacity-50 whitespace-nowrap cursor-pointer shrink-0"
            >
              <Send className="w-3.5 h-3.5 shrink-0" />
              <span>{t('swarm.board.send')}</span>
            </button>
          </div>
          <div className="mt-1.5 flex items-center justify-between flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--text-muted)]">
            <span>{t('swarm.board.resetHint')}</span>
            {swarm.status === 'paused' && (
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoResume}
                  onChange={(e) => setAutoResume(e.target.checked)}
                />
                <span>{t('swarm.board.autoResume')}</span>
              </label>
            )}
          </div>
          {error && <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">{error}</p>}
        </div>
      )}
    </div>
  );
};
