import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, BookOpen, Bot, Brain, ChevronDown, Palette, Pencil, RefreshCw, Shield, SlidersHorizontal } from 'lucide-react';
import { api } from '../lib/api';
import { memoryBodyLength } from '../lib/memoryMeta';
import type {
  BotConfig,
  BotSettingsPayload,
  PluginOverride,
  PluginsFile,
  SecurityPayload,
  SecurityPreset,
  SettingsPayload,
  SkillCatalog,
  WorkspaceConfig,
} from '../types';
import { AvatarColorPicker } from './AvatarColorPicker';
import { DEFAULT_BOT_COLOR, DEFAULT_BOT_ICON } from '../lib/botIcons';
import { CopyPath, SKILL_INDEX_NAME_ONLY_ABOVE, SkillRow } from '../features/settings/SkillRow';
import { FallbackModelField } from './FallbackModelField';
import { BotSecretsSection } from './BotSecretsSection';
import { fallbackModelError, saveBotFromEditor } from '../lib/fallbackModel';
import { DialogShell } from '../ui/DialogShell';
import { Button } from '../ui/Button';
import { Surface } from '../ui/Surface';

/** 全局安全策略的中文名：Bot 编辑面板要告诉用户「跟随全局」到底跟随的是什么。 */
const SECURITY_PRESET_LABELS: Record<SecurityPreset, string> = {
  open: '开放 - 免审批',
  standard: '标准',
  strict: '严格',
};

export type BotCodemodeChoice = 'inherit' | 'enable' | 'disable';

export function readBotCodemodeChoice(plugins?: PluginOverride): BotCodemodeChoice {
  // 与服务端 resolvePluginIds 一致：remove 优先于 add。
  if (plugins?.remove?.includes('codemode')) return 'disable';
  if (plugins?.add?.includes('codemode')) return 'enable';
  return 'inherit';
}

export function buildBotCodemodePluginsPatch(
  base: PluginOverride | undefined,
  choice: BotCodemodeChoice,
): PluginOverride | null {
  const add = (base?.add ?? []).filter((id) => id !== 'codemode');
  const remove = (base?.remove ?? []).filter((id) => id !== 'codemode');
  if (choice === 'enable') add.push('codemode');
  if (choice === 'disable') remove.push('codemode');
  const next: PluginOverride = {};
  if (add.length > 0) next.add = add;
  if (remove.length > 0) next.remove = remove;
  if (base?.config && Object.keys(base.config).length > 0) next.config = base.config;
  return Object.keys(next).length > 0 ? next : null;
}

type EditBotTab = 'basic' | 'persona' | 'runtime' | 'security';

const EDIT_BOT_TABS: ReadonlyArray<{
  id: EditBotTab;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'basic', label: '基础信息', shortLabel: '基础', icon: Bot },
  { id: 'persona', label: '人设与记忆', shortLabel: '人设记忆', icon: BookOpen },
  { id: 'runtime', label: '模型与运行', shortLabel: '模型运行', icon: SlidersHorizontal },
  { id: 'security', label: '安全与技能', shortLabel: '安全技能', icon: Shield },
];

interface BotEditorPayload extends BotConfig {
  soul?: string;
  cwd?: string;
  memory?: { text: string; used: number; limit: number };
}

interface EditBotModalProps {
  bot: BotConfig | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void> | void;
  onOpenMemory?: (bot: BotConfig) => Promise<void> | void;
  memoryRefreshSeq?: number;
}

