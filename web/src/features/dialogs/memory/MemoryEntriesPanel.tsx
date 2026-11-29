import React from 'react';
import { Code2, Pencil, Plus, Save, Trash2 } from 'lucide-react';
import type { MemoryScope } from '../../../lib/api';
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
}) => (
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
            多条记忆之间请用单独一行{' '}
            <code className="px-1 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-primary)]">§</code>{' '}
            分隔；专题笔记索引会在保存后自动同步，无需手动维护。
          </span>
          <span
            className={cn(
              'font-mono tabular-nums shrink-0',
              rawDraft.trim().length > limit
                ? 'text-rose-600 dark:text-rose-400 font-semibold'
                : 'text-[var(--text-secondary)]',
            )}
          >
            {rawDraft.trim().length} / {limit} 字符
          </span>
        </div>
        <textarea
          value={rawDraft}
          onChange={(e) => onRawDraftChange(e.target.value)}
          rows={16}
          className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs font-mono text-[var(--text-primary)] leading-relaxed focus:outline-none focus:border-[var(--border-strong)]"
          placeholder="输入记忆内容，多条之间用单独一行 § 分隔…"
        />
        {rawError && (
          <div className="rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
            {rawError}
          </div>
        )}
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onCancelRaw} disabled={savingEntry}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={onSaveRaw}
            loading={savingEntry}
            disabled={rawDraft.trim().length > limit}
          >
            <Save className="size-3.5" />
            <span>{savingEntry ? '保存中…' : '保存全文'}</span>
          </Button>
        </div>
      </div>
    ) : (
      <>
        {adding && (
          <Surface variant="elevated" className="p-3.5 space-y-2.5 border-[var(--border-strong)]">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-[var(--text-primary)]">新增记忆</span>
              <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                本条 {addDraft.trim().length} 字符
              </span>
            </div>
            <textarea
              value={addDraft}
              onChange={(e) => onAddDraftChange(e.target.value)}
              rows={3}
              autoFocus
              placeholder="写下希望记住的偏好、背景或约定（请勿填写密钥或密码）…"
              className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs text-[var(--text-primary)] leading-relaxed focus:outline-none focus:border-[var(--border-strong)]"
            />
            {addError && (
              <div className="rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-600 dark:text-rose-400">
                {addError}
              </div>
            )}
            <div className="flex items-center justify-end gap-2">
              <Button variant="outline" size="xs" onClick={onCancelAdd} disabled={savingEntry}>
                取消
              </Button>
              <Button variant="primary" size="xs" onClick={onSaveAdd} loading={savingEntry}>
                <Save className="size-3" />
                <span>{savingEntry ? '写入中…' : '保存'}</span>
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
              还没有任何{scope === 'bot' ? '常用记忆' : '全局偏好'}，在对话中会自动积累，也可以手动添加。
            </p>
            <Button variant="primary" size="sm" onClick={onStartAdd}>
              <Plus className="size-3.5" />
              <span>新增第一条记忆</span>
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
                    <span>{entry.length} 字</span>
                  </div>
                  {!isEditing && (
                    <div className="flex items-center gap-1 sm:opacity-75 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                      <button
                        type="button"
                        aria-label={`编辑第 ${idx + 1} 条记忆`}
                        onClick={() => onStartEdit(idx, entry)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                      >
                        <Pencil className="size-3" />
                        <span>编辑</span>
                      </button>
                      <button
                        type="button"
                        aria-label={`删除第 ${idx + 1} 条记忆`}
                        onClick={() => onRequestDelete(entry)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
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
                      <span>修改后 {editDraft.trim().length} 字符</span>
                      <div className="flex items-center gap-2">
                        <Button variant="outline" size="xs" onClick={onCancelEdit} disabled={savingEntry}>
                          取消
                        </Button>
                        <Button variant="primary" size="xs" onClick={() => onSaveEdit(entry)} loading={savingEntry}>
                          <Save className="size-3" />
                          <span>{savingEntry ? '保存中…' : '保存修改'}</span>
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
            <span>整篇编辑</span>
          </button>
        </div>
      </>
    )}
  </div>
);
