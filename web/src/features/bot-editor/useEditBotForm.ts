import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Bot, MessageSquare, Shield, SlidersHorizontal } from 'lucide-react';
import { api } from '../../lib/api';
import { t, type MessageKey } from '../../lib/i18n';
import { DEFAULT_BOT_COLOR, DEFAULT_BOT_ICON } from '../../lib/botIcons';
import { fallbackModelError, saveBotFromEditor } from '../../lib/fallbackModel';
import { memoryBodyLength } from '../../lib/memoryMeta';
import type {
  BotConfig,
  BotSettingsPayload,
  Capability,
  Decision,
  PluginOverride,
  PluginsFile,
  SecurityPayload,
  SecurityPreset,
  SettingsPayload,
  SkillCatalog,
} from '../../types';

/** 全局安全策略的中文名：Bot 编辑面板要告诉用户「跟随全局」到底跟随的是什么。 */
export const SECURITY_PRESET_LABELS: Record<SecurityPreset, string> = {
  open: '开放 - 免审批',
  standard: '标准',
  strict: '严格',
};

// Mirrors `src/domain/settings.ts` (`DEFAULT_BOT_CONCURRENCY` / `runtime.concurrency` bounds); kept in sync by test/bot-editor-settings-fallback.test.ts.
export const DEFAULT_BOT_CONCURRENCY = 6;
export const BOT_CONCURRENCY_MIN = 1;
export const BOT_CONCURRENCY_MAX = 16;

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

export interface BotSettingsDraft {
  concurrency: number | null;
  showThinking: 'inherit' | 'show' | 'hide';
  showTools: 'inherit' | 'show' | 'hide';
}

/**
 * 表单里来自 `GET /api/bots/:id/settings` 的三项覆盖的提交体（#1002）。
 *
 * - `loaded = true`：设置成功读到了，按表单现值提交；`null` 表示用户主动选「继承」（清掉已有覆盖）。
 * - `loaded = false`：读失败后表单里的值只是兜底默认，不能当成用户选择「继承」。只提交用户明确改过的项，
 *   其余键不发；调用方在没有键时应跳过整个设置 PUT —— 空对象会被后端当成「清空全部覆盖」。
 */
export function buildBotSettingsOverrides(loaded: boolean, draft: BotSettingsDraft): Record<string, unknown> {
  if (loaded) {
    return {
      'runtime.concurrency': draft.concurrency,
      'ui.showThinking': draft.showThinking === 'inherit' ? null : draft.showThinking === 'show',
      'ui.showTools': draft.showTools === 'inherit' ? null : draft.showTools === 'show',
    };
  }
  const overrides: Record<string, unknown> = {};
  if (draft.concurrency !== null) overrides['runtime.concurrency'] = draft.concurrency;
  if (draft.showThinking !== 'inherit') overrides['ui.showThinking'] = draft.showThinking === 'show';
  if (draft.showTools !== 'inherit') overrides['ui.showTools'] = draft.showTools === 'show';
  return overrides;
}

export type EditBotTab = 'basic' | 'persona' | 'runtime' | 'security' | 'feishu';

export const EDIT_BOT_TABS: ReadonlyArray<{
  id: EditBotTab;
  label: string;
  shortLabel: string;
  labelKey: MessageKey;
  shortLabelKey: MessageKey;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'basic', label: '基础信息', shortLabel: '基础', labelKey: 'dialogs.editBot.tab.basic', shortLabelKey: 'dialogs.editBot.tab.basicShort', icon: Bot },
  { id: 'persona', label: '人设与记忆', shortLabel: '人设记忆', labelKey: 'dialogs.editBot.tab.persona', shortLabelKey: 'dialogs.editBot.tab.personaShort', icon: BookOpen },
  { id: 'runtime', label: '模型与运行', shortLabel: '模型运行', labelKey: 'dialogs.editBot.tab.runtime', shortLabelKey: 'dialogs.editBot.tab.runtimeShort', icon: SlidersHorizontal },
  { id: 'security', label: '安全与技能', shortLabel: '安全技能', labelKey: 'dialogs.editBot.tab.security', shortLabelKey: 'dialogs.editBot.tab.securityShort', icon: Shield },
  { id: 'feishu', label: '飞书', shortLabel: '飞书', labelKey: 'dialogs.editBot.tab.feishu', shortLabelKey: 'dialogs.editBot.tab.feishuShort', icon: MessageSquare },
];

