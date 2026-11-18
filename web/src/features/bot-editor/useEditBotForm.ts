import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Bot, Shield, SlidersHorizontal } from 'lucide-react';
import { api } from '../../lib/api';
import { DEFAULT_BOT_COLOR, DEFAULT_BOT_ICON } from '../../lib/botIcons';
import { fallbackModelError, saveBotFromEditor } from '../../lib/fallbackModel';
import { memoryBodyLength } from '../../lib/memoryMeta';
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
} from '../../types';

/** 全局安全策略的中文名：Bot 编辑面板要告诉用户「跟随全局」到底跟随的是什么。 */
export const SECURITY_PRESET_LABELS: Record<SecurityPreset, string> = {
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

export type EditBotTab = 'basic' | 'persona' | 'runtime' | 'security';

export const EDIT_BOT_TABS: ReadonlyArray<{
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

export interface BotEditorPayload extends BotConfig {
  soul?: string;
  cwd?: string;
  memory?: { text: string; used: number; limit: number };
}

interface UseEditBotFormOptions {
  bot: BotConfig | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void> | void;
  memoryRefreshSeq?: number;
}

export function useEditBotForm({
  bot,
  open,
  onOpenChange,
  onSaved,
  memoryRefreshSeq = 0,
}: UseEditBotFormOptions) {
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

  return {
    loading,
    saving,
    error,
    setError,
    activeTab,
    setActiveTab,
    tabRefs,
    name,
    setName,
    icon,
    setIcon,
    color,
    setColor,
    soul,
    setSoul,
    memoryUsed,
    memoryLimit,
    openingMemory,
    setOpeningMemory,
    approvalMode,
    setApprovalMode,
    fallbackDraft,
    setFallbackDraft,
    fallbackError,
    setFallbackError,
    globalSecurityPreset,
    concurrencyDraft,
    setConcurrencyDraft,
    globalConcurrency,
    globalShowThinking,
    showThinkingDraft,
    setShowThinkingDraft,
    globalShowTools,
    showToolsDraft,
    setShowToolsDraft,
    globalCodemodeEnabled,
    codemodeDraft,
    setCodemodeDraft,
    globalModel,
    skills,
    skillsLoading,
    skillsError,
    setSkillsReload,
    effectiveCwd,
    workspaces,
    workspaceDraft,
    setWorkspaceDraft,
    handleTabKeyDown,
    handleSubmit,
  };
}
