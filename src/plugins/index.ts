import {
  AgentDoc,
  CompactionTask,
  GenerationTask,
  ToolTask,
  hook,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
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
import { createSwarmCoordinatorPlugin, createSwarmPlugin, createSwarmWorkerPlugin } from './swarm.js';
import { createFollowUpPlugin } from './followup.js';
import { createBackgroundJobsPlugin } from './background-jobs.js';
import { createExtensionsMgmtPlugin } from './extensions-mgmt.js';
import { renderPrompt } from '../prompts/render.js';
import { conversationKey } from '../domain/conversation-id.js';
import {
  completePendingToolClear,
  loadedDeferredNames,
  peekPendingToolClear,
  recordCompactionToolSnapshot,
} from '../runtime/deferred-tool-clear.js';

/**
 * Order is significant three times over:
 *
 * 1. **Prompt sections** render in extension order (pi-durable: `agent.extensions` order → their
 *    sections). Ordering puts `identity`'s L0 instructions first, then the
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
  { id: 'swarm', alwaysOn: true },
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
 * 工具没挂在这一轮工具表里时的英文下一步说明（`tool_unavailable` 的 `afterTool` 追加一条 `info` 诊断）。
 * 原句 `Tool <name> is not available` 由 harness 写在 diagnostics 里、原样保留；这句只补「没载入
 * 也可能没被删、先 `tool_search`」两个分支，整段不混中文（诊断块本身就是英文）。
 * 必须走 diagnostics 而不是 `output`：harness 先落 `output`、再把 diagnostics 渲染成末尾的
 * `<harness>` 块，放进 `output` 就会排到原句前面。
 */
export const TOOL_UNAVAILABLE_HINT =
  "Not in this turn's tool list. If it is deferred or MCP, call tool_search and retry next turn. If search finds nothing, it does not exist.";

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
 * (case-insensitive), preferring an exact case-sensitive name match before score and original order,
 * and returning up to `limit` best matches.
 */
export function matchOfferedTools(
  query: string,
  offered: readonly Pick<ToolRegistration, 'name' | 'description'>[],
  limit = 8,
): Array<{ name: string; firstLine: string }> {
  const queryTrimmed = query.trim();
  const needle = queryTrimmed.toLowerCase();
  if (!needle || limit <= 0) return [];
  const tokens = [
    ...new Set(
      needle
        .split(/[\s,.;:!?()[\]{}<>"'`~@#$%^&*+=|/\\，。！？、；：（）【】]+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    ),
  ];

  const scored: Array<{ name: string; firstLine: string; exactCase: boolean; score: number; index: number }> = [];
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
      scored.push({ name: tool.name, firstLine, exactCase: tool.name === queryTrimmed, score, index });
    }
  }
  scored.sort((a, b) => Number(b.exactCase) - Number(a.exactCase) || b.score - a.score || a.index - b.index);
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
    // 压缩后清延迟工具的三步钩子 + `tool_unavailable` 的英文下一步说明，状态见 deferred-tool-clear。
    // 这里的 `beforeCompact` 只记快照、绝不清文档：拒绝/失败不误清。清的动作落在下一次请求前的
    // `beforeRequest`：先用一条 `toolsRemoved` 系统消息把这一轮的工具表摘干净（prepare 已按旧
    // 名单规划、改文档来不及），再提交文档删除已载入名单里对应的名字。
    hooks: [
      ...(search.hooks ?? []),
      hook(CompactionTask, {
        beforeCompact: async (compaction, api, context) => {
          try {
            const doc = await api.snapshot(AgentDoc, api.conversationId, context);
            recordCompactionToolSnapshot(
              conversationKey(api.conversationId),
              compaction.firstKept,
              loadedDeferredNames(doc?.modelTools),
            );
          } catch {
            // 快照读不到就跳过：落地后观察器对不上快照，什么都不清（名单保持不动），
            // 等下一次压缩自己的快照来清。
          }
          return undefined;
        },
      }),
      hook(GenerationTask, {
        beforeRequest: async ({ messages }, api) => {
          const key = conversationKey(api.conversationId);
          // 只有快照对得上才有「待清」；名单由快照给定，这里绝不按当前文档名单全清
          // （压缩期间新搜进来的工具不在快照里，全清会连坐）。
          const names = peekPendingToolClear(key);
          if (names === undefined) return undefined;
          if (names.length === 0) {
            completePendingToolClear(key);
            return undefined;
          }
          const next = [
            ...messages,
            {
              role: 'system' as const,
              content: '',
              toolsRemoved: names.map((name) => ({ name })),
              timestamp: api.now(),
            },
          ];
          try {
            await services.clearLoadedDeferredTools?.(key, names);
            completePendingToolClear(key);
          } catch {
            // 文档没清成：待清留着下一轮请求再试；这一轮的工具表已由 `toolsRemoved` 摘干净。
          }
          return { messages: next };
        },
      }),
      hook(ToolTask, {
        afterTool: async (call, result) => {
          const unavailable = result.diagnostics?.some(
            (diagnostic) =>
              diagnostic.code === 'tool_unavailable' ||
              diagnostic.message === `Tool ${call.name} is not available`,
          );
          if (!unavailable) return result;
          const diagnostics = result.diagnostics ?? [];
          if (diagnostics.some((diagnostic) => diagnostic.message === TOOL_UNAVAILABLE_HINT)) {
            return result;
          }
          // 排在原 error 之后：同一次工具结果的 `<harness>` 块里，先「没有这个工具」，再「下一步」。
          return {
            ...result,
            diagnostics: [
              ...diagnostics,
              { severity: 'info' as const, message: TOOL_UNAVAILABLE_HINT },
            ],
          };
        },
      }),
    ],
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
        const query = typeof args.query === 'string' ? args.query.trim() : '';

        // 精确名快路径：query 去空白后唯一命中某个延迟工具名（先比大小写完全一致，再比不分大小写唯一）时
        // 只载入这 1 个，避免上游 BM25 把名字相近的一串延迟工具一起塞进 modelTools.add。
        // 已在当前工具表里的名字保持原有「已在工具表」提示，不重复载入，也不误挂别的模糊匹配。
        // 读不到 agent（api.agent 抛错）或匹配有歧义时一律回退上游原路径，不改变默认 8 / 上限 12。
        let prefetchedAgent: Awaited<ReturnType<typeof api.agent>> | undefined;
        if (query) {
          try {
            prefetchedAgent = await api.agent(context);
          } catch {
            prefetchedAgent = undefined;
          }
          if (prefetchedAgent) {
            const offered = (prefetchedAgent.tools ?? []).filter((candidate) => candidate.name !== tool.name);
            const deferred = prefetchedAgent.deferred ?? [];
            const needleLower = query.toLowerCase();
            const offeredCi = offered.filter((candidate) => candidate.name.toLowerCase() === needleLower);
            const offeredExact = offeredCi.filter((candidate) => candidate.name === query);
            const deferredCi = deferred.filter((candidate) => candidate.name.toLowerCase() === needleLower);
            const deferredExact = deferredCi.filter((candidate) => candidate.name === query);

            // 先在 offered 与 deferred 两份列表里找大小写完全相等的唯一匹配；
            // 精确匹配均无果、且两份列表合起来仅命中一个大小写变体时，才退回忽略大小写的唯一匹配。
            // 否则（精确重名、多变体或跨列表大小写冲突）回退上游默认路径，避免已加载变体遮住延迟目标。
            let offeredPick: (typeof offered)[number] | undefined;
            let deferredPick: (typeof deferred)[number] | undefined;
            if (offeredExact.length === 1 && deferredExact.length === 0) {
              offeredPick = offeredExact[0];
            } else if (deferredExact.length === 1 && offeredExact.length === 0) {
              deferredPick = deferredExact[0];
            } else if (offeredExact.length === 0 && deferredExact.length === 0) {
              if (offeredCi.length === 1 && deferredCi.length === 0) {
                offeredPick = offeredCi[0];
              } else if (deferredCi.length === 1 && offeredCi.length === 0) {
                deferredPick = deferredCi[0];
              }
            }

            if (offeredPick) {
              // 复用原有 matchOfferedTools 提示文案与列表格式（例如 query='bash' 同时提示 bash 与 remote_bash），
              // 但不走上游 BM25，因此不会把别的模糊匹配延迟工具加进工具表。
              const matches = matchOfferedTools(query, offered, limit);
              if (matches.length > 0) {
                const lines = matches.map((m) => `- ${m.name}: ${m.firstLine}`).join('\n');
                const parts = [
                  `未找到新的延迟工具，但以下工具已在当前可用工具列表中，可直接调用（无需 tool_search）：\n${lines}`,
                ];
                if (WEB_SEARCH_QUERY_RE.test(query)) parts.push(WEB_SEARCH_HINT);
                return {
                  output: [{ type: 'text' as const, text: parts.join('\n\n') }],
                  details: { loaded: [] as string[] },
                };
              }
            }

            if (deferredPick) {
              const firstLine = String(deferredPick.description ?? '')
                .trim()
                .split(/\r?\n/)[0];
              return {
                output: [
                  {
                    type: 'text' as const,
                    text: `Loaded 1 tool. They are available from your next call:\n- ${deferredPick.name}: ${firstLine}`,
                  },
                ],
                details: { loaded: [deferredPick.name] },
                control: { addTools: [deferredPick.name] },
              };
            }
          }
        }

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

        // `api.agent` 会抛错：拿不到当前可用工具列表时保留上游返回，别让一条本来成功的 `result` 跟着丢掉。
        let agent: Awaited<ReturnType<typeof api.agent>> | undefined;
        try {
          agent = prefetchedAgent ?? (await api.agent(context));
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
  add(createSwarmPlugin(services));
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
  // 不在 `PLUGIN_META`：只挂到 `sw:` Swarm 成员会话上。
  add(createSwarmWorkerPlugin(services));
  // 不在 `PLUGIN_META`：只挂到 `swc:` Swarm 协调者独立工作会话上（常驻 swarm 三件套）。
  add(createSwarmCoordinatorPlugin(services));

  return extensions;
}

