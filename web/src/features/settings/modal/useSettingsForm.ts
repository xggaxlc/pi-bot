import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../lib/api';
import { t } from '../../../lib/i18n';
import { setBots as setGlobalBots, setGlobalSecurityPolicy, setGlobalSettingsValues } from '../../../app/appStore';
import type {
  BackupListPayload,
  BackupStatusPayload,
  BackupType,
  BotConfig,
  ModelInfo,
  PluginsFile,
  SecurityPayload,
  SecurityPolicy,
  SettingSpec,
  SettingsPayload,
  TrashPayload,
  UploadsUsagePayload,
} from '../../../types';
import { displayValue, toStoredValue } from '../SettingControl';
import { buildInitialDrafts, buildInitialOverrideDrafts, computeSettingsDirty } from './settingsDirty';
import {
  decideSettingSave,
  planSettingFailure,
  settingValuesEqual,
  settleSaveQueueThenReload,
  type SettingStoredValue,
} from './settingsSaveQueue';
import { PINNED_CONTEXT_KEYS, type TabId } from './tabs';

const modelKeyOf = (ref?: { provider: string; modelId: string } | null): string =>
  ref ? `${ref.provider}/${ref.modelId}` : '';

export interface UseSettingsFormOptions {
  open: boolean;
  initialTab?: TabId;
  activeBot?: BotConfig | null;
  allBots?: BotConfig[];
  onTabChange?: (tab: TabId) => void;
}

