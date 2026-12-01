import type { Extension } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import type { PluginMeta } from '../domain/plugins.js';
import type { PluginServices } from '../runtime/services.js';
import { createIdentityPlugin } from './identity.js';
import { createCodingPlugin } from './coding.js';
import { createShellPlugin } from './shell.js';
import { createWebPlugin } from './web.js';
import { createTodoPlugin } from './todo.js';
import { createMemoryPlugin } from './memory.js';
import { createSkillsPlugin } from './skills.js';
import { createBotCommPlugin } from './bot-comm.js';
import { createSchedulePlugin } from './schedule.js';
import { createPlatformPlugin } from './platform.js';
import { createSecurityPlugin } from './security.js';
import { createRemoteToolsPlugin } from './remote-tools.js';
import { codemodeMcpNamespaces, createMcpPlugin } from './mcp.js';
import { createAcpPlugin } from './acp.js';
import { createCodemodePlugin } from './codemode.js';
import { createRoutineWorkerPlugin } from './routine-worker.js';
import { createFollowUpPlugin } from './followup.js';
import { createExtensionsMgmtPlugin } from './extensions-mgmt.js';
import { renderPrompt } from '../prompts/render.js';

/**
 * Order is significant three times over:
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
 * Sections are assembled from this list by `ThreadService.extensionsFor()`; do not reorder without
 * checking the rendered prompt order.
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
  { id: 'acp', alwaysOn: true },
  { id: 'codemode' },
];

export function buildExtensions(services: PluginServices): Map<string, Extension> {
  const extensions = new Map<string, Extension>();
  const add = (extension: Extension) => extensions.set(extension.name, extension);

  // Same order as PLUGIN_META (see the comment there): the search entry, L0 instructions, memory, then capabilities.
  // T-f 段 2（D215）：延迟工具的入口只换**文字**（中文短句 + 参数说明）。`callers: ['model']` / schema 的
  // `open: true` 等字段由 `...tool` 原样带过来 —— 包装不改行为，也不改「哪些工具是延迟的」。
  const search = createToolSearchExtension();
  add({
    ...search,
    tools: (search.tools ?? []).map((tool) => ({
      ...tool,
      description: renderPrompt('tools/tool_search'),
      parameters: obj(
        {
          query: str({ description: '要搜的关键词，不能为空。' }),
          limit: opt(num({ description: '最多返回几个工具，默认 8。' })),
        },
        { open: true },
      ),
    })),
  });
  add(createIdentityPlugin(services));
  add(createMemoryPlugin(services));
  add(createSecurityPlugin(services));
  add(createPlatformPlugin(services));
  add(createCodingPlugin());
  add(createShellPlugin(services));
  add(createRemoteToolsPlugin(services));
  add(createWebPlugin());
  add(createTodoPlugin());
  add(createSkillsPlugin(services));
  add(createBotCommPlugin(services));
  add(createSchedulePlugin(services));
  add(createFollowUpPlugin(services));
  add(createExtensionsMgmtPlugin(services));
  add(createMcpPlugin());
  add(createAcpPlugin(services));
  add(createCodemodePlugin({ namespaces: codemodeMcpNamespaces }));
  // D220：不在 `PLUGIN_META`（不是可开关的插件），只挂到 `sched:` 会话上（`threads.ts` 的 `agentChangeFor`）。
  add(createRoutineWorkerPlugin());

  return extensions;
}

