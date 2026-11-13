import React from 'react';
import { Pencil, Plus, Save, Trash2 } from 'lucide-react';
import type { MemoryScope } from '../../../lib/api';
import { cn } from './memoryHelpers';

interface MemoryEntriesPanelProps {
  scope: MemoryScope;
  limit: number;
  entries: string[];
  rawMode: boolean;
  rawDraft: string;
  rawError: string | null;
  onRawDraftChange: (value: string) => void;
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
          onChange={(e) => onRawDraftChange(e.target.value)}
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
            onClick={onCancelRaw}
            disabled={savingEntry}
            className="px-3 py-1.5 rounded-xl text-xs font-medium text-zinc-600 hover:bg-zinc-100 border border-zinc-200 transition-colors cursor-pointer"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onSaveRaw}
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
              onChange={(e) => onAddDraftChange(e.target.value)}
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
                onClick={onCancelAdd}
                disabled={savingEntry}
                className="px-3 py-1 rounded-lg text-xs text-zinc-600 hover:bg-zinc-100 border border-zinc-200 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={onSaveAdd}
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
              onClick={onStartAdd}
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
                        onClick={() => onStartEdit(idx, entry)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-zinc-500 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
                      >
                        <Pencil className="size-3" />
                        <span>编辑</span>
                      </button>
                      <button
                        type="button"
                        aria-label={`删除第 ${idx + 1} 条记忆`}
                        onClick={() => onRequestDelete(entry)}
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
                      onChange={(e) => onEditDraftChange(e.target.value)}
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
                          onClick={onCancelEdit}
                          disabled={savingEntry}
                          className="px-2.5 py-1 rounded-lg text-xs text-zinc-600 hover:bg-zinc-100 border border-zinc-200 cursor-pointer"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          onClick={() => onSaveEdit(entry)}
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
);
