import { t } from './i18n';
import { findPresetById, PRESET_PROVIDERS } from '../features/settings/presetProviders';
import type { ModelInfo } from '../types';
import { sortModelOptions } from './modelOrder';

interface ProviderModelGroup<T> {
  provider: string;
  label: string;
  models: T[];
}

/**
 * 已知厂商的稳定序 = preset 的**声明顺序**（不是模型目录里首次出现的顺序）。
 * 目录顺序会跟着配置变（加一个厂商、某个 provider 的模型挪位），菜单分组跟着跳很晃眼。
 */
const PRESET_ORDER = new Map(PRESET_PROVIDERS.map((preset, index) => [preset.id, index]));

/** preset 里没有的厂商：`team-gateway` → `Team Gateway`，不要把原始 id 直接丢给用户看。 */
export function fallbackProviderLabel(provider: string): string {
  return provider
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * 分组标题：preset 有名字就用 preset 的，没有就按 id 造一个可读的（原始 id 由调用方放进 `title` 属性便于排查）。
 * `openai` 单独写作「OpenAI API」：订阅端点 `openai-codex` 也叫 OpenAI，光看「OpenAI」分不开这两家。
 */
export function providerLabel(provider: string): string {
  if (provider === 'openai') return 'OpenAI API';
  if (provider === 'chatgpt-subscription') return t('dialogs.modelGroups.codex');
  return findPresetById(provider)?.name ?? fallbackProviderLabel(provider);
}

/** 已知厂商按 preset 声明顺序在前，未知厂商按字母序排在后面。 */
function compareProviders(left: string, right: string): number {
  const leftIndex = PRESET_ORDER.get(left);
  const rightIndex = PRESET_ORDER.get(right);
  if (leftIndex !== undefined && rightIndex !== undefined) return leftIndex - rightIndex;
  if (leftIndex !== undefined) return -1;
  if (rightIndex !== undefined) return 1;
  return left.localeCompare(right);
}

export function groupModelOptions<T extends Pick<ModelInfo, 'id' | 'name' | 'provider'>>(
  models: readonly T[],
  searchQuery: string,
): ProviderModelGroup<T>[] {
  const query = searchQuery.trim().toLowerCase();
  const groups = new Map<string, ProviderModelGroup<T>>();

  for (const model of models) {
    const { provider } = model;
    let group = groups.get(provider);
    if (!group) {
      group = { provider, label: providerLabel(provider), models: [] };
      groups.set(provider, group);
    }

    if (!query || model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query) ||
        provider.toLowerCase().includes(query) || group.label.toLowerCase().includes(query)) {
      group.models.push(model);
    }
  }

  return [...groups.values()]
    .filter(({ models: options }) => options.length > 0)
    .sort((left, right) => compareProviders(left.provider, right.provider))
    .map((group) => ({ ...group, models: sortModelOptions(group.models) }));
}
