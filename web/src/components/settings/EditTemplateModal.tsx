import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Pencil, X, Palette } from 'lucide-react';
import { api } from '../../lib/api';
import type { BotAvatar, BotShape, BotTemplateDetail, ThinkingLevel } from '../../types';
import { BotAvatarIcon } from '../BotAvatarIcon';

interface EditTemplateModalProps {
  templateId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void> | void;
}

const SHAPES: { id: BotShape; label: string }[] = [
  { id: 'squircle', label: '圆角方' },
  { id: 'circle', label: '圆形' },
  { id: 'hexagon', label: '六边形' },
  { id: 'cloud', label: '云朵' },
  { id: 'triangle', label: '三角' },
];

const COLORS = [
  '#10b981', // 翡翠绿
  '#f59e0b', // 琥珀橙
  '#ec4899', // 玫红
  '#3b82f6', // 经典蓝
  '#8b5cf6', // 紫罗兰
  '#14b8a6', // 青色
  '#18181b', // 极夜黑
];

const THINKING_LEVELS: { id: ThinkingLevel | ''; label: string }[] = [
  { id: '', label: '未指定（跟随系统）' },
  { id: 'off', label: '关闭思考 (off)' },
  { id: 'low', label: '低度思考 (low)' },
  { id: 'medium', label: '中度思考 (medium)' },
  { id: 'high', label: '深度思考 (high)' },
];

