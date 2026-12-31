import { t, type MessageKey } from '../i18n';
import { toolLabelsRegistry } from '../../plugins/toolLabelsRegistry';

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
  remote_read: '读取远程文件',
  remote_edit: '编辑远程文件',
  remote_write: '写入远程文件',
  remote_grep: '搜索远程代码',
  remote_glob: '查找远程文件',
  secret_bash: '执行托管凭据命令',
  bg_job_start: '启动后台命令',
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
  // 浏览器
  browser_snapshot: '查看浏览器页面',
  browser_click: '点击网页元素',
  browser_fill: '填写网页表单',
  browser_select: '选择下拉项',
  browser_wait: '等待页面就绪',
  browser_act: '批量操作页面',
  browser_find: '查找页面元素',
  browser_upload: '上传文件到网页',
  browser_read: '读取网页内容',
  browser_scroll: '滚动网页',
  browser_navigate: '打开网页',
  browser_close: '关闭网页标签',
  browser_screenshot: '截图网页',
  browser_network: '查看网络请求',
  browser_network_detail: '查看请求详情',
  browser_har: '导出 HAR',
  browser_emulate: '模拟设备尺寸',
  browser_eval: '在页面内执行脚本',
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
  platform_mcp_list: '查看外部 MCP 工具',
  platform_mcp_call: '调用外部 MCP 工具',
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
  swarm: '管理 Swarm',
  swarm_post: '发送 Swarm 消息',
  swarm_read: '读取 Swarm 消息',
  swarm_status: '查看 Swarm 状态',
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
  acp_compact: '压缩上下文',
  acp_ask: '向用户确认',
  acp_subagent: '调用子智能体',
  acp_delete: '删除文件',
  acp_move: '移动文件',
  acp_switch_mode: '切换运行模式',
};