export const EditBotModal: React.FC<EditBotModalProps> = ({
  bot,
  open,
  onOpenChange,
  onSaved,
  onOpenMemory,
  memoryRefreshSeq = 0,
}) => {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<EditBotTab>('basic');
  const tabRefs = useRef<Partial<Record<EditBotTab, HTMLButtonElement | null>>>({});
  const [name, setName] = useState('');
  const [icon, setIcon] = useState(DEFAULT_BOT_ICON);
  const [color, setColor] = useState(DEFAULT_BOT_COLOR);
  const [soul, setSoul] = useState('');
  const [memoryUsed, setMemoryUsed] = useState(0);
  const [memoryLimit, setMemoryLimit] = useState(0);
  const [openingMemory, setOpeningMemory] = useState(false);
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
  /** 读到的原始 plugins 覆盖（保存时保留除 codemode 以外的插件配置）。 */
  const [loadedPlugins, setLoadedPlugins] = useState<PluginOverride | undefined>(undefined);
  /** 全局 Codemode 对本 Bot 的默认生效状态（用于「跟随全局」提示）。 */
  const [globalCodemodeEnabled, setGlobalCodemodeEnabled] = useState(false);
  /** 当前 Bot 的 Codemode 覆盖草稿：'inherit' | 'enable' | 'disable'。 */
  const [codemodeDraft, setCodemodeDraft] = useState<BotCodemodeChoice>('inherit');
  /** 全局默认模型（`values['model.default']`）；空串表示自动挑选。模型不再在 Bot 里选。 */
  const [globalModel, setGlobalModel] = useState('');
  /** 只读技能清单：本 Bot 私有那一半。共享的一半在设置面板里看。 */
  const [skills, setSkills] = useState<SkillCatalog | null>(null);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsError, setSkillsError] = useState('');
  const [skillsReload, setSkillsReload] = useState(0);
  /** 当前生效的工作目录绝对路径（后端 `resolveCwd` 返回）。 */
  const [effectiveCwd, setEffectiveCwd] = useState('');
  /** 已注册的工作目录列表（`GET /api/workspaces`）。 */
  const [workspaces, setWorkspaces] = useState<WorkspaceConfig[]>([]);
  /** 工作区输入框草稿（空串 = 使用默认私有目录 `bots/<id>/home`；非空 = 工作目录路径或 ID）。 */
  const [workspaceDraft, setWorkspaceDraft] = useState('');
  /** 打开弹窗时读到的 `bot.workspace` 原值（用于判断未改动或需要传 `null` 清空）。 */
  const [loadedWorkspace, setLoadedWorkspace] = useState('');
  /** 打开弹窗时 `bot.workspace` 匹配到的工作目录路径（用户输入原路径或原 ID 都算未改动）。 */
  const [loadedWorkspacePath, setLoadedWorkspacePath] = useState('');

  /** 列表轮询会替换 bot 对象引用，用 ref 读取当前快照，避免打断正在编辑的草稿与页签。 */
  const botSnapshotRef = useRef(bot);
  botSnapshotRef.current = bot;
  const botId = bot?.id ?? '';

  useEffect(() => {
    const snapshot = botSnapshotRef.current;
    if (!open || !snapshot) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setActiveTab('basic');
    setName(snapshot.name ?? '');
    setIcon(snapshot.avatar?.icon || DEFAULT_BOT_ICON);
    setColor(snapshot.avatar?.color || DEFAULT_BOT_COLOR);
    setSoul('');
    setMemoryUsed(0);
    setMemoryLimit(0);
    setApprovalMode('inherit');
    setConcurrencyDraft('');
    setGlobalConcurrency(2);
    setFallbackError('');
    // 列表里的值先垫上（读详情之前就别让用户看到一个假的空值），详情回来后再对一次。
    setFallbackDraft(snapshot.fallbackModel ?? '');
    setLoadedFallback(snapshot.fallbackModel ?? '');
    setLoadedPlugins(snapshot.plugins);
    setCodemodeDraft(readBotCodemodeChoice(snapshot.plugins));
    setGlobalCodemodeEnabled(false);
    setEffectiveCwd('');
    setWorkspaces([]);
    setWorkspaceDraft(snapshot.workspace ?? '');
    setLoadedWorkspace(snapshot.workspace ?? '');
    setLoadedWorkspacePath('');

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

    const loadWorkspaces = api<WorkspaceConfig[]>('/api/workspaces').catch((): WorkspaceConfig[] => []);

    const loadDetail = Promise.all([
      api<BotEditorPayload>(`/api/bots/${encodeURIComponent(snapshot.id)}`),
      loadWorkspaces,
    ]).then(([detail, wsList]) => {
      if (cancelled) return;
      setName(detail.name ?? '');
      if (detail.avatar?.icon) setIcon(detail.avatar.icon);
      if (detail.avatar?.color) setColor(detail.avatar.color);
      setSoul(detail.soul ?? '');
      const rawMemoryText = detail.memory?.text ?? '';
      setMemoryUsed(typeof detail.memory?.used === 'number' ? detail.memory.used : memoryBodyLength(rawMemoryText));
      setMemoryLimit(detail.memory?.limit ?? 0);
      // 老 bot.yaml 里可能存着 `approvalMode: default`，读入时后端已归一化成 undefined（跟随全局）。
      setApprovalMode(detail.approvalMode === 'off' ? 'off' : 'inherit');
      setFallbackDraft(detail.fallbackModel ?? '');
      setLoadedFallback(detail.fallbackModel ?? '');
      setLoadedPlugins(detail.plugins);
      setCodemodeDraft(readBotCodemodeChoice(detail.plugins));
      setEffectiveCwd(detail.cwd ?? '');
      const list = Array.isArray(wsList) ? wsList : [];
      setWorkspaces(list);
      const rawWs = typeof detail.workspace === 'string' ? detail.workspace.trim() : '';
      setLoadedWorkspace(rawWs);
      if (rawWs) {
        const matched = list.find((w) => w.id === rawWs || w.path === rawWs);
        setLoadedWorkspacePath(matched?.path ?? '');
        setWorkspaceDraft(matched?.path ?? rawWs);
      } else {
        setLoadedWorkspacePath('');
        setWorkspaceDraft('');
      }
    });

    const loadBotSettings = api<BotSettingsPayload>(`/api/bots/${encodeURIComponent(snapshot.id)}/settings`)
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

    api<PluginsFile>('/api/plugins')
      .then((plugins) => {
        if (cancelled) return;
        const selection = plugins?.codemode;
        let effectiveGlobal = false;
        if (selection?.scope === 'global') {
          effectiveGlobal = !(selection.deny ?? []).includes(snapshot.id);
        } else if (selection?.scope === 'selected') {
          effectiveGlobal =
            (selection.bots ?? []).includes(snapshot.id) && !(selection.deny ?? []).includes(snapshot.id);
        }
        setGlobalCodemodeEnabled(effectiveGlobal);
      })
      .catch(() => {
        if (!cancelled) setGlobalCodemodeEnabled(false);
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
  }, [open, botId]);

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

  // 记忆管理弹窗发生修改后，仅刷新只读记忆摘要，避免覆盖用户在当前弹窗里的未保存草稿。
  useEffect(() => {
    if (!open || !bot?.id || memoryRefreshSeq <= 0) return;
    let cancelled = false;
    api<BotEditorPayload>(`/api/bots/${encodeURIComponent(bot.id)}`)
      .then((detail) => {
        if (cancelled) return;
        const rawMemoryText = detail.memory?.text ?? '';
        setMemoryUsed(typeof detail.memory?.used === 'number' ? detail.memory.used : memoryBodyLength(rawMemoryText));
        setMemoryLimit(detail.memory?.limit ?? 0);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, bot?.id, memoryRefreshSeq]);

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    const count = EDIT_BOT_TABS.length;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % count;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + count) % count;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = count - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = EDIT_BOT_TABS[nextIndex].id;
    setActiveTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bot || saving || loading) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setActiveTab('basic');
      setError('名称不能为空');
      return;
    }

    const concurrencyTrimmed = concurrencyDraft.trim();
    let concurrencyValue: number | null = null;
    if (concurrencyTrimmed !== '') {
      const parsed = Number(concurrencyTrimmed);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
        setActiveTab('runtime');
        setError('并发任务上限必须是 1 到 10 之间的整数，或留空跟随全局');
        return;
      }
      concurrencyValue = parsed;
    }

    const fbInvalid = fallbackModelError(fallbackDraft);
    if (fbInvalid) {
      setActiveTab('runtime');
      setFallbackError(fbInvalid);
      return;
    }

    setSaving(true);
    setError('');
    setFallbackError('');
    try {
      const rawWs = workspaceDraft.trim();
      let workspacePatch: { workspace?: string | null } = {};
      if (!rawWs) {
        if (loadedWorkspace) workspacePatch = { workspace: null };
      } else if (rawWs !== loadedWorkspace && (!loadedWorkspacePath || rawWs !== loadedWorkspacePath)) {
        const matched = workspaces.find((w) => w.id === rawWs || w.path === rawWs);
        if (matched) {
          workspacePatch = { workspace: matched.id };
        } else if (rawWs.startsWith('/') || rawWs.startsWith('~')) {
          const baseName = rawWs.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || bot.id;
          const created = await api<WorkspaceConfig>('/api/workspaces', {
            method: 'POST',
            body: { name: baseName, path: rawWs },
          });
          workspacePatch = { workspace: created.id };
        } else {
          workspacePatch = { workspace: rawWs };
        }
      }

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
            // 传 `null` 而不是 `undefined`：JSON 会丢掉 undefined，后端 PATCH 就会保留旧的 `off`，
            // 用户选了「跟随全局」却清不掉覆盖。`null` 落到 saveBot 里被跳过，等于删掉该字段。
            approvalMode: approvalMode === 'off' ? 'off' : null,
            plugins: buildBotCodemodePluginsPatch(loadedPlugins, codemodeDraft),
            ...workspacePatch,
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
        if (saved.reason === 'fallback') {
          setActiveTab('runtime');
          setFallbackError(saved.error);
        } else {
          setError(saved.error);
        }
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
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-[44rem]"
      contentClassName="sm:w-[min(92vw,44rem)] sm:h-[min(86dvh,600px)] flex flex-col overflow-hidden overscroll-contain max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:h-[88dvh] max-sm:max-h-[92dvh] max-sm:rounded-t-2xl max-sm:rounded-b-none max-sm:animate-sheet-bottom"
      headerClassName="max-sm:px-4 max-sm:py-3"
      bodyClassName="max-sm:px-4 max-sm:py-3.5"
      footerClassName="max-sm:px-4 max-sm:py-3 max-sm:rounded-b-none max-sm:pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))]"
      title={
        <span className="flex items-center gap-2.5">
          <span className="w-7 h-7 rounded-xl bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-primary)]">
            <Pencil className="w-3.5 h-3.5" />
          </span>
          <span>编辑智能体</span>
        </span>
      }
      description={<span id="edit-bot-description">按分区配置基础信息、人设记忆、模型运行与安全技能。ID 不可修改。</span>}
      subheader={
        <div className="px-4 sm:px-5 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/70">
          <div
            role="tablist"
            aria-label="编辑智能体分区"
            className="grid grid-cols-4 gap-1 p-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]"
          >
            {EDIT_BOT_TABS.map((item, idx) => {
              const Icon = item.icon;
              const selected = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    tabRefs.current[item.id] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`edit-bot-tab-${item.id}`}
                  aria-selected={selected}
                  aria-controls={`edit-bot-panel-${item.id}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setActiveTab(item.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  className={`inline-flex items-center justify-center gap-1.5 min-h-8 sm:min-h-7 px-1.5 sm:px-2.5 py-1 rounded-[calc(var(--radius-md)-2px)] text-[11.5px] sm:text-xs font-medium whitespace-nowrap transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)]/40 ${
                    selected
                      ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent'
                  }`}
                >
                  <Icon className="hidden sm:inline-block w-3.5 h-3.5 shrink-0" />
                  <span className="sm:hidden truncate">{item.shortLabel}</span>
                  <span className="hidden sm:inline truncate">{item.label}</span>
                  {item.id === 'security' && skills && skills.counts.private > 0 && (
                    <span className="hidden sm:inline-flex items-center justify-center rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0 text-[10px] font-mono text-[var(--text-secondary)]">
                      {skills.counts.private}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      }
      footer={
        <div className="w-full space-y-2">
          {error && (
            <p role="alert" className="text-[11.5px] text-rose-600 dark:text-rose-400 leading-snug">
              {error}
            </p>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="edit-bot-form"
              variant="primary"
              size="sm"
              loading={saving}
              disabled={loading}
            >
              {saving ? '保存中…' : '保存'}
            </Button>
          </div>
        </div>
      }
    >
      <form id="edit-bot-form" noValidate onSubmit={handleSubmit} className="text-xs pb-2">
        {loading ? (
          <p className="py-12 text-center text-[var(--text-muted)]">正在读取…</p>
        ) : (
          <>
            {/* 1. 基础信息 */}
            <div
              role="tabpanel"
              id="edit-bot-panel-basic"
              aria-labelledby="edit-bot-tab-basic"
              hidden={activeTab !== 'basic'}
              className={activeTab === 'basic' ? 'space-y-4' : 'hidden'}
            >
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_11.5rem] gap-3">
                <div>
                  <label htmlFor="edit-bot-name" className="block font-medium text-[var(--text-primary)] mb-1">
                    名称
                  </label>
                  <input
                    id="edit-bot-name"
                    name="name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={80}
                    aria-required="true"
                    autoFocus
                    autoComplete="off"
                    className="w-full px-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] transition-colors"
                  />
                </div>

                <div>
                  <label htmlFor="edit-bot-id" className="block font-medium text-[var(--text-primary)] mb-1">
                    ID
                  </label>
                  <input
                    id="edit-bot-id"
                    name="id"
                    value={bot?.id ?? ''}
                    readOnly
                    spellCheck={false}
                    autoCapitalize="off"
                    className="w-full px-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-xs font-mono text-[var(--text-muted)]"
                  />
                </div>
              </div>

              {/* 头像与主题色 */}
              <div>
                <label className="block font-medium text-[var(--text-primary)] mb-1 flex items-center gap-1.5">
                  <Palette className="w-3.5 h-3.5 text-[var(--text-muted)]" />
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
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                  <label htmlFor="edit-bot-workspace" className="font-medium text-[var(--text-primary)]">
                    工作区目录（Workspace）
                  </label>
                  {workspaceDraft.trim() !== '' && (
                    <button
                      type="button"
                      onClick={() => setWorkspaceDraft('')}
                      className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
                    >
                      恢复默认私有目录
                    </button>
                  )}
                </div>
                {effectiveCwd && (
                  <div className="mb-1.5 flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] min-w-0">
                    <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">
                      当前生效：<code className="font-mono text-[var(--text-primary)]">{effectiveCwd}</code>
                    </span>
                    <CopyPath value={effectiveCwd} className="max-w-[45%] shrink-0" />
                  </div>
                )}
                <input
                  id="edit-bot-workspace"
                  name="workspace"
                  value={workspaceDraft}
                  onChange={(e) => setWorkspaceDraft(e.target.value)}
                  placeholder={`留空使用默认私有目录（bots/${bot?.id ?? 'id'}/home），或填本机目录路径`}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  className="w-full px-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] placeholder:font-sans placeholder:text-[var(--text-muted)] transition-colors"
                />
                {workspaces.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span className="text-[10.5px] text-[var(--text-muted)]">已有工作区：</span>
                    {workspaces.map((ws) => {
                      const active = workspaceDraft.trim() === ws.path || workspaceDraft.trim() === ws.id;
                      return (
                        <button
                          key={ws.id}
                          type="button"
                          onClick={() => setWorkspaceDraft(ws.path)}
                          title={ws.path}
                          className={`min-h-7 sm:min-h-6 px-2 py-0.5 rounded-md border text-[10.5px] font-mono cursor-pointer transition-colors ${
                            active
                              ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                          }`}
                        >
                          {ws.name}
                        </button>
                      );
                    })}
                  </div>
                )}
                <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
                  Bot 执行命令、相对路径读写文件与 send_file 发送文件的默认目录；若目录下有 AGENTS.md 会自动加载。留空则使用该 Bot 独立的私有目录。
                </p>
              </div>
            </div>

            {/* 2. 人设与记忆 */}
            <div
              role="tabpanel"
              id="edit-bot-panel-persona"
              aria-labelledby="edit-bot-tab-persona"
              hidden={activeTab !== 'persona'}
              className={activeTab === 'persona' ? 'space-y-4' : 'hidden'}
            >
              <div>
                <label htmlFor="edit-bot-soul" className="block font-medium text-[var(--text-primary)] mb-1">
                  人设（SOUL）
                </label>
                <textarea
                  id="edit-bot-soul"
                  name="soul"
                  value={soul}
                  onChange={(e) => setSoul(e.target.value)}
                  rows={7}
                  className="box-border w-full p-3 pb-5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] leading-relaxed outline-none min-h-[10rem] h-48 sm:h-56 resize-y focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] transition-colors"
                />
              </div>

              <div
                id="edit-bot-memory-summary"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/60 p-3.5 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-6 h-6 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-secondary)] shrink-0">
                      <Brain className="w-3.5 h-3.5" />
                    </span>
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--text-primary)]">记忆摘要</div>
                      <div className="text-[11px] text-[var(--text-muted)] font-mono tabular-nums">
                        {memoryLimit > 0
                          ? `核心记忆：${memoryUsed} / ${memoryLimit} 字符`
                          : `核心记忆：${memoryUsed} 字符`}
                      </div>
                    </div>
                  </div>
                  {onOpenMemory && bot && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      loading={openingMemory}
                      onClick={async () => {
                        if (openingMemory) return;
                        setOpeningMemory(true);
                        try {
                          await onOpenMemory(bot);
                        } catch (err) {
                          setError(err instanceof Error ? err.message : '打开记忆管理失败');
                        } finally {
                          setOpeningMemory(false);
                        }
                      }}
                    >
                      <span>打开记忆管理</span>
                    </Button>
                  )}
                </div>

                {memoryLimit > 0 && (
                  <div className="h-1.5 w-full rounded-full bg-[var(--bg-surface)] overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all ${
                        Math.round((memoryUsed / Math.max(1, memoryLimit)) * 100) >= 80
                          ? 'bg-amber-500'
                          : 'bg-[var(--accent-brand)]'
                      }`}
                      style={{
                        width: `${Math.max(
                          Math.min(100, Math.round((memoryUsed / Math.max(1, memoryLimit)) * 100)),
                          memoryUsed > 0 ? 2 : 0,
                        )}%`,
                      }}
                    />
                  </div>
                )}

                <p id="edit-bot-memory-hint" className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                  Bot 的记忆会在对话中自动积累与整理，新话题和上下文压缩不会清除记忆。
                  {onOpenMemory
                    ? '如需查看、增删条目或整理专题笔记，请点击「打开记忆管理」。'
                    : '如需查看、增删条目或整理专题笔记，请前往对话右侧「工作台 → 运行与记忆 → 核心记忆」查看与管理。'}
                </p>
              </div>
            </div>

            {/* 3. 模型与运行 */}
            <div
              role="tabpanel"
              id="edit-bot-panel-runtime"
              aria-labelledby="edit-bot-tab-runtime"
              hidden={activeTab !== 'runtime'}
              className={activeTab === 'runtime' ? 'space-y-4' : 'hidden'}
            >
              <Surface variant="inset" className="px-3 py-2 text-[11px] text-[var(--text-secondary)] leading-relaxed">
                <p>
                  模型：跟随全局（{globalModel || '自动'}） · 可在对话窗口临时切换
                  {bot?.model ? (
                    <span className="block text-[10.5px] text-[var(--text-muted)]">
                      当前会话模型：{bot.model.provider}/{bot.model.modelId}（在对话窗口切换）
                    </span>
                  ) : (
                    <span className="block text-[10.5px] text-[var(--text-muted)]">当前会话还没有指定模型，走全局默认。</span>
                  )}
                </p>
              </Surface>

              <FallbackModelField
                value={fallbackDraft}
                error={fallbackError}
                onChange={(next) => {
                  setFallbackDraft(next);
                  if (fallbackError) setFallbackError('');
                }}
              />

              <div className="border-t border-[var(--border-subtle)] pt-3.5 space-y-3.5">
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <label htmlFor="edit-bot-concurrency" className="font-medium text-[var(--text-primary)]">
                      并发任务上限
                    </label>
                    {concurrencyDraft !== '' && (
                      <button
                        type="button"
                        onClick={() => setConcurrencyDraft('')}
                        className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
                      >
                        重置为跟随全局（默认 {globalConcurrency}）
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-[11rem_1fr] sm:items-center gap-1.5 sm:gap-3">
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
                      className="w-full px-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] placeholder:text-[var(--text-muted)] transition-colors"
                    />
                    <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                      该 Bot 同时执行的任务上限（1–10），留空跟随全局（当前：{globalConcurrency}）。
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
                      <label htmlFor="edit-bot-show-thinking" className="font-medium text-[var(--text-primary)]">
                        思考过程展示
                      </label>
                      {showThinkingDraft !== 'inherit' && (
                        <button
                          type="button"
                          onClick={() => setShowThinkingDraft('inherit')}
                          className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
                        >
                          重置（默认{globalShowThinking ? '展示' : '隐藏'}）
                        </button>
                      )}
                    </div>
                    <div className="relative">
                      <select
                        id="edit-bot-show-thinking"
                        value={showThinkingDraft}
                        onChange={(e) => setShowThinkingDraft(e.target.value as 'inherit' | 'show' | 'hide')}
                        className="w-full min-h-9 appearance-none px-3 py-1.5 pr-8 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
                      >
                        <option value="inherit">跟随全局（默认：{globalShowThinking ? '展示' : '隐藏'}）</option>
                        <option value="show">强制展示思考过程</option>
                        <option value="hide">强制隐藏思考过程</option>
                      </select>
                      <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>
                    <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
                      是否在聊天中展示深度思考折叠卡片。
                    </p>
                  </div>

                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
                      <label htmlFor="edit-bot-show-tools" className="font-medium text-[var(--text-primary)]">
                        工具调用展示
                      </label>
                      {showToolsDraft !== 'inherit' && (
                        <button
                          type="button"
                          onClick={() => setShowToolsDraft('inherit')}
                          className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
                        >
                          重置（默认{globalShowTools ? '展示' : '隐藏'}）
                        </button>
                      )}
                    </div>
                    <div className="relative">
                      <select
                        id="edit-bot-show-tools"
                        value={showToolsDraft}
                        onChange={(e) => setShowToolsDraft(e.target.value as 'inherit' | 'show' | 'hide')}
                        className="w-full min-h-9 appearance-none px-3 py-1.5 pr-8 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
                      >
                        <option value="inherit">跟随全局（默认：{globalShowTools ? '展示' : '隐藏'}）</option>
                        <option value="show">强制展示工具调用</option>
                        <option value="hide">强制隐藏工具调用</option>
                      </select>
                      <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>
                    <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
                      是否在聊天中展示工具调用卡片。
                    </p>
                  </div>
                </div>

                <div>
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
                    <label htmlFor="edit-bot-codemode" className="font-medium text-[var(--text-primary)]">
                      脚本编排插件（Codemode）
                    </label>
                    {codemodeDraft !== 'inherit' && (
                      <button
                        type="button"
                        onClick={() => setCodemodeDraft('inherit')}
                        className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
                      >
                        重置（默认{globalCodemodeEnabled ? '开启' : '关闭'}）
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-[15rem_1fr] sm:items-center gap-1.5 sm:gap-3">
                    <div className="relative">
                      <select
                        id="edit-bot-codemode"
                        value={codemodeDraft}
                        onChange={(e) => setCodemodeDraft(e.target.value as BotCodemodeChoice)}
                        className="w-full min-h-9 appearance-none px-3 py-1.5 pr-8 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
                      >
                        <option value="inherit">跟随全局（默认：{globalCodemodeEnabled ? '开启' : '关闭'}）</option>
                        <option value="enable">强制开启</option>
                        <option value="disable">强制关闭</option>
                      </select>
                      <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                      允许该 Bot 在沙盒内编写一次性脚本并发/顺序编排工具调用，适合多步骤数据处理。
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* 4. 安全与技能 */}
            <div
              role="tabpanel"
              id="edit-bot-panel-security"
              aria-labelledby="edit-bot-tab-security"
              hidden={activeTab !== 'security'}
              className={activeTab === 'security' ? 'space-y-4' : 'hidden'}
            >
              <fieldset className="space-y-2">
                <legend className="font-medium text-[var(--text-primary)] mb-1">审批</legend>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label
                    className={`flex items-start gap-2 rounded-xl border p-3 cursor-pointer transition-colors ${
                      approvalMode === 'inherit'
                        ? 'border-[var(--accent-brand)]/50 bg-[var(--accent-brand-soft)]/50'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <input
                      type="radio"
                      name="approvalMode"
                      value="inherit"
                      className="mt-0.5 accent-[var(--accent-brand)] shrink-0"
                      checked={approvalMode === 'inherit'}
                      onChange={() => setApprovalMode('inherit')}
                    />
                    <span className="min-w-0">
                      <span className="block font-medium text-[var(--text-primary)]">
                        跟随全局
                        {globalSecurityPreset && (
                          <span className="ml-1 font-normal text-[var(--text-secondary)]">
                            （{SECURITY_PRESET_LABELS[globalSecurityPreset]}）
                          </span>
                        )}
                      </span>
                      <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                        不覆盖审批行为，按全局安全策略执行。
                      </span>
                      {globalSecurityPreset === 'open' && (
                        <span className="mt-1 block text-[11px] text-emerald-600 dark:text-emerald-400 font-medium leading-relaxed">
                          全局已开启全量免审批，所有工具直接放行。
                        </span>
                      )}
                    </span>
                  </label>

                  <label
                    className={`flex items-start gap-2 rounded-xl border p-3 cursor-pointer transition-colors ${
                      approvalMode === 'off'
                        ? 'border-[var(--accent-brand)]/50 bg-[var(--accent-brand-soft)]/50'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <input
                      type="radio"
                      name="approvalMode"
                      value="off"
                      className="mt-0.5 accent-[var(--accent-brand)] shrink-0"
                      checked={approvalMode === 'off'}
                      onChange={() => setApprovalMode('off')}
                    />
                    <span className="min-w-0">
                      <span className="block font-medium text-[var(--text-primary)]">强制不审批（直接放行）</span>
                      <span className="block text-[11px] text-[var(--text-muted)] leading-relaxed mt-0.5">
                        需要询问的操作直接放行；明确拒绝的仍然拒绝。
                      </span>
                      {globalSecurityPreset === 'open' && (
                        <span className="mt-1 block text-[11px] text-[var(--text-muted)] leading-relaxed">
                          与当前全局开放模式效果相同。
                        </span>
                      )}
                    </span>
                  </label>
                </div>
              </fieldset>

              <section className="space-y-2 border-t border-[var(--border-subtle)] pt-3.5" aria-labelledby="edit-bot-skills">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <h3 id="edit-bot-skills" className="font-medium text-[var(--text-primary)]">技能</h3>
                    {skills && (
                      <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                        私有 {skills.counts.private}
                      </span>
                    )}
                    {skills && skills.counts.indexVisible > SKILL_INDEX_NAME_ONLY_ABOVE && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        索引共 {skills.counts.indexVisible} 个（已超 {SKILL_INDEX_NAME_ONLY_ABOVE}）
                      </span>
                    )}
                  </div>
                  {skills && <CopyPath value={skills.roots.private} />}
                </div>
                {skills && skills.counts.indexVisible > SKILL_INDEX_NAME_ONLY_ABOVE && (
                  <div
                    role="status"
                    className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200"
                  >
                    <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>
                      当前该 Bot 可见技能（私有 + 共享）共 <strong>{skills.counts.indexVisible}</strong> 个，已超过{' '}
                      <strong>{SKILL_INDEX_NAME_ONLY_ABOVE}</strong> 个上限：系统提示词中的技能索引将只注入技能名称、不注入触发描述。建议清理低频技能或设置{' '}
                      <code className="font-mono text-[10.5px]">disable-model-invocation: true</code>。
                    </span>
                  </div>
                )}

                {skillsLoading && !skills ? (
                  <div className="space-y-1.5">
                    {[0, 1].map((row) => (
                      <div key={row} className="h-8 rounded-xl bg-[var(--bg-surface-2)] animate-pulse" />
                    ))}
                  </div>
                ) : skillsError ? (
                  <p className="flex flex-wrap items-center gap-2 text-[11px] text-rose-600 dark:text-rose-400">
                    {skillsError}
                    <button
                      type="button"
                      onClick={() => setSkillsReload((n) => n + 1)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" />
                      重试
                    </button>
                  </p>
                ) : (skills?.private.length ?? 0) === 0 ? (
                  <p className="rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-3.5 text-center text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                    这个 Bot 还没有私有技能。把{' '}
                    <span className="font-mono break-all">{skills?.roots.private ?? '~/.pi-bot/bots/<id>/skills'}/&lt;name&gt;/SKILL.md</span>{' '}
                    放进去即可，下次对话自动生效。
                  </p>
                ) : (
                  <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                    {skills?.private.map((skill) => (
                      <SkillRow key={skill.name} skill={skill} />
                    ))}
                  </div>
                )}
                <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                  只读展示：技能是磁盘上的目录，这里不新建也不删除。同名的会覆盖共享技能。
                </p>
              </section>
              {bot ? <BotSecretsSection botId={bot.id} active={open && activeTab === 'security'} /> : null}
            </div>
          </>
        )}
      </form>
    </DialogShell>
  );
};
