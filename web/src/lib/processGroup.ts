import type { LiveNestedToolProgress, ThreadEntry, ThreadNestedCall } from '../types';
import { isDispatchToolEntry } from './dispatchCollapse';
import { entryHasThinking } from './entryThinking';
import { toolArgsEqual } from './toolArgsJson';

/**
 * 内部工具名 → 面向用户的简短中文标签。**界面不显示工具原名**（用语约定：不对用户报工具名），
 * 所以注册表里的每个工具都要有一行；`test/web-tool-labels.test.ts` 拿真注册表核对，新加工具忘了这里会红。
 * 原名只在开发者看得到的地方出现（详情里的参数 / 输出原文）。
 */
export const TOOL_LABELS: Readonly<Record<string, string>> = {
  // 终端与文件
  bash: '执行本地命令',
  powershell: '执行本地命令',
  remote_bash: '执行远程命令',
  env_list: '查看远程环境',
  read: '读取文件',
  read_file: '读取文件',
  write: '写入文件',
  edit: '编辑文件',
  list_dir: '浏览目录',
  grep: '搜索代码',
  glob: '查找文件',
  // 联网
  web_search: '搜索网页',
  web_fetch: '抓取网页',
  // 记忆与历史
  memory: '读写记忆',
  memory_files: '读写记忆文件',
  memory_search: '搜索记忆',
  session_read: '查看历史会话',
  // 待办与技能
  todo_write: '更新待办清单',
  todo_update: '调整待办状态',
  todo_read: '查看待办清单',
  skill_list: '查看技能',
  skill_read: '读取技能',
  skill_save: '保存技能',
  skill_promote: '共享技能',
  tool_search: '查找可用工具',
  codemode: '运行编排脚本',
  'pi.codemode.models.classify': '调用分类模型',
  'pi.codemode.models.generateImages': '调用生图模型',
  platform: '管理平台资源',
  // 协作：任务、分身、传话
  assign_task: '派发任务',
  message_task: '补充任务要求',
  cancel_task: '取消任务',
  stop_all_work: '全部停止',
  list_tasks: '查看任务列表',
  get_task: '查看任务详情',
  spawn_subagent: '启动分身',
  cancel_subagent: '停止分身',
  send_message: '向 Bot 发消息',
  send_file: '发送文件',
  request_secret: '请求安全凭据',
  list_secrets: '查看已保存凭据',
  report_to_user: '向用户汇报',
  share_workspace: '分享工作区',
  list_bots: '查看 Bot 列表',
  // 定时任务
  routine_list: '查看定时任务',
  routine_create: '新建定时任务',
  routine_update: '修改定时任务',
  routine_pause: '暂停定时任务',
  routine_resume: '恢复定时任务',
  routine_delete: '删除定时任务',
  routine_run_now: '立即执行定时任务',
  routine_cancel_run: '取消定时任务运行',
  routine_history: '查看定时任务记录',
  routine_complete: '定时任务收尾汇报',
  // 会话跟进提醒
  followup_set: '设置跟进提醒',
  followup_cancel: '取消跟进提醒',
  followup_list: '查看跟进提醒',
  // 功能扩展
  ext_inspect: '查看功能扩展',
  ext_save: '保存扩展草稿',
  ext_test: '测试功能扩展',
  ext_apply: '启用功能扩展',
  ext_manage: '管理功能扩展',

  // 外部 ACP 智能体（acp_run 只用于跨智能体委派；acp_* 别名用于直聊外部智能体自身的内置步骤）
  acp_list: '查看外部智能体',
  acp_run: '委派外部智能体',
  acp_step: '执行智能体步骤',
  acp_plan: '更新执行步骤',
  acp_ask: '向用户确认',
  acp_subagent: '调用子智能体',
  acp_delete: '删除文件',
  acp_move: '移动文件',
  acp_switch_mode: '切换运行模式',
};

const MEMORY_ACTION_LABELS: Readonly<Record<string, string>> = {
  view: '查看记忆',
  add: '写入记忆',
  replace: '更新记忆',
  remove: '删除记忆',
};

