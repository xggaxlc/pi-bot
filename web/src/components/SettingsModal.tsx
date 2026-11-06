import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Cpu,
  X,
  ChevronDown,
  Sparkles,
} from 'lucide-react';
import { BotConfig, CompactionPolicy } from '../types';
import { BotAvatarIcon } from './BotAvatarIcon';
import { CompactionFields, draftFromPolicy, parseCompactionDraft, type CompactionDraft } from './CompactionFields';

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  availableModels: Array<{ id: string; name: string; provider: string }>;
  compaction: CompactionPolicy;
  onSaveCompaction: (policy: CompactionPolicy) => Promise<void>;
  onUpdateBot?: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onOpenChange,
  activeBot,
  allBots,
  availableModels = [],
  compaction,
  onSaveCompaction,
  onUpdateBot,
}) => {
  const [selectedBotId, setSelectedBotId] = useState<string>(activeBot?.id || (allBots[0]?.id ?? ''));
  const [draft, setDraft] = useState<CompactionDraft>(() => draftFromPolicy(compaction));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const currentBot = allBots.find((b) => b.id === selectedBotId) || activeBot || allBots[0];

  useEffect(() => {
    if (!open) return;
    setDraft(draftFromPolicy(compaction));
    setError('');
    if (activeBot) setSelectedBotId(activeBot.id);
  }, [open, compaction, activeBot]);

  const handleSaveCompaction = async (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = parseCompactionDraft(draft);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSaveCompaction(parsed.policy);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 transition-opacity animate-in fade-in duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[540px] max-h-[90vh] max-h-[90dvh] bg-white rounded-2xl shadow-2xl z-50 flex flex-col overflow-hidden border border-zinc-200/90 outline-none animate-in zoom-in-95 duration-150 overscroll-contain">
          <div className="flex items-center justify-between px-4 sm:px-6 pt-4 sm:pt-5 pb-3 sm:pb-4 border-b border-zinc-100">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-zinc-100 flex items-center justify-center text-zinc-700">
                <Cpu className="w-4 h-4" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight leading-none">
                  平台设置
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-zinc-400 mt-1">
                  全局压缩，以及各智能体的模型与思考深度
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="p-4 sm:p-6 space-y-4 text-xs overflow-y-auto overscroll-contain">
            <form onSubmit={handleSaveCompaction} className="space-y-3 rounded-2xl border border-zinc-200/90 p-4 bg-white shadow-2xs">
              <div>
                <h3 className="font-medium text-zinc-800">全局压缩</h3>
                <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                  没单独设置的 Bot 都用这里的数。改完对下一次运行生效，不用重启。
                </p>
              </div>
              <CompactionFields idPrefix="global-compaction" draft={draft} onChange={setDraft} />
              {error && (
                <p role="alert" className="text-[12px] text-red-600">{error}</p>
              )}
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={saving}
                  className="px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 disabled:bg-zinc-300 text-white text-xs font-medium cursor-pointer"
                >
                  {saving ? '保存中…' : '保存压缩设置'}
                </button>
              </div>
            </form>

            {currentBot ? (
              <div className="space-y-4">
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between p-3 rounded-2xl bg-zinc-50 border border-zinc-200/80 gap-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <BotAvatarIcon avatar={currentBot.avatar} name={currentBot.name} size="md" />
                    <div className="min-w-0">
                      <div className="font-semibold text-zinc-800 text-xs truncate">{currentBot.name}</div>
                    </div>
                  </div>

                  <div className="relative flex-shrink-0 w-full sm:w-auto">
                    <label htmlFor="settings-bot" className="sr-only">选择智能体</label>
                    <select
                      id="settings-bot"
                      value={currentBot.id}
                      onChange={(e) => setSelectedBotId(e.target.value)}
                      className="w-full sm:w-auto appearance-none bg-white border border-zinc-200/90 rounded-xl px-3 py-1.5 pr-8 text-xs font-medium text-zinc-700 cursor-pointer outline-none shadow-2xs hover:border-zinc-300 transition-colors"
                    >
                      {allBots.map((b) => (
                        <option key={b.id} value={b.id}>
                          切换: {b.name}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="w-3.5 h-3.5 text-zinc-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>
                </div>

                <div className="space-y-4 rounded-2xl border border-zinc-200/90 p-4 bg-white shadow-2xs">
                  <div>
                    <label htmlFor="settings-model" className="block font-medium text-zinc-700 mb-1.5">运行模型</label>
                    <div className="relative">
                      <select
                        id="settings-model"
                        value={currentBot.model?.modelId || ''}
                        onChange={(e) => {
                          const m = availableModels.find((x) => x.id === e.target.value);
                          if (m && onUpdateBot) {
                            onUpdateBot(currentBot.id, {
                              model: { provider: m.provider, modelId: m.id },
                            });
                          }
                        }}
                        className="w-full appearance-none px-3.5 py-2.5 pr-9 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs text-zinc-800 outline-none cursor-pointer hover:border-zinc-300 transition-colors"
                      >
                        <option value="">跟随系统默认模型</option>
                        {availableModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name} ({m.provider})
                          </option>
                        ))}
                      </select>
                      <ChevronDown className="w-4 h-4 text-zinc-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label htmlFor="settings-thinking" className="font-medium text-zinc-700 flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                        <span>思考深度</span>
                      </label>
                      <span className="text-[10.5px] text-zinc-400 font-mono">
                        {currentBot.thinkingLevel || 'low'}
                      </span>
                    </div>

                    <div className="relative">
                      <select
                        id="settings-thinking"
                        value={currentBot.thinkingLevel || 'low'}
                        onChange={(e) => {
                          if (onUpdateBot) {
                            onUpdateBot(currentBot.id, {
                              thinkingLevel: e.target.value as BotConfig['thinkingLevel'],
                            });
                          }
                        }}
                        className="w-full appearance-none px-3.5 py-2.5 pr-9 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs text-zinc-800 outline-none cursor-pointer hover:border-zinc-300 transition-colors"
                      >
                        <option value="off">关闭思考 (更快响应)</option>
                        <option value="minimal">微弱思考 (Minimal)</option>
                        <option value="low">标准思考 (Low - 推荐平衡)</option>
                        <option value="medium">中等思考 (Medium)</option>
                        <option value="high">深度推理 (High)</option>
                        <option value="max">极致推理 (Max)</option>
                      </select>
                      <ChevronDown className="w-4 h-4 text-zinc-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>
                    <p className="mt-1.5 text-[11px] text-zinc-400 leading-relaxed">
                      智能体会先在后台推理思考后再回复。思考内容在对话流中会自动折叠。
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="py-8 text-center text-zinc-400 text-xs">
                暂无可配置的智能体
              </div>
            )}
          </div>

          <div className="px-4 sm:px-6 py-3 sm:py-3.5 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-zinc-100 bg-[#fafafa] flex items-center justify-end">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-4 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-white text-xs font-medium transition-colors shadow-2xs cursor-pointer"
            >
              完成
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
