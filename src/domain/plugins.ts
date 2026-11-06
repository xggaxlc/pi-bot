import { PATHS } from '../config.js';
import { readJson, writeJson } from '../util/files.js';
import type { BotConfig, PluginOverride } from './types.js';

/**
 * Where a plugin is enabled: everywhere, only for the listed bots, or nowhere.
 * `deny` carves an exception out of `global` (the doc's `"web": { "scope": "global", "deny": ["tester"] }`).
 */
export interface PluginSelection {
  scope: 'global' | 'selected' | 'off';
  bots?: string[];
  deny?: string[];
  config?: Record<string, unknown>;
}

export type PluginsFile = Record<string, PluginSelection>;

export interface PluginMeta {
  id: string;
  /** System plugins such as `security` cannot be switched off. */
  alwaysOn?: boolean;
}

export function loadPluginsFile(): PluginsFile {
  return readJson<PluginsFile>(PATHS.plugins, {});
}

export function savePluginsFile(file: PluginsFile): void {
  writeJson(PATHS.plugins, file);
}

function denied(selection: PluginSelection, botId: string): boolean {
  return (selection.deny ?? []).includes(botId);
}

/** `remove` wins over `add`: an explicit off is never silently re-enabled. */
function applyOverride(ids: string[], overrides: (PluginOverride | undefined)[]): string[] {
  const add = new Set<string>();
  const remove = new Set<string>();
  for (const override of overrides) {
    for (const id of override?.add ?? []) add.add(id);
    for (const id of override?.remove ?? []) remove.add(id);
  }
  const result = ids.filter((id) => !remove.has(id));
  for (const id of add) if (!remove.has(id) && !result.includes(id)) result.push(id);
  return result;
}

/**
 * A bot's effective plugin set: `global default → bot`. `alwaysOn` plugins are never part of the
 * decision. The order returned is `known` order, so the registry stays deterministic.
 */
export function resolvePluginIds(input: {
  bot: BotConfig;
  known: PluginMeta[];
  file?: PluginsFile;
}): string[] {
  const file = input.file ?? loadPluginsFile();
  const botId = input.bot.id;
  let selected: string[] = [];

  for (const plugin of input.known) {
    if (plugin.alwaysOn) {
      selected.push(plugin.id);
      continue;
    }
    const selection = file[plugin.id] ?? { scope: 'off' };
    let enabled: boolean;
    if (selection.scope === 'global') {
      enabled = !denied(selection, botId);
    } else if (selection.scope === 'selected') {
      enabled = (selection.bots ?? []).includes(botId) && !denied(selection, botId);
    } else {
      enabled = false;
    }
    if (enabled) selected.push(plugin.id);
  }

  selected = applyOverride(selected, [input.bot.plugins]);
  // `alwaysOn` plugins cannot be removed by an override either.
  for (const plugin of input.known) {
    if (plugin.alwaysOn && !selected.includes(plugin.id)) selected.push(plugin.id);
  }
  return selected;
}

/** One plugin's config for one bot: global config, then the bot's own overrides. */
export function pluginConfig<T extends Record<string, unknown>>(
  pluginId: string,
  bot: BotConfig,
  fallback: T,
  file?: PluginsFile,
): T {
  const globalConfig = (file ?? loadPluginsFile())[pluginId]?.config ?? {};
  const botConfig = bot.plugins?.config?.[pluginId] ?? {};
  return { ...fallback, ...globalConfig, ...botConfig } as T;
}