const MEMORY_FILE_COMMAND_LABELS: Readonly<Record<string, string>> = {
  view: '读取记忆文件',
  create: '新建记忆文件',
  str_replace: '编辑记忆文件',
  insert: '编辑记忆文件',
  delete: '删除记忆文件',
  rename: '重命名记忆文件',
};

const MESSAGE_TASK_MODE_LABELS: Readonly<Record<string, string>> = {
  steer: '调整任务方向',
  followUp: '向任务发消息',
  interrupt: '打断并重派任务',
};

const REPORT_KIND_LABELS: Readonly<Record<string, string>> = {
  progress: '汇报进展',
  result: '汇报阶段结果',
  decision: '发起决策确认',
  blocked: '上报阻塞问题',
  plan_change: '说明计划变更',
};

const TODO_UPDATE_ACTION_LABELS: Readonly<Record<string, string>> = {
  start: '开始待办事项',
  complete: '完成待办事项',
  pending: '退回待办事项',
  add: '新增待办事项',
  remove: '删除待办事项',
  clear_completed: '清理已完成待办',
  clear: '清空待办清单',
};

const PLATFORM_ACTION_LABELS: Readonly<Record<string, string>> = {
  'bots.list': '查看 Bot 列表',
  'bots.get': '查看 Bot 配置',
  'bots.create': '创建 Bot',
  'bots.update': '修改 Bot 配置',
  'bots.delete': '删除 Bot',
  'bots.clone': '克隆 Bot',
  'groups.list': '查看分组列表',
  'groups.create': '创建分组',
  'groups.update': '修改分组',
  'groups.delete': '删除分组',
  'templates.list': '查看 Bot 模板',
  'models.list': '查看可用模型',
};

const ROUTINE_SCHEDULE_FIELDS = new Set([
  'title',
  'prompt',
  'kind',
  'cronExpr',
  'every',
  'at',
  'timezone',
  'deleteAfterRun',
  'context',
  'deliver',
]);

function strArg(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  return typeof val === 'string' ? val.trim() : '';
}

const CONTEXTUAL_TOOL_LABELS: Readonly<Record<string, (args: Record<string, unknown>) => string | undefined>> = {
  spawn_subagent: (args) => (strArg(args, 'continueId') ? '给分身发消息' : '启动分身'),
  memory: (args) => MEMORY_ACTION_LABELS[strArg(args, 'action').toLowerCase()],
  memory_files: (args) => MEMORY_FILE_COMMAND_LABELS[strArg(args, 'command').toLowerCase()],
  message_task: (args) => MESSAGE_TASK_MODE_LABELS[strArg(args, 'mode')],
  report_to_user: (args) => REPORT_KIND_LABELS[strArg(args, 'kind').toLowerCase()],
  todo_update: (args) => TODO_UPDATE_ACTION_LABELS[strArg(args, 'action').toLowerCase()],
  platform: (args) => PLATFORM_ACTION_LABELS[strArg(args, 'action')],
  ext_manage: (args) => {
    if (args.uninstall === true) return '卸载功能扩展';
    if (args.enabled === true) return '启用功能扩展';
    if (args.enabled === false) return '停用功能扩展';
    if (args.config !== undefined) return '更新扩展配置';
    return undefined;
  },
  routine_update: (args) => {
    if (typeof args.enabled !== 'boolean') return undefined;
    const hasOtherChanges = Object.entries(args).some(
      ([k, v]) => ROUTINE_SCHEDULE_FIELDS.has(k) && v !== undefined,
    );
    if (hasOtherChanges) return undefined;
    return args.enabled ? '启用定时任务' : '停用定时任务';
  },
};

/** MCP 工具的注册名是 `mcp_<服务>_<工具>`（`src/plugins/mcp.ts` 的 `sanitizeMcpToolName`），统一叫外部工具。 */
const MCP_PREFIX = 'mcp_';
/** 功能扩展动态工具的注册名是 `ext__<id>__<tool>`（`src/domain/extensions-manifest.ts`），统一叫扩展工具。 */
const EXT_PREFIX = 'ext__';