export const EditTemplateModal: React.FC<EditTemplateModalProps> = ({
  templateId,
  open,
  onOpenChange,
  onSaved,
}) => {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [shape, setShape] = useState<BotShape>('squircle');
  const [color, setColor] = useState(COLORS[0]);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | ''>('');
  const [pluginsAdd, setPluginsAdd] = useState('');
  const [pluginsRemove, setPluginsRemove] = useState('');
  const [securityJson, setSecurityJson] = useState('');
  const [soul, setSoul] = useState('');

  useEffect(() => {
    if (!open || !templateId) return;
    let cancelled = false;
    setLoading(true);
    setError('');

    api<BotTemplateDetail>(`/api/templates/${encodeURIComponent(templateId)}`)
      .then((detail) => {
        if (cancelled) return;
        setName(detail.name ?? '');
        setTitle(detail.title ?? '');
        setDescription(detail.description ?? '');
        setShape(detail.avatar?.shape ?? 'squircle');
        setColor(detail.avatar?.color ?? COLORS[0]);
        setThinkingLevel((detail.thinkingLevel as ThinkingLevel) ?? '');

        const plugins = detail.plugins as { add?: string[]; remove?: string[] } | undefined;
        setPluginsAdd(Array.isArray(plugins?.add) ? plugins.add.join(', ') : '');
        setPluginsRemove(Array.isArray(plugins?.remove) ? plugins.remove.join(', ') : '');

        setSecurityJson(detail.security ? JSON.stringify(detail.security, null, 2) : '');
        setSoul(detail.soul ?? '');
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message || '读取模板失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, templateId]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!templateId || saving || loading) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('模板名称不能为空');
      return;
    }
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('模板标题不能为空');
      return;
    }

    let parsedSecurity: Record<string, unknown> | undefined;
    if (securityJson.trim()) {
      try {
        parsedSecurity = JSON.parse(securityJson);
      } catch {
        setError('安全规则必须是合法的 JSON 对象');
        return;
      }
    }

    const addList = pluginsAdd
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const removeList = pluginsRemove
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const plugins =
      addList.length > 0 || removeList.length > 0
        ? {
            ...(addList.length > 0 ? { add: addList } : {}),
            ...(removeList.length > 0 ? { remove: removeList } : {}),
          }
        : undefined;

    setSaving(true);
    setError('');
    try {
      const avatar: BotAvatar = { shape, color };
      await api(`/api/templates/${encodeURIComponent(templateId)}`, {
        method: 'PUT',
        body: {
          name: trimmedName,
          title: trimmedTitle,
          description: description.trim(),
          avatar,
          thinkingLevel: thinkingLevel || undefined,
          plugins,
          security: parsedSecurity,
          soul,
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
          aria-describedby="edit-template-description"
        >
          <div className="flex items-center justify-between px-4 sm:px-6 pt-4 sm:pt-5 pb-3 sm:pb-4 border-b border-zinc-100">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-zinc-100 flex items-center justify-center text-zinc-700">
                <Pencil className="w-4 h-4" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight leading-none">
                  编辑模板
                </Dialog.Title>
                <Dialog.Description id="edit-template-description" className="text-[11px] text-zinc-400 mt-1">
                  修改模板配置与人设。基于该模板已创建的 Bot 不受影响。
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

          <form onSubmit={handleSubmit} className="flex flex-col min-h-0">
            <div className="px-4 sm:px-6 py-4 space-y-4 text-xs overflow-y-auto overscroll-contain">
              {loading ? (
                <p className="py-8 text-center text-zinc-400">正在读取…</p>
              ) : (
                <>
                  <div>
                    <label htmlFor="edit-template-id" className="block font-medium text-zinc-700 mb-1">
                      模板 ID（目录名，不可修改）
                    </label>
                    <input
                      id="edit-template-id"
                      value={templateId ?? ''}
                      readOnly
                      spellCheck={false}
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-100 text-xs font-mono text-zinc-500"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="edit-template-name" className="block font-medium text-zinc-700 mb-1">
                        名称
                      </label>
                      <input
                        id="edit-template-name"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        required
                        className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                      />
                    </div>
                    <div>
                      <label htmlFor="edit-template-title" className="block font-medium text-zinc-700 mb-1">
                        标题 / 职责
                      </label>
                      <input
                        id="edit-template-title"
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        required
                        placeholder="例如：日常事务"
                        className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="edit-template-desc" className="block font-medium text-zinc-700 mb-1">
                      描述
                    </label>
                    <input
                      id="edit-template-desc"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="简短说明该模板的定位与适用场景"
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                    />
                  </div>

                  <div>
                    <label className="block font-medium text-zinc-700 mb-1.5 flex items-center gap-1.5">
                      <Palette className="w-3.5 h-3.5 text-zinc-500" />
                      <span>头像与颜色</span>
                    </label>
                    <div className="flex items-center gap-4 p-3 rounded-xl border border-zinc-200 bg-zinc-50/60">
                      <BotAvatarIcon avatar={{ shape, color }} name={name || 'T'} size="lg" />
                      <div className="space-y-2 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {SHAPES.map((s) => (
                            <button
                              key={s.id}
                              type="button"
                              onClick={() => setShape(s.id)}
                              className={`px-2 py-1 rounded-lg text-[11px] font-medium border transition-colors cursor-pointer ${
                                shape === s.id
                                  ? 'bg-zinc-900 text-white border-zinc-900'
                                  : 'bg-white text-zinc-600 border-zinc-200 hover:bg-zinc-100'
                              }`}
                            >
                              {s.label}
                            </button>
                          ))}
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          {COLORS.map((c) => (
                            <button
                              key={c}
                              type="button"
                              onClick={() => setColor(c)}
                              className={`w-5 h-5 rounded-full cursor-pointer transition-transform ${
                                color === c ? 'scale-125 ring-2 ring-offset-1 ring-zinc-400' : 'hover:scale-110'
                              }`}
                              style={{ backgroundColor: c }}
                              aria-label={c}
                            />
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div>
                    <label htmlFor="edit-template-thinking" className="block font-medium text-zinc-700 mb-1">
                      思考等级 (Thinking Level)
                    </label>
                    <select
                      id="edit-template-thinking"
                      value={thinkingLevel}
                      onChange={(e) => setThinkingLevel(e.target.value as ThinkingLevel | '')}
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none cursor-pointer focus-visible:border-zinc-400"
                    >
                      {THINKING_LEVELS.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="edit-template-plugins-add" className="block font-medium text-zinc-700 mb-1">
                        插件添加 (plugins.add)
                      </label>
                      <input
                        id="edit-template-plugins-add"
                        value={pluginsAdd}
                        onChange={(e) => setPluginsAdd(e.target.value)}
                        placeholder="例如：coding, shell"
                        className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                      />
                      <span className="text-[10px] text-zinc-400 mt-0.5 block">以逗号或空格分隔</span>
                    </div>
                    <div>
                      <label htmlFor="edit-template-plugins-remove" className="block font-medium text-zinc-700 mb-1">
                        插件移除 (plugins.remove)
                      </label>
                      <input
                        id="edit-template-plugins-remove"
                        value={pluginsRemove}
                        onChange={(e) => setPluginsRemove(e.target.value)}
                        placeholder="例如：coding"
                        className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                      />
                      <span className="text-[10px] text-zinc-400 mt-0.5 block">以逗号或空格分隔</span>
                    </div>
                  </div>

                  <div>
                    <label htmlFor="edit-template-security" className="block font-medium text-zinc-700 mb-1">
                      安全规则 (security JSON，可选)
                    </label>
                    <textarea
                      id="edit-template-security"
                      value={securityJson}
                      onChange={(e) => setSecurityJson(e.target.value)}
                      rows={3}
                      placeholder='例如：{ "rules": { "shell": "deny" } }'
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs font-mono outline-none resize-y min-h-[60px] focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                    />
                  </div>

                  <div>
                    <label htmlFor="edit-template-soul" className="block font-medium text-zinc-700 mb-1">
                      人设（SOUL.md）
                    </label>
                    <textarea
                      id="edit-template-soul"
                      value={soul}
                      onChange={(e) => setSoul(e.target.value)}
                      rows={6}
                      required
                      placeholder="编写该模板的人设指令与工作风格说明"
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs leading-relaxed outline-none resize-y min-h-[120px] max-h-72 focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                    />
                  </div>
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
                <button
                  type="button"
                  className="px-3 py-1.5 rounded-xl text-xs text-zinc-600 hover:bg-zinc-100 cursor-pointer"
                >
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
