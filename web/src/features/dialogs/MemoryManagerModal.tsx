import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle } from 'lucide-react';
import { DIALOG_EXIT_MS, usePresence } from '../../lib/usePresence';
import { useSheetSwipeDismiss } from '../../lib/useSheetSwipeDismiss';
import { cn } from '../../lib/utils';
import type { BotConfig } from '../../types';
import { useI18n } from '../../lib/i18n';
import { ConfirmDialog } from './ConfirmDialog';
import { MemoryCapacityTabs } from './memory/MemoryCapacityTabs';
import { MemoryEntriesPanel } from './memory/MemoryEntriesPanel';
import { MemoryHistoryPanel } from './memory/MemoryHistoryPanel';
import { MemoryModalHeader } from './memory/MemoryModalHeader';
import { MemoryTopicsPanel } from './memory/MemoryTopicsPanel';
import { useMemoryManager } from './memory/useMemoryManager';

export interface MemoryManagerModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeBot: BotConfig;
  conversationId: string | null;
  onChanged?: () => void;
}

export const MemoryManagerModal: React.FC<MemoryManagerModalProps> = ({
  open,
  onOpenChange,
  activeBot,
  conversationId,
  onChanged,
}) => {
  const { t } = useI18n();
  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);
  const swipe = useSheetSwipeDismiss({
    enabled: visible,
    onDismiss: () => onOpenChange(false),
  });
  const m = useMemoryManager({ open: visible, conversationId, onChanged });

  if (!present) return null;

  return (
    <>
      <Dialog.Root open={visible} onOpenChange={onOpenChange}>
        <Dialog.Portal forceMount>
          <Dialog.Overlay
            ref={swipe.overlayRef}
            forceMount
            className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 overscroll-contain data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
          />
          <Dialog.Content
            ref={swipe.sheetRef}
            forceMount
            data-mobile-sheet="true"
            onTouchStart={swipe.handleTouchStart}
            onTouchEnd={swipe.handleTouchEnd}
            onTouchCancel={swipe.handleTouchCancel}
            className={cn(
              'fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[96vw] sm:w-[95vw] max-w-3xl h-[90dvh] sm:h-[84dvh]',
              'max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:border-b-0',
              'bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-lg border border-[var(--border-subtle)] z-50 flex flex-col overflow-hidden overscroll-contain focus:outline-none',
              'data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none',
              'max-sm:data-[state=open]:animate-sheet-bottom max-sm:data-[state=closed]:animate-sheet-bottom-out',
            )}
          >
            <div
              data-sheet-handle=""
              aria-hidden="true"
              className="sm:hidden flex justify-center pt-2 pb-1 bg-[var(--bg-surface)] flex-shrink-0 touch-none"
            >
              <span className="h-1 w-9 rounded-full bg-[var(--border-strong)]" />
            </div>
            <MemoryModalHeader
              botName={activeBot.name}
              scope={m.scope}
              loading={m.loading}
              onScopeChange={m.setScope}
              onRefresh={() => void m.loadData()}
            />

            <MemoryCapacityTabs
              scope={m.scope}
              used={m.used}
              limit={m.limit}
              pct={m.pct}
              nearCap={m.nearCap}
              entriesCount={m.entries.length}
              topicsCount={m.topics.length}
              historyCount={m.history.length}
              tab={m.tab}
              rawMode={m.rawMode}
              onTabChange={m.setTab}
              onToggleRawMode={() => (m.rawMode ? m.setRawMode(false) : m.enterRawMode())}
              onStartAddEntry={() => {
                m.setAdding(true);
                m.setEditingIndex(null);
                m.setAddError(null);
              }}
            />

            {m.loadError ? (
              <div className="p-6 flex items-center gap-2 text-xs text-rose-600 dark:text-rose-400">
                <AlertCircle className="size-4 shrink-0" />
                <span>{m.loadError}</span>
              </div>
            ) : m.tab === 'entries' ? (
              <MemoryEntriesPanel
                scope={m.scope}
                limit={m.limit}
                entries={m.entries}
                rawMode={m.rawMode}
                rawDraft={m.rawDraft}
                rawError={m.rawError}
                onRawDraftChange={m.setRawDraft}
                onEnterRaw={m.enterRawMode}
                onCancelRaw={() => m.setRawMode(false)}
                onSaveRaw={() => void m.handleSaveRaw()}
                adding={m.adding}
                addDraft={m.addDraft}
                addError={m.addError}
                onStartAdd={() => m.setAdding(true)}
                onAddDraftChange={m.setAddDraft}
                onCancelAdd={() => {
                  m.setAdding(false);
                  m.setAddError(null);
                }}
                onSaveAdd={() => void m.handleAddEntry()}
                editingIndex={m.editingIndex}
                editDraft={m.editDraft}
                editError={m.editError}
                onStartEdit={(idx, entry) => {
                  m.setEditingIndex(idx);
                  m.setEditDraft(entry);
                  m.setEditError(null);
                  m.setAdding(false);
                }}
                onEditDraftChange={m.setEditDraft}
                onCancelEdit={() => {
                  m.setEditingIndex(null);
                  m.setEditError(null);
                }}
                onSaveEdit={(entry) => void m.handleSaveEntryEdit(entry)}
                onRequestDelete={(entry) => {
                  m.setDeleteError(null);
                  m.setPendingDeleteEntry(entry);
                }}
                savingEntry={m.savingEntry}
                deleteError={m.deleteError}
              />
            ) : m.tab === 'topics' ? (
              <MemoryTopicsPanel
                topics={m.topics}
                selectedTopic={m.selectedTopic}
                creatingTopic={m.creatingTopic}
                newTopicName={m.newTopicName}
                onNewTopicNameChange={m.setNewTopicName}
                topicText={m.topicText}
                topicLimit={m.topicLimit}
                topicLoading={m.topicLoading}
                topicSaving={m.topicSaving}
                topicError={m.topicError}
                topicSavedHint={m.topicSavedHint}
                onStartCreateTopic={m.startCreateTopic}
                onSelectTopic={m.handleSelectTopic}
                onTopicTextChange={(value) => {
                  m.setTopicText(value);
                  m.setTopicSavedHint(false);
                }}
                onSaveTopic={() => void m.handleSaveTopic()}
                onRequestDeleteTopic={m.setPendingDeleteTopic}
              />
            ) : (
              <MemoryHistoryPanel
                history={m.history}
                historyError={m.historyError}
                undoingId={m.undoingId}
                onUndo={(item) => void m.handleUndo(item)}
                onBackToEntries={() => m.setTab('entries')}
              />
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ConfirmDialog
        open={m.pendingDeleteEntry !== null}
        onOpenChange={(next) => {
          if (!next) m.setPendingDeleteEntry(null);
        }}
        title={t('dialogs.memory.deleteEntryTitle')}
        description={t('dialogs.memory.deleteEntryDesc')}
        confirmText={t('dialogs.confirm.defaultConfirm')}
        loading={m.deleting}
        onConfirm={m.handleConfirmDeleteEntry}
      />

      <ConfirmDialog
        open={m.pendingDeleteTopic !== null}
        onOpenChange={(next) => {
          if (!next) m.setPendingDeleteTopic(null);
        }}
        title={t('dialogs.memory.deleteTopicTitle', { name: m.pendingDeleteTopic ?? '' })}
        description={t('dialogs.memory.deleteTopicDesc')}
        confirmText={t('dialogs.confirm.defaultConfirm')}
        loading={m.deleting}
        onConfirm={m.handleConfirmDeleteTopic}
      />
    </>
  );
};
