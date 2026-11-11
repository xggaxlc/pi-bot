import React, { useCallback, useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  BookOpen,
  Brain,
  Code2,
  FileText,
  History,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  User,
  X,
} from 'lucide-react';
import type { BotConfig } from '../../types';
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
} from '../../lib/api';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { ConfirmDialog } from './ConfirmDialog';

/**
 * 首屏还债（候选 A，07-spec-web-batch2 §4.1）：`tailwind-merge` 只留在这条懒加载链上。
 *
 * 弹窗里有 base + 条件类真冲突的地方（如 `rounded-full` 配 `badge.tone`），所以这里仍要 `twMerge`；
 * 但它是 `CapabilitiesSection` 的 `React.lazy`，不该出现在首屏，也不要改回 `lib/utils` 的 `cn`。
 */
const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));

interface MemoryManagerModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeBot: BotConfig;
  conversationId: string | null;
  onChanged?: () => void;
}

type ModalTab = 'entries' | 'topics' | 'history';

function stripTopicsIndex(rawText: string): string {
  return rawText.replace(/\n*<!-- topics -->[\s\S]*$/, '');
}

function isUndoableOp(op: string): boolean {
  return (
    op === 'add' ||
    op === 'replace' ||
    op === 'remove' ||
    op === 'edit' ||
    op.startsWith('topic:') ||
    op.startsWith('topic-delete:')
  );
}

function formatEventTime(ts: number): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '—';
  }
}

function opLabel(op: string): { label: string; tone: string } {
  if (op === 'add') return { label: '新增条目', tone: 'bg-emerald-50 text-emerald-700 border-emerald-200/70' };
  if (op === 'replace') return { label: '合并替换', tone: 'bg-blue-50 text-blue-700 border-blue-200/70' };
  if (op === 'remove') return { label: '删除条目', tone: 'bg-rose-50 text-rose-700 border-rose-200/70' };
  if (op === 'edit') return { label: '整篇保存', tone: 'bg-amber-50 text-amber-700 border-amber-200/70' };
  if (op === 'undo') return { label: '撤销恢复', tone: 'bg-zinc-100 text-zinc-700 border-zinc-200' };
  if (op === 'search') return { label: '检索审计', tone: 'bg-zinc-100 text-zinc-500 border-zinc-200/70' };
  if (op.startsWith('topic-delete:')) {
    return { label: `删除主题 ${op.slice('topic-delete:'.length)}`, tone: 'bg-rose-50 text-rose-700 border-rose-200/70' };
  }
  if (op.startsWith('topic:')) {
    return { label: `写入主题 ${op.slice('topic:'.length)}`, tone: 'bg-indigo-50 text-indigo-700 border-indigo-200/70' };
  }
  return { label: op, tone: 'bg-zinc-100 text-zinc-600 border-zinc-200' };
}

function sourceLabel(source: string): string {
  if (source === 'review' || source === 'flush') return '后台自动提炼';
  if (source === 'tool') return 'Bot 工具写入';
  if (source === 'ui') return '界面手动编辑';
  if (source.startsWith('memory_search')) return source.includes('via=http') ? '界面搜索' : 'Bot 搜索';
  return source || '未知来源';
}

