import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Pencil, X } from 'lucide-react';
import { api } from '../lib/api';
import type { ApprovalMode, BotConfig, CompactionOverride, CompactionPolicy } from '../types';
import { CompactionFields, draftFromPolicy, parseCompactionDraft, type CompactionDraft } from './CompactionFields';

interface BotEditorPayload extends BotConfig {
  soul?: string;
  memory?: { text: string; used: number; limit: number };
  effectiveCompaction?: CompactionPolicy;
}

interface EditBotModalProps {
  bot: BotConfig | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  globalCompaction: CompactionPolicy;
  onSaved: () => Promise<void> | void;
}

export const EditBotModal: React.FC<EditBotModalProps> = ({
  bot,
  open,
  onOpenChange,
  globalCompaction,
  onSaved,
}) => {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [soul, setSoul] = useState('');
  const [memory, setMemory] = useState('');
  const [memoryLimit, setMemoryLimit] = useState(0);
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('default');
  const [customCompaction, setCustomCompaction] = useState(false);
  const [draft, setDraft] = useState<CompactionDraft>(() => draftFromPolicy(globalCompaction));

  useEffect(() => {
    if (!open || !bot) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    api<BotEditorPayload>(`/api/bots/${encodeURIComponent(bot.id)}`)
      .then((detail) => {
        if (cancelled) return;
        const effective = detail.effectiveCompaction ?? globalCompaction;
        const own = detail.compaction;
        setName(detail.name ?? '');
        setSoul(detail.soul ?? '');
        setMemory(detail.memory?.text ?? '');
        setMemoryLimit(detail.memory?.limit ?? 0);
        setApprovalMode(detail.approvalMode === 'off' ? 'off' : 'default');
        setCustomCompaction(Boolean(own));
        setDraft(draftFromPolicy({
          enabled: own?.enabled ?? effective.enabled,
          reserveTokens: own?.reserveTokens ?? effective.reserveTokens,
          keepRecentTokens: own?.keepRecentTokens ?? effective.keepRecentTokens,
          backgroundTokens: own?.backgroundTokens ?? effective.backgroundTokens,
        }));
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message || '读取失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, bot, globalCompaction]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bot || saving || loading) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('名称不能为空');
      return;
    }

    let compaction: CompactionOverride | null = null;
    if (customCompaction) {
      const parsed = parseCompactionDraft(draft);
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      compaction = parsed.policy;
    }

    setSaving(true);
    setError('');
    try {
      await api(`/api/bots/${encodeURIComponent(bot.id)}`, {
        method: 'PATCH',
        body: {
          name: trimmedName,
          soul,
          memory,
          approvalMode,
          compaction,
        },
      });
      await onSaved();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[560px] max-h-[90vh] max-h-[90dvh] bg-white rounded-2xl shadow-2xl z-50 flex flex-col overflow-hidden border border-zinc-200/90 outline-none overscroll-contain"
          aria-describedby="edit-bot-description"
        >
          <div className="flex items-center justify-between px-4 sm:px-6 pt-4 sm:pt-5 pb-3 sm:pb-4 border-b border-zinc-100">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-zinc-100 flex items-center justify-center text-zinc-700">
                <Pencil className="w-4 h-4" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight leading-none">
                  编辑智能体
                </Dialog.Title>
                <Dialog.Description id="edit-bot-description" className="text-[11px] text-zinc-400 mt-1">
                  名称、人设和记忆。ID 不能改。
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="rounded-full p-1.5 text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors" aria-label="关闭">
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <form onSubmit={handleSubmit} className="flex flex-col min-h-0">
            <div className="px-4 sm:px-6 py-4 space-y-4 text-xs overflow-y-auto overscroll-contain">
              {loading ? (
                <p className="py-8 text-center text-zinc-400">正在读取…</p>
              ) : (
                <>
                  <div>
                    <label htmlFor="edit-bot-name" className="block font-medium text-zinc-700 mb-1">名称</label>
                    <input
                      id="edit-bot-name"
                      name="name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      maxLength={80}
                      required
                      autoFocus
                      autoComplete="off"
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                    />
                  </div>

                  <div>
                    <label htmlFor="edit-bot-id" className="block font-medium text-zinc-700 mb-1">ID</label>
                    <input
                      id="edit-bot-id"
                      name="id"
                      value={bot?.id ?? ''}
                      readOnly
                      spellCheck={false}
                      autoCapitalize="off"
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-100 text-xs font-mono text-zinc-500"
                    />
                  </div>

                  <div>
                    <label htmlFor="edit-bot-soul" className="block font-medium text-zinc-700 mb-1">人设（SOUL）</label>
                    <textarea
                      id="edit-bot-soul"
                      name="soul"
                      value={soul}
                      onChange={(e) => setSoul(e.target.value)}
                      rows={5}
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs leading-relaxed outline-none resize-y min-h-[96px] max-h-60 focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="edit-bot-memory" className="font-medium text-zinc-700">记忆</label>
                      {memoryLimit > 0 && (
                        <span className="text-[11px] text-zinc-400 font-mono">{memory.length}/{memoryLimit}</span>
                      )}
                    </div>
                    <textarea
                      id="edit-bot-memory"
                      name="memory"
                      value={memory}
                      onChange={(e) => setMemory(e.target.value)}
                      rows={6}
                      aria-describedby="edit-bot-memory-hint"
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs leading-relaxed outline-none resize-y min-h-[120px] max-h-72 focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                    />
                    <p id="edit-bot-memory-hint" className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                      这是这个 Bot 的记忆文件。保存会按你写的内容整份替换。清空再保存，等于删掉这些记忆。新话题和压缩不会删记忆。
                    </p>
                  </div>

                  <fieldset className="rounded-2xl border border-zinc-200 p-3 space-y-2">
                    <legend className="px-1 font-medium text-zinc-700">审批</legend>
                    <label className="flex items-start gap-2">
                      <input
                        type="radio"
                        name="approvalMode"
                        value="default"
                        className="mt-0.5 accent-emerald-600"
                        checked={approvalMode === 'default'}
                        onChange={() => setApprovalMode('default')}
                      />
                      <span>
                        <span className="block font-medium text-zinc-800">默认审批</span>
                        <span className="block text-[11px] text-zinc-400">按安全策略询问。明确拒绝的操作仍然拒绝。</span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2">
                      <input
                        type="radio"
                        name="approvalMode"
                        value="off"
                        className="mt-0.5 accent-emerald-600"
                        checked={approvalMode === 'off'}
                        onChange={() => setApprovalMode('off')}
                      />
                      <span>
                        <span className="block font-medium text-zinc-800">不审批</span>
                        <span className="block text-[11px] text-zinc-400">需要询问的操作直接放行。明确拒绝的仍然拒绝。</span>
                      </span>
                    </label>
                  </fieldset>

                  <fieldset className="rounded-2xl border border-zinc-200 p-3 space-y-3">
                    <legend className="px-1 font-medium text-zinc-700">压缩</legend>
                    <label htmlFor="edit-bot-custom-compaction" className="flex items-start gap-2">
                      <input
                        id="edit-bot-custom-compaction"
                        name="customCompaction"
                        type="checkbox"
                        className="mt-0.5 accent-emerald-600"
                        checked={customCompaction}
                        onChange={(e) => setCustomCompaction(e.target.checked)}
                      />
                      <span>
                        <span className="block font-medium text-zinc-800">使用自己的压缩设置</span>
                        <span className="block text-[11px] text-zinc-400 leading-relaxed">
                          不勾选就跟随全局。关掉只影响这个 Bot。多个 Bot 同时开着压缩时，近期原文按保留得更多的那份来切。
                        </span>
                      </span>
                    </label>
                    {customCompaction ? (
                      <CompactionFields idPrefix="edit-bot-compaction" draft={draft} onChange={setDraft} />
                    ) : (
                      <p className="text-[11px] text-zinc-500 leading-relaxed">
                        跟随全局：{globalCompaction.enabled ? '自动压缩开' : '自动压缩关'}，预留 {globalCompaction.reserveTokens}，保留近期 {globalCompaction.keepRecentTokens}，后台提前 {globalCompaction.backgroundTokens}。
                      </p>
                    )}
                  </fieldset>
                </>
              )}

              {error && (
                <p role="alert" className="text-[12px] text-red-600">
                  {error}
                </p>
              )}
            </div>

            <div className="px-4 sm:px-6 py-3 sm:py-3.5 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-zinc-100 bg-[#fafafa] flex items-center justify-end gap-2">
              <Dialog.Close asChild>
                <button type="button" className="px-3 py-1.5 rounded-xl text-xs text-zinc-600 hover:bg-zinc-100 cursor-pointer">
                  取消
                </button>
              </Dialog.Close>
              <button
                type="submit"
                disabled={loading || saving}
                className="px-4 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 disabled:bg-zinc-300 text-white text-xs font-medium cursor-pointer"
              >
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