/** 将内部工具名（及可选入参）映射为面向用户的简短中文标签；不认识的工具统一叫「工具调用」，不露原名。 */
export function getToolLabel(toolName?: string, toolArgs?: Record<string, unknown>): string {
  if (!toolName) return '工具调用';
  if (toolArgs && Object.prototype.hasOwnProperty.call(CONTEXTUAL_TOOL_LABELS, toolName)) {
    const refined = CONTEXTUAL_TOOL_LABELS[toolName]!(toolArgs);
    if (refined) return refined;
  }
  if (Object.prototype.hasOwnProperty.call(TOOL_LABELS, toolName)) return TOOL_LABELS[toolName]!;
  if (toolName.startsWith(MCP_PREFIX)) return '外部工具调用';
  if (toolName.startsWith(EXT_PREFIX)) return '扩展工具调用';
  return '工具调用';
}

export interface ProcessNestedToolItem {
  key: string;
  name: string;
  args?: string;
  status: 'pending' | 'running' | 'done' | 'error';
  durationMs?: number;
  error?: string;
}

export interface ProcessGroupItem {
  key: string;
  kind: 'thinking' | 'tool';
  toolName?: string;
  text: string;
  /** 正文未随窗下发时按需拉取所需的条目 / 会话定位（D264）。 */
  entryId?: string;
  conversationId?: string;
  thinkingChars?: number;
  textChars?: number;
  toolArgs?: Record<string, unknown>;
  /** 超长入参被列表投影省略时随附的轻量预览字段（只用于标签细化与单行摘要，绝不当完整参数展示）。 */
  toolArgsPreview?: Record<string, unknown>;
  toolArgsChars?: number;
  /** 手里这份 `toolArgs` 只是截断预览（实时行）：不能当完整参数展示/复制，需 `/content` 补拉。 */
  toolArgsTruncated?: boolean;
  failed?: boolean;
  /** 进行中条目的实时状态；已落库条目省略此字段，视为已完成。 */
  status?: 'pending' | 'running' | 'done';
  /** 该步骤的耗时（毫秒，单调时钟测量）。 */
  durationMs?: number;
  /** 该步骤的开始墙钟时间戳（毫秒，仅用于合并并行调用的重叠区间）。 */
  startedAt?: number;
  /** `codemode` 等容器工具内部的嵌套工具调用步骤。 */
  nestedTools?: readonly ProcessNestedToolItem[];
}

export interface ProcessGroupView {
  id: string;
  items: ProcessGroupItem[];
  thinkingCount: number;
  toolCount: number;
  failedCount: number;
  /** 去重后的工具显示名列表（保持首次出现顺序），用于折叠摘要预览。 */
  toolLabels: string[];
  /** 当前组是否仍处于未出正文/仍在执行的活跃回合中。 */
  live?: boolean;
  /** 过程组内已完成步骤的合并耗时（毫秒，并行重叠区间已去重）。 */
  durationMs?: number;
}

/** 格式化过程步骤耗时：`320ms` / `4.7s` / `1m 23s` / `1h 2m`。 */
export function formatProcessDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/**
 * 汇总过程组内各步骤的耗时：带 `startedAt` 的步骤按时间区间求并集（避免并行工具重复叠加、
 * 同时跳过人工审批等待或重启间隙），无 `startedAt` 的步骤直接累加 `durationMs`。
 */
export function computeProcessGroupDurationMs(items: readonly ProcessGroupItem[]): number | undefined {
  const intervals: Array<[number, number]> = [];
  let unplacedMs = 0;
  let hasAny = false;

  for (const item of items) {
    const d = item.durationMs;
    if (typeof d !== 'number' || !Number.isFinite(d) || d < 0) continue;
    hasAny = true;
    if (typeof item.startedAt === 'number' && Number.isFinite(item.startedAt) && item.startedAt > 0) {
      intervals.push([item.startedAt, item.startedAt + d]);
    } else {
      unplacedMs += d;
    }
  }

  if (!hasAny) return undefined;

  let mergedMs = 0;
  if (intervals.length > 0) {
    intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let [curStart, curEnd] = intervals[0]!;
    for (let i = 1; i < intervals.length; i += 1) {
      const [nextStart, nextEnd] = intervals[i]!;
      if (nextStart <= curEnd) {
        if (nextEnd > curEnd) curEnd = nextEnd;
      } else {
        mergedMs += curEnd - curStart;
        curStart = nextStart;
        curEnd = nextEnd;
      }
    }
    mergedMs += curEnd - curStart;
  }

  return Math.round(mergedMs + unplacedMs);
}

