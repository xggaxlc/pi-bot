import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Cpu,
  Boxes,
  X,
  ChevronDown,
  AlertCircle,
  Check,
  SlidersHorizontal,
  Gauge,
  Timer,
  ShieldAlert,
  Sparkles,
  LayoutTemplate,
  Database,
  Info,
  Server,
  CalendarClock,
  Brain,
} from 'lucide-react';
import { api } from '../../lib/api';
import type { BotConfig, BotTemplateSummary, BackupStatusPayload, CompactionPolicy, SecurityPayload, SecurityPolicy, SettingSpec, SettingsPayload, TrashPayload, UploadsUsagePayload } from '../../types';
import {
  SettingControl,
  displayValue,
  formatTokensAsK,
  toStoredValue,
  triggerSummary,
} from './SettingControl';
import { ModelCompactionTable } from './ModelCompactionTable';
import { EnvironmentsTab } from './EnvironmentsTab';
import { McpTab } from './McpTab';
import { ProvidersTab } from './ProvidersTab';
import { SecurityTab } from './SecurityTab';
import { SkillsTab } from './SkillsTab';
import { TemplatesPanel } from './TemplatesPanel';
import { AboutTab } from './AboutTab';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { Hint, clipHint } from '../../components/Tooltip';

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: TabId;
  /** 用来给「模型窗口」提示挑一个模型；缺省则只显示阈值本身。 */
  activeBot?: BotConfig | null;
  /** 过渡期保留：只在 `/api/bots` 取不到时兜底。`compaction`/`onSaveCompaction`/`availableModels`/
   *  `onUpdateBot` 已不被本弹窗使用（模型与思考深度搬到 Bot 编辑），等那一步做完一起从 App 清理。 */
  allBots?: BotConfig[];
  availableModels?: Array<{ id: string; name: string; provider: string }>;
  compaction?: CompactionPolicy;
  onSaveCompaction?: (policy: CompactionPolicy) => Promise<void>;
  onUpdateBot?: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  /** 模板列表（`bootstrap.templates`）：由 App 传下来，删/改名后由 `onTemplatesChanged` 重拉。 */
  templates?: BotTemplateSummary[];
  onTemplatesChanged?: () => void | Promise<void>;
  /** 厂商凭证/模型变动后触发全局刷新模型列表。 */
  onProvidersChanged?: () => void | Promise<void>;
  /** 「用此模板建 Bot」：关掉设置、打开建 Bot 弹窗并预选模板（上一级负责）。 */
  onUseTemplate?: (template: BotTemplateSummary) => void;
  /**
   * 页签变了（W-f PR3）：App 用它把当前页签写进 store → hash，刷新后回到离开时的那个页签。
   * 本弹窗内部仍用 `useState` 管页签（§2.3「设置页内部的 useState 不进 store、也不删」），这里只是上报。
   */
  onTabChange?: (tab: TabId) => void;
}

type TabId =
  | 'general'
  | 'providers'
  | 'environments'
  | 'mcp'
  | 'context'
  | 'limits'
  | 'schedule'
  | 'security'
  | 'skills'
  | 'templates'
  | 'data'
  | 'about'
  | 'memory';

const TABS: Array<{ id: TabId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'general', label: '通用', icon: SlidersHorizontal },
  { id: 'providers', label: '模型厂商', icon: Cpu },
  { id: 'environments', label: '远程机器', icon: Server },
  { id: 'mcp', label: 'MCP 服务', icon: Boxes },
  { id: 'context', label: '上下文', icon: Gauge },
  { id: 'limits', label: '运行限制', icon: Timer },
  { id: 'schedule', label: '定时任务', icon: CalendarClock },
  { id: 'security', label: '安全', icon: ShieldAlert },
  { id: 'skills', label: '技能', icon: Sparkles },
  { id: 'templates', label: '模板', icon: LayoutTemplate },
  { id: 'data', label: '数据', icon: Database },
  { id: 'about', label: '关于', icon: Info },
  { id: 'memory', label: '记忆', icon: Brain },
];

/**
 * 用量视图（R-03 / D193）：自己的 chunk。设置弹窗本体只多这一行接线 —— `SettingsModal` 已经是懒加载 chunk，
 * 把表格塞进来会直接吃掉「最大懒加载 chunk」的余量（`web/budget.json` 不许上调）。
 */
const UsageSection = lazy(() => import('./UsageSection').then((m) => ({ default: m.UsageSection })));

/**
 * 全局定时任务页（R-09 / D199）：整页是自己的 chunk。设置弹窗本体已经是 38.3 KiB 的懒加载块，
 * 把一张跨 Bot 的总表塞进来会顶穿「最大懒加载 chunk」的余量（`web/budget.json` 不许上调）。
 */
