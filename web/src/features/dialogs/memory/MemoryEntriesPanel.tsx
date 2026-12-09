import React from 'react';
import { Code2, Pencil, Plus, Save, Trash2 } from 'lucide-react';
import type { MemoryScope } from '../../../lib/api';
import { useI18n } from '../../../lib/i18n';
import { Button } from '../../../ui/Button';
import { Surface } from '../../../ui/Surface';
import { cn } from './memoryHelpers';

interface MemoryEntriesPanelProps {
  scope: MemoryScope;
  limit: number;
  entries: string[];
  rawMode: boolean;
  rawDraft: string;
  rawError: string | null;
  onRawDraftChange: (value: string) => void;
  onEnterRaw: () => void;
  onCancelRaw: () => void;
  onSaveRaw: () => void;
  adding: boolean;
  addDraft: string;
  addError: string | null;
  onStartAdd: () => void;
  onAddDraftChange: (value: string) => void;
  onCancelAdd: () => void;
  onSaveAdd: () => void;
  editingIndex: number | null;
  editDraft: string;
  editError: string | null;
  onStartEdit: (index: number, entry: string) => void;
  onEditDraftChange: (value: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (oldText: string) => void;
  onRequestDelete: (entry: string) => void;
  savingEntry: boolean;
  deleteError: string | null;
}

export const MemoryEntriesPanel: React.FC<MemoryEntriesPanelProps> = ({
  scope,
  limit,
  entries,
  rawMode,
  rawDraft,
  rawError,
  onRawDraftChange,
  onEnterRaw,
  onCancelRaw,
  onSaveRaw,
  adding,
  addDraft,
  addError,
  onStartAdd,
  onAddDraftChange,
  onCancelAdd,
  onSaveAdd,
  editingIndex,
  editDraft,
  editError,
  onStartEdit,
  onEditDraftChange,
  onCancelEdit,
  onSaveEdit,
  onRequestDelete,
  savingEntry,
  deleteError,
}) => {
  const { t } = useI18n();
  return (
  <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3.5 sm:p-5 space-y-3 bg-[color-mix(in_srgb,var(--bg-canvas)_40%,transparent)]">
    {deleteError && (
      <div className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
        {deleteError}
      </div>
    )}

    {rawMode ? (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-secondary)]">
          <span>
            {t('dialogs.memory.rawDivider1')}
            <code className="px-1 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-primary)]">§</code>{' '}
            {t('dialogs.memory.rawDivider2')}
          </span>
          <span
            className={cn(
              'font-mono tabular-nums shrink-0',
              rawDraft.trim().length > limit
                ? 'text-rose-600 dark:text-rose-400 font-semibold'
                : 'text-[var(--text-secondary)]',
            )}
          >
            {t('dialogs.memory.rawCount', { count: rawDraft.trim().length, limit })}
          </span>
        </div>
        <textarea
          value={rawDraft}
          onChange={(e) => onRawDraftChange(e.target.value)}
          rows={16}
          className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs font-mono text-[var(--text-primary)] leading-relaxed focus:outline-none focus:border-[var(--border-strong)]"
          placeholder={t('dialogs.memory.rawPlaceholder')}
        />
        {rawError && (
          <div className="rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
            {rawError}
          </div>
        )}
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onCancelRaw} disabled={savingEntry}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={onSaveRaw}
            loading={savingEntry}
            disabled={rawDraft.trim().length > limit}
          >
            <Save className="size-3.5" />
            <span>{savingEntry ? t('common.saving') : t('dialogs.memory.saveFull')}</span>
          </Button>
        </div>
      </div>
    ) : (
      <>
        {adding && (
          <Surface variant="elevated" className="p-3.5 space-y-2.5 border-[var(--border-strong)]">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-[var(--text-primary)]">{t('dialogs.memory.addMemory')}</span>
              <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                {t('dialogs.memory.thisEntryChars', { count: addDraft.trim().length })}
              </span>
            </div>
            <textarea
              value={addDraft}
              onChange={(e) => onAddDraftChange(e.target.value)}
              rows={3}
              autoFocus
              placeholder={t('dialogs.memory.addPlaceholder')}
              className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs text-[var(--text-primary)] leading-relaxed focus:outline-none focus:border-[var(--border-strong)]"
            />
            {addError && (
              <div className="rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-600 dark:text-rose-400">
                {addError}
              </div>
            )}
            <div className="flex items-center justify-end gap-2">
              <Button variant="outline" size="xs" onClick={onCancelAdd} disabled={savingEntry}>
                {t('common.cancel')}
              </Button>
              <Button variant="primary" size="xs" onClick={onSaveAdd} loading={savingEntry}>
                <Save className="size-3" />
                <span>{savingEntry ? t('dialogs.memory.savingWrite') : t('common.save')}</span>
              </Button>
            </div>
          </Surface>
        )}

        {entries.length === 0 && !adding ? (
          <Surface
            variant="inset"
            className="py-12 text-center space-y-3 border-dashed border-[var(--border-strong)]"
          >
            <p className="text-xs text-[var(--text-secondary)]">
              {t('dialogs.memory.emptyPrefix')}{scope === 'bot' ? t('dialogs.memory.emptyBotName') : t('dialogs.memory.emptyUserName')}{t('dialogs.memory.emptySuffix')}
            </p>
            <Button variant="primary" size="sm" onClick={onStartAdd}>
              <Plus className="size-3.5" />
              <span>{t('dialogs.memory.addFirst')}</span>
            </Button>
          </Surface>
        ) : (
          entries.map((entry, idx) => {
            const isEditing = editingIndex === idx;
            return (
              <Surface
                key={`${idx}-${entry.slice(0, 24)}`}
                variant="surface"
                className="group p-3 sm:p-3.5 space-y-2 hover:border-[var(--border-strong)] transition-colors"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-[10.5px] text-[var(--text-muted)] font-mono tabular-nums">
                    <span className="text-[var(--text-secondary)] font-medium">#{idx + 1}</span>
                    <span>·</span>
                    <span>{entry.length} {t('dialogs.memory.charUnit')}</span>
                  </div>
                  {!isEditing && (
                    <div className="flex items-center gap-1 sm:opacity-75 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                      <button
                        type="button"
                        aria-label={t('dialogs.memory.editAria', { num: idx + 1 })}
                        onClick={() => onStartEdit(idx, entry)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                      >
                        <Pencil className="size-3" />
                        <span>{t('common.edit')}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={t('dialogs.memory.deleteAria', { num: idx + 1 })}
                        onClick={() => onRequestDelete(entry)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                      >
                        <Trash2 className="size-3" />
                        <span>{t('common.delete')}</span>
                      </button>
                    </div>
                  )}
                </div>

                {isEditing ? (
                  <div className="space-y-2 pt-1">
                    <textarea
                      value={editDraft}
                      onChange={(e) => onEditDraftChange(e.target.value)}
                      rows={4}
                      autoFocus
                      className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs text-[var(--text-primary)] leading-relaxed focus:outline-none focus:border-[var(--border-strong)]"
                    />
                    {editError && (
                      <div className="rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-600 dark:text-rose-400">
                        {editError}
                      </div>
                    )}
                    <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] tabular-nums">
                      <span>{t('dialogs.memory.editedChars', { count: editDraft.trim().length })}</span>
                      <div className="flex items-center gap-2">
                        <Button variant="outline" size="xs" onClick={onCancelEdit} disabled={savingEntry}>
                          {t('common.cancel')}
                        </Button>
                        <Button variant="primary" size="xs" onClick={() => onSaveEdit(entry)} loading={savingEntry}>
                          <Save className="size-3" />
                          <span>{savingEntry ? t('common.saving') : t('dialogs.memory.saveChanges')}</span>
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed">
                    {entry}
                  </p>
                )}
              </Surface>
            );
          })
        )}

        <div className="pt-1 flex justify-end">
          <button
            type="button"
            onClick={onEnterRaw}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            <Code2 className="size-3" />
            <span>{t('dialogs.memory.rawEdit')}</span>
          </button>
        </div>
      </>
    )}
  </div>
  );
};
