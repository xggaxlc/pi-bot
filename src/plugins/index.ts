import type { Extension } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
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
import { createCodemodePlugin } from './codemode.js';
import { createRoutineWorkerPlugin } from './routine-worker.js';
import { createFollowUpPlugin } from './followup.js';
import { createExtensionsMgmtPlugin } from './extensions-mgmt.js';
import { renderPrompt } from '../prompts/render.js';

export { PLUGIN_META } from '../domain/plugins.js';
export { closeCodemodeSandbox } from './codemode.js';

export function buildExtensions(services: PluginServices): Map<string, Extension> {
  const extensions = new Map<string, Extension>();
  const add = (extension: Extension) => extensions.set(extension.name, extension);

  // Same order as PLUGIN_META in domain/plugins.ts (catalog SSOT): the search entry, L0 instructions, memory, then capabilities.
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
  add(createCodemodePlugin({ namespaces: codemodeMcpNamespaces }));
  // D220：不在 `PLUGIN_META`（不是可开关的插件），只挂到 `sched:` 会话上（`threads.ts` 的 `agentChangeFor`）。
  add(createRoutineWorkerPlugin());

  return extensions;
}