const ScheduleTab = lazy(() => import('./ScheduleTab').then((m) => ({ default: m.ScheduleTab })));

/**
 * 记忆页（R-10 段 2 / D216）：整页是自己的 chunk。设置弹窗本体已是 38.4 KiB 的懒加载块（预算 42.0），
 * 把一页条目 + 时间线塞进来会顶穿「最大懒加载 chunk」的余量（`web/budget.json` 不许上调）。
 */
const MemoryTab = lazy(() => import('./MemoryTab').then((m) => ({ default: m.MemoryTab })));

/** 上下文 tab 里单独摆放的两个键，其余同组项进「高级」。 */
const PINNED_CONTEXT_KEYS = ['compaction.enabled', 'compaction.triggerTokens'];

/** 占用展示（数据 tab）：与后端 `formatBytes` 同一个口径，只用来给人看。 */
const formatUsageBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
  return `${Math.round(bytes / (1024 * 1024 * 102.4)) / 10} GB`;
};

const modelKeyOf = (ref?: { provider: string; modelId: string } | null): string =>
  ref ? `${ref.provider}/${ref.modelId}` : '';

/** 备份 / 删除时间：本机时区的 `YYYY-MM-DD HH:MM`，不显示秒（这一列只需要「什么时候」）。 */
const formatBackupTime = (at: number): string => {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '时间未知';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
};

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onOpenChange,
  initialTab,
  activeBot,
  allBots,
  templates = [],
  onTemplatesChanged,
  onProvidersChanged,
  onUseTemplate,
  onTabChange,
}) => {
  const [tab, setTab] = useState<TabId>(initialTab ?? 'general');

  // 上报走 ref：父组件的回调每次渲染都是新函数，直接放进依赖会让这个 effect 每渲染一次就跑一遍。
  const onTabChangeRef = useRef(onTabChange);
  onTabChangeRef.current = onTabChange;
  useEffect(() => {
    onTabChangeRef.current?.(tab);
  }, [tab]);

  useEffect(() => {
    if (open && initialTab) {
      setTab(initialTab);
    }
  }, [open, initialTab]);
  /**
   * 从模板面板「建 Bot」会关掉本弹窗、立刻打开建 Bot 弹窗。此时 Radix 默认把焦点还给触发器，会把焦点从新建
   * 弹窗里抢走 —— 只在这种情况下 preventDefault，正常 Esc 关闭保持默认行为。
   */
  const handoffRef = useRef(false);
  const [payload, setPayload] = useState<SettingsPayload | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string | boolean>>({});
  const [overrideDrafts, setOverrideDrafts] = useState<Record<string, string>>({});
  const [securityPayload, setSecurityPayload] = useState<SecurityPayload | null>(null);
  const [securityDraft, setSecurityDraft] = useState<SecurityPolicy | null>(null);
  const [securityLoading, setSecurityLoading] = useState(false);
  const [securityError, setSecurityError] = useState('');
  const [bots, setBots] = useState<BotConfig[]>([]);
  const [modelWindows, setModelWindows] = useState<Record<string, number>>({});
  /** `/api/models` 的原始列表：通用 tab 的默认模型下拉用它拼 `"<provider>/<id>"`。 */
  const [models, setModels] = useState<Array<{ id: string; provider: string }>>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [uploadsUsage, setUploadsUsage] = useState<UploadsUsagePayload | null>(null);
  const [uploadsUsageError, setUploadsUsageError] = useState('');
  /** 数据 tab：最近一次每日备份与回收站（G-5 / D152）。两者都是只读的旁路数据。 */
  const [backupState, setBackupState] = useState<BackupStatusPayload | null>(null);
  const [backupError, setBackupError] = useState('');
  const [trash, setTrash] = useState<TrashPayload | null>(null);
  const [trashError, setTrashError] = useState('');
  const [restoring, setRestoring] = useState('');
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  /**
   * 把附件保留天数调小时服务端要一句确认（P-e 后半 / D180）：409 的文案放这里，按「确认并保存」才会带
   * `?confirm=1` 重发。只在有人点保存时出现——自动扫描永远不走这条路由，夜间不会弹窗。
   */
  const [retentionConfirm, setRetentionConfirm] = useState('');
  // 只在打开时取一次兜底名单：把这个依赖放进 effect 会让 App 的轮询把用户正在改的草稿重置掉。
  const allBotsRef = useRef(allBots);
  allBotsRef.current = allBots;
  /** 打开时要落在哪个 tab。用 ref 读：把它放进「打开时」effect 的依赖里会连带重跑 `load()`。 */
  const initialTabRef = useRef(initialTab);
  initialTabRef.current = initialTab;

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await api<SettingsPayload>('/api/settings');
      setPayload(data);
      setDrafts(
        Object.fromEntries(
          data.schema.map((spec) => [spec.key, displayValue(spec, data.values[spec.key] ?? spec.default)]),
        ),
      );
      setOverrideDrafts(
        Object.fromEntries(
          Object.entries(data.modelCompaction ?? {}).map(([modelKey, tokens]) => [modelKey, formatTokensAsK(tokens)]),
        ),
      );
    } catch (err) {
      // 设置读不到也要能把弹窗打开，至少让用户看到失败原因。
      setLoadError(err instanceof Error ? err.message : '读取设置失败');
      setPayload(null);
    } finally {
      setLoading(false);
    }
  }, []);

  /** 数据 tab 的占用统计：只读，失败不影响设置本身能不能改。 */
  const loadUploadsUsage = useCallback(async () => {
    setUploadsUsageError('');
    try {
      setUploadsUsage(await api<UploadsUsagePayload>('/api/uploads/usage'));
    } catch (err) {
      setUploadsUsage(null);
      setUploadsUsageError(err instanceof Error ? err.message : '读取附件占用失败');
    }
  }, []);

  /** 数据 tab 的备份状态与回收站：两个接口各自失败，互不牵连。 */
  const loadMaintenance = useCallback(async () => {
    setBackupError('');
    setTrashError('');
    try {
      setBackupState(await api<BackupStatusPayload>('/api/system/backup'));
    } catch (err) {
      setBackupState(null);
      setBackupError(err instanceof Error ? err.message : '读取备份状态失败');
    }
    try {
      setTrash(await api<TrashPayload>('/api/trash'));
    } catch (err) {
      setTrash(null);
      setTrashError(err instanceof Error ? err.message : '读取回收站失败');
    }
  }, []);

  /** 从回收站恢复一个 Bot。成功后就地刷新列表，不关弹窗。 */
  const restoreFromTrash = useCallback(
    async (dirname: string) => {
      setRestoring(dirname);
      setTrashError('');
      try {
        await api(`/api/trash/${encodeURIComponent(dirname)}/restore`, { method: 'POST' });
        await loadMaintenance();
      } catch (err) {
        setTrashError(err instanceof Error ? err.message : '恢复失败');
      } finally {
        setRestoring('');
      }
    },
    [loadMaintenance],
  );

  const loadSecurity = useCallback(async () => {
    setSecurityLoading(true);
    setSecurityError('');
    try {
      const sec = await api<SecurityPayload>('/api/security');
      setSecurityPayload(sec);
      setSecurityDraft(sec.policy);
    } catch (err) {
      setSecurityError(err instanceof Error ? err.message : '读取安全设置失败');
      setSecurityPayload(null);
      setSecurityDraft(null);
    } finally {
      setSecurityLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    // 必须尊重调用方指定的 tab：「点击版本号看更新」给的就是 'about'。
    // 这里曾经是无条件 `setTab('general')`，而且声明在上面那个 initialTab effect 之后——
    // effect 按声明顺序跑，于是它总是把刚设好的 'about' 盖回 'general'（侧栏版本号按钮从来没真的打开过关于页）。
    setTab(initialTabRef.current ?? 'general');
    setError('');
    setSaved(false);
    void load();
    void loadSecurity();
    void loadUploadsUsage();
    void loadMaintenance();
    // 两个旁路数据各自失败都不该挡住设置页：Bot 列表退回到 props，模型窗口未知就只显示阈值。
    void api<BotConfig[]>('/api/bots')
      .then(setBots)
      .catch(() => setBots(allBotsRef.current ?? []));
    void api<Array<{ id: string; provider: string; contextWindow?: number }>>('/api/models')
      .then((models) => {
        const windows: Record<string, number> = {};
        for (const model of models) {
          if (typeof model.contextWindow === 'number' && model.contextWindow > 0) {
            windows[`${model.provider}/${model.id}`] = model.contextWindow;
          }
        }
        setModelWindows(windows);
        setModels(models.map((model) => ({ id: model.id, provider: model.provider })));
      })
      .catch(() => {
        setModelWindows({});
        setModels([]);
      });
  }, [open, load, loadMaintenance]);

  const specByKey = useMemo(() => {
    const map = new Map<string, SettingSpec>();
    for (const spec of payload?.schema ?? []) map.set(spec.key, spec);
    return map;
  }, [payload]);

  const contextSpecs = useMemo(
    () => (payload?.schema ?? []).filter((spec) => spec.group === 'context'),
    [payload],
  );
  const limitSpecs = useMemo(() => (payload?.schema ?? []).filter((spec) => spec.group === 'limits'), [payload]);
  const generalSpecs = useMemo(() => (payload?.schema ?? []).filter((spec) => spec.group === 'general'), [payload]);
  const dataSpecs = useMemo(() => (payload?.schema ?? []).filter((spec) => spec.group === 'data'), [payload]);
  const advancedContextSpecs = contextSpecs.filter((spec) => !PINNED_CONTEXT_KEYS.includes(spec.key));

  /** 表里出现的模型：已有覆盖的 + 各 Bot 正在用的，去重排序。 */
  const overrideModels = useMemo(() => {
    const keys = new Set<string>([...Object.keys(payload?.modelCompaction ?? {})]);
    for (const bot of bots) {
      const key = modelKeyOf(bot.model);
      if (key) keys.add(key);
    }
    return [...keys].sort();
  }, [payload, bots]);

  // 模型窗口只用于提示，取当前打开的 Bot 的模型；没有就退到任意一个绑了模型的 Bot。
  const activeModelKey = modelKeyOf(activeBot?.model) || modelKeyOf(bots.find((bot) => bot.model)?.model);
  const activeWindow = activeModelKey ? modelWindows[activeModelKey] : undefined;

  const triggerTokens = (() => {
    const spec = specByKey.get('compaction.triggerTokens');
    if (!spec) return 400_000;
    try {
      const stored = toStoredValue(spec, drafts[spec.key] ?? '');
      return typeof stored === 'number' ? stored : 400_000;
    } catch {
      return 400_000;
    }
  })();

  const setDraft = (key: string, next: string | boolean) => {
    setSaved(false);
    setDrafts((prev) => ({ ...prev, [key]: next }));
  };

  const collectValuePatch = (): Record<string, number | boolean | string> => {
    if (!payload) return {};
    const patch: Record<string, number | boolean | string> = {};
    for (const spec of payload.schema) {
      const draft = drafts[spec.key];
      if (draft === undefined) continue;
      const stored = toStoredValue(spec, draft);
      const initial = payload.values[spec.key];
      if (typeof stored === 'string') {
        if (stored !== String(initial ?? '')) patch[spec.key] = stored;
        continue;
      }
      if (typeof stored === 'boolean' || typeof initial === 'boolean') {
        if (Boolean(stored) !== Boolean(initial)) patch[spec.key] = Boolean(stored);
        continue;
      }
      if (Number(stored) !== Number(initial)) patch[spec.key] = Number(stored);
    }
    return patch;
  };

  const collectModelPatch = (): Record<string, number | null> => {
    const patch: Record<string, number | null> = {};
    for (const modelKey of overrideModels) {
      const raw = (overrideDrafts[modelKey] ?? '').trim();
      const current = payload?.modelCompaction?.[modelKey];
      if (raw === '') {
        // 留空 = 不覆盖；原本有覆盖的才需要发 `null` 删掉那一行。
        if (current !== undefined) patch[modelKey] = null;
        continue;
      }
      const tokens = Math.round(Number(raw) * 1000);
      if (!Number.isFinite(tokens) || !Number.isInteger(tokens) || tokens <= 0) {
        throw new Error(`${modelKey} 的阈值需要是正整数（k）`);
      }
      if (tokens !== current) patch[modelKey] = tokens;
    }
    return patch;
  };

  const handleSave = async (confirmRetention = false) => {
    setError('');
    setSaved(false);
    setRetentionConfirm('');
    setSaving(true);
    try {
      const values = collectValuePatch();
      const modelPatch = collectModelPatch();
      if (Object.keys(values).length > 0) {
        // `confirm=1` 只在这一种情况下带：上一次保存因为「把附件保留天数调小」而得到 409。
        await api<SettingsPayload>(`/api/settings${confirmRetention ? '?confirm=1' : ''}`, {
          method: 'PUT',
          body: { values },
        });
      }
      if (Object.keys(modelPatch).length > 0) {
        await api('/api/settings/model-compaction', { method: 'PUT', body: { modelCompaction: modelPatch } });
      }
      if (securityDraft && securityPayload) {
        const isSecurityChanged = JSON.stringify(securityDraft) !== JSON.stringify(securityPayload.policy);
        if (isSecurityChanged) {
          const updated = await api<SecurityPolicy>('/api/security', { method: 'PUT', body: securityDraft });
          setSecurityPayload((prev) => (prev ? { ...prev, policy: updated } : null));
          setSecurityDraft(updated);
        }
      }
      if (Object.keys(values).length > 0 || Object.keys(modelPatch).length > 0) await load();
      setSaved(true);
    } catch (err) {
      // 409 = 要把附件保留天数调小，服务端问了一次；不是错误，是一句待确认的话。
      if ((err as { code?: string }).code === 'uploads.retention.confirm') {
        setRetentionConfirm(err instanceof Error ? err.message : '确认要减少附件保留天数吗？');
      } else {
        setError(err instanceof Error ? err.message : '保存失败');
      }
    } finally {
      setSaving(false);
    }
  };

  /** `model.default` 是模型引用而不是自由文本：下拉里用 `"<provider>/<id>"` 作值，空串 = 自动。 */
  const renderModelDefault = (spec: SettingSpec) => {
    const value = String(drafts[spec.key] ?? '');
    const known = models.some((model) => `${model.provider}/${model.id}` === value);
    return (
      <div key={spec.key} className="space-y-1.5">
        <label htmlFor="setting-model-default" className="text-xs font-medium text-zinc-700">
          {spec.label}
        </label>
        <div className="relative">
          <select
            id="setting-model-default"
            value={value}
            disabled={saving || loading}
            onChange={(e) => setDraft(spec.key, e.target.value)}
            className="w-full h-8 appearance-none px-2.5 py-1.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 outline-none focus:border-zinc-400 cursor-pointer hover:border-zinc-300 transition-colors disabled:bg-zinc-50"
          >
            <option value="">自动（跟随模型目录挑选）</option>
            {models.map((model) => (
              <option key={`${model.provider}/${model.id}`} value={`${model.provider}/${model.id}`}>
                {model.id}（{model.provider}）
              </option>
            ))}
            {value && !known && <option value={value}>{value}（不在目录里）</option>}
          </select>
          <ChevronDown className="w-3.5 h-3.5 text-zinc-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        </div>
        {spec.hint && <p className="text-[11px] text-zinc-400 leading-relaxed">{spec.hint}</p>}
        {payload?.sources?.[spec.key] === 'global' && (
          <p className="text-[10.5px] text-zinc-400">当前：{value || '自动'}</p>
        )}
      </div>
    );
  };

  const renderSetting = (spec: SettingSpec) => (
    <SettingControl
      key={spec.key}
      spec={spec}
      draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
      overridden={payload?.sources?.[spec.key] === 'global'}
      disabled={saving || loading}
      onChange={(next) => setDraft(spec.key, next)}
    />
  );

  /** 数据 tab：`uploads/` 的保留策略 + 当前占用（D116）。两个键都由服务端 schema 驱动，控件随 spec 来。 */
  const renderDataTab = () => (
    <div className="space-y-4">
      <div>
        <h3 className="font-medium text-zinc-800">附件存储</h3>
        <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
          Bot 投递的文件和用户上传的附件都落在各自 Bot 的 uploads 目录。超过保留期、或总量超过配额的会被自动清理；
          清理只删磁盘文件，聊天记录不改，只是不再显示已经不存在的附件。
        </p>
      </div>
      <div className="space-y-4">{dataSpecs.map(renderSetting)}</div>
      {dataSpecs.length === 0 && (
        <p className="text-[11px] text-zinc-400">服务端没有 `data` 分组的设置项。</p>
      )}
      <div className="rounded-xl border border-zinc-200/80 bg-[#fafafa] px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-zinc-600">当前占用</span>
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-zinc-800 tabular-nums" aria-label="uploads 当前占用">
              {uploadsUsage ? formatUsageBytes(uploadsUsage.totalBytes) : uploadsUsageError ? '读取失败' : '读取中…'}
            </span>
            <button
              type="button"
              onClick={() => void loadUploadsUsage()}
              className="text-[11px] text-zinc-500 hover:text-zinc-800 underline decoration-dotted"
            >
              刷新
            </button>
          </div>
        </div>
        {uploadsUsage && (
          <p className="mt-1 text-[10.5px] text-zinc-400 leading-relaxed">
            {uploadsUsage.totalFiles} 个文件 · 上限 {formatUsageBytes(uploadsUsage.quotaBytes)}（{uploadsUsage.quotaMb} MB）· 保留{' '}
            {uploadsUsage.retentionDays} 天
          </p>
        )}
        {uploadsUsageError && (
          <p role="alert" className="mt-1 text-[11px] text-rose-600 leading-relaxed">
            {uploadsUsageError}
          </p>
        )}
        {/* 回收站（P-e 后半 / D180）：一行只读，不新开版式。 */}
        {uploadsUsage && (
          <p className="mt-0.5 text-[10.5px] text-zinc-400 leading-relaxed" data-testid="uploads-trash">
            回收站 {uploadsUsage.trashFiles} 个文件 · 保留 {uploadsUsage.trashRetentionDays} 天（到期物理删除）
          </p>
        )}
      </div>

      {/* 每日备份（G-5 / D152）：只显示时间与结果，不显示路径。 */}
      <div className="rounded-xl border border-zinc-200/80 bg-[#fafafa] px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-zinc-600">最近备份</span>
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-zinc-800 tabular-nums" data-testid="last-backup">
              {backupState
                ? backupState.at
                  ? `${formatBackupTime(backupState.at)}${backupState.ok === false ? '（上次尝试失败）' : ''}`
                  : '从未'
                : backupError
                  ? '读取失败'
                  : '读取中…'}
            </span>
            <button
              type="button"
              onClick={() => void loadMaintenance()}
              className="text-[11px] text-zinc-500 hover:text-zinc-800 underline decoration-dotted"
            >
              刷新
            </button>
          </div>
        </div>
        {backupState && (
          <p className="mt-1 text-[10.5px] text-zinc-400 leading-relaxed">
            每天一次 · 保留 {backupState.retention.keep} 份 / {backupState.retention.keepDays} 天
            {backupState.includesUploads === false ? ' · 不含上传文件（已超配额）' : ''}
          </p>
        )}
        {backupState?.note && <p className="mt-1 text-[10.5px] text-amber-700 leading-relaxed">{backupState.note}</p>}
        {backupError && (
          <p role="alert" className="mt-1 text-[11px] text-rose-600 leading-relaxed">
            {backupError}
          </p>
        )}
      </div>

      {/* 回收站（G-5 / D152）：只有 id 和删除时间，没有路径；过保留期自动删。 */}
      <div className="rounded-xl border border-zinc-200/80 bg-[#fafafa] px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-zinc-600">回收站</span>
          <span className="text-[10.5px] text-zinc-400">
            {trash ? `${trash.entries.length} 项 · 保留 ${trash.retentionDays} 天` : '读取中…'}
          </span>
        </div>
        {trash && trash.entries.length === 0 && (
          <p className="mt-1 text-[10.5px] text-zinc-400 leading-relaxed">
            没有删除的 Bot。删除会移到这里，不直接删文件。
          </p>
        )}
        {trash && trash.entries.length > 0 && (
          <ul className="mt-1.5 space-y-1">
            {trash.entries.map((entry) => (
              <li key={entry.dirname} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-[11px] text-zinc-700">
                  {entry.botId}
                  <span className="ml-1.5 text-[10.5px] text-zinc-400">{formatBackupTime(entry.deletedAt)}</span>
                </span>
                <button
                  type="button"
                  disabled={entry.idTaken || restoring === entry.dirname}
                  onClick={() => void restoreFromTrash(entry.dirname)}
                  className={`shrink-0 rounded-lg border px-2 py-0.5 text-[10.5px] ${
                    entry.idTaken || restoring === entry.dirname
                      ? 'cursor-not-allowed border-zinc-200 text-zinc-300'
                      : 'border-zinc-300 text-zinc-700 hover:bg-zinc-100'
                  }`}
                  title={entry.idTaken ? '同 id 的 Bot 已存在，不能恢复' : '把这个 Bot 恢复到 bots/<id>'}
                >
                  {restoring === entry.dirname ? '恢复中…' : '恢复'}
                </button>
              </li>
            ))}
          </ul>
        )}
        {trashError && (
          <p role="alert" className="mt-1 text-[11px] text-rose-600 leading-relaxed">
            {trashError}
          </p>
        )}
      </div>

      {/* 用量（R-03 / D193）：懒加载 chunk，挂在「数据」页签里，不新增 tab。 */}
      <div className="border-t border-zinc-100 pt-4">
        <Suspense fallback={<p className="text-[11px] text-zinc-400">正在读用量…</p>}>
          <UsageSection bots={bots} />
        </Suspense>
      </div>
    </div>
  );

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 transition-opacity animate-in fade-in duration-150" />
        <Dialog.Content
          // 见 `handoffRef`：只在移交给建 Bot 弹窗时抑制焦点归还。
          onCloseAutoFocus={(event) => {
            if (handoffRef.current) {
              handoffRef.current = false;
              event.preventDefault();
            }
          }}
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[760px] h-[86vh] max-h-[620px] bg-white rounded-2xl shadow-2xl z-50 flex flex-col overflow-hidden border border-zinc-200/90 outline-none animate-in zoom-in-95 duration-150 overscroll-contain">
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
                  全局生效；Bot 级覆盖在 Bot 编辑里改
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

          <div className="flex-1 flex flex-col sm:flex-row min-h-0">
            {/* 左侧竖排 tab（小屏退化为顶部横向滚动） */}
            <div className="flex sm:hidden gap-1 overflow-x-auto px-2 py-2 border-b border-zinc-100 select-none">
              {TABS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={`shrink-0 whitespace-nowrap px-2.5 py-1.5 rounded-lg text-[11.5px] font-medium transition-colors ${
                    tab === item.id ? 'bg-zinc-900 text-white' : 'text-zinc-500 hover:bg-zinc-100'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="hidden sm:flex flex-col w-[132px] flex-shrink-0 border-r border-zinc-100 py-2 select-none">
              {TABS.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTab(item.id)}
                    className={`mx-2 mb-0.5 flex items-center gap-2 px-2.5 py-2 rounded-lg text-[11.5px] font-medium text-left transition-colors ${
                      tab === item.id
                        ? 'bg-zinc-100 text-zinc-900'
                        : 'text-zinc-500 hover:bg-zinc-50 hover:text-zinc-700'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-4 text-xs">
              <ErrorBoundary key={tab} title={`${TABS.find((t) => t.id === tab)?.label || '设置'}模块加载异常`}>
                {tab === 'providers' ? (
                <ProvidersTab
                  onProvidersChanged={async () => {
                    if (onProvidersChanged) {
                      await onProvidersChanged();
                    }
                    api<Array<{ id: string; provider: string }>>('/api/models')
                      .then((list) => setModels(Array.isArray(list) ? list : []))
                      .catch(() => {});
                  }}
                />
              ) : tab === 'environments' ? (
                <EnvironmentsTab />
              ) : tab === 'mcp' ? (
                <McpTab />
              ) : tab === 'skills' ? (
                <SkillsTab botId={activeBot?.id ?? null} />
              ) : tab === 'templates' ? (
                // 不依赖 settings payload：模板列表来自 bootstrap，删/改名后整页重拉（D51）。
                <TemplatesPanel
                  templates={templates}
                  onUseTemplate={(template) => {
                    handoffRef.current = true;
                    onUseTemplate?.(template);
                  }}
                  onChanged={() => void onTemplatesChanged?.()}
                />
              ) : tab === 'schedule' ? (
                // 全局定时任务总表（R-09 / D199）：不依赖 settings payload，整页在自己的 chunk 里。
                <Suspense fallback={<p className="text-[11px] text-zinc-400">正在读定时任务…</p>}>
                  <ScheduleTab bots={bots} />
                </Suspense>
              ) : tab === 'memory' ? (
                // 记忆页（R-10 / D216）：只读页面，不依赖 settings payload，整页在自己的 chunk 里。
                <Suspense fallback={<p className="text-[11px] text-zinc-400">正在读记忆…</p>}>
                  <MemoryTab botId={activeBot?.id ?? null} botName={activeBot?.name} />
                </Suspense>
              ) : loading && !payload ? (
                <div className="h-full flex items-center justify-center text-zinc-400">读取设置中…</div>
              ) : loadError ? (
                <div className="h-full flex flex-col items-center justify-center gap-2 text-center">
                  <AlertCircle className="w-4 h-4 text-red-500" />
                  <p className="text-[12px] text-red-600">{loadError}</p>
                  <button
                    type="button"
                    onClick={() => void load()}
                    className="px-3 py-1.5 rounded-xl border border-zinc-200 text-[11.5px] text-zinc-700 hover:bg-zinc-50 whitespace-nowrap shrink-0"
                  >
                    重新读取
                  </button>
                </div>
              ) : tab === 'context' ? (
                <div className="space-y-5">
                  <section className="space-y-3">
                    <div>
                      <h3 className="font-medium text-zinc-800">压缩</h3>
                      <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                        上下文累计到阈值就压缩；改完对下一次运行生效，不用重启。
                      </p>
                    </div>

                    {specByKey.has('compaction.enabled') && renderSetting(specByKey.get('compaction.enabled')!)}

                    {specByKey.has('compaction.triggerTokens') && (
                      <div className="space-y-1.5">
                        {renderSetting(specByKey.get('compaction.triggerTokens')!)}
                        <p className="rounded-lg bg-zinc-50 px-2 py-1.5 text-[10.5px] text-zinc-500 leading-relaxed">
                          {triggerSummary(triggerTokens, activeWindow)}
                        </p>
                      </div>
                    )}

                    {advancedContextSpecs.length > 0 && (
                      <details className="group rounded-xl border border-zinc-200/90 bg-zinc-50/40">
                        <summary className="flex items-center gap-1.5 px-3 py-2 text-[11.5px] font-medium text-zinc-600 cursor-pointer select-none list-none">
                          <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" />
                          高级
                        </summary>
                        <div className="px-3 pb-3 pt-1 space-y-3">
                          {advancedContextSpecs.map(renderSetting)}
                        </div>
                      </details>
                    )}
                  </section>

                  <section className="space-y-2">
                    <div>
                      <h3 className="font-medium text-zinc-800">按模型覆盖</h3>
                      <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                        留空走全局阈值；填了就以这个模型为准（超过窗口 90% 仍会被限制）。
                      </p>
                    </div>
                    <ModelCompactionTable
                      models={overrideModels}
                      drafts={overrideDrafts}
                      saved={payload?.modelCompaction ?? {}}
                      globalTokens={triggerTokens}
                      disabled={saving || loading}
                      onChange={(modelKey, next) => {
                        setSaved(false);
                        setOverrideDrafts((prev) => ({ ...prev, [modelKey]: next }));
                      }}
                    />
                  </section>
                </div>
              ) : tab === 'limits' ? (
                <div className="space-y-4">
                  <div>
                    <h3 className="font-medium text-zinc-800">运行限制</h3>
                    <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                      这些是断路器，不是工作流预算。列表来自服务端 schema，新增设置项会自动出现。
                    </p>
                  </div>
                  <div className="space-y-4">{limitSpecs.map(renderSetting)}</div>
                  {limitSpecs.length === 0 && (
                    <p className="text-[11px] text-zinc-400">服务端没有 `limits` 分组的设置项。</p>
                  )}
                </div>
              ) : tab === 'general' ? (
                <div className="space-y-4">
                  <div>
                    <h3 className="font-medium text-zinc-800">模型</h3>
                    <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                      会话窗口里可临时切换模型；这里只决定新会话的默认值。
                    </p>
                  </div>
                  <div className="space-y-4">
                    {generalSpecs.map((spec) => {
                      if (spec.key === 'model.default') return renderModelDefault(spec);
                      return renderSetting(spec);
                    })}
                  </div>
                  {generalSpecs.length === 0 && (
                    <p className="text-[11px] text-zinc-400">服务端没有 `general` 分组的设置项。</p>
                  )}
                </div>
              ) : tab === 'security' ? (
                <SecurityTab
                  policy={securityDraft}
                  presets={securityPayload?.presets ?? null}
                  loading={securityLoading}
                  error={securityError}
                  disabled={saving}
                  onChange={(next) => {
                    setSaved(false);
                    setSecurityDraft(next);
                  }}
                  onRetry={() => void loadSecurity()}
                />
              ) : tab === 'data' ? (
                renderDataTab()
              ) : (
                <AboutTab />
              )}
              </ErrorBoundary>
            </div>
          </div>

          {tab !== 'skills' && tab !== 'templates' && tab !== 'providers' && tab !== 'environments' && tab !== 'about' && tab !== 'schedule' && tab !== 'memory' && (
          <div className="px-4 sm:px-6 py-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-zinc-100 bg-[#fafafa] flex items-center justify-between gap-3">
            <div className="min-w-0 flex items-center gap-1.5 text-[11px]">
              {retentionConfirm ? (
                <>
                  <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 text-amber-500" />
                  <span className="text-amber-700 truncate" aria-label="需要确认">
                    {retentionConfirm}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleSave(true)}
                    disabled={saving}
                    className="shrink-0 rounded-lg border border-amber-300 px-2 py-0.5 text-[10.5px] text-amber-800 hover:bg-amber-50 disabled:cursor-not-allowed"
                  >
                    确认并保存
                  </button>
                </>
              ) : error ? (
                <>
                  <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 text-red-500" />
                  <Hint label={clipHint(error)}>
                    <span aria-label="保存失败" className="text-red-600 truncate">
                      {error}
                    </span>
                  </Hint>
                </>
              ) : saved ? (
                <>
                  <Check className="w-3.5 h-3.5 flex-shrink-0 text-emerald-600" />
                  <span className="text-emerald-700">已保存</span>
                </>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={
                saving ||
                (tab === 'security'
                  ? securityLoading || Boolean(securityError)
                  : loading || Boolean(loadError))
              }
              className="px-4 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 disabled:bg-zinc-300 text-white text-xs font-medium transition-colors shadow-2xs cursor-pointer disabled:cursor-not-allowed whitespace-nowrap shrink-0"
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
