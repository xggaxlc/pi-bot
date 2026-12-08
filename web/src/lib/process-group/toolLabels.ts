/**
 * 内部工具名 → 面向用户的中文标签（界面不显示工具原名）。
 *
 * 从 lib/processGroup.ts 原样拆出（行为不变）。
 */

export const TOOL_LABELS: Readonly<Record<string, string>> = {
  // 终端与文件
  bash: '执行本地命令',
  powershell: '执行本地命令',
  remote_bash: '执行远程命令',
  bg_job_list: '查看后台命令',
  bg_job_logs: '查看后台日志',
  bg_job_stop: '终止后台命令',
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

const MCP_PREFIX = 'mcp_';

const EXT_PREFIX = 'ext__';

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