export interface LiveToolProgress {
  callId: string;
  name: string;
  status: string;
  output?: string;
  args?: Record<string, unknown>;
  /** `args` 是截断预览（服务端裁剪过），完整参数要按需补拉。 */
  argsTruncated?: boolean;
  /** 完整参数的序列化长度，用于「共 N 字符」提示。 */
  argsChars?: number;
  entryId?: string;
}

export interface ProcessGroupLayout {
  anchors: Map<number, ProcessGroupView>;
  hidden: Set<number>;
}

/**
 * 判断某条 entry 是否属于「纯中间过程」（非派单的工具调用，或只有思考、没有正文的 assistant 回合）。
 * 这类条目在时间线上会被合并成单个可折叠的 `ProcessGroupView`，避免刷屏和重复头像气泡。
 */
export function isStandaloneProcessEntry(
  entry: ThreadEntry,
  options: { showThinking: boolean; showTools: boolean },
): boolean {
  if (entry.role === 'tool') {
    if (isDispatchToolEntry(entry)) return false;
    return options.showTools;
  }

  if (entry.role === 'assistant') {
    if (!options.showThinking) return false;
    if (entry.error) return false;
    if (entry.attachments && entry.attachments.length > 0) return false;
    if (entry.text.trim().length > 0) return false;
    return entryHasThinking(entry);
  }

  return false;
}

function isInvisibleProcessBridge(entry: ThreadEntry): boolean {
  if (entry.role !== 'assistant') return false;
  if (entry.error) return false;
  if (entry.attachments && entry.attachments.length > 0) return false;
  if ((entry.text ?? '').trim().length > 0) return false;
  return !entryHasThinking(entry);
}

/**
 * `send_file` 执行期间会先把 `app.bot-file`（图片/文件与 caption）写进会话，返回时才落库 `toolResult`；
 * 直接按 `seq` 渲染会导致「图片 → caption 正文 → 孤立的『发送文件 完成』卡片」，把图和命令拆成两截。
 *
 * 展示层将紧随 `bot-file` 之后且未失败的 `send_file` 工具结果前移到该组 `bot-file` 之前：
 * - 前面已有思考/工具过程时，自然并入同一个 `ProcessStepGroup`；
 * - 前面没有其它过程时，直接紧贴在投递的文件/图片上方，不再被正文隔开；
 * - 失败的 `send_file` 与已删/过期的 `bot-file` 不做前移。
 *
 * 只重排引用数组，不修改任何 entry 对象（`ChatEntryRow` 的 memo 与 `seq` 游标同步均不受影响）。
 */
const TOOL_ARTIFACT_ROLES: Readonly<Record<string, ThreadEntry['role']>> = {
  send_file: 'bot-file',
  report_to_user: 'work-progress',
  request_secret: 'secret-request',
};

function isAlignableWorkProgress(entry: ThreadEntry): boolean {
  if (entry.role !== 'work-progress') return false;
  const workId = (entry.workId ?? '').trim();
  if (!workId || workId.startsWith('dm:')) return true;
  return (entry.conversationId ?? '').startsWith('sched:');
}

function progressScope(entry: ThreadEntry): string {
  return entry.workId && !entry.workId.startsWith('dm:') ? entry.workId : '';
}

/**
 * 把工具执行期间先发出的产物消息对齐到工具结果后面显示（或者把工具结果挪到产物之前），
 * 让 `send_file` / `report_to_user` / `request_secret` 的 tool_result 与当前轮其它工具合并进同一条过程组，
 * 不至于在卡片下方再冒出孤立的「已完成 1 次操作」与重复头像。
 */
