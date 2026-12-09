import React from 'react';
import { FileText, Plus, Save, Trash2 } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';
import { Button } from '../../../ui/Button';
import { cn } from './memoryHelpers';

interface MemoryTopicsPanelProps {
  topics: string[];
  selectedTopic: string | null;
  creatingTopic: boolean;
  newTopicName: string;
  onNewTopicNameChange: (value: string) => void;
  topicText: string;
  topicLimit: number;
  topicLoading: boolean;
  topicSaving: boolean;
  topicError: string | null;
  topicSavedHint: boolean;
  onStartCreateTopic: () => void;
  onSelectTopic: (name: string) => void;
  onTopicTextChange: (value: string) => void;
  onSaveTopic: () => void;
  onRequestDeleteTopic: (name: string) => void;
}

export const MemoryTopicsPanel: React.FC<MemoryTopicsPanelProps> = ({
  topics,
  selectedTopic,
  creatingTopic,
  newTopicName,
  onNewTopicNameChange,
  topicText,
  topicLimit,
  topicLoading,
  topicSaving,
  topicError,
  topicSavedHint,
  onStartCreateTopic,
  onSelectTopic,
  onTopicTextChange,
  onSaveTopic,
  onRequestDeleteTopic,
}) => {
  const { t } = useI18n();
  return (
  <div className="flex-1 flex flex-col sm:flex-row min-h-0 overflow-hidden bg-[color-mix(in_srgb,var(--bg-canvas)_30%,transparent)]">
    {/* Left list of L3 topic files */}
    <div className="w-full sm:w-56 border-b sm:border-b-0 sm:border-r border-[var(--border-subtle)] overflow-y-auto overscroll-contain p-3 space-y-2 max-h-44 sm:max-h-none shrink-0 bg-[var(--bg-surface)]">
      <Button variant="primary" size="sm" className="w-full" onClick={onStartCreateTopic}>
        <Plus className="size-3.5" />
        <span>{t('dialogs.memory.newTopic')}</span>
      </Button>

      {topics.length === 0 && !creatingTopic ? (
        <div className="py-6 text-center text-[11px] text-[var(--text-muted)] px-2">
          {t('dialogs.memory.topicsEmpty')}
        </div>
      ) : (
        <div className="space-y-1">
          {topics.map((name) => {
            const active = !creatingTopic && selectedTopic === name;
            return (
              <button
                key={name}
                type="button"
                onClick={() => onSelectTopic(name)}
                className={cn(
                  'w-full flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-md)] text-left text-xs transition-colors cursor-pointer border',
                  active
                    ? 'bg-[var(--bg-elevated)] border-[var(--border-strong)] text-[var(--text-primary)] font-medium shadow-xs'
                    : 'bg-transparent border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                <FileText className="size-3.5 text-[var(--text-muted)] shrink-0" />
                <span className="truncate">{name}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>

    {/* Right topic editor */}
    <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain p-4 flex flex-col gap-3">
      {!creatingTopic && !selectedTopic ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center gap-3 py-12">
          <p className="text-xs text-[var(--text-secondary)] max-w-sm leading-relaxed">
            {t('dialogs.memory.topicsGuide1')}
            <code className="px-1 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-primary)]">
              {t('dialogs.memory.topicsGuide2')}
            </code>{' '}
            {t('dialogs.memory.topicsGuide3')}
          </p>
          <Button variant="primary" size="sm" onClick={onStartCreateTopic}>
            <Plus className="size-3.5" />
            <span>{t('dialogs.memory.newFirstTopic')}</span>
          </Button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {creatingTopic ? (
              <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 flex-1 min-w-0">
                <input
                  type="text"
                  value={newTopicName}
                  onChange={(e) => onNewTopicNameChange(e.target.value)}
                  placeholder={t('dialogs.memory.topicNamePlaceholder')}
                  autoFocus
                  className="w-60 max-w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                />
                <span className="text-[11px] text-[var(--text-muted)] shrink-0">{t('dialogs.memory.topicSummaryHint')}</span>
              </div>
            ) : (
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-medium text-[var(--text-primary)] truncate">
                  {selectedTopic?.replace(/\.md$/, '')}
                </span>
                {topicSavedHint && (
                  <span className="text-[11px] text-[var(--accent-brand)] font-medium">{t('common.saved')}</span>
                )}
              </div>
            )}

            <div className="flex items-center gap-2 shrink-0">
              <span
                className={cn(
                  'font-mono text-[11px] tabular-nums',
                  topicText.length > topicLimit
                    ? 'text-rose-600 dark:text-rose-400 font-semibold'
                    : 'text-[var(--text-muted)]',
                )}
              >
                {topicText.length} / {topicLimit} {t('dialogs.memory.chars')}
              </span>
              {!creatingTopic && selectedTopic && (
                <Button
                  variant="outline"
                  size="xs"
                  aria-label={t('dialogs.memory.deleteTopicAria', { name: selectedTopic })}
                  onClick={() => onRequestDeleteTopic(selectedTopic)}
                  className="text-rose-600 dark:text-rose-400 border-rose-500/25 hover:bg-rose-500/10"
                >
                  <Trash2 className="size-3" />
                  <span>{t('common.delete')}</span>
                </Button>
              )}
              <Button
                variant="primary"
                size="xs"
                onClick={onSaveTopic}
                loading={topicSaving}
                disabled={topicLoading || topicText.length > topicLimit}
              >
                <Save className="size-3" />
                <span>{topicSaving ? t('common.saving') : t('dialogs.memory.saveTopic')}</span>
              </Button>
            </div>
          </div>

          {topicError && (
            <div className="rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
              {topicError}
            </div>
          )}

          {topicLoading ? (
            <div className="flex-1 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] animate-pulse min-h-48" />
          ) : (
            <textarea
              value={topicText}
              onChange={(e) => onTopicTextChange(e.target.value)}
              className="flex-1 min-h-60 w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs font-mono text-[var(--text-primary)] leading-relaxed focus:outline-none focus:border-[var(--border-strong)]"
              placeholder={t('dialogs.memory.topicContentPlaceholder')}
            />
          )}
        </>
      )}
    </div>
  </div>
  );
};
