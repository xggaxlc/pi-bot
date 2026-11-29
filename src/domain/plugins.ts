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

/**
 * Canonical plugin catalog. Order is significant three times over (assembled in
 * `plugins/index.ts` `buildExtensions` / `ThreadService.extensionsFor()`):
 *
 * 1. **Prompt sections** render in extension order (pi-durable: `agent.extensions` order → their
 *    sections). The design (memory_design.md §4.2) wants `identity`'s L0 instructions first, then the
 *    memory sections, and only then the capability plugins' sections — so `memory` sits right after
 *    `identity` instead of at the end where it used to be.
 * 2. **Tools**: a later extension's tool with the same name replaces an earlier one. No two plugins
 *    share a tool name today; anything added later must respect that.
 * 3. **Hooks** run in this order. `security` is the only `beforeTool` implementer and hook *coverage*
 *    comes from the selection, not the order, so moving it after `memory` cannot let a call through
 *    unchecked. Keep `security` before every plugin that adds tools that touch the filesystem or the
 *    network, so its intent is obvious even though the order is not what enforces it.
 *
 * Do not reorder without checking the rendered prompt order.
 */
export const PLUGIN_META: PluginMeta[] = [
  // `tool-search` 是延迟工具的**唯一**入口（P-d）：`deferred: true` 的工具不进当轮请求，模型只能先调它。
  // 所以它 `alwaysOn`，并且**不进** `bot.yaml` 的插件开关（`~/.pi-bot/plugins.json`）：关掉它等于把那些工具藏死。
  // 它没有 prompt section，加进来不改变任何段的顺序。
  { id: 'tool-search', alwaysOn: true },
  { id: 'identity', alwaysOn: true },
  { id: 'memory' },
  { id: 'security', alwaysOn: true },
  { id: 'platform', alwaysOn: true },
  { id: 'coding' },
  { id: 'shell' },
  { id: 'remote-tools', alwaysOn: true },
  { id: 'web' },
  { id: 'todo' },
  { id: 'skills' },
  { id: 'bot-comm' },
  { id: 'schedule', alwaysOn: true },
  { id: 'followup', alwaysOn: true },
  { id: 'extensions-mgmt', alwaysOn: true },
  { id: 'mcp', alwaysOn: true },
  { id: 'codemode' },
];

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
