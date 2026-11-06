import React, { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, Sparkles, Bot, Palette, ChevronDown } from 'lucide-react';
import { BotShape, BotAvatar } from '../types';

interface CreateBotModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: Array<{ id: string; name: string }>;
  onCreate: (params: {
    name: string;
    avatar: BotAvatar;
    group?: string;
  }) => Promise<void>;
}

const SHAPES: { id: BotShape; label: string }[] = [
  { id: 'squircle', label: '圆角方' },
  { id: 'circle', label: '圆形' },
  { id: 'hexagon', label: '六边形' },
  { id: 'cloud', label: '云朵' },
  { id: 'triangle', label: '三角' },
];

const COLORS = [
  '#10b981', // 翡翠绿（截图中的代表色）
  '#f59e0b', // 琥珀橙
  '#ec4899', // 玫红
  '#3b82f6', // 经典蓝
  '#8b5cf6', // 紫罗兰
  '#14b8a6', // 青色
  '#18181b', // 极夜黑
];

export const CreateBotModal: React.FC<CreateBotModalProps> = ({
  open,
  onOpenChange,
  groups,
  onCreate,
}) => {
  const [name, setName] = useState('');
  const [group, setGroup] = useState(groups[0]?.id || '');
  const [shape, setShape] = useState<BotShape>('squircle');
  const [color, setColor] = useState(COLORS[0]);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || loading) return;

    setLoading(true);
    try {
      await onCreate({
        name: name.trim(),
        avatar: { shape, color },
        group: group || undefined,
      });
      onOpenChange(false);
      setName('');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[440px] max-h-[90vh] max-h-[90dvh] overflow-y-auto bg-white rounded-2xl shadow-xl z-50 p-4 sm:p-6 border border-zinc-200 outline-none overscroll-contain">
          <div className="flex items-center justify-between pb-4 border-b border-zinc-100">
            <Dialog.Title className="text-base font-bold text-zinc-900 flex items-center gap-2">
              <Bot className="w-5 h-5 text-emerald-600" />
              <span>新建智能体 (Bot)</span>
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="p-1 rounded-full text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <form onSubmit={handleSubmit} className="mt-4 space-y-4 text-xs">
            <div>
              <label className="block font-semibold text-zinc-700 mb-1">Bot 名字</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：VPS、运维助手、代码评审员…"
                className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50 focus:bg-white focus:border-zinc-400 outline-none text-zinc-800"
              />
            </div>

            <div>
              <label className="block font-semibold text-zinc-700 mb-1">归属分组</label>
              <div className="relative">
                <select
                  value={group}
                  onChange={(e) => setGroup(e.target.value)}
                  className="w-full appearance-none px-3 py-2 pr-9 rounded-xl border border-zinc-200 bg-zinc-50 focus:bg-white focus:border-zinc-400 outline-none text-zinc-800 cursor-pointer shadow-2xs"
                >
                  <option value="">未分组</option>
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-4 h-4 text-zinc-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            </div>

            {/* 头像颜色与外观 */}
            <div>
              <label className="block font-semibold text-zinc-700 mb-1.5">选择主题色</label>
              <div className="flex items-center gap-2">
                {COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setColor(c)}
                    className={`w-7 h-7 rounded-full transition-transform ${
                      color === c ? 'scale-115 ring-2 ring-zinc-800 ring-offset-2' : 'hover:scale-105'
                    }`}
                    style={{ backgroundColor: c }}
                  />
                ))}
              </div>
            </div>

            <div className="pt-3 flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="px-4 py-2 rounded-xl border border-zinc-200 text-zinc-600 hover:bg-zinc-50 font-medium"
                >
                  取消
                </button>
              </Dialog.Close>
              <button
                type="submit"
                disabled={loading || !name.trim()}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-colors disabled:opacity-50"
              >
                {loading ? '创建中…' : '立即创建'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
