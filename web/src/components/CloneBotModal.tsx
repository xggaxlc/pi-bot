import React, { useState, useEffect } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, Copy } from 'lucide-react';
import { BotConfig } from '../types';

interface CloneBotModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bot: BotConfig | null;
  onClone: (botId: string, name: string) => Promise<void>;
}

export const CloneBotModal: React.FC<CloneBotModalProps> = ({
  open,
  onOpenChange,
  bot,
  onClone,
}) => {
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (bot) {
      setName(`${bot.name} (副本)`);
    }
  }, [bot]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bot || !name.trim() || loading) return;

    setLoading(true);
    try {
      await onClone(bot.id, name.trim());
      onOpenChange(false);
    } finally {
      setLoading(false);
    }
  };

  if (!bot) return null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[360px] bg-white rounded-2xl shadow-xl z-50 p-4 sm:p-5 border border-zinc-200 outline-none">
          <div className="flex items-center justify-between pb-3 border-b border-zinc-100">
            <Dialog.Title className="text-sm font-bold text-zinc-900 flex items-center gap-2">
              <Copy className="w-4 h-4 text-emerald-600" />
              <span>克隆智能体 ({bot.name})</span>
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="p-1 rounded-full text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <form onSubmit={handleSubmit} className="mt-4 space-y-4 text-xs">
            <div>
              <label className="block font-semibold text-zinc-700 mb-1.5">新智能体名称</label>
              <input
                type="text"
                autoFocus
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50 focus:bg-white focus:border-zinc-400 outline-none text-zinc-800"
              />
            </div>

            <div className="pt-2 flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="px-3.5 py-1.5 rounded-xl border border-zinc-200 text-zinc-600 hover:bg-zinc-50 font-medium"
                >
                  取消
                </button>
              </Dialog.Close>
              <button
                type="submit"
                disabled={loading || !name.trim()}
                className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-colors disabled:opacity-50"
              >
                {loading ? '克隆中…' : '克隆'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
