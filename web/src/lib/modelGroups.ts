import { findPresetById } from '../features/settings/presetProviders';
import type { ModelInfo } from '../types';
import { sortModelOptions } from './modelOrder';

interface ProviderModelGroup<T> {
  provider: string;
  label: string;
  models: T[];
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
      const label = provider === 'openai' ? 'OpenAI API'
        : provider === 'chatgpt-subscription' ? 'ChatGPT / Codex 订阅'
        : findPresetById(provider)?.name ?? provider;
      group = { provider, label, models: [] };
      groups.set(provider, group);
    }

    if (!query || model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query) ||
        provider.toLowerCase().includes(query) || group.label.toLowerCase().includes(query)) {
      group.models.push(model);
    }
  }

  return [...groups.values()]
    .filter(({ models: options }) => options.length > 0)
    .map((group) => ({ ...group, models: sortModelOptions(group.models) }));
}
