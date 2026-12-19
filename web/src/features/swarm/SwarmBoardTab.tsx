import React, { useMemo, useState } from 'react';
import { Send } from 'lucide-react';
import type { SwarmDetailView, SwarmMessageView } from '../../types';
import { postSwarmMessage } from '../../lib/api/swarms';
import { fetchSwarmDetail, fetchSwarmMessages } from '../../store/swarmStore';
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
      await postSwarmMessage(swarm.id, {
        body,
        autoResume: swarm.status === 'paused' ? autoResume : false,
      });
      setDraft('');
      await Promise.all([fetchSwarmDetail(swarm.id), fetchSwarmMessages(swarm.id)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center gap-1.5 flex-wrap px-4 py-2 border-b border-[var(--border-subtle)] shrink-0">
        <button
          type="button"
          onClick={() => setFilterAuthor('all')}
          className={`px-2 py-0.5 rounded-full text-[11px] border cursor-pointer transition-colors ${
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
            className={`px-2 py-0.5 rounded-full text-[11px] border cursor-pointer transition-colors ${
              filterAuthor === name
                ? 'bg-[var(--accent-brand)] text-white border-[var(--accent-brand)]'
                : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {name}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2.5">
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
              <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)] mb-1">
                <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                  <span className="font-mono text-[10.5px]">#{msg.seq}</span>
                  <span className="font-semibold text-[var(--text-primary)]">{msg.author}</span>
                  <span className="px-1.5 py-0.5 rounded bg-[var(--bg-hover)] text-[10px]">{msg.kind}</span>
                  {msg.urgent && (
                    <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-600 dark:text-rose-300 text-[10px]">
                      urgent
                    </span>
                  )}
                  {msg.mentions.length > 0 && (
                    <span className="text-[var(--accent-brand)] truncate">→ @{msg.mentions.join(' @')}</span>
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

      {canPost && (
        <div className="border-t border-[var(--border-subtle)] px-4 py-3 bg-[var(--bg-surface)] shrink-0">
          <div className="flex items-center gap-1.5 flex-wrap mb-2">
            <span className="text-[10.5px] text-[var(--text-muted)]">{t('swarm.board.quickMention')}</span>
            {['coordinator', 'all', ...swarm.members.filter((m) => m.state !== 'killed').map((m) => m.name)].map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => insertMention(name)}
                className="px-1.5 py-0.5 rounded bg-[var(--bg-hover)] hover:bg-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] cursor-pointer"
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
              className="flex-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] resize-none"
            />
            <button
              type="button"
              disabled={sending || !draft.trim()}
              onClick={() => void handleSend()}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-[var(--radius-md)] bg-[var(--accent-brand)] text-white text-[12px] font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{t('swarm.board.send')}</span>
            </button>
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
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
