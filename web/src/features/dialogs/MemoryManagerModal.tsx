import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle } from 'lucide-react';
import { cn } from '../../lib/utils';
import type { BotConfig } from '../../types';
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
  const m = useMemoryManager({ open, conversationId, onChanged });

  return (
    <>
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 overscroll-contain animate-in fade-in" />
          <Dialog.Content
            className={cn(
              'fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[96vw] sm:w-[95vw] max-w-3xl h-[90dvh] sm:h-[84dvh]',
              'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)]',
              'bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-lg border border-[var(--border-subtle)] z-50 flex flex-col overflow-hidden overscroll-contain animate-dialog-in focus:outline-none',
            )}
          >
            <MemoryModalHeader
              botName={activeBot.name}
              scope={m.scope}
              loading={m.loading}
              onScopeChange={m.setScope}
              onRefresh={() => void m.loadData()}
            />

            <MemoryCapacityTabs
              scope={m.scope}
              botName={activeBot.name}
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
        title="删除这条长期记忆？"
        description="删除后可随时在「变更记录」标签页中一键撤销恢复。"
        confirmText="确认删除"
        loading={m.deleting}
        onConfirm={m.handleConfirmDeleteEntry}
      />

      <ConfirmDialog
        open={m.pendingDeleteTopic !== null}
        onOpenChange={(next) => {
          if (!next) m.setPendingDeleteTopic(null);
        }}
        title={`删除主题文件 ${m.pendingDeleteTopic ?? ''}？`}
        description="该主题文件及其在 MEMORY.md 中的索引链接将被移除，后续仍可在「变更记录」中撤销。"
        confirmText="删除主题文件"
        loading={m.deleting}
        onConfirm={m.handleConfirmDeleteTopic}
      />
    </>
  );
};
