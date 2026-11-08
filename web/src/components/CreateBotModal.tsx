import React, { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, X, Bot, Palette, ChevronDown } from 'lucide-react';
import { BotAvatar, BotTemplateSummary, BotTemplateDetail } from '../types';
import { api } from '../lib/api';
import { AvatarColorPicker } from './AvatarColorPicker';
import { DEFAULT_BOT_COLOR, DEFAULT_BOT_ICON } from '../lib/botIcons';

interface CreateBotModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: Array<{ id: string; name: string }>;
  /** 模板列表（`bootstrap.templates`）；空则只有「空白 Bot」一个选项。 */
  templates?: BotTemplateSummary[];
  /** 打开时预选的模板 id（从设置里的模板面板点「建 Bot」进来）。 */
  initialTemplateId?: string | null;
  onCreate: (params: {
    name: string;
    avatar: BotAvatar;
    group?: string;
    soul?: string;
    template?: string;
  }) => Promise<void>;
}

export const CreateBotModal: React.FC<CreateBotModalProps> = ({
  open,
  onOpenChange,
  groups,
  templates = [],
  initialTemplateId,
  onCreate,
}) => {
  const [templateId, setTemplateId] = useState('');
  const [name, setName] = useState('');
  const [group, setGroup] = useState(groups[0]?.id || '');
  const [icon, setIcon] = useState(DEFAULT_BOT_ICON);
  const [color, setColor] = useState(DEFAULT_BOT_COLOR);
  const [soul, setSoul] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  /** 记录上一次由模板预填的名字，用于判断用户是否修改过名字 */
  const lastFilledTemplateName = useRef('');
  const appliedKey = useRef<string | null>(null);

  const handleSelectTemplate = async (selectedId: string) => {
    setTemplateId(selectedId);
    if (!selectedId) {
      if (name === lastFilledTemplateName.current) {
        setName('');
      }
      lastFilledTemplateName.current = '';
      setSoul('');
      setIcon(DEFAULT_BOT_ICON);
      setColor(DEFAULT_BOT_COLOR);
      return;
    }

    try {
      const detail = await api<BotTemplateDetail>(`/api/templates/${encodeURIComponent(selectedId)}`);
      if (!name.trim() || name === lastFilledTemplateName.current) {
        setName(detail.name);
        lastFilledTemplateName.current = detail.name;
      }
      if (detail.avatar?.icon) setIcon(detail.avatar.icon);
      if (detail.avatar?.color) setColor(detail.avatar.color);
      setSoul(detail.soul ?? '');
    } catch {
      const summary = templates.find((t) => t.id === selectedId);
      if (summary) {
        if (!name.trim() || name === lastFilledTemplateName.current) {
          setName(summary.name);
          lastFilledTemplateName.current = summary.name;
        }
        if (summary.avatar?.icon) setIcon(summary.avatar.icon);
        if (summary.avatar?.color) setColor(summary.avatar.color);
      }
    }
  };

  useEffect(() => {
    if (!open) {
      appliedKey.current = null;
      return;
    }
    const key = initialTemplateId ?? '';
    if (appliedKey.current === key) return;
    appliedKey.current = key;
    void handleSelectTemplate(key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialTemplateId]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || loading) return;

    setLoading(true);
    setError('');
    try {
      await onCreate({
        name: name.trim(),
        avatar: { icon, color, shape: 'squircle' },
        group: group || undefined,
        soul: soul.trim() || undefined,
        template: templateId || undefined,
      });
      onOpenChange(false);
      setName('');
      setSoul('');
      setTemplateId('');
      lastFilledTemplateName.current = '';
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[480px] max-h-[90vh] max-h-[90dvh] bg-white rounded-2xl shadow-xl z-50 flex flex-col overflow-hidden border border-zinc-200 outline-none overscroll-contain">
          <div className="flex items-center justify-between px-4 sm:px-6 pt-4 sm:pt-5 pb-3 sm:pb-4 border-b border-zinc-100 flex-shrink-0">
            <Dialog.Title className="text-base font-bold text-zinc-900 flex items-center gap-2">
              <Bot className="w-5 h-5 text-emerald-600" />
              <span>新建智能体 (Bot)</span>
            </Dialog.Title>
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

          <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
            <div className="flex-1 min-h-0 px-4 sm:px-6 pt-4 pb-12 space-y-4 text-xs overflow-y-auto overscroll-contain">
            <div>
              <label className="block font-semibold text-zinc-700 mb-1">从模板开始</label>
              <div className="relative">
                <select
                  value={templateId}
                  onChange={(e) => void handleSelectTemplate(e.target.value)}
                  className="w-full h-8 appearance-none px-2.5 py-1.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 outline-none focus:border-zinc-400 cursor-pointer hover:border-zinc-300 transition-colors"
                >
                  <option value="">空白 Bot</option>
                  {templates.map((template) => (
                    <option key={template.id} value={template.id}>
                      {template.name}（{template.title || template.id}）
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-3.5 h-3.5 text-zinc-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
              <p className="mt-1 text-[10.5px] leading-relaxed text-zinc-400">
                选择模板会自动预填名称、头像与人设，你可以在创建前任意修改。
              </p>
            </div>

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
                  className="w-full h-8 appearance-none px-2.5 py-1.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 outline-none focus:border-zinc-400 cursor-pointer hover:border-zinc-300 transition-colors"
                >
                  <option value="">未分组</option>
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-3.5 h-3.5 text-zinc-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            </div>

            {/* 头像与主题色 */}
            <div>
              <label className="block font-semibold text-zinc-700 mb-1.5 flex items-center gap-1.5">
                <Palette className="w-3.5 h-3.5 text-zinc-500" />
                <span>头像与主题色</span>
              </label>
              <AvatarColorPicker
                icon={icon}
                color={color}
                botName={name}
                onChangeIcon={setIcon}
                onChangeColor={setColor}
              />
            </div>

            {/* 人设编辑 */}
            <div>
              <label className="block font-semibold text-zinc-700 mb-1">人设（SOUL.md）</label>
              <textarea
                value={soul}
                onChange={(e) => setSoul(e.target.value)}
                rows={5}
                placeholder="定义 Bot 的人设、目标与行为准则（留空则生成默认介绍）"
                className="box-border w-full p-3 pb-6 rounded-xl border border-zinc-200 bg-zinc-50 focus:bg-white focus:border-zinc-400 outline-none text-zinc-800 text-xs leading-relaxed h-44 sm:h-52 resize-none"
              />
            </div>

            {error && (
              <p className="flex items-start gap-1.5 rounded-xl bg-red-50 px-3 py-2 text-[11.5px] text-red-600">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
                <span>{error}</span>
              </p>
            )}
            </div>

            <div className="flex-shrink-0 px-4 sm:px-6 py-3 sm:py-3.5 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-zinc-100 bg-[#fafafa] flex items-center justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="px-4 py-2 rounded-xl border border-zinc-200 text-zinc-600 hover:bg-zinc-100 text-xs font-medium cursor-pointer"
                >
                  取消
                </button>
              </Dialog.Close>
              <button
                type="submit"
                disabled={loading || !name.trim()}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition-colors disabled:opacity-50 cursor-pointer"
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
