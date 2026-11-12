import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, Palette, Pencil, RefreshCw, X } from 'lucide-react';
import { api } from '../lib/api';
import type { BotConfig, BotSettingsPayload, SecurityPayload, SecurityPreset, SettingsPayload, SkillCatalog } from '../types';
import { AvatarColorPicker } from './AvatarColorPicker';
import { DEFAULT_BOT_COLOR, DEFAULT_BOT_ICON } from '../lib/botIcons';
import { CopyPath, SkillRow } from '../features/settings/SkillRow';
import { FallbackModelField } from './FallbackModelField';
import { saveBotFromEditor } from '../lib/fallbackModel';

/** 全局安全策略的中文名：Bot 编辑面板要告诉用户「跟随全局」到底跟随的是什么。 */
const SECURITY_PRESET_LABELS: Record<SecurityPreset, string> = {
  open: '开放 - 免审批',
  standard: '标准',
  strict: '严格',
};

interface BotEditorPayload extends BotConfig {
  soul?: string;
  memory?: { text: string; used: number; limit: number };
}

interface EditBotModalProps {
  bot: BotConfig | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void> | void;
}

export const EditBotModal: React.FC<EditBotModalProps> = ({
  bot,
  open,
  onOpenChange,
  onSaved,
}) => {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [icon, setIcon] = useState(DEFAULT_BOT_ICON);
  const [color, setColor] = useState(DEFAULT_BOT_COLOR);
  const [soul, setSoul] = useState('');
  const [memory, setMemory] = useState('');
  const [memoryLimit, setMemoryLimit] = useState(0);
  /**
   * `inherit` 不写 `approvalMode`（完全跟随全局安全策略）；`off` 是 Bot 级强制放行。
   * 没有第三个「强制审批」档：全局 preset 为 `open` 时引擎直通（`domain/security.ts` 的
   * `effectiveRules` 与 `approvals.requestApproval`），Bot 级既不能收紧也不会生效，做一个
   * 点了没有效果的开关只会制造新的困惑。
   */
  const [approvalMode, setApprovalMode] = useState<'inherit' | 'off'>('inherit');
  /** 备用模型的输入框草稿（空串 = 不启用）。 */
  const [fallbackDraft, setFallbackDraft] = useState('');
  /** 打开弹窗时读到的备用模型：用来区分「从来没配」与「要清掉」（后者得显式写 null）。 */
  const [loadedFallback, setLoadedFallback] = useState('');
  /** 备用模型这一格自己的错误提示（形状不对）；弹窗底部的 `error` 留给保存失败。 */
  const [fallbackError, setFallbackError] = useState('');
  /** 全局安全策略 preset，只用于「跟随全局（当前：…）」这类只读提示；读不到时为 null。 */
  const [globalSecurityPreset, setGlobalSecurityPreset] = useState<SecurityPreset | null>(null);
  /** 当前 Bot 的并发任务上限（输入框草稿：数字字符串，留空表示跟随全局）。 */
  const [concurrencyDraft, setConcurrencyDraft] = useState('');
  /** 全局并发上限（用于提示文本与 placeholder）。 */
  const [globalConcurrency, setGlobalConcurrency] = useState(2);
  /** 全局思考过程展示设置（用于 placeholder 提示）。 */
  const [globalShowThinking, setGlobalShowThinking] = useState(true);
  /** 当前 Bot 的思考过程展示覆盖草稿：'inherit' | 'show' | 'hide'。 */
  const [showThinkingDraft, setShowThinkingDraft] = useState<'inherit' | 'show' | 'hide'>('inherit');
  /** 全局工具调用展示设置（用于 placeholder 提示）。 */
  const [globalShowTools, setGlobalShowTools] = useState(false);
  /** 当前 Bot 的工具调用展示覆盖草稿：'inherit' | 'show' | 'hide'。 */
  const [showToolsDraft, setShowToolsDraft] = useState<'inherit' | 'show' | 'hide'>('inherit');
  /** 全局默认模型（`values['model.default']`）；空串表示自动挑选。模型不再在 Bot 里选。 */
  const [globalModel, setGlobalModel] = useState('');
  /** 只读技能清单：本 Bot 私有那一半。共享的一半在设置面板里看。 */
  const [skills, setSkills] = useState<SkillCatalog | null>(null);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsError, setSkillsError] = useState('');
  const [skillsReload, setSkillsReload] = useState(0);

  useEffect(() => {
    if (!open || !bot) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setName(bot.name ?? '');
    setIcon(bot.avatar?.icon || DEFAULT_BOT_ICON);
    setColor(bot.avatar?.color || DEFAULT_BOT_COLOR);
    setConcurrencyDraft('');
    setGlobalConcurrency(2);
    setFallbackError('');
    // 列表里的值先垫上（读详情之前就别让用户看到一个假的空值），详情回来后再对一次。
    setFallbackDraft(bot.fallbackModel ?? '');
    setLoadedFallback(bot.fallbackModel ?? '');

    // 只读提示用：全局安全策略。用户需要看到「跟随全局」到底跟随的是什么。
    api<SecurityPayload>('/api/security')
      .then((payload) => {
        if (!cancelled) setGlobalSecurityPreset(payload.policy?.preset ?? null);
      })
      .catch(() => {
        if (!cancelled) setGlobalSecurityPreset(null);
      });

    // 只读提示用：全局默认模型。读不到就只说「跟随全局」，不影响保存。
    api<SettingsPayload>('/api/settings')
      .then((settings) => {
        if (!cancelled) setGlobalModel(String(settings.values['model.default'] ?? ''));
      })
      .catch(() => {
        if (!cancelled) setGlobalModel('');
      });

    const loadDetail = api<BotEditorPayload>(`/api/bots/${encodeURIComponent(bot.id)}`)
      .then((detail) => {
        if (cancelled) return;
        setName(detail.name ?? '');
        if (detail.avatar?.icon) setIcon(detail.avatar.icon);
        if (detail.avatar?.color) setColor(detail.avatar.color);
        setSoul(detail.soul ?? '');
        setMemory(detail.memory?.text ?? '');
        setMemoryLimit(detail.memory?.limit ?? 0);
        // 老 bot.yaml 里可能存着 `approvalMode: default`，读入时后端已归一化成 undefined（跟随全局）。
        setApprovalMode(detail.approvalMode === 'off' ? 'off' : 'inherit');
        setFallbackDraft(detail.fallbackModel ?? '');
        setLoadedFallback(detail.fallbackModel ?? '');
      });

    const loadBotSettings = api<BotSettingsPayload>(`/api/bots/${encodeURIComponent(bot.id)}/settings`)
      .then((settings) => {
        if (cancelled) return;
        const fallbackDefault = Number(
          settings.schema?.find((s) => s.key === 'runtime.concurrency')?.default ?? 2,
        );
        const globalVal = Number(settings.defaults?.['runtime.concurrency'] ?? fallbackDefault);
        setGlobalConcurrency(Number.isFinite(globalVal) ? globalVal : 2);
        const override = settings.overrides?.['runtime.concurrency'];
        if (override !== undefined && override !== null) {
          setConcurrencyDraft(String(override));
        } else {
          setConcurrencyDraft('');
        }

        const fallbackThinking = settings.schema?.find((s) => s.key === 'ui.showThinking')?.default !== false;
        const globalThinking = (settings.defaults?.['ui.showThinking'] ?? fallbackThinking) !== false;
        setGlobalShowThinking(globalThinking);
        const thinkingOverride = settings.overrides?.['ui.showThinking'];
        if (typeof thinkingOverride === 'boolean') {
          setShowThinkingDraft(thinkingOverride ? 'show' : 'hide');
        } else {
          setShowThinkingDraft('inherit');
        }

        const fallbackTools = settings.schema?.find((s) => s.key === 'ui.showTools')?.default === true;
        const globalTools = (settings.defaults?.['ui.showTools'] ?? fallbackTools) === true;
        setGlobalShowTools(globalTools);
        const toolsOverride = settings.overrides?.['ui.showTools'];
        if (typeof toolsOverride === 'boolean') {
          setShowToolsDraft(toolsOverride ? 'show' : 'hide');
        } else {
          setShowToolsDraft('inherit');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setGlobalConcurrency(2);
          setConcurrencyDraft('');
          setGlobalShowThinking(true);
          setShowThinkingDraft('inherit');
          setGlobalShowTools(false);
          setShowToolsDraft('inherit');
        }
      });

    Promise.all([loadDetail, loadBotSettings])
      .catch((err: Error) => {
        if (!cancelled) setError(err.message || '读取失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, bot]);

  // 单独取技能：`bot` 对象每次列表轮询都可能换引用，技能清单没必要跟着重读。
  useEffect(() => {
    if (!open || !bot?.id) return;
    let cancelled = false;
    setSkillsLoading(true);
    setSkillsError('');
    api<SkillCatalog>(`/api/skills/${encodeURIComponent(bot.id)}`)
      .then((catalog) => {
        if (!cancelled) setSkills(catalog);
      })
      .catch((err: Error) => {
        if (cancelled) return;
        setSkills(null);
        setSkillsError(err.message || '读取技能失败');
      })
      .finally(() => {
        if (!cancelled) setSkillsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, bot?.id, skillsReload]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bot || saving || loading) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('名称不能为空');
      return;
    }

    const concurrencyTrimmed = concurrencyDraft.trim();
    let concurrencyValue: number | null = null;
    if (concurrencyTrimmed !== '') {
      const parsed = Number(concurrencyTrimmed);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
        setError('并发任务上限必须是 1 到 10 之间的整数，或留空跟随全局');
        return;
      }
      concurrencyValue = parsed;
    }

    setSaving(true);
    setError('');
    setFallbackError('');
    try {
      // 校验、提交、保存后回读都在 `lib/fallbackModel.ts`：备用模型不合法时**一个请求都不发**，
      // 回读发现服务端把字段丢了（段 1 那个 `BOT_FIELDS` 坑）就当场报错、不关弹窗。
      const saved = await saveBotFromEditor(
        {
          patchBot: (body) => api(`/api/bots/${encodeURIComponent(bot.id)}`, { method: 'PATCH', body }),
          saveSettings: (body) =>
            api(`/api/bots/${encodeURIComponent(bot.id)}/settings`, { method: 'PUT', body }),
          readBot: () => api<BotEditorPayload>(`/api/bots/${encodeURIComponent(bot.id)}`),
        },
        {
          bot: {
            name: trimmedName,
            avatar: { icon, color, shape: 'squircle' },
            soul,
            memory,
            // 传 `null` 而不是 `undefined`：JSON 会丢掉 undefined，后端 PATCH 就会保留旧的 `off`，
            // 用户选了「跟随全局」却清不掉覆盖。`null` 落到 saveBot 里被跳过，等于删掉该字段。
            approvalMode: approvalMode === 'off' ? 'off' : null,
          },
          settings: {
            overrides: {
              'runtime.concurrency': concurrencyValue,
              'ui.showThinking':
                showThinkingDraft === 'inherit'
                  ? null
                  : showThinkingDraft === 'show',
              'ui.showTools':
                showToolsDraft === 'inherit'
                  ? null
                  : showToolsDraft === 'show',
            },
          },
          fallbackDraft,
          loadedFallback,
        },
      );
      if (!saved.ok) {
        if (saved.reason === 'fallback') setFallbackError(saved.error);
        else setError(saved.error);
        return;
      }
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
          <div className="flex items-center justify-between px-4 sm:px-6 pt-4 sm:pt-5 pb-3 sm:pb-4 border-b border-zinc-100 flex-shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-zinc-100 flex items-center justify-center text-zinc-700">
                <Pencil className="w-4 h-4" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight leading-none">
                  编辑智能体
                </Dialog.Title>
                <Dialog.Description id="edit-bot-description" className="text-[11px] text-zinc-400 mt-1">
                  名称、头像、人设和记忆。ID 不能改。
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="rounded-full p-1.5 text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors" aria-label="关闭">
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
            <div className="flex-1 min-h-0 px-4 sm:px-6 pt-4 pb-12 space-y-4 text-xs overflow-y-auto overscroll-contain">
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

                  {/* 头像与主题色 */}
                  <div>
                    <label className="block font-medium text-zinc-700 mb-1 flex items-center gap-1.5">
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

                  <p className="rounded-xl border border-zinc-200 bg-zinc-50/60 px-3 py-2 text-[11px] text-zinc-500 leading-relaxed">
                    模型：跟随全局（{globalModel || '自动'}） · 可在对话窗口临时切换
                    {bot?.model ? (
                      <span className="block text-[10.5px] text-zinc-400">
                        当前会话模型：{bot.model.provider}/{bot.model.modelId}（在对话窗口切换）
                      </span>
                    ) : (
                      <span className="block text-[10.5px] text-zinc-400">当前会话还没有指定模型，走全局默认。</span>
                    )}
                  </p>

                  <FallbackModelField
                    value={fallbackDraft}
                    error={fallbackError}
                    onChange={(next) => {
                      setFallbackDraft(next);
                      if (fallbackError) setFallbackError('');
                    }}
                  />

                  <div>
                    <label htmlFor="edit-bot-soul" className="block font-medium text-zinc-700 mb-1">人设（SOUL）</label>
                    <textarea
                      id="edit-bot-soul"
                      name="soul"
                      value={soul}
                      onChange={(e) => setSoul(e.target.value)}
                      rows={5}
                      className="box-border w-full p-3 pb-6 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs leading-relaxed outline-none h-44 sm:h-52 resize-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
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
                      className="box-border w-full p-3 pb-6 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs leading-relaxed outline-none h-44 sm:h-52 resize-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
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
                        value="inherit"
                        className="mt-0.5 accent-emerald-600"
                        checked={approvalMode === 'inherit'}
                        onChange={() => setApprovalMode('inherit')}
                      />
                      <span className="min-w-0">
                        <span className="block font-medium text-zinc-800">
                          跟随全局
                          {globalSecurityPreset && (
                            <span className="ml-1 font-normal text-zinc-500">
                              （当前：{SECURITY_PRESET_LABELS[globalSecurityPreset]}）
                            </span>
                          )}
                        </span>
                        <span className="block text-[11px] text-zinc-400">
                          不覆盖这个 Bot 的审批行为，完全按全局安全策略执行。
                        </span>
                        {globalSecurityPreset === 'open' && (
                          <span className="mt-0.5 block text-[11px] text-emerald-600 font-medium">
                            当前全局已开启全量免审批，所有工具操作直接放行，无需在此单独设置。
                          </span>
                        )}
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
                      <span className="min-w-0">
                        <span className="block font-medium text-zinc-800">强制不审批（直接放行）</span>
                        <span className="block text-[11px] text-zinc-400">
                          需要询问的操作直接放行；明确拒绝的操作仍然拒绝。
                        </span>
                        {globalSecurityPreset === 'open' && (
                          <span className="mt-0.5 block text-[11px] text-zinc-400">
                            全局已经是开放模式，这个选项和「跟随全局」效果相同。
                          </span>
                        )}
                      </span>
                    </label>
                  </fieldset>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="edit-bot-concurrency" className="font-medium text-zinc-700">
                        并发任务上限
                      </label>
                      {concurrencyDraft !== '' && (
                        <button
                          type="button"
                          onClick={() => setConcurrencyDraft('')}
                          className="text-[11px] text-zinc-500 hover:text-zinc-700 hover:underline cursor-pointer"
                        >
                          重置为跟随全局（默认 {globalConcurrency}）
                        </button>
                      )}
                    </div>
                    <input
                      id="edit-bot-concurrency"
                      name="concurrency"
                      type="number"
                      min={1}
                      max={10}
                      step={1}
                      value={concurrencyDraft}
                      onChange={(e) => setConcurrencyDraft(e.target.value)}
                      placeholder={`跟随全局（默认 ${globalConcurrency}）`}
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100 placeholder:text-zinc-400"
                    />
                    <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                      该 Bot 同时执行的任务上限（范围 1–10）。留空则跟随全局设置（当前：{globalConcurrency}）。
                    </p>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="edit-bot-show-thinking" className="font-medium text-zinc-700">
                        思考过程展示
                      </label>
                      {showThinkingDraft !== 'inherit' && (
                        <button
                          type="button"
                          onClick={() => setShowThinkingDraft('inherit')}
                          className="text-[11px] text-zinc-500 hover:text-zinc-700 hover:underline cursor-pointer"
                        >
                          重置为跟随全局（默认 {globalShowThinking ? '展示' : '隐藏'}）
                        </button>
                      )}
                    </div>
                    <div className="relative">
                      <select
                        id="edit-bot-show-thinking"
                        value={showThinkingDraft}
                        onChange={(e) => setShowThinkingDraft(e.target.value as 'inherit' | 'show' | 'hide')}
                        className="w-full h-8 appearance-none px-2.5 py-1.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100 cursor-pointer hover:border-zinc-300 transition-colors"
                      >
                        <option value="inherit">跟随全局设置（当前默认：{globalShowThinking ? '展示' : '隐藏'}）</option>
                        <option value="show">强制展示思考过程</option>
                        <option value="hide">强制隐藏思考过程</option>
                      </select>
                      <ChevronDown className="w-3.5 h-3.5 text-zinc-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>
                    <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                      是否在聊天中展示该 Bot 的深度思考折叠卡片。
                    </p>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="edit-bot-show-tools" className="font-medium text-zinc-700">
                        工具调用展示
                      </label>
                      {showToolsDraft !== 'inherit' && (
                        <button
                          type="button"
                          onClick={() => setShowToolsDraft('inherit')}
                          className="text-[11px] text-zinc-500 hover:text-zinc-700 hover:underline cursor-pointer"
                        >
                          重置为跟随全局（默认 {globalShowTools ? '展示' : '隐藏'}）
                        </button>
                      )}
                    </div>
                    <div className="relative">
                      <select
                        id="edit-bot-show-tools"
                        value={showToolsDraft}
                        onChange={(e) => setShowToolsDraft(e.target.value as 'inherit' | 'show' | 'hide')}
                        className="w-full h-8 appearance-none px-2.5 py-1.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100 cursor-pointer hover:border-zinc-300 transition-colors"
                      >
                        <option value="inherit">跟随全局设置（当前默认：{globalShowTools ? '展示' : '隐藏'}）</option>
                        <option value="show">强制展示工具调用</option>
                        <option value="hide">强制隐藏工具调用</option>
                      </select>
                      <ChevronDown className="w-3.5 h-3.5 text-zinc-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>
                    <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                      是否在聊天中展示该 Bot 的工具调用卡片（如 bash、get_task 等）。
                    </p>
                  </div>

                  <section className="space-y-2 border-t border-zinc-100 pt-4" aria-labelledby="edit-bot-skills">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 id="edit-bot-skills" className="font-medium text-zinc-700">技能</h3>
                        {skills && (
                          <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-500">
                            私有 {skills.counts.private}
                          </span>
                        )}
                      </div>
                      {skills && <CopyPath value={skills.roots.private} />}
                    </div>

                    {skillsLoading && !skills ? (
                      <div className="space-y-1.5">
                        {[0, 1].map((row) => (
                          <div key={row} className="h-8 rounded-xl bg-zinc-50 animate-pulse" />
                        ))}
                      </div>
                    ) : skillsError ? (
                      <p className="flex flex-wrap items-center gap-2 text-[11px] text-red-600">
                        {skillsError}
                        <button
                          type="button"
                          onClick={() => setSkillsReload((n) => n + 1)}
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2 py-0.5 text-[10.5px] text-zinc-700 hover:bg-zinc-50"
                        >
                          <RefreshCw className="w-3 h-3" />
                          重试
                        </button>
                      </p>
                    ) : (skills?.private.length ?? 0) === 0 ? (
                      <p className="rounded-xl border border-dashed border-zinc-200 px-3 py-4 text-center text-[10.5px] leading-relaxed text-zinc-400">
                        这个 Bot 还没有私有技能。把{' '}
                        <span className="font-mono break-all">{skills?.roots.private ?? '~/.pi-bot/bots/<id>/skills'}/&lt;name&gt;/SKILL.md</span>{' '}
                        放进去即可，下次对话自动生效。
                      </p>
                    ) : (
                      <div className="divide-y divide-zinc-100 overflow-hidden rounded-xl border border-zinc-200/90">
                        {skills?.private.map((skill) => (
                          <SkillRow key={skill.name} skill={skill} />
                        ))}
                      </div>
                    )}
                    <p className="text-[10.5px] leading-relaxed text-zinc-400">
                      只读展示：技能是磁盘上的目录，这里不新建也不删除。同名的会覆盖共享技能。
                    </p>
                  </section>

                </>
              )}

              {error && (
                <p role="alert" className="text-[12px] text-red-600">
                  {error}
                </p>
              )}
            </div>

            <div className="flex-shrink-0 px-4 sm:px-6 py-3 sm:py-3.5 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-zinc-100 bg-[#fafafa] flex items-center justify-end gap-2">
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