export function useSettingsForm({
  open,
  initialTab,
  activeBot,
  allBots,
  onTabChange,
}: UseSettingsFormOptions) {
  const [tab, setTab] = useState<TabId>(initialTab ?? 'general');

  // 上报走 ref：父组件的回调每次渲染都是新函数，直接放进依赖会让这个 effect 每渲染一次就跑一遍。
  const onTabChangeRef = useRef(onTabChange);
  onTabChangeRef.current = onTabChange;
  useEffect(() => {
    onTabChangeRef.current?.(tab);
  }, [tab]);

  // 只在「关闭 → 打开」边沿按 initialTab 落页；open 期间的 initialTab 同步由 SettingsModal 导航状态机处理。
  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setTab(initialTabRef.current ?? 'general');
    }
    prevOpenRef.current = open;
  }, [open]);

  /**
   * 从模板面板「建 Bot」会关掉本弹窗、立刻打开建 Bot 弹窗。此时 Radix 默认把焦点还给触发器，会把焦点从新建
   * 弹窗里抢走 —— 只在这种情况下 preventDefault，正常 Esc 关闭保持默认行为。
   */
  const handoffRef = useRef(false);
  /**
   * 通用页改成点击即保存后，`saveSetting` 只发一个 key。快速连点开关 / 连续改两个字段会同时产生多个
   * `PUT /api/settings`：这里用 promise 链把它们串行，保证落盘顺序与用户操作顺序一致。
   *
   * `savedValuesRef` 记**已确认落盘**的存储值（失败回滚读它，保证回到「最近一次真正成功」的值）；
   * `intentValuesRef` 记**最新意向值**（点击/排队/在途的最新值，入队判重读它）。两者分开是 #871 的修复核心：
   * 判重若用已确认值，连续两次点击的第二次会与尚未返回的第一次比较而漏发；回滚若用入队时捕获的旧快照，
   * 并发排队时会覆盖掉中间已经成功写入服务端的值。
   */
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const savedValuesRef = useRef<Record<string, SettingStoredValue>>({});
  const intentValuesRef = useRef<Record<string, SettingStoredValue | undefined>>({});
  const [payload, setPayload] = useState<SettingsPayload | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string | boolean>>({});
  const [overrideDrafts, setOverrideDrafts] = useState<Record<string, string>>({});
  const [securityPayload, setSecurityPayload] = useState<SecurityPayload | null>(null);
  const [securityLoading, setSecurityLoading] = useState(false);
  const [securityError, setSecurityError] = useState('');
  /** 保存安全策略时的状态：卡片据此禁用（防连点），失败文案单独显示在页内，不覆盖已加载的 policy。 */
  const [securitySaving, setSecuritySaving] = useState(false);
  const [securitySaveError, setSecuritySaveError] = useState('');
  const [pluginsPayload, setPluginsPayload] = useState<PluginsFile | null>(null);
  const [codemodeScope, setCodemodeScope] = useState<'global' | 'selected' | 'off'>('off');
  const [bots, setBots] = useState<BotConfig[]>([]);
  const [modelWindows, setModelWindows] = useState<Record<string, number>>({});
  /**
   * `/api/models` 的原始列表：通用 tab 的默认模型下拉用它拼 `"<provider>/<id>"`，跨会话记忆整理还要读
   * 每个模型的 `thinkingLevels`（D238：思考级别的可选项只能来自模型目录）。
   */
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [uploadsUsage, setUploadsUsage] = useState<UploadsUsagePayload | null>(null);
  const [uploadsUsageError, setUploadsUsageError] = useState('');
  /** 数据 tab：最近一次每日备份与回收站（G-5 / D152）。两者都是只读的旁路数据。 */
  const [backupState, setBackupState] = useState<BackupStatusPayload | null>(null);
  const [backupError, setBackupError] = useState('');
  const [backupList, setBackupList] = useState<BackupListPayload | null>(null);
  const [backupListError, setBackupListError] = useState('');
  const [trash, setTrash] = useState<TrashPayload | null>(null);
  const [trashError, setTrashError] = useState('');
  const [restoring, setRestoring] = useState('');
  const [saved, setSaved] = useState(false);
  const savedTimerRef = useRef<number | null>(null);
  const [error, setError] = useState('');
  /** 通用页即时保存的失败文案：显示在通用页内，不依赖底栏。 */
  const [settingSaveError, setSettingSaveError] = useState('');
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

  const clearSavedTimer = useCallback(() => {
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearSavedTimer(), [clearSavedTimer]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await api<SettingsPayload>('/api/settings');
      setPayload(data);
      setGlobalSettingsValues(data.values);
      // 服务端返回的就是已落盘值：作为即时保存失败回滚的基准；同时也把意向值收回这里，
      // 避免上一次打开残留的意向影响重新加载后的判重。
      savedValuesRef.current = { ...data.values };
      intentValuesRef.current = {};
      setDrafts(buildInitialDrafts(data));
      setOverrideDrafts(buildInitialOverrideDrafts(data));
    } catch (err) {
      // 设置读不到也要能把弹窗打开，至少让用户看到失败原因。
      setLoadError(err instanceof Error ? err.message : t('settings.save.readSettingsFailed'));
      setPayload(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const updateCodemodeScope = useCallback((next: 'global' | 'selected' | 'off') => {
    setCodemodeScope(next);
    setSaved(false);
  }, []);

  /** 数据 tab 的占用统计：只读，失败不影响设置本身能不能改。 */
  const loadUploadsUsage = useCallback(async () => {
    setUploadsUsageError('');
    try {
      setUploadsUsage(await api<UploadsUsagePayload>('/api/uploads/usage'));
    } catch (err) {
      setUploadsUsage(null);
      setUploadsUsageError(err instanceof Error ? err.message : t('settings.save.readUploadsFailed'));
    }
  }, []);

  /** 数据 tab 的备份状态与回收站：两个接口各自失败，互不牵连。 */
  const loadMaintenance = useCallback(async () => {
    setBackupError('');
    setBackupListError('');
    setTrashError('');
    try {
      setBackupState(await api<BackupStatusPayload>('/api/system/backup'));
    } catch (err) {
      setBackupState(null);
      setBackupError(err instanceof Error ? err.message : t('settings.save.readBackupFailed'));
    }
    try {
      const list = await api<BackupListPayload>('/api/system/backups');
      setBackupList(list && Array.isArray(list.backups) ? list : null);
    } catch (err) {
      setBackupList(null);
      setBackupListError(err instanceof Error ? err.message : t('settings.save.readBackupFailed'));
    }
    try {
      setTrash(await api<TrashPayload>('/api/trash'));
    } catch (err) {
      setTrash(null);
      setTrashError(err instanceof Error ? err.message : t('settings.save.readTrashFailed'));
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
        setTrashError(err instanceof Error ? err.message : t('settings.save.restoreFailed'));
      } finally {
        setRestoring('');
      }
    },
    [loadMaintenance],
  );

  /** 按「类型 + 时间戳」删除一整份备份；无论成败都刷新列表与状态，失败原因抛回调用方弹窗显示。 */
  const deleteBackup = useCallback(
    async (type: BackupType, timestamp: string) => {
      try {
        await api('/api/system/backups', { method: 'DELETE', body: { type, timestamp } });
      } finally {
        await loadMaintenance();
      }
    },
    [loadMaintenance],
  );

  const loadSecurity = useCallback(async () => {
    setSecurityLoading(true);
    setSecurityError('');
    setSecuritySaveError('');
    try {
      const sec = await api<SecurityPayload>('/api/security');
      setSecurityPayload(sec);
    } catch (err) {
      setSecurityError(err instanceof Error ? err.message : t('settings.save.readSecurityFailed'));
      setSecurityPayload(null);
    } finally {
      setSecurityLoading(false);
    }
  }, []);

  /**
   * 安全页点击即写：不做乐观更新，等 PUT 成功后才用响应里的 policy 移动选中态。
   * 失败时保留旧 policy，错误就地显示在安全页内 —— 避免「界面已切换、实际没保存」。
   */
  const saveSecurity = useCallback(async (next: SecurityPolicy) => {
    setSecuritySaving(true);
    setSecuritySaveError('');
    try {
      const updated = await api<SecurityPolicy>('/api/security', { method: 'PUT', body: next });
      setSecurityPayload((prev) => (prev ? { ...prev, policy: updated } : null));
      setGlobalSecurityPolicy(updated);
    } catch (err) {
      setSecuritySaveError(err instanceof Error ? err.message : t('settings.security.saveFailed'));
    } finally {
      setSecuritySaving(false);
    }
  }, []);

  const loadPlugins = useCallback(async () => {
    try {
      const next = await api<PluginsFile>('/api/plugins');
      setPluginsPayload(next);
      setCodemodeScope(next?.codemode?.scope ?? 'off');
    } catch {
      setPluginsPayload(null);
      setCodemodeScope('off');
    }
  }, []);

  /**
   * 重取 Bot 列表（`/api/bots`）。打开设置时取一次；迁移页导入成功后由 `TransferTab` 再调一次 ——
   * 否则「导出 Bot」的多选列表还是打开弹窗时那份，刚导入的 Bot 要关掉设置重开才出现（复核 MI-3）。
   * 失败时退回调用方给的 `allBots`：旁路数据取不到不该挡住设置页。
   */
  const reloadBots = useCallback(async () => {
    try {
      const list = await api<BotConfig[]>('/api/bots');
      setBots(list);
      // 侧栏读的是全局 store（`session.bots`），这里只改弹窗自己的 state 的话，迁移导入 / 新建 Bot 之后
      // 左侧列表要等下一次 bootstrap 才更新（M3）。两处一起推：设置页的下拉与侧栏用同一份结果。
      setGlobalBots(list);
    } catch {
      setBots(allBotsRef.current ?? []);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      clearSavedTimer();
      return;
    }
    // 落页在上方 [open] 边沿 effect 统一处理（「点击版本号看更新」给的 'about' 也在那里生效）。
    clearSavedTimer();
    setError('');
    setRetentionConfirm('');
    setSaved(false);
    void load();
    void loadSecurity();
    void loadPlugins();
    void loadUploadsUsage();
    void loadMaintenance();
    // 两个旁路数据各自失败都不该挡住设置页：Bot 列表退回到 props，模型窗口未知就只显示阈值。
    void reloadBots();
    void api<ModelInfo[]>('/api/models')
      .then((list) => {
        const windows: Record<string, number> = {};
        for (const model of list) {
          if (typeof model.contextWindow === 'number' && model.contextWindow > 0) {
            windows[`${model.provider}/${model.id}`] = model.contextWindow;
          }
        }
        setModelWindows(windows);
        setModels(list);
      })
      .catch(() => {
        setModelWindows({});
        setModels([]);
      });
  }, [open, load, loadSecurity, loadPlugins, loadUploadsUsage, loadMaintenance, reloadBots]);

  const reloadModels = useCallback(() => {
    api<ModelInfo[]>('/api/models')
      .then((list) => setModels(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, []);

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
  const swarmSpecs = useMemo(() => (payload?.schema ?? []).filter((spec) => spec.group === 'swarm'), [payload]);
  const generalSpecs = useMemo(() => (payload?.schema ?? []).filter((spec) => spec.group === 'general'), [payload]);
  const dataSpecs = useMemo(() => (payload?.schema ?? []).filter((spec) => spec.group === 'data'), [payload]);
  const advancedContextSpecs = useMemo(
    () => contextSpecs.filter((spec) => !PINNED_CONTEXT_KEYS.includes(spec.key)),
    [contextSpecs],
  );

  /** 表里出现的模型：已有覆盖的 + 各 Bot 正在用的，去重排序。 */
  const overrideModels = useMemo(() => {
    const keys = new Set<string>(Object.keys(payload?.modelCompaction ?? {}));
    for (const bot of bots) {
      const key = modelKeyOf(bot.model);
      if (key) keys.add(key);
    }
    return [...keys].sort();
  }, [payload, bots]);

  // 模型窗口只用于提示，取当前打开的 Bot 的模型；没有就退到任意一个绑了模型的 Bot。
  const activeModelKey = modelKeyOf(activeBot?.model) || modelKeyOf(bots.find((bot) => bot.model)?.model);
  const activeWindow = activeModelKey ? modelWindows[activeModelKey] : undefined;

  const triggerTokens = useMemo(() => {
    const spec = specByKey.get('compaction.triggerTokens');
    if (!spec) return 400_000;
    try {
      const stored = toStoredValue(spec, drafts[spec.key] ?? '');
      return typeof stored === 'number' ? stored : 400_000;
    } catch {
      return 400_000;
    }
  }, [specByKey, drafts]);

  const setDraft = useCallback(
    (key: string, next: string | boolean) => {
      clearSavedTimer();
      setSaved(false);
      setError('');
      setRetentionConfirm('');
      setDrafts((prev) => ({ ...prev, [key]: next }));
    },
    [clearSavedTimer],
  );

  const setOverrideDraft = useCallback(
    (modelKey: string, next: string) => {
      clearSavedTimer();
      setSaved(false);
      setError('');
      setOverrideDrafts((prev) => ({ ...prev, [modelKey]: next }));
    },
    [clearSavedTimer],
  );

  /** 一键放弃所有未保存的草稿，恢复到最近一次加载/保存的基线值。 */
  const resetDrafts = useCallback(() => {
    clearSavedTimer();
    setSaved(false);
    setError('');
    setRetentionConfirm('');
    if (payload) {
      setDrafts(buildInitialDrafts(payload));
      setOverrideDrafts(buildInitialOverrideDrafts(payload));
    }
    if (pluginsPayload) {
      setCodemodeScope(pluginsPayload.codemode?.scope ?? 'off');
    }
  }, [clearSavedTimer, payload, pluginsPayload]);

  /**
   * 通用页单键即时保存：把显示值经 `toStoredValue` 转成存储值后，只 `PUT` 这一个 key。
   *
   * - 控件先乐观更新（点了开关立刻反馈，`payload.values` 同步更新，避免底栏为瞬时脏值闪一下）；
   * - 入队判重基于**最新意向值**（`intentValuesRef`），连续 `false → true → false` 会依次发出两个请求，
   *   最后一次选择一定落库（#871 时序 1）；
   * - 失败回滚读**失败时刻的最新已确认值**（`savedValuesRef.current[key]`），`A → B(成功) → C(失败)` 回到 B
   *   而不是 A（#871 时序 2）；若失败时用户已继续改成更新的值，则只由那次请求负责，不覆盖更新的界面值；
   * - 请求串在 `saveChainRef` 上，连点 / 连改多个字段也按顺序落盘。
   */
  const saveSetting = useCallback(
    (key: string, next: string | boolean) => {
      const spec = specByKey.get(key);
      if (!spec) return;

      let stored: number | boolean | string;
      try {
        stored = toStoredValue(spec, next);
      } catch (err) {
        setSettingSaveError(err instanceof Error ? err.message : t('settings.save.failed'));
        return;
      }

      const confirmed = savedValuesRef.current[key];
      const { enqueue, intent } = decideSettingSave(confirmed, intentValuesRef.current[key], stored);
      setSettingSaveError('');
      if (!enqueue) {
        // 与最新意向相同：只把显示值对齐（比如重复点同一个值），不必再发请求。
        setDrafts((prev) => ({ ...prev, [key]: next }));
        return;
      }
      intentValuesRef.current[key] = intent;

      setSaved(false);
      // 乐观更新：草稿与 payload.values 一起前进，`dirty` 只在真正未保存时才有值。
      setDrafts((prev) => ({ ...prev, [key]: next }));
      setPayload((prev) => (prev ? { ...prev, values: { ...prev.values, [key]: stored } } : prev));

      const run = async () => {
        try {
          await api<SettingsPayload>('/api/settings', { method: 'PUT', body: { values: { [key]: stored } } });
          savedValuesRef.current = { ...savedValuesRef.current, [key]: stored };
        } catch (err) {
          const fallback = (spec.default ?? '') as SettingStoredValue;
          const plan = planSettingFailure(savedValuesRef.current[key], intentValuesRef.current[key], stored, fallback);
          if (plan.rollback) {
            // 这次请求仍是最新意向：回滚到失败时刻的最新确认值，并把意向收回，供后续判重使用。
            intentValuesRef.current[key] = plan.intent;
            setDrafts((prev) =>
              prev[key] === next ? { ...prev, [key]: displayValue(spec, plan.target) } : prev,
            );
            setPayload((prev) => {
              if (!prev || !settingValuesEqual(prev.values[key], stored)) return prev; // 已被后续乐观值取代
              return { ...prev, values: { ...prev.values, [key]: plan.target } };
            });
          }
          setSettingSaveError(err instanceof Error ? err.message : t('settings.save.failed'));
        }
      };
      saveChainRef.current = saveChainRef.current.then(run, run);
    },
    [specByKey],
  );

  const collectValuePatch = (): Record<string, number | boolean | string> => {
    if (!payload) return {};
    const patch: Record<string, number | boolean | string> = {};
    for (const spec of payload.schema) {
      const draft = drafts[spec.key];
      if (draft === undefined) continue;
      const stored = toStoredValue(spec, draft);
      const initial = payload.values[spec.key] ?? spec.default;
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
        throw new Error(t('settings.validation.modelCompactionPositive', { modelKey }));
      }
      if (tokens !== current) patch[modelKey] = tokens;
    }
    return patch;
  };

  /**
   * 计算未保存修改状态、改动项数与涉及页签（见 `computeSettingsDirty`）。
   * 改回原值后 `dirty` 会立刻回到 `false`，悬浮保存条随之收起。
   */
  const dirtyState = useMemo(
    () =>
      computeSettingsDirty({
        payload,
        drafts,
        overrideModels,
        overrideDrafts,
        pluginsPayload,
        codemodeScope,
      }),
    [payload, drafts, overrideModels, overrideDrafts, pluginsPayload, codemodeScope],
  );
  const { dirty, dirtyCount, dirtyTabs } = dirtyState;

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
      if (pluginsPayload) {
        const currentCodemodeScope = pluginsPayload.codemode?.scope ?? 'off';
        if (codemodeScope !== currentCodemodeScope) {
          const nextPlugins: PluginsFile = {
            ...pluginsPayload,
            codemode: {
              ...pluginsPayload.codemode,
              scope: codemodeScope,
            },
          };
          const updatedPlugins = await api<PluginsFile>('/api/plugins', { method: 'PUT', body: nextPlugins });
          setPluginsPayload(updatedPlugins);
          setCodemodeScope(updatedPlugins?.codemode?.scope ?? 'off');
        }
      }
      if (Object.keys(values).length > 0 || Object.keys(modelPatch).length > 0) {
        // 重新加载前先等即时保存队列清空，避免 `load()` 用早于在途请求的服务端快照把界面刷回旧值
        // （#875：切模型 B 在途、手动保存限制先落盘，load 读到的模型仍是旧值 A）。
        await settleSaveQueueThenReload(
          () => saveChainRef.current,
          load,
        );
      }
      setSaved(true);
      clearSavedTimer();
      savedTimerRef.current = window.setTimeout(() => {
        setSaved(false);
        savedTimerRef.current = null;
      }, 1800);
    } catch (err) {
      // 409 = 要把附件保留天数调小，服务端问了一次；不是错误，是一句待确认的话。
      if ((err as { code?: string }).code === 'uploads.retention.confirm') {
        setRetentionConfirm(err instanceof Error ? err.message : t('settings.save.confirmRetention'));
      } else {
        setError(err instanceof Error ? err.message : t('settings.save.failed'));
      }
    } finally {
      setSaving(false);
    }
  };

  return {
    tab,
    setTab,
    handoffRef,
    payload,
    drafts,
    overrideDrafts,
    securityPayload,
    securityLoading,
    securityError,
    securitySaving,
    securitySaveError,
    pluginsLoaded: pluginsPayload !== null,
    codemodeScope,
    setCodemodeScope: updateCodemodeScope,
    bots,
    models,
    loading,
    loadError,
    saving,
    uploadsUsage,
    uploadsUsageError,
    backupState,
    backupError,
    trash,
    trashError,
    restoring,
    saved,
    error,
    dirty,
    dirtyCount,
    dirtyTabs,
    settingSaveError,
    retentionConfirm,
    specByKey,
    limitSpecs,
    swarmSpecs,
    generalSpecs,
    dataSpecs,
    advancedContextSpecs,
    overrideModels,
    activeWindow,
    triggerTokens,
    load,
    loadUploadsUsage,
    loadMaintenance,
    backupList,
    backupListError,
    deleteBackup,
    restoreFromTrash,
    loadSecurity,
    reloadModels,
    reloadBots,
    setDraft,
    setOverrideDraft,
    resetDrafts,
    saveSetting,
    saveSecurity,
    handleSave,
  };
}
