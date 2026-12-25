import React, { useRef } from 'react';
import { Send } from 'lucide-react';
import type { SwarmMemberView, SwarmStatus } from '../../types';
import { useI18n } from '../../lib/i18n';
import { isTouchDevice } from '../chat/composer/inputPolicy';
import { hasInlineMention, insertMentionAtCursor } from './swarmDisplay';

export const SwarmBoardComposer: React.FC<{
  swarmStatus: SwarmStatus;
  aliveMembers: readonly SwarmMemberView[];
  draft: string;
  onDraftChange: (next: string) => void;
  urgent: boolean;
  onUrgentChange: (next: boolean) => void;
  autoResume: boolean;
  onAutoResumeChange: (next: boolean) => void;
  sending: boolean;
  error: string;
  onSend: () => void;
  noMentionTitle?: string;
}> = ({
  swarmStatus,
  aliveMembers,
  draft,
  onDraftChange,
  urgent,
  onUrgentChange,
  autoResume,
  onAutoResumeChange,
  sending,
  error,
  onSend,
  noMentionTitle,
}) => {
  const { t } = useI18n();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const showNoMentionHint = Boolean(draft.trim()) && !hasInlineMention(draft);

  const insertMention = (name: string) => {
    if (name === 'all' && aliveMembers.length > 0 && typeof window !== 'undefined' && typeof window.confirm === 'function') {
      if (!window.confirm(t('swarm.board.confirmMentionAll', { count: aliveMembers.length }))) {
        return;
      }
    }
    const el = textareaRef.current;
    const selStart = el && typeof el.selectionStart === 'number' ? el.selectionStart : draft.length;
    const selEnd = el && typeof el.selectionEnd === 'number' ? el.selectionEnd : selStart;
    const result = insertMentionAtCursor(draft, name, selStart, selEnd);
    if (result.inserted) {
      onDraftChange(result.nextDraft);
    }
    const restoreFocus = () => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      if (result.inserted && typeof node.setSelectionRange === 'function') {
        node.setSelectionRange(result.cursor, result.cursor);
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(restoreFocus);
    } else if (typeof window !== 'undefined') {
      window.setTimeout(restoreFocus, 0);
    }
  };

  return (
    <div className="border-t border-[var(--border-subtle)] px-3.5 sm:px-4 pt-2 sm:pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3 bg-[var(--bg-surface)] shrink-0">
      <div className="flex items-center gap-1.5 flex-nowrap overflow-x-auto sm:flex-wrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden mb-1.5 sm:mb-2">
        <span className="text-[10.5px] text-[var(--text-muted)] whitespace-nowrap shrink-0">{t('swarm.board.quickMention')}</span>
        {['coordinator', 'all', ...aliveMembers.map((m) => m.name)].map((name) => (
          <button
            key={name}
            type="button"
            data-testid={name === 'all' ? 'swarm-mention-all' : undefined}
            onClick={() => insertMention(name)}
            title={name === 'all' ? t('swarm.board.confirmMentionAll', { count: aliveMembers.length }) : undefined}
            className={`min-h-6 px-2 sm:px-1.5 py-1 sm:py-0.5 rounded text-[10.5px] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-offset-[-2px] ${
              name === 'all'
                ? 'bg-amber-500/10 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20'
                : 'bg-[var(--bg-hover)] hover:bg-[var(--border-subtle)] text-[var(--text-secondary)]'
            }`}
          >
            @{name}
          </button>
        ))}
      </div>
      <div className="flex items-end gap-2">
        <textarea
          ref={textareaRef}
          rows={2}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              onSend();
            }
          }}
          placeholder={
            isTouchDevice()
              ? t('swarm.board.inputPlaceholderTouch')
              : t('swarm.board.inputPlaceholder')
          }
          className="flex-1 min-w-0 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[13px] sm:text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] resize-none"
        />
        <button
          type="button"
          disabled={sending || !draft.trim()}
          onClick={onSend}
          className="inline-flex items-center gap-1 min-h-9 px-3 py-2 rounded-[var(--radius-md)] bg-[var(--accent-brand)] text-white text-[12px] font-medium hover:opacity-90 disabled:opacity-50 whitespace-nowrap cursor-pointer shrink-0"
        >
          <Send className="w-3.5 h-3.5 shrink-0" />
          <span>{t('swarm.board.send')}</span>
        </button>
      </div>
      <div className="mt-1.5 flex items-center justify-between flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--text-muted)]">
        <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5 min-w-0">
          <span>{t('swarm.board.resetHint')}</span>
          {showNoMentionHint && (
            <span
              data-testid="swarm-board-no-mention-hint"
              title={noMentionTitle}
              className="text-amber-700 dark:text-amber-300"
            >
              · {t('swarm.board.noMentionHint')}
            </span>
          )}
        </div>
        <div className="flex items-center flex-wrap gap-x-3 gap-y-1 shrink-0">
          <label
            title={t('swarm.board.urgentHint')}
            className={`inline-flex items-center gap-1 cursor-pointer select-none ${
              urgent ? 'text-rose-600 dark:text-rose-400 font-medium' : ''
            }`}
          >
            <input
              type="checkbox"
              data-testid="swarm-board-urgent-toggle"
              checked={urgent}
              onChange={(e) => onUrgentChange(e.target.checked)}
            />
            <span>{t('swarm.board.urgentToggle')}</span>
          </label>
          {swarmStatus === 'paused' && (
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoResume}
                onChange={(e) => onAutoResumeChange(e.target.checked)}
              />
              <span>{t('swarm.board.autoResume')}</span>
            </label>
          )}
        </div>
      </div>
      {error && <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">{error}</p>}
    </div>
  );
};