export function alignSendFileEntries<T extends ThreadEntry>(entries: readonly T[]): T[] {
  if (entries.length < 2) return entries.slice();
  const result: T[] = [];
  for (const entry of entries) {
    const targetRole =
      entry.role === 'tool' && !entry.failed && entry.toolName
        ? TOOL_ARTIFACT_ROLES[entry.toolName]
        : undefined;
    if (targetRole) {
      let pos = result.length;
      let seenArtifact = false;
      let targetScope: string | null = null;
      while (pos > 0) {
        const prev = result[pos - 1]!;
        if (prev.role === targetRole) {
          if (targetRole === 'work-progress') {
            if (!isAlignableWorkProgress(prev)) break;
            const scope = progressScope(prev);
            if (targetScope === null) targetScope = scope;
            else if (scope !== targetScope) break;
          }
          seenArtifact = true;
          pos -= 1;
          continue;
        }
        if (isInvisibleProcessBridge(prev)) {
          pos -= 1;
          continue;
        }
        break;
      }
      if (seenArtifact) {
        // 停在前方的纯空 tool-call assistant 之后、第一个目标产物之前，保留原相邻关系。
        while (pos < result.length && result[pos]!.role !== targetRole) {
          pos += 1;
        }
        result.splice(pos, 0, entry);
        continue;
      }
    }
    result.push(entry);
  }
  return result;
}

/**
 * 这一行在当前开关下本来就不画（`ChatEntryRow` 返回 null）：关掉工具时的非派单工具结果，
 * 以及没有正文、没有附件、没有错误、（按当前开关）也没有可显示思考的 assistant 回合（常见于只发工具调用的那一轮）。
 * 这类行对时间线不可见，不能把一个过程组从中间切成两段，所以聚合时当作「透明」跳过。
 */
function isInvisibleEntry(
  entry: ThreadEntry,
  options: { showThinking: boolean; showTools: boolean },
): boolean {
  if (entry.role === 'tool') return !isDispatchToolEntry(entry) && !options.showTools;
  if (entry.role !== 'assistant') return false;
  if (entry.error) return false;
  if (entry.attachments && entry.attachments.length > 0) return false;
  // 只有空白的正文等于没有正文（D220，与 `shouldRenderChatEntry` 同一条口径）。
  if ((entry.text ?? '').trim().length > 0) return false;
  return !(options.showThinking && entryHasThinking(entry));
}

