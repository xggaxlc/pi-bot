import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';
import { renderPrompt } from '../prompts/render.js';

export interface ToolCapabilityItem {
  /** Single tool name or multiple tool names grouped together (e.g. ['read', 'write', 'edit']) */
  names: string[];
  /** Short concise summary of what this tool or tool group does */
  summary: string;
}

export interface CapabilityCategory {
  label: string;
  items: ToolCapabilityItem[];
}

/**
 * 将 `prompts/kernel/capabilities.md` 切分成常驻分类表与延迟工具索引（D241）。
 * 以 `## 需要先` 为界：前面为常驻能力分类表，后面为延迟工具索引块。
 */
export function splitCapabilitiesDocument(text: string): { resident: string; deferred: string } {
  const deferredIndex = text.search(/^## 需要先/m);
  if (deferredIndex === -1) {
    return { resident: text, deferred: '' };
  }
  return {
    resident: text.slice(0, deferredIndex).trimEnd(),
    deferred: text.slice(deferredIndex).trim(),
  };
}

/**
 * 能力清单的分类与说明（P1：表本身在 `prompts/kernel/capabilities.md`，这里只解析）。
 *
 * 格式只有两种行：`## 分类名`，以及 `- 工具名[/工具名…]：说明`（一组工具共用一句说明）。顺序就是清单顺序。
 * 别的行一律报错 —— 写错的表不能悄悄少一类。
 *
 * 两条约束仍然有效（原先写在 TS 表里的注释）：
 * - S-g：9 个 `routine_*` 里只有 `routine_list` 常驻，表里只写它；延迟的名字写进提示词就是让模型去调一个当轮
 *   没有的工具（`test/prompt-resident-tools.test.ts` 会挂）。
 * - D220：`routine_complete` 只在 `sched:` 执行会话的请求体里，所以那一项只在那里出现。
 * - D241：延迟工具索引在文档末尾独立成节，不进分类解析表，由 `renderCapabilityPrompt` 单独按可用扩展过滤拼接。
 */
export function parseCapabilityTable(text: string): CapabilityCategory[] {
  const { resident } = splitCapabilitiesDocument(text);
  const categories: CapabilityCategory[] = [];
  for (const raw of resident.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^## (.+)$/.exec(line);
    if (heading) {
      categories.push({ label: heading[1]!.trim(), items: [] });
      continue;
    }
    const item = /^- ([a-z0-9_]+(?:\/[a-z0-9_]+)*)：(.+)$/.exec(line);
    const current = categories[categories.length - 1];
    if (!item || !current) throw new Error(`prompts/kernel/capabilities.md 有一行看不懂：${JSON.stringify(raw)}`);
    current.items.push({ names: item[1]!.split('/'), summary: item[2]!.trim() });
  }
  return categories;
}

let categoriesCache: CapabilityCategory[] | undefined;
let deferredPromptCache: string | undefined;

/** 解析后的能力分类（首次调用时读模板，之后复用）。 */
export function capabilityCategories(): CapabilityCategory[] {
  if (!categoriesCache) {
    const { resident } = splitCapabilitiesDocument(renderPrompt('kernel/capabilities'));
    categoriesCache = parseCapabilityTable(resident);
  }
  return categoriesCache;
}

/** 延迟工具索引说明模板（D241：列出 21 个内置延迟工具名与极简说明，告知模型须先 tool_search）。 */
export function rawDeferredCapabilitiesPrompt(): string {
  if (deferredPromptCache === undefined) {
    const { deferred } = splitCapabilitiesDocument(renderPrompt('kernel/capabilities'));
    deferredPromptCache = deferred;
  }
  return deferredPromptCache;
}

/**
 * Extract a concise summary from an unknown tool's description.
 */
export function extractToolSummary(description?: string): string {
  if (!description) return '';
  const firstLine = description.split('\n')[0]?.trim() ?? '';
  if (!firstLine) return '';
  // Split on Chinese or English sentence boundary if present
  const match = firstLine.match(/^([^。；;.]+)/);
  let summary = (match ? match[1] : firstLine).trim();
  if (summary.length > 50) {
    summary = `${summary.slice(0, 47)}…`;
  }
  return summary;
}

/**
 * The one paragraph that has to be literally true on every deployment: which directory holds the platform's own
 * state and is therefore off limits unless the user says otherwise.
 *
 * `dataDir` is a parameter instead of `PATHS.data` on purpose: importing `config.ts` here would resolve `PATHS` at
 * module load and throw under `PI_BOT_TEST=1` without a data dir, taking out every test that imports this module for
 * its pure formatting (`test/capability-prompt.test.ts` does). The caller owns the path — `instructionsFor` passes
 * `PATHS.data`. It used to be the literal `~/.pi-bot`, which is a lie whenever `PI_BOT_DATA` points elsewhere.
 */
export function rigidBehaviorGuidelines(dataDir: string): string {
  // 固定句在 `prompts/kernel/rigid.md`（T-d §1.1 #18）：目录仍由调用方给，渲染器不 import `config.ts`。
  return renderPrompt('kernel/rigid', { paths: { data: dataDir } });
}

/** 某一类会话对能力清单的改写：去掉在那里一定会被拒的工具，或换一句更准确的说明。 */
export interface CapabilityView {
  /** 不进清单的工具名（请求体里仍可能有它，但在这类会话里调用必被拒）。 */
  omit?: ReadonlySet<string>;
  /** 按工具名替换说明（只对单工具条目生效）。 */
  summaries?: Readonly<Record<string, string>>;
}

/**
 * 定时执行会话（`sched:`）的能力清单（D227）：只去掉**代码里确实会拒**的那几个，别的不动。
 *
 * - `spawn_subagent`：`work-subagent.ts` 的 `spawnSubagentRun` 对 `sched:` 直接拒；
 * - `stop_all_work`：`bot-comm.ts` 只在 Bot 的 DM 放行；
 * - `routine_*` 里除 `routine_list` / `routine_history` 外全拒（`schedule.ts` 的 `refuseInRoutineWorker`）——
 *   它们本来就是 `deferred`、不进清单，列在这里是为了将来谁把其中一个改成常驻时也不会被点名。
 *
 * - `assign_task`：`work.ts` 的 `assignTask` 对 `sched:` 直接拒（D230，取代 D121 的「允许、回执改投 DM」）；
 * - `message_task`：`work.ts` 的 `messageTask` 对 `sched:` 直接拒（D231）——补话和「轮次上限后继续」都会让活跑出这次运行。
 *   它和 `routine_*` 一样是 `deferred`，现在本来就不进清单；列在这里同样是防将来改成常驻。
 */
export const ROUTINE_SESSION_CAPABILITY_VIEW: CapabilityView = {
  omit: new Set([
    'spawn_subagent',
    'assign_task',
    'message_task',
    'stop_all_work',
    'request_secret',
    'routine_create',
    'routine_update',
    'routine_pause',
    'routine_resume',
    'routine_delete',
    'routine_run_now',
    'routine_cancel_run',
  ]),
  summaries: { routine_list: renderPrompt('kernel/capabilities-routine-list') },
};

/**
 * Generate structured capability prompt lines based on available extensions and tools.
 * Neutral, objective, and automatically updates as extensions/tools change.
 *
 * **`deferred` 的工具不进常驻分类清单（P-d）**：它们不在当轮请求里。
 * D241：当本会话具备 `tool_search` 能力时，在能力清单末尾拼接延迟工具索引节，告知模型有哪些延迟工具可搜。
 * 延迟工具行会随启用的插件动态过滤（未启用的插件对应的延迟工具不展示）。
 */
export function renderCapabilityPrompt(extensions: readonly Extension[], view: CapabilityView = {}): string {
  const omit = view.omit ?? new Set<string>();
  const toolMap = new Map<string, ToolRegistration>();
  const allToolNames = new Set<string>();
  let hasToolSearch = false;

  for (const ext of extensions) {
    for (const tool of ext.tools ?? []) {
      if (tool && tool.name) {
        if (!omit.has(tool.name)) {
          allToolNames.add(tool.name);
        }
        if (tool.name === 'tool_search') {
          hasToolSearch = true;
        }
        if (tool.deferred !== true && !omit.has(tool.name)) {
          toolMap.set(tool.name, tool as ToolRegistration);
        }
      }
    }
  }

  if (toolMap.size === 0) return '';

  const coveredTools = new Set<string>();
  const categoryLines: string[] = [];

  for (const category of capabilityCategories()) {
    const renderedItems: string[] = [];
    for (const item of category.items) {
      const available = item.names.filter((name) => toolMap.has(name));
      if (available.length > 0) {
        for (const name of available) coveredTools.add(name);
        const summary = (available.length === 1 ? view.summaries?.[available[0]] : undefined) ?? item.summary;
        renderedItems.push(`${available.join('/')}（${summary}）`);
      }
    }
    if (renderedItems.length > 0) {
      categoryLines.push(`- ${category.label}：${renderedItems.join('、')}`);
    }
  }

  // Fallback for tools from custom or newly added plugins not yet in preconfigured categories
  const remainingTools = [...toolMap.entries()].filter(([name]) => !coveredTools.has(name));
  if (remainingTools.length > 0) {
    const extraItems = remainingTools.map(([name, tool]) => {
      const summary = extractToolSummary(tool.description);
      return summary ? `${name}（${summary}）` : name;
    });
    categoryLines.push(`- 扩展工具：${extraItems.join('、')}`);
  }

  if (categoryLines.length === 0) return '';

  const parts = [renderPrompt('kernel/capabilities-header'), ...categoryLines];

  // D241：若具备 tool_search 能力，追加延迟工具索引
  if (hasToolSearch) {
    const rawDeferred = rawDeferredCapabilitiesPrompt();
    if (rawDeferred) {
      const deferredLines = rawDeferred.split('\n');
      const filteredLines: string[] = [];
      let headerLine = '';
      let footerLine = '';

      for (const line of deferredLines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith('## ')) {
          headerLine = trimmed;
          continue;
        }
        if (trimmed.startsWith('- ')) {
          // 提取该行点名的所有英文工具标识符
          const toolMatches = trimmed.match(/[a-z0-9_]{3,}/g) ?? [];
          const hasAny = toolMatches.some((name) => allToolNames.has(name));
          if (hasAny) {
            filteredLines.push(trimmed);
          }
          continue;
        }
        // 非列表行作为补充说明（如 MCP 提示）
        footerLine = trimmed;
      }

      if (filteredLines.length > 0) {
        const deferredBlock = [headerLine, ...filteredLines];
        if (footerLine) deferredBlock.push(footerLine);
        parts.push(deferredBlock.join('\n'));
      }
    }
  }

  return parts.join('\n');
}