const TOOL_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  bash: 'chat.tool.bash',
  powershell: 'chat.tool.bash',
  remote_bash: 'chat.tool.remoteBash',
  remote_read: 'chat.tool.remoteRead',
  remote_edit: 'chat.tool.remoteEdit',
  remote_write: 'chat.tool.remoteWrite',
  remote_grep: 'chat.tool.remoteGrep',
  remote_glob: 'chat.tool.remoteGlob',
  secret_bash: 'chat.tool.secretBash',
  bg_job_start: 'chat.tool.bgJobStart',
  bg_job_list: 'chat.tool.bgJobList',
  bg_job_logs: 'chat.tool.bgJobLogs',
  bg_job_stop: 'chat.tool.bgJobStop',
  env_list: 'chat.tool.envList',
  read: 'chat.tool.read',
  read_file: 'chat.tool.read',
  write: 'chat.tool.write',
  edit: 'chat.tool.edit',
  list_dir: 'chat.tool.listDir',
  grep: 'chat.tool.grep',
  glob: 'chat.tool.glob',
  web_search: 'chat.tool.webSearch',
  web_fetch: 'chat.tool.webFetch',
  memory: 'chat.tool.memory',
  memory_files: 'chat.tool.memoryFiles',
  memory_search: 'chat.tool.memorySearch',
  session_read: 'chat.tool.sessionRead',
  todo_write: 'chat.tool.todoWrite',
  todo_update: 'chat.tool.todoUpdate',
  todo_read: 'chat.tool.todoRead',
  skill_list: 'chat.tool.skillList',
  skill_read: 'chat.tool.skillRead',
  skill_save: 'chat.tool.skillSave',
  skill_promote: 'chat.tool.skillPromote',
  tool_search: 'chat.tool.toolSearch',
  codemode: 'chat.tool.codemode',
  'pi.codemode.models.classify': 'chat.tool.classify',
  'pi.codemode.models.generateImages': 'chat.tool.generateImages',
  platform: 'chat.tool.platform',
  platform_mcp_list: 'chat.tool.platformMcpList',
  platform_mcp_call: 'chat.tool.platformMcpCall',
  assign_task: 'chat.tool.assignTask',
  message_task: 'chat.tool.messageTask',
  cancel_task: 'chat.tool.cancelTask',
  stop_all_work: 'chat.tool.stopAllWork',
  list_tasks: 'chat.tool.listTasks',
  get_task: 'chat.tool.getTask',
  spawn_subagent: 'chat.tool.spawnSubagent',
  cancel_subagent: 'chat.tool.cancelSubagent',
  send_message: 'chat.tool.sendMessage',
  send_file: 'chat.tool.sendFile',
  request_secret: 'chat.tool.requestSecret',
  list_secrets: 'chat.tool.listSecrets',
  report_to_user: 'chat.tool.reportToUser',
  share_workspace: 'chat.tool.shareWorkspace',
  list_bots: 'chat.tool.listBots',
  swarm: 'chat.tool.swarm',
  swarm_post: 'chat.tool.swarmPost',
  swarm_read: 'chat.tool.swarmRead',
  swarm_status: 'chat.tool.swarmStatus',
  routine_list: 'chat.tool.routineList',
  routine_create: 'chat.tool.routineCreate',
  routine_update: 'chat.tool.routineUpdate',
  routine_pause: 'chat.tool.routinePause',
  routine_resume: 'chat.tool.routineResume',
  routine_delete: 'chat.tool.routineDelete',
  routine_run_now: 'chat.tool.routineRunNow',
  routine_cancel_run: 'chat.tool.routineCancelRun',
  routine_history: 'chat.tool.routineHistory',
  routine_complete: 'chat.tool.routineComplete',
  followup_set: 'chat.tool.followupSet',
  followup_cancel: 'chat.tool.followupCancel',
  followup_list: 'chat.tool.followupList',
  ext_inspect: 'chat.tool.extInspect',
  ext_save: 'chat.tool.extSave',
  ext_test: 'chat.tool.extTest',
  ext_apply: 'chat.tool.extApply',
  ext_manage: 'chat.tool.extManage',
  acp_list: 'chat.tool.acpList',
  acp_run: 'chat.tool.acpRun',
  acp_step: 'chat.tool.acpStep',
  acp_plan: 'chat.tool.acpPlan',
  acp_compact: 'chat.tool.acpCompact',
  acp_ask: 'chat.tool.acpAsk',
  acp_subagent: 'chat.tool.acpSubagent',
  acp_delete: 'chat.tool.acpDelete',
  acp_move: 'chat.tool.acpMove',
  acp_switch_mode: 'chat.tool.acpSwitchMode',
};

const MEMORY_ACTION_KEYS: Readonly<Record<string, MessageKey>> = {
  view: 'chat.tool.memView',
  add: 'chat.tool.memAdd',
  replace: 'chat.tool.memReplace',
  remove: 'chat.tool.memRemove',
};

const MEMORY_FILE_COMMAND_KEYS: Readonly<Record<string, MessageKey>> = {
  view: 'chat.tool.memFileView',
  create: 'chat.tool.memFileCreate',
  str_replace: 'chat.tool.memFileEdit',
  insert: 'chat.tool.memFileEdit',
  delete: 'chat.tool.memFileDelete',
  rename: 'chat.tool.memFileRename',
};

const MESSAGE_TASK_MODE_KEYS: Readonly<Record<string, MessageKey>> = {
  steer: 'chat.tool.taskSteer',
  followUp: 'chat.tool.taskFollowUp',
  interrupt: 'chat.tool.taskInterrupt',
};

const REPORT_KIND_KEYS: Readonly<Record<string, MessageKey>> = {
  progress: 'chat.tool.reportProgress',
  result: 'chat.tool.reportResult',
  decision: 'chat.tool.reportDecision',
  blocked: 'chat.tool.reportBlocked',
  plan_change: 'chat.tool.reportPlanChange',
};

