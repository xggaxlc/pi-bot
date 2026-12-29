import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';
import { renderPrompt } from '../prompts/render.js';
import {
  SWARM_COORDINATOR_BLOCKED_TOOLS,
  isRoutineWorkerSession,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
  isTaskOrSubagentSession,
} from './session-kind.js';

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
 * 能力清单的单一来源表（P1：表在 `prompts/kernel/capabilities.md`，每个内置工具只写一次）。
 *
 * 格式只有两种行：`## 分类名`，以及 `- 工具名[/工具名…]：说明`。顺序即渲染顺序。
 * 别的行一律报错 —— 写错的表不能悄悄少一类。
 *
 * 运行时由 `renderCapabilityPrompt` 根据实际扩展注册的 `tool.deferred === true` 与 `CapabilityView.omit`
 * 自动分流到「常驻能力清单」和「需要先 tool_search 才可用的工具」，切换延迟属性只需改工具定义本身。
 */
export function parseCapabilityTable(text: string): CapabilityCategory[] {
  const categories: CapabilityCategory[] = [];
  for (const raw of text.split('\n')) {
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

/** 解析后的能力分类（首次调用时读模板，之后复用）。 */
export function capabilityCategories(): CapabilityCategory[] {
  if (!categoriesCache) {
    categoriesCache = parseCapabilityTable(renderPrompt('kernel/capabilities'));
  }
  return categoriesCache;
}

/** Neutralize angle-bracket tags in untrusted/extension tool summaries before embedding inside `<capabilities>`. */
function sanitizeCapabilitySummary(summary: string): string {
  return summary.replace(/</g, '＜').replace(/>/g, '＞');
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
  /** 不进能力清单的工具名；其中不在 `hideOnly` 里的也会从请求体工具表移除（见 `removedToolNamesForView`）。 */
  omit?: ReadonlySet<string>;
  /** `omit` 里只在提示词清单隐藏、仍保留在工具表 / 延迟候选里的工具名（如有参数或条件才拒的工具）。 */
  hideOnly?: ReadonlySet<string>;
  /** 按工具名替换说明（只对单工具条目生效）。 */
  summaries?: Readonly<Record<string, string>>;
}

/**
 * 定时执行会话（`sched:`）的能力清单（D227）：只去掉**代码里确实会拒**的那几个，别的不动。
 *
 * - `spawn_subagent`：`work-subagent.ts` 的 `spawnSubagentRun` 对 `sched:` 直接拒；
 * - `stop_all_work` / `share_workspace`：`bot-comm.ts` / `workspace-share.ts` 只在 Bot 的主对话放行；
 * - `routine_*` 里除 `routine_list` / `routine_history` 外全拒（`schedule.ts` 的 `refuseInRoutineWorker`）；
 * - `assign_task` / `message_task`：`work.ts` 对 `sched:` 直接拒（D230 / D231）。
 */
/**
 * 主对话的 `report_to_user` 只用于挂交互决定卡（非 decision 会在运行时拒绝并引导直接输出回复），
 * 在能力清单里明确收窄成决定卡入口，防止模型把正常答复塞进进展条。
 */
export const DM_SESSION_CAPABILITY_VIEW: CapabilityView = {
  summaries: { report_to_user: '向用户发起交互决定卡（单选/多选/分步拍板）' },
};

export const ROUTINE_SESSION_CAPABILITY_VIEW: CapabilityView = {
  omit: new Set([
    'report_to_user',
    'spawn_subagent',
    'assign_task',
    'message_task',
    'stop_all_work',
    'share_workspace',
    'request_secret',
    'routine_create',
    'routine_update',
    'routine_pause',
    'routine_resume',
    'routine_delete',
    'routine_run_now',
    'routine_cancel_run',
    'ext_inspect',
    'ext_save',
    'ext_test',
    'ext_apply',
    'ext_manage',
    'swarm',
    'swarm_post',
    'swarm_read',
    'swarm_status',
  ]),
  // extensions-mgmt.ts 的 guardSession 只拒 sw: / swc:；sched: 的 ext_* 仅部分受审批约束，不是必被拒 → 只隐藏不移除。
  hideOnly: new Set(['ext_inspect', 'ext_save', 'ext_test', 'ext_apply', 'ext_manage']),
  summaries: { routine_list: renderPrompt('kernel/capabilities-routine-list') },
};

/**
 * 工单会话与分身会话的能力清单（D260）：只去掉**代码里确实会拒**的协作工具，别的不动。
 *
 * 清单省略的工具同时经 `AgentChange.tools.remove` 从请求体移除（omit 减去 hideOnly），执行期守卫原样保留。
 * 旧取舍 D230.3（只在清单省略、工具留在请求体里）已由「直接从请求体移除必被拒工具」取代。
 *
 * - `spawn_subagent` / `assign_task` / `send_message` / `message_task`：工单与分身里一律拒；
 * - `stop_all_work` / `share_workspace`：已在非主对话拒绝（`bot-comm.ts` / `workspace-share.ts`）。
 *
 * 仍保留 `report_to_user`、只读的 `list_tasks` / `get_task` / `list_bots`、取消类、`send_file`、`request_secret`。
 */
export const TASK_OR_SUBAGENT_SESSION_CAPABILITY_VIEW: CapabilityView = {
  omit: new Set([
    'spawn_subagent',
    'assign_task',
    'send_message',
    'message_task',
    'stop_all_work',
    'share_workspace',
    'swarm',
    'swarm_post',
    'swarm_read',
    'swarm_status',
  ]),
};

/**
 * Swarm 协调者工作会话（`swc:`）的能力清单：聚焦 Swarm 编排与消息板协作，
 * 与 ACP `allowedToolsForKind('swarm_coordinator')` 及原生运行时守卫共用 `SWARM_COORDINATOR_BLOCKED_TOOLS`。
 * `report_to_user` 保留，但仅 `kind: 'decision'` 可挂决定卡（其它 kind 由 collab-service 明确拒绝）。
 */
export const SWARM_COORDINATOR_CAPABILITY_VIEW: CapabilityView = {
  summaries: {
    swarm: 'Swarm 协调者：管理当前 Swarm（status / models / add / model / overview / pause / resume / kill / close），本会话自动处理消息板唤醒',
    report_to_user: '仅用于向用户发起交互决定卡（kind: "decision"）',
  },
  omit: SWARM_COORDINATOR_BLOCKED_TOOLS,
};

/** Swarm 成员会话的能力清单：屏蔽外部派单/分身/跟进/定时改动/平台与扩展管理入口，聚焦共享消息板与受控子树协作。 */
export const SWARM_MEMBER_CAPABILITY_VIEW: CapabilityView = {
  summaries: {
    swarm: '成员受限子集：仅允许 status/models/add（按层级分裂下级）/kill（仅自己子树），全局控制归协调者',
  },
  omit: new Set([
    'assign_task',
    'message_task',
    'cancel_task',
    'spawn_subagent',
    'cancel_subagent',
    'send_message',
    'stop_all_work',
    'share_workspace',
    'request_secret',
    'report_to_user',
    'followup_set',
    'followup_cancel',
    'followup_list',
    'routine_create',
    'routine_update',
    'routine_pause',
    'routine_resume',
    'routine_delete',
    'routine_run_now',
    'routine_cancel_run',
    'platform',
    'ext_inspect',
    'ext_save',
    'ext_test',
    'ext_apply',
    'ext_manage',
    // 外部智能体黑盒委派（以用户身份运行、不在 Swarm 面板记账）与全实例共享技能库写入都不允许成员调用；
    // 只读的 `acp_list` 保留。
    'acp_run',
    'skill_promote',
  ]),
};

/** 按会话身份选出与 `buildThreadInstructions` 完全一致的能力视图。 */
export function capabilityViewForThread(thread: { kind: string; taskId?: string }): CapabilityView | undefined {
  if (thread.kind === 'dm') return DM_SESSION_CAPABILITY_VIEW;
  if (thread.kind !== 'task') return undefined;
  if (isRoutineWorkerSession(thread)) return ROUTINE_SESSION_CAPABILITY_VIEW;
  if (isSwarmMemberSession(thread)) return SWARM_MEMBER_CAPABILITY_VIEW;
  if (isSwarmCoordinatorSession(thread)) return SWARM_COORDINATOR_CAPABILITY_VIEW;
  if (isTaskOrSubagentSession(thread)) return TASK_OR_SUBAGENT_SESSION_CAPABILITY_VIEW;
  return undefined;
}

/** 从工具表真正移除的名字：`omit` 减去 `hideOnly`，排序去重（唯一来源是 `omit`，不另写名单）。 */
export function removedToolNamesForView(view: CapabilityView | undefined): string[] {
  if (!view?.omit || view.omit.size === 0) return [];
  const hideOnly = view.hideOnly;
  return [...view.omit].filter((name) => !hideOnly?.has(name)).sort();
}

/** 某类会话需要从请求体工具表移除的名字（主对话返回 `[]`）。 */
export function removedToolNamesForThread(thread: { kind: string; taskId?: string }): string[] {
  return removedToolNamesForView(capabilityViewForThread(thread));
}

/**
 * Generate structured capability prompt lines based on available extensions and tools.
 * Neutral, objective, and automatically splits resident vs deferred tools from the single source table.
 */
export function renderCapabilityPrompt(extensions: readonly Extension[], view: CapabilityView = {}): string {
  const omit = view.omit ?? new Set<string>();
  const residentMap = new Map<string, ToolRegistration>();
  const deferredMap = new Map<string, ToolRegistration>();
  let hasToolSearch = false;

  for (const ext of extensions) {
    for (const tool of ext.tools ?? []) {
      if (!tool?.name) continue;
      if (Array.isArray(tool.callers) && !tool.callers.includes('model')) continue;
      if (tool.name === 'tool_search') hasToolSearch = true;
      if (omit.has(tool.name)) continue;
      if (tool.deferred === true) {
        deferredMap.set(tool.name, tool as ToolRegistration);
      } else {
        residentMap.set(tool.name, tool as ToolRegistration);
      }
    }
  }

  if (residentMap.size === 0 && (!hasToolSearch || deferredMap.size === 0)) return '';

  const coveredResident = new Set<string>();
  const coveredDeferred = new Set<string>();
  const residentCategoryLines: string[] = [];
  const deferredCategoryLines: string[] = [];

  for (const category of capabilityCategories()) {
    const residentItems: string[] = [];
    const deferredEntries: Array<{ names: string[]; summary: string }> = [];

    for (const item of category.items) {
      const residentNames = item.names.filter((name) => residentMap.has(name));
      if (residentNames.length > 0) {
        for (const name of residentNames) coveredResident.add(name);
        const summary = (residentNames.length === 1 ? view.summaries?.[residentNames[0]] : undefined) ?? item.summary;
        residentItems.push(`${residentNames.join('/')}（${summary}）`);
      }

      if (hasToolSearch) {
        const deferredNames = item.names.filter((name) => deferredMap.has(name));
        if (deferredNames.length > 0) {
          for (const name of deferredNames) coveredDeferred.add(name);
          const summary = (deferredNames.length === 1 ? view.summaries?.[deferredNames[0]] : undefined) ?? item.summary;
          deferredEntries.push({ names: deferredNames, summary });
        }
      }
    }

    if (residentItems.length > 0) {
      residentCategoryLines.push(`- ${category.label}：${residentItems.join('、')}`);
    }

    if (hasToolSearch && deferredEntries.length > 0) {
      // 整类没有任何常驻工具（例如 平台管理 / 远程机器执行 / 提醒与跟进 / 联网与检索）时保留简短说明，
      // 以便模型知道该类别能力存在；已有常驻工具在上方铺垫的类别只列工具名以保持紧凑。
      if (residentItems.length === 0) {
        const text = deferredEntries.map((e) => `${e.names.join('/')}（${e.summary}）`).join('、');
        deferredCategoryLines.push(`- ${category.label}：${text}`);
      } else {
        const names = deferredEntries.flatMap((e) => e.names);
        deferredCategoryLines.push(`- ${category.label}：${names.join(' / ')}`);
      }
    }
  }

  // Fallback for resident tools from custom or newly added plugins not yet in preconfigured categories
  const remainingResident = [...residentMap.entries()].filter(([name]) => !coveredResident.has(name));
  if (remainingResident.length > 0) {
    const extraItems = remainingResident.map(([name, tool]) => {
      const summary = sanitizeCapabilitySummary(extractToolSummary(tool.description));
      return summary ? `${name}（${summary}）` : name;
    });
    residentCategoryLines.push(`- 扩展工具：${extraItems.join('、')}`);
  }

  // Fallback for unknown non-MCP deferred tools (MCP servers are surfaced via facts.mcp + footer note)
  if (hasToolSearch) {
    const remainingDeferred = [...deferredMap.keys()].filter(
      (name) => !coveredDeferred.has(name) && !name.startsWith('mcp_'),
    );
    if (remainingDeferred.length > 0) {
      deferredCategoryLines.push(`- 扩展工具：${remainingDeferred.join(' / ')}`);
    }
  }

  if (residentCategoryLines.length === 0 && deferredCategoryLines.length === 0) return '';

  const parts: string[] = [];
  if (residentCategoryLines.length > 0) {
    parts.push(renderPrompt('kernel/capabilities-header'), ...residentCategoryLines);
  }
  if (hasToolSearch && deferredCategoryLines.length > 0) {
    parts.push(renderPrompt('kernel/capabilities-deferred', { deferred: { lines: deferredCategoryLines.join('\n') } }));
  }

  return parts.join('\n');
}