export const MemoryManagerModal: React.FC<MemoryManagerModalProps> = ({
  open,
  onOpenChange,
  activeBot,
  conversationId,
  onChanged,
}) => {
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
      setLoadError(err instanceof Error ? err.message : '加载记忆失败');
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
        setTopicError(err instanceof Error ? err.message : '读取主题文件失败');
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
      setAddError('请输入记忆内容');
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
      setAddError(err instanceof Error ? err.message : '新增失败');
    } finally {
      setSavingEntry(false);
    }
  };

  const handleSaveEntryEdit = async (oldText: string) => {
    if (!conversationId) return;
    const content = editDraft.trim();
    if (!content) {
      setEditError('记忆内容不能为空；如需删除请点击删除按钮');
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
      setEditError(err instanceof Error ? err.message : '保存失败');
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
      setDeleteError(err instanceof Error ? err.message : '删除失败');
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
      setRawError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingEntry(false);
    }
  };

  const startCreateTopic = () => {
    setCreatingTopic(true);
    setNewTopicName('');
    setTopicText('# 主题标题\n\n- 记录该子系统的核心机制、坑点与约定\n');
    setTopicError(null);
    setTopicSavedHint(false);
  };

  const handleSaveTopic = async () => {
    if (!conversationId) return;
    const targetName = creatingTopic ? newTopicName.trim() : selectedTopic;
    if (!targetName) {
      setTopicError('请填写主题文件名（例如 scheduler 或 memory-sync）');
      return;
    }
    if (!topicText.trim()) {
      setTopicError('主题文件内容不能为空');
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
      setTopicError(err instanceof Error ? err.message : '保存主题文件失败');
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
      setTopicError(err instanceof Error ? err.message : '删除主题文件失败');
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
      setHistoryError(err instanceof Error ? err.message : '撤销失败');
    } finally {
      setUndoingId(null);
    }
  };

  return (
    <>
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 overscroll-contain animate-in fade-in duration-150" />
          <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[96vw] sm:w-[95vw] max-w-3xl h-[90dvh] sm:h-[84dvh] bg-white rounded-2xl shadow-2xl border border-zinc-200/90 z-50 flex flex-col overflow-hidden overscroll-contain animate-in zoom-in-95 duration-150 focus:outline-none">
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 sm:gap-3 px-3.5 sm:px-5 py-3 sm:py-3.5 border-b border-zinc-100 shrink-0">
              {/* Row 1 on mobile: Icon + Title + Mobile Close; Left block on desktop */}
              <div className="flex items-center justify-between sm:justify-start gap-2.5 min-w-0">
                <div className="flex items-center gap-2 sm:gap-2.5 min-w-0 flex-1">
                  <div className="size-7 sm:size-8 rounded-xl bg-zinc-100 text-zinc-700 flex items-center justify-center shrink-0">
                    <Brain className="size-3.5 sm:size-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <Dialog.Title className="text-sm font-semibold text-zinc-900 truncate">
                      长期记忆管理 · {activeBot.name}
                    </Dialog.Title>
                    <Dialog.Description className="hidden sm:block text-[11px] text-zinc-500 truncate mt-0.5">
                      L1 常驻系统提示（冻结快照保缓存）；专题细节放进 L3 主题文件，索引不占 L1 配额
                    </Dialog.Description>
                  </div>
                </div>

                {/* Mobile-only Close button in Row 1 */}
                <Dialog.Close asChild>
                  <button
                    type="button"
                    aria-label="关闭"
                    className="sm:hidden size-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors cursor-pointer shrink-0"
                  >
                    <X className="size-4" />
                  </button>
                </Dialog.Close>
              </div>

              {/* Row 2 on mobile: Scope switcher + Refresh; Right block on desktop: Scope + Refresh + Close */}
              <div className="flex items-center justify-between sm:justify-end gap-1.5 shrink-0">
                {/* Scope switcher */}
                <div className="flex items-center rounded-xl bg-zinc-100 p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setScope('bot')}
                    className={cn(
                      'inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 rounded-lg font-medium transition-colors cursor-pointer',
                      scope === 'bot' ? 'bg-white text-zinc-900 shadow-2xs' : 'text-zinc-500 hover:text-zinc-800',
                    )}
                  >
                    <BookOpen className="size-3" />
                    <span>Bot 记忆</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setScope('user')}
                    className={cn(
                      'inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 rounded-lg font-medium transition-colors cursor-pointer',
                      scope === 'user' ? 'bg-white text-zinc-900 shadow-2xs' : 'text-zinc-500 hover:text-zinc-800',
                    )}
                  >
                    <User className="size-3" />
                    <span>用户档案</span>
                  </button>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="刷新记忆数据"
                    onClick={() => void loadData()}
                    className="size-7 rounded-lg flex items-center justify-center text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100 transition-colors cursor-pointer"
                  >
                    <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
                  </button>
                  {/* Desktop-only Close button */}
                  <Dialog.Close asChild>
                    <button
                      type="button"
                      aria-label="关闭"
                      className="hidden sm:flex size-7 rounded-lg items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors cursor-pointer"
                    >
                      <X className="size-4" />
                    </button>
                  </Dialog.Close>
                </div>
              </div>
            </div>

            {/* Capacity Strip & Sub-tabs */}
            <div className="px-3.5 sm:px-5 pt-3 pb-0 border-b border-zinc-100 bg-zinc-50/50 space-y-2.5 shrink-0">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5 sm:gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                    <span className="font-medium text-zinc-700">
                      {scope === 'bot' ? `MEMORY.md（${activeBot.name} 独享）` : 'USER.md（全部 Bot 共享）'}
                    </span>
                    {nearCap && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-amber-50 text-amber-700 border border-amber-200/80">
                        <span>≥ 80% 警戒线：优先合并或下沉至 L3 主题</span>
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-[11px] text-zinc-600 tabular-nums">
                    <span className="font-semibold text-zinc-900">{used}</span>
                    <span className="text-zinc-400 mx-0.5">/</span>
                    <span>{limit} 字符</span>
                    <span className="text-zinc-400 ml-1">({pct}%)</span>
                    <span className="text-zinc-300 mx-1.5">·</span>
                    <span>{entries.length} 条事实</span>
                    <span className="text-zinc-300 mx-1.5">·</span>
                    <span>{topics.length} 篇 L3 主题</span>
                  </div>
                </div>

                <div className="h-1.5 w-full bg-zinc-200/70 rounded-full overflow-hidden">
                  <div
                    className={cn('h-full rounded-full', nearCap ? 'bg-amber-500' : 'bg-emerald-500')}
                    style={{ width: `${Math.max(pct, used > 0 ? 2 : 0)}%` }}
                  />
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-2">
                <div className="flex items-center gap-1 overflow-x-auto no-scrollbar -mx-3.5 px-3.5 sm:mx-0 sm:px-0">
                  <button
                    type="button"
                    onClick={() => setTab('entries')}
                    className={cn(
                      'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-2 text-xs font-medium border-b-2 transition-colors cursor-pointer tabular-nums whitespace-nowrap shrink-0',
                      tab === 'entries'
                        ? 'border-zinc-900 text-zinc-900'
                        : 'border-transparent text-zinc-500 hover:text-zinc-800',
                    )}
                  >
                    <BookOpen className="size-3.5" />
                    <span>L1 事实条目 ({entries.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab('topics')}
                    className={cn(
                      'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-2 text-xs font-medium border-b-2 transition-colors cursor-pointer tabular-nums whitespace-nowrap shrink-0',
                      tab === 'topics'
                        ? 'border-zinc-900 text-zinc-900'
                        : 'border-transparent text-zinc-500 hover:text-zinc-800',
                    )}
                  >
                    <FileText className="size-3.5" />
                    <span>L3 主题文件 ({topics.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab('history')}
                    className={cn(
                      'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-2 text-xs font-medium border-b-2 transition-colors cursor-pointer tabular-nums whitespace-nowrap shrink-0',
                      tab === 'history'
                        ? 'border-zinc-900 text-zinc-900'
                        : 'border-transparent text-zinc-500 hover:text-zinc-800',
                    )}
                  >
                    <History className="size-3.5" />
                    <span>变更记录 ({history.length})</span>
                  </button>
                </div>

                {tab === 'entries' && (
                  <div className="flex items-center justify-end gap-1.5 pb-2 sm:pb-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => (rawMode ? setRawMode(false) : enterRawMode())}
                      className={cn(
                        'inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium border transition-colors cursor-pointer',
                        rawMode
                          ? 'bg-zinc-900 text-white border-zinc-900'
                          : 'bg-white text-zinc-600 border-zinc-200 hover:text-zinc-900 hover:bg-zinc-50',
                      )}
                    >
                      <Code2 className="size-3" />
                      <span>{rawMode ? '返回卡片视图' : '整篇编辑'}</span>
                    </button>
                    {!rawMode && (
                      <button
                        type="button"
                        onClick={() => {
                          setAdding(true);
                          setEditingIndex(null);
                          setAddError(null);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-zinc-900 text-white hover:bg-zinc-800 transition-colors cursor-pointer"
                      >
                        <Plus className="size-3" />
                        <span>新增条目</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Body */}
            {loadError ? (
              <div className="p-6 flex items-center gap-2 text-xs text-rose-600">
                <AlertCircle className="size-4 shrink-0" />
                <span>{loadError}</span>
              </div>
            ) : tab === 'entries' ? (
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3.5 sm:p-5 space-y-3">
                {deleteError && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                    {deleteError}
                  </div>
                )}

                {rawMode ? (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between text-xs text-zinc-500">
                      <span>
                        条目之间以单独一行 <code className="px-1 py-0.5 rounded bg-zinc-100 text-zinc-800">§</code> 分隔；末尾{' '}
                        <code className="px-1 py-0.5 rounded bg-zinc-100 text-zinc-800">&lt;!-- topics --&gt;</code> 索引会在保存后自动同步。
                      </span>
                      <span
                        className={cn(
                          'font-mono tabular-nums shrink-0',
                          rawDraft.trim().length > limit ? 'text-rose-600 font-semibold' : 'text-zinc-500',
                        )}
                      >
                        {rawDraft.trim().length} / {limit} 字符
                      </span>
                    </div>
                    <textarea
                      value={rawDraft}
                      onChange={(e) => setRawDraft(e.target.value)}
                      rows={16}
                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50/40 p-3 text-xs font-mono text-zinc-800 leading-relaxed focus:outline-none focus:ring-2 focus:ring-zinc-900/10 focus:border-zinc-400"
                      placeholder="输入长期记忆内容，多条之间用单独一行 § 分隔…"
                    />
                    {rawError && (
                      <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                        {rawError}
                      </div>
                    )}
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setRawMode(false)}
                        disabled={savingEntry}
                        className="px-3 py-1.5 rounded-xl text-xs font-medium text-zinc-600 hover:bg-zinc-100 border border-zinc-200 transition-colors cursor-pointer"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSaveRaw()}
                        disabled={savingEntry || rawDraft.trim().length > limit}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <Save className="size-3.5" />
                        <span>{savingEntry ? '保存中…' : '保存全文'}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {adding && (
                      <div className="rounded-xl border border-zinc-300 bg-zinc-50/70 p-3.5 space-y-2.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-medium text-zinc-800">新增 L1 记忆条目</span>
                          <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                            本条 {addDraft.trim().length} 字符
                          </span>
                        </div>
                        <textarea
                          value={addDraft}
                          onChange={(e) => setAddDraft(e.target.value)}
                          rows={3}
                          autoFocus
                          placeholder="写清现象、根因与正确做法（避免写一次性任务流水账或密钥）…"
                          className="w-full rounded-xl border border-zinc-200 bg-white p-2.5 text-xs text-zinc-800 leading-relaxed focus:outline-none focus:ring-2 focus:ring-zinc-900/10 focus:border-zinc-400"
                        />
                        {addError && (
                          <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700">
                            {addError}
                          </div>
                        )}
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setAdding(false);
                              setAddError(null);
                            }}
                            disabled={savingEntry}
                            className="px-3 py-1 rounded-lg text-xs text-zinc-600 hover:bg-zinc-100 border border-zinc-200 cursor-pointer"
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleAddEntry()}
                            disabled={savingEntry}
                            className="inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
                          >
                            <Save className="size-3" />
                            <span>{savingEntry ? '写入中…' : '保存条目'}</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {entries.length === 0 && !adding ? (
                      <div className="py-14 text-center space-y-3 rounded-2xl border border-dashed border-zinc-200 bg-zinc-50/40">
                        <p className="text-xs text-zinc-500">
                          当前还没有记录任何 {scope === 'bot' ? 'Bot 专属' : '全局用户'} 长期记忆条目。
                        </p>
                        <button
                          type="button"
                          onClick={() => setAdding(true)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 transition-colors cursor-pointer"
                        >
                          <Plus className="size-3.5" />
                          <span>新增第一条记忆</span>
                        </button>
                      </div>
                    ) : (
                      entries.map((entry, idx) => {
                        const isEditing = editingIndex === idx;
                        return (
                          <div
                            key={`${idx}-${entry.slice(0, 24)}`}
                            className="rounded-xl border border-zinc-200/80 bg-white p-3.5 space-y-2 hover:border-zinc-300 transition-colors"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 text-[11px] text-zinc-400 font-mono tabular-nums">
                                <span className="px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-700 font-semibold">
                                  #{idx + 1}
                                </span>
                                <span>{entry.length} 字符</span>
                              </div>
                              {!isEditing && (
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    aria-label={`编辑第 ${idx + 1} 条记忆`}
                                    onClick={() => {
                                      setEditingIndex(idx);
                                      setEditDraft(entry);
                                      setEditError(null);
                                      setAdding(false);
                                    }}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-zinc-500 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
                                  >
                                    <Pencil className="size-3" />
                                    <span>编辑</span>
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`删除第 ${idx + 1} 条记忆`}
                                    onClick={() => {
                                      setDeleteError(null);
                                      setPendingDeleteEntry(entry);
                                    }}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-zinc-400 hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                                  >
                                    <Trash2 className="size-3" />
                                    <span>删除</span>
                                  </button>
                                </div>
                              )}
                            </div>

                            {isEditing ? (
                              <div className="space-y-2 pt-1">
                                <textarea
                                  value={editDraft}
                                  onChange={(e) => setEditDraft(e.target.value)}
                                  rows={4}
                                  autoFocus
                                  className="w-full rounded-xl border border-zinc-200 bg-zinc-50/40 p-2.5 text-xs text-zinc-800 leading-relaxed focus:outline-none focus:ring-2 focus:ring-zinc-900/10 focus:border-zinc-400"
                                />
                                {editError && (
                                  <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700">
                                    {editError}
                                  </div>
                                )}
                                <div className="flex items-center justify-between text-[11px] text-zinc-400 tabular-nums">
                                  <span>修改后 {editDraft.trim().length} 字符</span>
                                  <div className="flex items-center gap-2">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingIndex(null);
                                        setEditError(null);
                                      }}
                                      disabled={savingEntry}
                                      className="px-2.5 py-1 rounded-lg text-xs text-zinc-600 hover:bg-zinc-100 border border-zinc-200 cursor-pointer"
                                    >
                                      取消
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleSaveEntryEdit(entry)}
                                      disabled={savingEntry}
                                      className="inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
                                    >
                                      <Save className="size-3" />
                                      <span>{savingEntry ? '保存中…' : '保存修改'}</span>
                                    </button>
                                  </div>
                                </div>
                              </div>
                            ) : (
                              <p className="text-xs text-zinc-800 whitespace-pre-wrap leading-relaxed">
                                {entry}
                              </p>
                            )}
                          </div>
                        );
                      })
                    )}
                  </>
                )}
              </div>
            ) : tab === 'topics' ? (
              <div className="flex-1 flex flex-col sm:flex-row min-h-0 overflow-hidden">
                {/* Left list of L3 topic files */}
                <div className="w-full sm:w-56 border-b sm:border-b-0 sm:border-r border-zinc-100 overflow-y-auto overscroll-contain p-3 space-y-2 max-h-44 sm:max-h-none shrink-0 bg-zinc-50/40">
                  <button
                    type="button"
                    onClick={startCreateTopic}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 transition-colors cursor-pointer"
                  >
                    <Plus className="size-3.5" />
                    <span>新建主题文件</span>
                  </button>

                  {topics.length === 0 && !creatingTopic ? (
                    <div className="py-6 text-center text-[11px] text-zinc-400 px-2">
                      暂无主题文件。可将同一模块的细碎坑点归档至此，释放 L1 容量。
                    </div>
                  ) : (
                    <div className="space-y-1">
                      {topics.map((name) => {
                        const active = !creatingTopic && selectedTopic === name;
                        return (
                          <button
                            key={name}
                            type="button"
                            onClick={() => {
                              setCreatingTopic(false);
                              setSelectedTopic(name);
                            }}
                            className={cn(
                              'w-full flex items-center gap-2 px-2.5 py-2 rounded-xl text-left text-xs transition-colors cursor-pointer border',
                              active
                                ? 'bg-white border-zinc-300 text-zinc-900 font-medium shadow-2xs'
                                : 'bg-transparent border-transparent text-zinc-600 hover:bg-white/70 hover:text-zinc-900',
                            )}
                          >
                            <FileText className="size-3.5 text-zinc-400 shrink-0" />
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
                      <p className="text-xs text-zinc-500 max-w-sm">
                        L3 主题文件存放在 <code className="px-1 py-0.5 rounded bg-zinc-100">topics/*.md</code>，首行{' '}
                        <code className="px-1 py-0.5 rounded bg-zinc-100"># 标题</code> 会自动生成到 L1 索引且不占 L1 字符上限。
                      </p>
                      <button
                        type="button"
                        onClick={startCreateTopic}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 transition-colors cursor-pointer"
                      >
                        <Plus className="size-3.5" />
                        <span>新建第一篇主题文件</span>
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        {creatingTopic ? (
                          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 flex-1 min-w-0">
                            <input
                              type="text"
                              value={newTopicName}
                              onChange={(e) => setNewTopicName(e.target.value)}
                              placeholder="文件名（如 scheduler.md）"
                              autoFocus
                              className="w-60 max-w-full rounded-lg border border-zinc-200 px-2.5 py-1 text-xs font-mono text-zinc-800 focus:outline-none focus:border-zinc-400"
                            />
                            <span className="text-[11px] text-zinc-400 shrink-0">首行 `# 标题` 将作为索引摘要</span>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="text-xs font-mono font-semibold text-zinc-900 truncate">
                              topics/{selectedTopic}
                            </span>
                            {topicSavedHint && (
                              <span className="text-[11px] text-emerald-600 font-medium">已保存</span>
                            )}
                          </div>
                        )}

                        <div className="flex items-center gap-2 shrink-0">
                          <span
                            className={cn(
                              'font-mono text-[11px] tabular-nums',
                              topicText.length > topicLimit ? 'text-rose-600 font-semibold' : 'text-zinc-400',
                            )}
                          >
                            {topicText.length} / {topicLimit} 字符
                          </span>
                          {!creatingTopic && selectedTopic && (
                            <button
                              type="button"
                              aria-label={`删除主题文件 ${selectedTopic}`}
                              onClick={() => setPendingDeleteTopic(selectedTopic)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs text-rose-600 hover:bg-rose-50 border border-rose-200/70 transition-colors cursor-pointer"
                            >
                              <Trash2 className="size-3" />
                              <span>删除</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleSaveTopic()}
                            disabled={topicSaving || topicLoading || topicText.length > topicLimit}
                            className="inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-50"
                          >
                            <Save className="size-3" />
                            <span>{topicSaving ? '保存中…' : '保存主题'}</span>
                          </button>
                        </div>
                      </div>

                      {topicError && (
                        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                          {topicError}
                        </div>
                      )}

                      {topicLoading ? (
                        <div className="flex-1 rounded-xl bg-zinc-100 animate-pulse min-h-48" />
                      ) : (
                        <textarea
                          value={topicText}
                          onChange={(e) => {
                            setTopicText(e.target.value);
                            setTopicSavedHint(false);
                          }}
                          className="flex-1 min-h-60 w-full rounded-xl border border-zinc-200 bg-zinc-50/40 p-3 text-xs font-mono text-zinc-800 leading-relaxed focus:outline-none focus:ring-2 focus:ring-zinc-900/10 focus:border-zinc-400"
                          placeholder="# 主题标题&#10;&#10;- 记录详细约束、模块结构与排查路径…"
                        />
                      )}
                    </>
                  )}
                </div>
              </div>
            ) : (
              /* History tab */
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3.5 sm:p-5 space-y-2.5">
                {historyError && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                    {historyError}
                  </div>
                )}

                {history.length === 0 ? (
                  <div className="py-14 text-center space-y-2 rounded-2xl border border-dashed border-zinc-200 bg-zinc-50/40">
                    <p className="text-xs text-zinc-500">暂无写入或修改记录。</p>
                    <button
                      type="button"
                      onClick={() => setTab('entries')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium text-zinc-700 bg-white border border-zinc-200 hover:bg-zinc-50 cursor-pointer"
                    >
                      <span>返回条目列表</span>
                    </button>
                  </div>
                ) : (
                  history.map((item) => {
                    const badge = opLabel(item.op);
                    const canUndo = isUndoableOp(item.op);
                    const preview = (item.after || item.before || '').trim();
                    return (
                      <div
                        key={item.id}
                        className="rounded-xl border border-zinc-200/80 bg-white p-3 space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className={cn('px-2 py-0.5 rounded-full text-[10.5px] font-medium border', badge.tone)}>
                              {badge.label}
                            </span>
                            <span className="text-[11px] text-zinc-500">{sourceLabel(item.source)}</span>
                            <span className="text-[11px] text-zinc-400 font-mono tabular-nums">
                              {formatEventTime(item.ts)}
                            </span>
                          </div>

                          {canUndo && (
                            <button
                              type="button"
                              disabled={undoingId === item.id}
                              onClick={() => void handleUndo(item)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 border border-zinc-200/80 transition-colors cursor-pointer disabled:opacity-50"
                            >
                              <RotateCcw className="size-3" />
                              <span>{undoingId === item.id ? '撤销中…' : '回滚至此变更前'}</span>
                            </button>
                          )}
                        </div>

                        {preview && (
                          <p className="text-[11px] text-zinc-600 line-clamp-2 font-mono bg-zinc-50 rounded-lg px-2.5 py-1.5 whitespace-pre-wrap">
                            {preview}
                          </p>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ConfirmDialog
        open={pendingDeleteEntry !== null}
        onOpenChange={(next) => {
          if (!next) setPendingDeleteEntry(null);
        }}
        title="删除这条长期记忆？"
        description="删除后可随时在「变更记录」标签页中一键撤销恢复。"
        confirmText="确认删除"
        loading={deleting}
        onConfirm={handleConfirmDeleteEntry}
      />

      <ConfirmDialog
        open={pendingDeleteTopic !== null}
        onOpenChange={(next) => {
          if (!next) setPendingDeleteTopic(null);
        }}
        title={`删除主题文件 ${pendingDeleteTopic ?? ''}？`}
        description="该主题文件及其在 MEMORY.md 中的索引链接将被移除，后续仍可在「变更记录」中撤销。"
        confirmText="删除主题文件"
        loading={deleting}
        onConfirm={handleConfirmDeleteTopic}
      />
    </>
  );
};