const TODO_UPDATE_ACTION_KEYS: Readonly<Record<string, MessageKey>> = {
  start: 'chat.tool.todoActStart',
  complete: 'chat.tool.todoActComplete',
  pending: 'chat.tool.todoActPending',
  add: 'chat.tool.todoActAdd',
  remove: 'chat.tool.todoActRemove',
  clear_completed: 'chat.tool.todoActClearDone',
  clear: 'chat.tool.todoActClear',
};

const PLATFORM_ACTION_KEYS: Readonly<Record<string, MessageKey>> = {
  'bots.list': 'chat.tool.platBotsList',
  'bots.get': 'chat.tool.platBotsGet',
  'bots.create': 'chat.tool.platBotsCreate',
  'bots.update': 'chat.tool.platBotsUpdate',
  'bots.delete': 'chat.tool.platBotsDelete',
  'bots.clone': 'chat.tool.platBotsClone',
  'groups.list': 'chat.tool.platGroupsList',
  'groups.create': 'chat.tool.platGroupsCreate',
  'groups.update': 'chat.tool.platGroupsUpdate',
  'groups.delete': 'chat.tool.platGroupsDelete',
  'templates.list': 'chat.tool.platTemplatesList',
  'models.list': 'chat.tool.platModelsList',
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

const lookupKey = (table: Readonly<Record<string, MessageKey>>, key: string): string | undefined => {
  const mk = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
  return mk ? t(mk) : undefined;
};

const CONTEXTUAL_TOOL_LABELS: Readonly<Record<string, (args: Record<string, unknown>) => string | undefined>> = {
  spawn_subagent: (args) => t(strArg(args, 'continueId') ? 'chat.tool.messageSubagent' : 'chat.tool.spawnSubagent'),
  memory: (args) => lookupKey(MEMORY_ACTION_KEYS, strArg(args, 'action').toLowerCase()),
  memory_files: (args) => lookupKey(MEMORY_FILE_COMMAND_KEYS, strArg(args, 'command').toLowerCase()),
  message_task: (args) => lookupKey(MESSAGE_TASK_MODE_KEYS, strArg(args, 'mode')),
  report_to_user: (args) => lookupKey(REPORT_KIND_KEYS, strArg(args, 'kind').toLowerCase()),
  todo_update: (args) => lookupKey(TODO_UPDATE_ACTION_KEYS, strArg(args, 'action').toLowerCase()),
  platform: (args) => lookupKey(PLATFORM_ACTION_KEYS, strArg(args, 'action')),
  ext_manage: (args) => {
    if (args.uninstall === true) return t('chat.tool.extUninstall');
    if (args.enabled === true) return t('chat.tool.extEnable');
    if (args.enabled === false) return t('chat.tool.extDisable');
    if (args.config !== undefined) return t('chat.tool.extConfig');
    return undefined;
  },
  routine_update: (args) => {
    if (typeof args.enabled !== 'boolean') return undefined;
    const hasOtherChanges = Object.entries(args).some(
      ([k, v]) => ROUTINE_SCHEDULE_FIELDS.has(k) && v !== undefined,
    );
    if (hasOtherChanges) return undefined;
    return t(args.enabled ? 'chat.tool.routineEnable' : 'chat.tool.routineDisable');
  },
};

const MCP_PREFIX = 'mcp_';

export function getToolLabel(toolName?: string, toolArgs?: Record<string, unknown>): string {
  if (!toolName) return t('chat.tool.default');
  if (toolArgs && Object.prototype.hasOwnProperty.call(CONTEXTUAL_TOOL_LABELS, toolName)) {
    const refined = CONTEXTUAL_TOOL_LABELS[toolName]!(toolArgs);
    if (refined) return refined;
  }
  if (Object.prototype.hasOwnProperty.call(TOOL_LABEL_KEYS, toolName)) return t(TOOL_LABEL_KEYS[toolName]!);
  const pluginLabel = toolLabelsRegistry.get(toolName);
  if (pluginLabel) return pluginLabel;
  if (toolName.startsWith(MCP_PREFIX)) return t('chat.tool.externalMcp');
  return t('chat.tool.default');
}
