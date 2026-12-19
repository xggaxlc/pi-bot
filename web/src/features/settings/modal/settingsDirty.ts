import type { PluginsFile, SettingSpec, SettingsPayload } from '../../../types';
import { displayValue, formatTokensAsK, toStoredValue } from '../SettingControl';
import type { TabId } from './tabs';

export interface SettingsDirtyInput {
  payload: SettingsPayload | null;
  drafts: Record<string, string | boolean>;
  overrideModels: string[];
  overrideDrafts: Record<string, string>;
  pluginsPayload: PluginsFile | null;
  codemodeScope: 'global' | 'selected' | 'off';
}

export interface SettingsDirtyResult {
  /** 是否存在未保存改动。 */
  dirty: boolean;
  /** 未保存改动的字段数（schema 项 + 按模型压缩覆盖行 + codemode 作用域）。 */
  dirtyCount: number;
  /** 存在未保存改动的页签集合。 */
  dirtyTabs: Set<TabId>;
}

const GROUP_TO_TAB: Record<string, TabId> = {
  general: 'general',
  providers: 'providers',
  context: 'context',
  limits: 'limits',
  swarm: 'swarm',
  data: 'data',
  security: 'security',
  browser: 'browser',
};

/** 从服务端快照构建表单初始草稿（加载与「重置」共用同一口径）。 */
export function buildInitialDrafts(payload: SettingsPayload): Record<string, string | boolean> {
  return Object.fromEntries(
    payload.schema.map((spec) => [spec.key, displayValue(spec, payload.values[spec.key] ?? spec.default)]),
  );
}

/** 从服务端快照构建按模型压缩覆盖的初始草稿。 */
export function buildInitialOverrideDrafts(payload: SettingsPayload): Record<string, string> {
  return Object.fromEntries(
    Object.entries(payload.modelCompaction ?? {}).map(([modelKey, tokens]) => [modelKey, formatTokensAsK(tokens)]),
  );
}

function isSpecDraftDirty(spec: SettingSpec, draft: string | boolean, initialRaw: unknown): boolean {
  // 基准展示值与草稿完全一致时直接判净：避免 `unit: 'k'` 展示舍入误差或 `values[key]` 缺省时误报脏。
  const baselineDisplay = displayValue(spec, initialRaw);
  if (draft === baselineDisplay) return false;

  let stored: number | boolean | string;
  try {
    stored = toStoredValue(spec, draft);
  } catch {
    // 校验不通过（如清空必填数字或越界）也算脏：用户确实改动了，只是还没能落盘。
    return true;
  }

  let baselineStored: number | boolean | string;
  try {
    baselineStored = toStoredValue(spec, baselineDisplay);
  } catch {
    baselineStored = initialRaw as number | boolean | string;
  }

  if (typeof stored === 'string') {
    return stored !== String(baselineStored ?? '').trim();
  }
  if (typeof stored === 'boolean' || typeof baselineStored === 'boolean') {
    return Boolean(stored) !== Boolean(baselineStored);
  }
  return Number(stored) !== Number(baselineStored);
}

/**
 * 计算设置表单的未保存状态、改动项数与涉及页签。
 *
 * 与加载时的 `payload.values[key] ?? spec.default` 保持同一基准：把 200 改成 201 再改回 200 时，
 * 规范化值与基准一致，`dirty` 立即回到 `false`。
 */
export function computeSettingsDirty({
  payload,
  drafts,
  overrideModels,
  overrideDrafts,
  pluginsPayload,
  codemodeScope,
}: SettingsDirtyInput): SettingsDirtyResult {
  const dirtyTabs = new Set<TabId>();
  let dirtyCount = 0;

  if (!payload) {
    return { dirty: false, dirtyCount: 0, dirtyTabs };
  }

  for (const spec of payload.schema) {
    const draft = drafts[spec.key];
    if (draft === undefined) continue;
    const initialRaw = payload.values[spec.key] ?? spec.default;
    if (isSpecDraftDirty(spec, draft, initialRaw)) {
      dirtyCount += 1;
      const tabId = GROUP_TO_TAB[spec.group];
      if (tabId) dirtyTabs.add(tabId);
    }
  }

  // 按模型压缩覆盖：留空表示不覆盖；非法值同样算脏。
  for (const modelKey of overrideModels) {
    const raw = (overrideDrafts[modelKey] ?? '').trim();
    const current = payload.modelCompaction?.[modelKey];
    if (raw === '') {
      if (current !== undefined) {
        dirtyCount += 1;
        dirtyTabs.add('context');
      }
      continue;
    }
    if (current !== undefined && raw === formatTokensAsK(current)) {
      continue;
    }
    const tokens = Math.round(Number(raw) * 1000);
    if (!Number.isFinite(tokens) || !Number.isInteger(tokens) || tokens <= 0 || tokens !== current) {
      dirtyCount += 1;
      dirtyTabs.add('context');
    }
  }

  // 运行限制页签里的 codemode 作用域：只有插件配置加载后才比较，避免把默认值误判成脏。
  if (pluginsPayload && codemodeScope !== (pluginsPayload.codemode?.scope ?? 'off')) {
    dirtyCount += 1;
    dirtyTabs.add('limits');
  }

  return {
    dirty: dirtyCount > 0,
    dirtyCount,
    dirtyTabs,
  };
}