function formatNestedArgs(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

function mapPersistedNestedCalls(
  keyPrefix: string,
  calls?: readonly ThreadNestedCall[],
): ProcessNestedToolItem[] | undefined {
  if (!calls || calls.length === 0) return undefined;
  return calls.map((call, idx) => ({
    key: `${keyPrefix}-nested-${idx}`,
    name: call.name,
    args: formatNestedArgs(call.args),
    status:
      call.error || call.status === 'error' || call.status === 'cancelled'
        ? 'error'
        : call.status === 'running'
          ? 'running'
          : 'done',
    durationMs: call.durationMs,
    error: call.error ?? (call.status === 'cancelled' ? '已取消' : undefined),
  }));
}

function toProcessItem(entry: ThreadEntry, index: number): ProcessGroupItem {
  const key = entry.id ? `${entry.id}:${entry.seq ?? index}` : `proc-${index}`;
  const startedAt =
    typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) && entry.startedAt > 0
      ? entry.startedAt
      : undefined;
  if (entry.role === 'tool') {
    const durationMs =
      typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && entry.durationMs >= 0
        ? entry.durationMs
        : undefined;
    return {
      key,
      kind: 'tool',
      toolName: entry.toolName,
      text: entry.text,
      entryId: entry.id,
      ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
      ...(typeof entry.textChars === 'number' ? { textChars: entry.textChars } : {}),
      ...(entry.toolArgs ? { toolArgs: entry.toolArgs } : {}),
      ...(entry.toolArgsPreview ? { toolArgsPreview: entry.toolArgsPreview } : {}),
      ...(typeof entry.toolArgsChars === 'number' ? { toolArgsChars: entry.toolArgsChars } : {}),
      ...(entry.toolArgsTruncated ? { toolArgsTruncated: true } : {}),
      failed: entry.failed,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      nestedTools: mapPersistedNestedCalls(key, entry.nestedCalls),
    };
  }
  const durationMs =
    typeof entry.telemetry?.durationMs === 'number' &&
    Number.isFinite(entry.telemetry.durationMs) &&
    entry.telemetry.durationMs >= 0
      ? entry.telemetry.durationMs
      : undefined;
  return {
    key,
    kind: 'thinking',
    text: (entry.thinking ?? '').trim(),
    entryId: entry.id,
    ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
    ...(typeof entry.thinkingChars === 'number' ? { thinkingChars: entry.thinkingChars } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

/**
 * 把时间线上连续的中间过程条目（thinking-only 回合与非派单工具调用）聚合成一个组，
 * 锚定在连续段的第一行，其余行标为 `hidden`。
 */
export function buildProcessGroupLayout(
  entries: readonly ThreadEntry[],
  hiddenIndexes: ReadonlySet<number>,
  options: { showThinking: boolean; showTools: boolean },
): ProcessGroupLayout {
  const anchors = new Map<number, ProcessGroupView>();
  const hidden = new Set<number>();

  let runStart = -1;
  let runItems: ProcessGroupItem[] = [];

  const flush = () => {
    if (runStart < 0 || runItems.length === 0) {
      runStart = -1;
      runItems = [];
      return;
    }

    let thinkingCount = 0;
    let toolCount = 0;
    let failedCount = 0;
    const labelSet = new Set<string>();

    for (const item of runItems) {
      if (item.kind === 'thinking') {
        thinkingCount += 1;
      } else {
        toolCount += 1;
        if (item.failed) failedCount += 1;
        labelSet.add(getToolLabel(item.toolName, item.toolArgs ?? item.toolArgsPreview));
      }
    }

    const durationMs = computeProcessGroupDurationMs(runItems);
    anchors.set(runStart, {
      id: runItems[0].key,
      items: runItems,
      thinkingCount,
      toolCount,
      failedCount,
      toolLabels: Array.from(labelSet),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });

    runStart = -1;
    runItems = [];
  };

  for (let i = 0; i < entries.length; i += 1) {
    if (hiddenIndexes.has(i)) {
      flush();
      continue;
    }

    const entry = entries[i];
    if (isStandaloneProcessEntry(entry, options)) {
      const item = toProcessItem(entry, i);
      if (runStart < 0) {
        runStart = i;
      } else {
        hidden.add(i);
      }
      runItems.push(item);
    } else if (isInvisibleEntry(entry, options)) {
      // 不可见的行不打断当前组，也不开新组（它自己照旧渲染成 null）。
      continue;
    } else {
      flush();
    }
  }

  flush();
  return { anchors, hidden };
}

/** `ChatEntryRow` memo 比较用：只在组内容真变了时返回 false。 */
export function processGroupEqual(a?: ProcessGroupView, b?: ProcessGroupView): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.id !== b.id ||
    a.items.length !== b.items.length ||
    a.thinkingCount !== b.thinkingCount ||
    a.toolCount !== b.toolCount ||
    a.failedCount !== b.failedCount ||
    a.durationMs !== b.durationMs ||
    Boolean(a.live) !== Boolean(b.live)
  ) {
    return false;
  }
  for (let i = 0; i < a.items.length; i += 1) {
    const x = a.items[i];
    const y = b.items[i];
    if (
      x.key !== y.key ||
      x.kind !== y.kind ||
      x.toolName !== y.toolName ||
      x.text !== y.text ||
      x.entryId !== y.entryId ||
      x.conversationId !== y.conversationId ||
      x.thinkingChars !== y.thinkingChars ||
      x.textChars !== y.textChars ||
      x.toolArgsChars !== y.toolArgsChars ||
      Boolean(x.toolArgsTruncated) !== Boolean(y.toolArgsTruncated) ||
      !toolArgsEqual(x.toolArgs, y.toolArgs) ||
      !toolArgsEqual(x.toolArgsPreview, y.toolArgsPreview) ||
      x.failed !== y.failed ||
      x.status !== y.status ||
      x.durationMs !== y.durationMs ||
      x.startedAt !== y.startedAt ||
      (x.nestedTools?.length ?? 0) !== (y.nestedTools?.length ?? 0)
    ) {
      return false;
    }
    if (x.nestedTools && y.nestedTools) {
      for (let j = 0; j < x.nestedTools.length; j += 1) {
        const nx = x.nestedTools[j]!;
        const ny = y.nestedTools[j]!;
        if (
          nx.key !== ny.key ||
          nx.name !== ny.name ||
          nx.status !== ny.status ||
          nx.durationMs !== ny.durationMs ||
          nx.error !== ny.error ||
          nx.args !== ny.args
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * 把时间线末尾已落库的过程组（`trailingGroup`）与当前流式思考/工具进度合并为单个 `ProcessGroupView`，
 * 避免上面显示「已完成…」下面又另起一块流式进度。
 */
export function mergeLiveProcessGroup(params: {
  trailingGroup?: ProcessGroupView | null;
  liveThinking?: string | null;
  liveTools?: readonly LiveToolProgress[] | null;
  liveNestedTools?: readonly LiveNestedToolProgress[] | null;
  showThinking: boolean;
  showTools: boolean;
  hasMainContent: boolean;
}): ProcessGroupView | null {
  const {
    trailingGroup,
    liveThinking,
    liveTools,
    liveNestedTools,
    showThinking,
    showTools,
    hasMainContent,
  } = params;
  const items: ProcessGroupItem[] = trailingGroup ? [...trailingGroup.items] : [];

  const thinkingText = showThinking && liveThinking ? liveThinking.trim() : '';
  const visibleTools = showTools && liveTools ? liveTools : [];

  const lastItem = items[items.length - 1];
  const duplicateThinking = lastItem?.kind === 'thinking' && lastItem.text === thinkingText;
  if (thinkingText && !duplicateThinking) {
    // 工具已开始或正文已开始输出时，该轮思考已结束。
    const thinkingRunning = !hasMainContent && visibleTools.length === 0;
    items.push({
      key: 'live-thinking',
      kind: 'thinking',
      text: thinkingText,
      status: thinkingRunning ? 'running' : 'done',
    });
  }

  const nestedByParent = new Map<string, ProcessNestedToolItem[]>();
  if (showTools && liveNestedTools && liveNestedTools.length > 0) {
    for (const nested of liveNestedTools) {
      const parentId = nested.parentCallId;
      if (!parentId) continue;
      let list = nestedByParent.get(parentId);
      if (!list) {
        list = [];
        nestedByParent.set(parentId, list);
      }
      const nestedStatus: ProcessNestedToolItem['status'] = nested.isError
        ? 'error'
        : nested.status === 'running'
          ? 'running'
          : nested.status === 'pending' || nested.status === 'sleeping' || nested.status === 'waiting'
            ? 'pending'
            : 'done';
      list.push({
        key: nested.callId,
        name: nested.name,
        args: nested.args,
        status: nestedStatus,
        durationMs: nested.durationMs,
        error: nested.error,
      });
    }
  }

  const persistedEntryIds = new Set<string>();
  for (const item of items) {
    if (item.entryId) persistedEntryIds.add(item.entryId);
  }

  for (const tool of visibleTools) {
    if (tool.entryId && persistedEntryIds.has(tool.entryId)) continue;
    const status: ProcessGroupItem['status'] =
      tool.status === 'running'
        ? 'running'
        : tool.status === 'pending' || tool.status === 'sleeping' || tool.status === 'waiting'
          ? 'pending'
          : 'done';
    const nestedTools = nestedByParent.get(tool.callId);
    items.push({
      key: `live-tool-${tool.callId}`,
      kind: 'tool',
      toolName: tool.name,
      text: tool.output ?? '',
      ...(tool.entryId ? { entryId: tool.entryId } : {}),
      ...(tool.args ? { toolArgs: tool.args } : {}),
      ...(tool.argsTruncated ? { toolArgsTruncated: true } : {}),
      ...(tool.argsTruncated && typeof tool.argsChars === 'number' && tool.argsChars > 0
        ? { toolArgsChars: tool.argsChars }
        : {}),
      status,
      nestedTools: nestedTools && nestedTools.length > 0 ? nestedTools : undefined,
    });
  }

  if (items.length === 0) return null;

  let thinkingCount = 0;
  let toolCount = 0;
  let failedCount = 0;
  const labelSet = new Set<string>();

  for (const item of items) {
    if (item.kind === 'thinking') {
      thinkingCount += 1;
    } else {
      toolCount += 1;
      if (item.failed) failedCount += 1;
      labelSet.add(getToolLabel(item.toolName, item.toolArgs ?? item.toolArgsPreview));
    }
  }

  const hasActiveItem = items.some((i) => i.status === 'running' || i.status === 'pending');
  const durationMs = computeProcessGroupDurationMs(items);

  return {
    id: trailingGroup?.id ?? 'live-process',
    items,
    thinkingCount,
    toolCount,
    failedCount,
    toolLabels: Array.from(labelSet),
    live: hasActiveItem || !hasMainContent,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/**
 * 构建过程组布局并把紧跟在过程组后的末轮 `assistant` 思考收进上一组（与主时间线一致）。
 * 供历史话题弹窗、协作任务详情等轻量时间线复用，避免重复实现分组与末轮思考折叠逻辑。
 */
export function buildFoldedProcessLayout(
  entries: readonly ThreadEntry[],
  options: { showThinking: boolean; showTools: boolean },
): ProcessGroupLayout & { thinkingFolded: Set<number> } {
  const layout = buildProcessGroupLayout(entries, new Set(), options);
  const thinkingFolded = new Set<number>();
  let prevAnchorIndex: number | null = null;

  for (let i = 0; i < entries.length; i += 1) {
    if (layout.hidden.has(i)) continue;
    const anchor = layout.anchors.get(i);
    if (anchor) {
      prevAnchorIndex = i;
      continue;
    }
    const e = entries[i];
    if (
      prevAnchorIndex !== null &&
      options.showThinking &&
      e.role === 'assistant' &&
      entryHasThinking(e) &&
      !e.error
    ) {
      const prevGroup = layout.anchors.get(prevAnchorIndex);
      if (prevGroup) {
        const trailingDurationMs =
          typeof e.telemetry?.thinkingDurationMs === 'number' &&
          Number.isFinite(e.telemetry.thinkingDurationMs) &&
          e.telemetry.thinkingDurationMs >= 0
            ? e.telemetry.thinkingDurationMs
            : undefined;
        const trailingStartedAt =
          trailingDurationMs !== undefined &&
          typeof e.startedAt === 'number' &&
          Number.isFinite(e.startedAt) &&
          e.startedAt > 0
            ? e.startedAt
            : undefined;
        const nextItems: ProcessGroupItem[] = [
          ...prevGroup.items,
          {
            key: `${e.id || `entry-${i}`}-trailing-thinking`,
            kind: 'thinking',
            text: (e.thinking ?? '').trim(),
            entryId: e.id,
            ...(e.conversationId ? { conversationId: e.conversationId } : {}),
            ...(typeof e.thinkingChars === 'number' ? { thinkingChars: e.thinkingChars } : {}),
            ...(trailingDurationMs !== undefined ? { durationMs: trailingDurationMs } : {}),
            ...(trailingStartedAt !== undefined ? { startedAt: trailingStartedAt } : {}),
          },
        ];
        const durationMs = computeProcessGroupDurationMs(nextItems);
        layout.anchors.set(prevAnchorIndex, {
          ...prevGroup,
          thinkingCount: prevGroup.thinkingCount + 1,
          items: nextItems,
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
        thinkingFolded.add(i);
      }
      prevAnchorIndex = null;
      continue;
    }
    if (e.role !== 'tool') {
      prevAnchorIndex = null;
    }
  }

  return { ...layout, thinkingFolded };
}
