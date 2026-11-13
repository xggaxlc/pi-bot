import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';
import { renderPrompt } from '../prompts/render.js';

export interface ToolCapabilityItem {
  /** Single tool name or multiple tool names grouped together (e.g. ['read', 'write', 'edit']) */
  names: string[];
  /** Short concise summary of what this tool or tool group does */
  summary: string;
}

export interface CapabilityCategory {
  id: string;
  label: string;
  items: ToolCapabilityItem[];
}

/**
 * Predefined capability categories and their standard tool groupings.
 * Ordered to provide a logical, consistent overview of capabilities.
 */
export const CAPABILITY_CATEGORIES: CapabilityCategory[] = [
  {
    id: 'platform-management',
    label: '平台管理',
    items: [
      { names: ['platform'], summary: '平台配置与管理（Bot、分组与模型）' },
    ],
  },
  {
    id: 'task-collaboration',
    label: '任务协作',
    items: [
      { names: ['assign_task'], summary: '派发正式任务，在对方的任务会话里执行并自动回执' },
      { names: ['message_task'], summary: '向进行中的任务会话补话或改需求' },
      { names: ['cancel_task'], summary: '中止任务及其任务会话' },
    ],
  },
  {
    id: 'background-execution',
    label: '私有分身',
    items: [
      { names: ['spawn_subagent'], summary: '在当前会话名下开一个私有分身，跑完自动回投' },
      { names: ['cancel_subagent'], summary: '中止一个自己的私有分身' },
    ],
  },
  {
    id: 'scheduled-tasks',
    label: '定时任务',
    // S-g：9 个 `routine_*` 里只有 `routine_list` 常驻，其余 `deferred`（P-d 那条延迟机制）。这里只写常驻的那个：
    // 延迟的名字写进提示词就是让模型去调一个当轮没有的工具（`test/prompt-resident-tools.test.ts` 会挂）。
    items: [
      { names: ['routine_list'], summary: '列出属于你自己的定时计划；新建 / 改 / 触发先 tool_search' },
      // D220：只在定时任务的执行会话（`sched:`）里提供，别的会话请求体里没有它，所以这一项只在那里出现。
      { names: ['routine_complete'], summary: '结束本次定时执行：说明要不要找主对话，附一句结论' },
    ],
  },
  {
    id: 'code-and-engineering',
    label: '代码与工程',
    items: [
      { names: ['bash'], summary: '执行 shell 命令' },
      { names: ['read', 'write', 'edit'], summary: '文件读写与精确替换' },
      { names: ['list_dir'], summary: '列出目录树' },
    ],
  },
  {
    id: 'remote-execution',
    label: '远程机器执行',
    items: [
      { names: ['remote_bash'], summary: '在远程服务器执行 shell 命令' },
    ],
  },
  {
    id: 'memory-and-knowledge',
    label: '记忆与知识',
    items: [
      { names: ['memory'], summary: '读写当前 Bot 长期记忆事实' },
      { names: ['memory_files'], summary: '读写主题记忆文件' },
      { names: ['memory_search'], summary: '语义与全文检索历史对话及记忆文件' },
      { names: ['session_read'], summary: '翻阅会话历史细节' },
    ],
  },
  {
    id: 'task-board-and-comm',
    label: '任务看板与协作',
    items: [
      { names: ['get_task', 'list_tasks'], summary: '查看任务状态与进度' },
      { names: ['send_message'], summary: '发送普通即时消息给同伴' },
      { names: ['send_file'], summary: '向当前会话投递一个文件（图片可预览，其它可下载）' },
      { names: ['report_to_user'], summary: '向用户推送进度简报' },
      { names: ['list_bots'], summary: '查看可协作的 Bot 列表' },
    ],
  },
  {
    id: 'skills',
    label: '技能扩展',
    items: [
      { names: ['skill_list', 'skill_read'], summary: '查看与加载特定技能说明' },
    ],
  },
  {
    id: 'web',
    label: '联网与检索',
    items: [
      { names: ['web_search'], summary: '联网搜索' },
      { names: ['web_fetch'], summary: '抓取网页纯文本内容' },
    ],
  },
  {
    id: 'todo',
    label: '待办管理',
    items: [
      { names: ['todo_write', 'todo_read'], summary: '查看与更新会话待办事项' },
    ],
  },
];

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
 * `assign_task` **不在这里**：代码不拒（D121，回执改投 DM），只由提示词要求定时执行别派活（D227）。
 */
export const ROUTINE_SESSION_CAPABILITY_VIEW: CapabilityView = {
  omit: new Set([
    'spawn_subagent',
    'stop_all_work',
    'routine_create',
    'routine_update',
    'routine_pause',
    'routine_resume',
    'routine_delete',
    'routine_run_now',
    'routine_cancel_run',
  ]),
  summaries: { routine_list: '只读查看你自己的定时计划；这里不能新建、修改或触发' },
};

/**
 * Generate structured capability prompt lines based on available extensions and tools.
 * Neutral, objective, and automatically updates as extensions/tools change.
 *
 * **`deferred` 的工具不进这份清单（P-d）**：它们不在当轮请求里，名字写在这里就是让模型去调一个它没有的工具。
 * 清单只列**当轮真的提供**的那一档；延迟的那一档由 `tool_search` 自己介绍（`prompts/kernel/rigid.md` 里那句）。
 */
export function renderCapabilityPrompt(extensions: readonly Extension[], view: CapabilityView = {}): string {
  const omit = view.omit ?? new Set<string>();
  const toolMap = new Map<string, ToolRegistration>();
  for (const ext of extensions) {
    for (const tool of ext.tools ?? []) {
      if (tool && tool.name && tool.deferred !== true && !omit.has(tool.name)) {
        toolMap.set(tool.name, tool as ToolRegistration);
      }
    }
  }

  if (toolMap.size === 0) return '';

  const coveredTools = new Set<string>();
  const categoryLines: string[] = [];

  for (const category of CAPABILITY_CATEGORIES) {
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

  return [renderPrompt('kernel/capabilities-header'), ...categoryLines].join('\n');
}
