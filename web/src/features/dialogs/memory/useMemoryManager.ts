import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  applyMemoryOp,
  deleteMemoryTopic,
  getMemoryScope,
  getMemoryTopic,
  saveMemoryRaw,
  saveMemoryTopic,
  undoMemoryEvent,
  type MemoryEventItem,
  type MemoryScope,
  type MemoryScopePayload,
} from '../../../lib/api';
import { type ModalTab, stripTopicsIndex } from './memoryHelpers';
import { t } from '../../../lib/i18n';

interface UseMemoryManagerParams {
  open: boolean;
  conversationId: string | null;
  onChanged?: () => void;
}

export function useMemoryManager({ open, conversationId, onChanged }: UseMemoryManagerParams) {
  const [scope, setScope] = useState<MemoryScope>('bot');
  const [tab, setTab] = useState<ModalTab>('entries');
  const [data, setData] = useState<MemoryScopePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Entry add / inline edit / raw edit state
  const [adding, setAdding] = useState(false);
  const [addDraft, setAddDraft] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [rawMode, setRawMode] = useState(false);
  const [rawDraft, setRawDraft] = useState('');
  const [rawError, setRawError] = useState<string | null>(null);
  const [savingEntry, setSavingEntry] = useState(false);

  // Destructive confirmation state
  const [pendingDeleteEntry, setPendingDeleteEntry] = useState<string | null>(null);
  const [pendingDeleteTopic, setPendingDeleteTopic] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // L3 Topic files state
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null);
  const [creatingTopic, setCreatingTopic] = useState(false);
  const [newTopicName, setNewTopicName] = useState('');
  const [topicText, setTopicText] = useState('');
  const [topicLimit, setTopicLimit] = useState(8000);
  const [topicLoading, setTopicLoading] = useState(false);
  const [topicSaving, setTopicSaving] = useState(false);
  const [topicError, setTopicError] = useState<string | null>(null);
  const [topicSavedHint, setTopicSavedHint] = useState(false);

  // History undo state
  const [undoingId, setUndoingId] = useState<number | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    if (!conversationId) return;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await getMemoryScope(scope, conversationId);
      setData(res);
      if (res.topicFileLimit) setTopicLimit(res.topicFileLimit);
      setSelectedTopic((prev) => {
        if (prev && res.topics.includes(prev)) return prev;
        return res.topics[0] ?? null;
      });
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : t('dialogs.memory.errLoad'));
    } finally {
      setLoading(false);
    }
  }, [conversationId, scope]);

  useEffect(() => {
    if (!open || !conversationId) return;
    setAdding(false);
    setEditingIndex(null);
    setRawMode(false);
    setCreatingTopic(false);
    setAddError(null);
    setEditError(null);
    setRawError(null);
    setTopicError(null);
    setHistoryError(null);
    setDeleteError(null);
    void loadData();
  }, [open, scope, conversationId, loadData]);

  useEffect(() => {
    if (!open || tab !== 'topics' || creatingTopic || !selectedTopic || !conversationId) {
      return;
    }
    let active = true;
    setTopicLoading(true);
    setTopicError(null);
    setTopicSavedHint(false);
    getMemoryTopic(scope, selectedTopic, conversationId)
      .then((res) => {
        if (!active) return;
        setTopicText(res.text);
        setTopicLimit(res.limit);
      })
      .catch((err) => {
        if (!active) return;
        setTopicError(err instanceof Error ? err.message : t('dialogs.memory.errReadTopic'));
      })
      .finally(() => {
        if (active) setTopicLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, tab, scope, selectedTopic, creatingTopic, conversationId]);

  const used = data?.used ?? 0;
  const limit = data?.limit ?? (scope === 'bot' ? 4500 : 2500);
  const pct = Math.min(100, Math.round((used / Math.max(1, limit)) * 100));
  const nearCap = pct >= 80;
  const entries = data?.entries ?? [];
  const topics = data?.topics ?? [];
  const history = useMemo(
    () => (data?.history ?? []).filter((item) => item.op !== 'search'),
    [data?.history],
  );

  const handleAddEntry = async () => {
    if (!conversationId) return;
    const content = addDraft.trim();
    if (!content) {
      setAddError(t('dialogs.memory.errEnterContent'));
      return;
    }
    setSavingEntry(true);
    setAddError(null);
    try {
      await applyMemoryOp(scope, { conversationId, action: 'add', content });
      setAddDraft('');
      setAdding(false);
      await loadData();
      onChanged?.();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : t('dialogs.memory.errAdd'));
    } finally {
      setSavingEntry(false);
    }
  };

  const handleSaveEntryEdit = async (oldText: string) => {
    if (!conversationId) return;
    const content = editDraft.trim();
    if (!content) {
      setEditError(t('dialogs.memory.errEmptyEdit'));
      return;
    }
    setSavingEntry(true);
    setEditError(null);
    try {
      await applyMemoryOp(scope, { conversationId, action: 'replace', oldText, content });
      setEditingIndex(null);
      setEditDraft('');
      await loadData();
      onChanged?.();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : t('dialogs.memory.errSave'));
    } finally {
      setSavingEntry(false);
    }
  };

  const handleConfirmDeleteEntry = async () => {
    if (!conversationId || !pendingDeleteEntry) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await applyMemoryOp(scope, {
        conversationId,
        action: 'remove',
        oldText: pendingDeleteEntry,
      });
      setPendingDeleteEntry(null);
      await loadData();
      onChanged?.();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : t('dialogs.memory.errDelete'));
      throw err;
    } finally {
      setDeleting(false);
    }
  };

  const enterRawMode = () => {
    setRawDraft(stripTopicsIndex(data?.text ?? ''));
    setRawError(null);
    setAdding(false);
    setEditingIndex(null);
    setRawMode(true);
  };

  const handleSaveRaw = async () => {
    if (!conversationId) return;
    setSavingEntry(true);
    setRawError(null);
    try {
      await saveMemoryRaw(scope, conversationId, rawDraft.trim());
      setRawMode(false);
      await loadData();
      onChanged?.();
    } catch (err) {
      setRawError(err instanceof Error ? err.message : t('dialogs.memory.errSave'));
    } finally {
      setSavingEntry(false);
    }
  };

  const startCreateTopic = () => {
    setCreatingTopic(true);
    setNewTopicName('');
    setTopicText(t('dialogs.memory.topicTemplate'));
    setTopicError(null);
    setTopicSavedHint(false);
  };

  const handleSelectTopic = (name: string) => {
    setCreatingTopic(false);
    setSelectedTopic(name);
  };

  const handleSaveTopic = async () => {
    if (!conversationId) return;
    const targetName = creatingTopic ? newTopicName.trim() : selectedTopic;
    if (!targetName) {
      setTopicError(t('dialogs.memory.errTopicName'));
      return;
    }
    if (!topicText.trim()) {
      setTopicError(t('dialogs.memory.errTopicEmpty'));
      return;
    }
    setTopicSaving(true);
    setTopicError(null);
    setTopicSavedHint(false);
    try {
      const normalized = targetName.endsWith('.md') ? targetName : `${targetName}.md`;
      await saveMemoryTopic(scope, normalized, conversationId, topicText);
      setCreatingTopic(false);
      setSelectedTopic(normalized);
      await loadData();
      setTopicSavedHint(true);
      onChanged?.();
    } catch (err) {
      setTopicError(err instanceof Error ? err.message : t('dialogs.memory.errSaveTopic'));
    } finally {
      setTopicSaving(false);
    }
  };

  const handleConfirmDeleteTopic = async () => {
    if (!conversationId || !pendingDeleteTopic) return;
    setDeleting(true);
    setTopicError(null);
    try {
      await deleteMemoryTopic(scope, pendingDeleteTopic, conversationId);
      setPendingDeleteTopic(null);
      if (selectedTopic === pendingDeleteTopic) setSelectedTopic(null);
      await loadData();
      onChanged?.();
    } catch (err) {
      setTopicError(err instanceof Error ? err.message : t('dialogs.memory.errDeleteTopic'));
      throw err;
    } finally {
      setDeleting(false);
    }
  };

  const handleUndo = async (event: MemoryEventItem) => {
    if (!conversationId) return;
    setUndoingId(event.id);
    setHistoryError(null);
    try {
      await undoMemoryEvent(event.id, conversationId, scope);
      await loadData();
      onChanged?.();
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : t('dialogs.memory.errUndo'));
    } finally {
      setUndoingId(null);
    }
  };

  return {
    scope,
    setScope,
    tab,
    setTab,
    loading,
    loadError,
    loadData,
    used,
    limit,
    pct,
    nearCap,
    entries,
    topics,
    history,
    adding,
    setAdding,
    addDraft,
    setAddDraft,
    addError,
    setAddError,
    editingIndex,
    setEditingIndex,
    editDraft,
    setEditDraft,
    editError,
    setEditError,
    rawMode,
    setRawMode,
    rawDraft,
    setRawDraft,
    rawError,
    savingEntry,
    pendingDeleteEntry,
    setPendingDeleteEntry,
    pendingDeleteTopic,
    setPendingDeleteTopic,
    deleting,
    deleteError,
    setDeleteError,
    selectedTopic,
    creatingTopic,
    newTopicName,
    setNewTopicName,
    topicText,
    setTopicText,
    topicLimit,
    topicLoading,
    topicSaving,
    topicError,
    topicSavedHint,
    setTopicSavedHint,
    undoingId,
    historyError,
    handleAddEntry,
    handleSaveEntryEdit,
    handleConfirmDeleteEntry,
    enterRawMode,
    handleSaveRaw,
    startCreateTopic,
    handleSelectTopic,
    handleSaveTopic,
    handleConfirmDeleteTopic,
    handleUndo,
  };
}
