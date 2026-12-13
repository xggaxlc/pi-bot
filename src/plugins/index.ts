import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import { createFitImagesExtension } from '@earendil-works/pi-durable/images/fit';
import type { PluginMeta } from '../domain/plugins.js';
import type { PluginServices } from '../runtime/services.js';
import { createIdentityPlugin } from './identity.js';
import { createCodingPlugin } from './coding.js';
import { sharpImageProcessor } from './coding/image-read.js';
import { createShellPlugin } from './shell.js';
import { createWebPlugin } from './web.js';
import { createBrowserExtPlugin } from './browser-ext.js';
// 「决定工具要不要注册」的开关（browser.allowEval）改完即时生效：不用重启进程。
export { refreshBrowserExtToolsIfStale } from './browser-ext-refresh.js';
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
import { createBackgroundJobsPlugin } from './background-jobs.js';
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
  { id: 'browser-ext', alwaysOn: true },
  { id: 'todo' },
  { id: 'skills' },
  { id: 'bot-comm' },
  { id: 'schedule', alwaysOn: true },
  { id: 'followup', alwaysOn: true },
  { id: 'background-jobs', alwaysOn: true },
  { id: 'extensions-mgmt', alwaysOn: true },
  { id: 'mcp', alwaysOn: true },
  { id: 'acp', alwaysOn: true },
  { id: 'codemode' },
];

const WEB_SEARCH_QUERY_RE = /\bweb[_\s-]?search\b|搜索网页|联网搜索/i;
const WEB_SEARCH_HINT =
  '提示：内置 web_search 已移除；如需联网搜索，请用 tool_search 搜索已接入的联网 MCP 服务（如 exa）。';

export const TOOL_SEARCH_DEFAULT_LIMIT = 8;
export const TOOL_SEARCH_MAX_LIMIT = 12;
export const TOOL_SEARCH_TRUNCATED_HINT =
  '提示：结果已截断至 12 个工具；没找到需要的工具时，请用更精确的关键词（换更准的词）再搜，不要据此判断工具不存在。';

/**
 * 一次 `tool_search` 最多载入 12 个延迟工具：模型要得多也不会把上百个 MCP 工具挂进整个话题。
 * 缺省、非整数或小于等于 0 按默认 8 走（也绕开上游对非正整数的报错），1–12 用模型给的数，大于 12 钳到 12。
 */
export function clampToolSearchLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
    return TOOL_SEARCH_DEFAULT_LIMIT;
  }
  return Math.min(limit, TOOL_SEARCH_MAX_LIMIT);
}

/** 只有这次实际载入的新延迟工具顶到上限 12 才提示截断；要了 200 但总共只有几个、或默认 8 个搜满都不提示。 */
export function toolSearchTruncationHint(loadedCount: number): string | null {
  return loadedCount >= TOOL_SEARCH_MAX_LIMIT ? TOOL_SEARCH_TRUNCATED_HINT : null;
}

/**
 * Match already-offered resident tools by query tokens and substring against tool name and description
 * (case-insensitive), returning up to `limit` best matches in score order.
 */
export function matchOfferedTools(
  query: string,
  offered: readonly Pick<ToolRegistration, 'name' | 'description'>[],
  limit = 8,
): Array<{ name: string; firstLine: string }> {
  const needle = query.trim().toLowerCase();
  if (!needle || limit <= 0) return [];
  const tokens = [
    ...new Set(
      needle
        .split(/[\s,.;:!?()[\]{}<>"'`~@#$%^&*+=|/\\，。！？、；：（）【】]+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    ),
  ];

  const scored: Array<{ name: string; firstLine: string; score: number; index: number }> = [];
  for (let index = 0; index < offered.length; index += 1) {
    const tool = offered[index]!;
    const nameLower = tool.name.toLowerCase();
    const desc = String(tool.description ?? '');
    const descLower = desc.toLowerCase();
    let score = 0;
    if (nameLower === needle) score += 1000;
    else if (nameLower.includes(needle)) score += 100;
    if (descLower.includes(needle)) score += 20;
    for (const token of tokens) {
      if (nameLower.includes(token)) score += 10;
      else if (descLower.includes(token)) score += 3;
    }
    if (score > 0) {
      const firstLine = desc.trim().split(/\r?\n/)[0]?.trim() ?? '';
      scored.push({ name: tool.name, firstLine, score, index });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit).map(({ name, firstLine }) => ({ name, firstLine }));
}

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
          limit: opt(num({ description: '最多返回几个工具，默认 8，上限 12。' })),
        },
        { open: true },
      ),
      async execute(rawArgs, api, context) {
        const args = (rawArgs ?? {}) as { query?: string; limit?: unknown };
        const limit = clampToolSearchLimit(args.limit);
        const result = await tool.execute({ ...args, limit } as never, api, context);
        if ('kind' in result) return result;
        if (result.isError) return result;
        const loaded = (result.details as { loaded?: string[] } | undefined)?.loaded;
        if (loaded && loaded.length > 0) {
          const hint = toolSearchTruncationHint(loaded.length);
          if (!hint) return result;
          return {
            ...result,
            output: [...(result.output ?? []), { type: 'text' as const, text: hint }],
          };
        }

        const query = String(args.query ?? '').trim();
        // `api.agent` 会抛错：拿不到当前可用工具列表时保留上游返回，别让一条本来成功的 `result` 跟着丢掉。
        let agent: Awaited<ReturnType<typeof api.agent>> | undefined;
        try {
          agent = await api.agent(context);
        } catch {
          return result;
        }
        const offered = (agent?.tools ?? []).filter((candidate) => candidate.name !== tool.name);
        const matches = matchOfferedTools(query, offered, limit);
        const isWebSearch = WEB_SEARCH_QUERY_RE.test(query);

        if (matches.length === 0 && !isWebSearch) return result;

        const parts: string[] = [];
        if (matches.length > 0) {
          parts.push(
            `未找到新的延迟工具，但以下工具已在当前可用工具列表中，可直接调用（无需 tool_search）：\n${matches
              .map((m) => `- ${m.name}: ${m.firstLine}`)
              .join('\n')}`,
          );
        } else {
          const existing = (result.output ?? [])
            .map((item) => (item.type === 'text' ? item.text : ''))
            .filter(Boolean)
            .join('\n');
          if (existing) parts.push(existing);
        }
        if (isWebSearch) parts.push(WEB_SEARCH_HINT);

        return {
          ...result,
          output: [{ type: 'text' as const, text: parts.join('\n\n') }],
        };
      },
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
  add(createBrowserExtPlugin(services));
  add(createTodoPlugin());
  add(createSkillsPlugin(services));
  add(createBotCommPlugin(services));
  add(createSchedulePlugin(services));
  add(createFollowUpPlugin(services));
  add(createBackgroundJobsPlugin(services));
  add(createExtensionsMgmtPlugin(services));
  add(createMcpPlugin());
  add(createAcpPlugin(services));
  add(createCodemodePlugin({ namespaces: codemodeMcpNamespaces }));
  // 不在 `PLUGIN_META`（不是可开关的插件）：`ThreadService.extensionsFor()` 把它追加到**所有**扩展之后，
  // 内置插件与用户功能扩展的 `afterTool` 就地看到的都还是原始图片。
  add(createFitImagesExtension(sharpImageProcessor));
  // D220：不在 `PLUGIN_META`（不是可开关的插件），只挂到 `sched:` 会话上（`threads.ts` 的 `agentChangeFor`）。
  add(createRoutineWorkerPlugin());

  return extensions;
}