export function getSecurityPresetLabel(preset: SecurityPreset): string {
  return t(`dialogs.editBot.securityPreset.${preset}` as MessageKey);
}

function serializeEditBotDraft(draft: {
  name: string;
  icon: string;
  color: string;
  soul: string;
  securityPreset: "inherit" | SecurityPreset;
  securityRules: Partial<Record<Capability, Decision>>;
  fallbackDraft: string;
  concurrencyDraft: string;
  showThinkingDraft: "inherit" | "show" | "hide";
  showToolsDraft: "inherit" | "show" | "hide";
  codemodeDraft: BotCodemodeChoice;
}): string {
  const sortedRules = Object.keys(draft.securityRules)
    .sort()
    .reduce<Record<string, Decision | undefined>>((acc, key) => {
      acc[key] = draft.securityRules[key as Capability];
      return acc;
    }, {});
  return JSON.stringify({ ...draft, securityRules: sortedRules });
}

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
  /** Bot 详情（`GET /api/bots/:id`）是否成功读取；未读到时禁用人设编辑且 PATCH 不带 `soul`（#1023）。 */
  const [detailLoaded, setDetailLoaded] = useState(false);
  /** 详情读取失败提示：失败时在人设区提示用户已暂停编辑，仍允许保存名称等其它字段。 */
  const [detailLoadFailed, setDetailLoadFailed] = useState(false);
  /** Bot 设置（`GET /api/bots/:id/settings`）是否成功读取；读失败时表单里的回填只是兜底默认（#1002）。 */
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  /** 设置读取失败提示：失败时在运行设置区展示，仍允许只保存名称等其它字段。 */
  const [settingsLoadFailed, setSettingsLoadFailed] = useState(false);
  const [activeTab, setActiveTab] = useState<EditBotTab>('basic');
  const tabRefs = useRef<Partial<Record<EditBotTab, HTMLButtonElement | null>>>({});
  const [name, setName] = useState('');
  const [icon, setIcon] = useState(DEFAULT_BOT_ICON);
  const [color, setColor] = useState(DEFAULT_BOT_COLOR);
  const [soul, setSoul] = useState('');
  const [memoryUsed, setMemoryUsed] = useState(0);
  const [memoryLimit, setMemoryLimit] = useState(0);
  const [openingMemory, setOpeningMemory] = useState(false);
  /** Bot 级安全预设覆盖：`inherit` 表示跟随全局基准，也可显式收紧（strict/standard）或放行（open）。 */
  const [securityPreset, setSecurityPreset] = useState<'inherit' | SecurityPreset>('inherit');
  /** Bot 级单能力规则覆盖（如用户点击「此 Bot 始终允许」写入的规则）。 */
  const [securityRules, setSecurityRules] = useState<Partial<Record<Capability, Decision>>>({});
  /** 打开弹窗时该 Bot 是否已有持久化 `security` 字段（用于切回 inherit 时正确清除）。 */
  const [loadedSecurity, setLoadedSecurity] = useState(false);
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
  const [globalConcurrency, setGlobalConcurrency] = useState(DEFAULT_BOT_CONCURRENCY);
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
  /** 当前生效的工作区绝对路径（后端 `resolveCwd`：永远是 Bot 自己的私有目录）。 */
  const [effectiveCwd, setEffectiveCwd] = useState('');
  const [initialDraftJson, setInitialDraftJson] = useState<string | null>(null);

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
    setDetailLoaded(false);
    setDetailLoadFailed(false);
    setSettingsLoaded(false);
    setSettingsLoadFailed(false);
    setActiveTab('basic');
    setName(snapshot.name ?? '');
    setIcon(snapshot.avatar?.icon || DEFAULT_BOT_ICON);
    setColor(snapshot.avatar?.color || DEFAULT_BOT_COLOR);
    setSoul('');
    setMemoryUsed(0);
    setMemoryLimit(0);
    setSecurityPreset(snapshot.security?.preset ?? 'inherit');
    setSecurityRules(snapshot.security?.rules ?? {});
    setLoadedSecurity(
      Boolean(snapshot.security?.preset || (snapshot.security?.rules && Object.keys(snapshot.security.rules).length > 0)),
    );
    setConcurrencyDraft('');
    setGlobalConcurrency(DEFAULT_BOT_CONCURRENCY);
    setFallbackError('');
    // 列表里的值先垫上（读详情之前就别让用户看到一个假的空值），详情回来后再对一次。
    setFallbackDraft(snapshot.fallbackModel ?? '');
    setLoadedFallback(snapshot.fallbackModel ?? '');
    setLoadedPlugins(snapshot.plugins);
    setCodemodeDraft(readBotCodemodeChoice(snapshot.plugins));
    setGlobalCodemodeEnabled(false);
    setEffectiveCwd('');
    setInitialDraftJson(null);
    const baseline = {
      name: snapshot.name ?? "",
      icon: snapshot.avatar?.icon || DEFAULT_BOT_ICON,
      color: snapshot.avatar?.color || DEFAULT_BOT_COLOR,
      soul: "",
      securityPreset: (snapshot.security?.preset ?? "inherit") as "inherit" | SecurityPreset,
      securityRules: (snapshot.security?.rules ?? {}) as Partial<Record<Capability, Decision>>,
      fallbackDraft: snapshot.fallbackModel ?? "",
      concurrencyDraft: "",
      showThinkingDraft: "inherit" as "inherit" | "show" | "hide",
      showToolsDraft: "inherit" as "inherit" | "show" | "hide",
      codemodeDraft: readBotCodemodeChoice(snapshot.plugins),
    };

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

    const loadDetail = api<BotEditorPayload>(`/api/bots/${encodeURIComponent(snapshot.id)}`).then((detail) => {
      if (cancelled) return;
      setName(detail.name ?? '');
      if (detail.avatar?.icon) setIcon(detail.avatar.icon);
      if (detail.avatar?.color) setColor(detail.avatar.color);
      setSoul(detail.soul ?? '');
      const rawMemoryText = detail.memory?.text ?? '';
      setMemoryUsed(typeof detail.memory?.used === 'number' ? detail.memory.used : memoryBodyLength(rawMemoryText));
      setMemoryLimit(detail.memory?.limit ?? 0);
      const nextPreset = detail.security?.preset ?? 'inherit';
      const nextRules = detail.security?.rules ?? {};
      setSecurityPreset(nextPreset);
      setSecurityRules(nextRules);
      setLoadedSecurity(
        Boolean(detail.security?.preset || (detail.security?.rules && Object.keys(detail.security.rules).length > 0)),
      );
      setFallbackDraft(detail.fallbackModel ?? '');
      setLoadedFallback(detail.fallbackModel ?? '');
      setLoadedPlugins(detail.plugins);
      setCodemodeDraft(readBotCodemodeChoice(detail.plugins));
      setEffectiveCwd(detail.cwd ?? '');
      baseline.name = detail.name ?? "";
      baseline.icon = detail.avatar?.icon || DEFAULT_BOT_ICON;
      baseline.color = detail.avatar?.color || DEFAULT_BOT_COLOR;
      baseline.soul = detail.soul ?? "";
      baseline.securityPreset = nextPreset;
      baseline.securityRules = nextRules;
      baseline.fallbackDraft = detail.fallbackModel ?? "";
      baseline.codemodeDraft = readBotCodemodeChoice(detail.plugins);
      setDetailLoaded(true);
    });

    const loadBotSettings = api<BotSettingsPayload>(`/api/bots/${encodeURIComponent(snapshot.id)}/settings`)
      .then((settings) => {
        if (cancelled) return;
        const rawDefault = settings.schema?.find((s) => s.key === 'runtime.concurrency')?.default;
        const parsedDefault =
          typeof rawDefault === 'number'
            ? rawDefault
            : typeof rawDefault === 'string' && rawDefault.trim() !== ''
              ? Number(rawDefault)
              : NaN;
        const fallbackDefault =
          Number.isInteger(parsedDefault) &&
          parsedDefault >= BOT_CONCURRENCY_MIN &&
          parsedDefault <= BOT_CONCURRENCY_MAX
            ? parsedDefault
            : DEFAULT_BOT_CONCURRENCY;
        const rawGlobal = settings.defaults?.['runtime.concurrency'];
        const globalVal =
          typeof rawGlobal === 'number'
            ? rawGlobal
            : typeof rawGlobal === 'string' && rawGlobal.trim() !== ''
              ? Number(rawGlobal)
              : NaN;
        setGlobalConcurrency(
          Number.isInteger(globalVal) &&
            globalVal >= BOT_CONCURRENCY_MIN &&
            globalVal <= BOT_CONCURRENCY_MAX
            ? globalVal
            : fallbackDefault,
        );
        const override = settings.overrides?.['runtime.concurrency'];
        const nextConcurrency = override !== undefined && override !== null ? String(override) : '';
        setConcurrencyDraft(nextConcurrency);
        baseline.concurrencyDraft = nextConcurrency;

        const fallbackThinking = settings.schema?.find((s) => s.key === 'ui.showThinking')?.default !== false;
        const globalThinking = (settings.defaults?.['ui.showThinking'] ?? fallbackThinking) !== false;
        setGlobalShowThinking(globalThinking);
        const thinkingOverride = settings.overrides?.['ui.showThinking'];
        const nextThinking = typeof thinkingOverride === 'boolean' ? (thinkingOverride ? 'show' : 'hide') : 'inherit';
        setShowThinkingDraft(nextThinking);
        baseline.showThinkingDraft = nextThinking;

        const fallbackTools = settings.schema?.find((s) => s.key === 'ui.showTools')?.default === true;
        const globalTools = (settings.defaults?.['ui.showTools'] ?? fallbackTools) === true;
        setGlobalShowTools(globalTools);
        const toolsOverride = settings.overrides?.['ui.showTools'];
        const nextTools = typeof toolsOverride === 'boolean' ? (toolsOverride ? 'show' : 'hide') : 'inherit';
        setShowToolsDraft(nextTools);
        baseline.showToolsDraft = nextTools;
        setSettingsLoaded(true);
      })
      .catch(() => {
        if (!cancelled) {
          setSettingsLoaded(false);
          setSettingsLoadFailed(true);
          setGlobalConcurrency(DEFAULT_BOT_CONCURRENCY);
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

    Promise.allSettled([loadDetail, loadBotSettings]).then((results) => {
      if (cancelled) return;
      if (results[0].status === 'rejected') {
        setDetailLoadFailed(true);
      }
      const firstRejected = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (firstRejected) {
        const err = firstRejected.reason as Error | undefined;
        setError(err?.message || t('settings.data.readFailed'));
      }
      setInitialDraftJson(serializeEditBotDraft(baseline));
      setLoading(false);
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
        setSkillsError(err.message || t('dialogs.botSkills.loadFailed'));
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
      setError(t('dialogs.editBot.nameRequired'));
      return;
    }

    const concurrencyTrimmed = concurrencyDraft.trim();
    let concurrencyValue: number | null = null;
    if (concurrencyTrimmed !== '') {
      const parsed = Number(concurrencyTrimmed);
      if (!Number.isInteger(parsed) || parsed < BOT_CONCURRENCY_MIN || parsed > BOT_CONCURRENCY_MAX) {
        setActiveTab('runtime');
        setError(t('dialogs.editBot.concurrencyInvalid'));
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

    const settingsOverrides = buildBotSettingsOverrides(settingsLoaded, {
      concurrency: concurrencyValue,
      showThinking: showThinkingDraft,
      showTools: showToolsDraft,
    });
    // 空对象会被后端当成「清空全部覆盖」：没有要写的键时传 null 跳过设置 PUT（#1002）。
    const settingsPayload = Object.keys(settingsOverrides).length > 0 ? { overrides: settingsOverrides } : null;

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
            ...(detailLoaded ? { soul } : {}),
            ...(securityPreset === 'inherit' && Object.keys(securityRules).length === 0
              ? loadedSecurity
                ? { security: null }
                : {}
              : {
                  security: {
                    preset: securityPreset === 'inherit' ? null : securityPreset,
                    rules: Object.keys(securityRules).length > 0 ? securityRules : null,
                  },
                }),
            plugins: buildBotCodemodePluginsPatch(loadedPlugins, codemodeDraft),
          },
          settings: settingsPayload,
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
      setError(err instanceof Error ? err.message : t('dialogs.editBot.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const isDirty =
    !loading &&
    initialDraftJson !== null &&
    serializeEditBotDraft({
      name,
      icon,
      color,
      soul,
      securityPreset,
      securityRules,
      fallbackDraft,
      concurrencyDraft,
      showThinkingDraft,
      showToolsDraft,
      codemodeDraft,
    }) !== initialDraftJson;

  return {
    loading,
    isDirty,
    saving,
    error,
    setError,
    detailLoaded,
    detailLoadFailed,
    settingsLoaded,
    settingsLoadFailed,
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
    securityPreset,
    setSecurityPreset,
    securityRules,
    setSecurityRules,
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
    handleTabKeyDown,
    handleSubmit,
  };
}
