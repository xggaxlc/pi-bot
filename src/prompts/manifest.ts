/**
 * 提示词文件名单。
 *
 * `assertPrompts()` 只认这份名单：名单上的 `<包根>/prompts/<name>.md` 必须都在、剥掉末尾一个换行后非空，否则
 * 进程起不来。名单以外的文件（例如 `prompts/budget.json`）允许存在于同一个目录。
 *
 * 加一个 `prompts/*.md` 就同时加一行名字，和调用点、文件在同一个提交里 —— 只删文件不删名字会让自检报「缺文件」，
 * 只删名字不删文件则留下一份没人读的文本。
 */
export const PROMPT_NAMES: readonly string[] = [
  // 提交 2：无变量、且在快照里的段（§1.1 的 #4 / #6 / #9 / #14 / #15 / #16 / #19 / #22）
  'kernel/capabilities-header',
  // P1：能力清单的分类与说明表（原 capabilities.ts 的 CAPABILITY_CATEGORIES），sched: 会话里 routine_list 的只读说明
  'kernel/capabilities',
  'kernel/capabilities-deferred',
  'kernel/capabilities-routine-list',
  'kernel/conversation',
  'kernel/repo-rules',
  'kernel/acp',
  'kernel/mcp',
  'kernel/peers',
  'kernel/recent-work',
  'kernel/secrets',
  'kernel/secrets-no-request',
  'kernel/send-file',
  'kernel/skills-index',
  // 参数纪律（report_to_user 截断标记同一批）：四类高频参数校验失败，所有会话都渲染
  'kernel/tool-args',
  'kernel/tool-args-no-report',
  'kernel/workspace-share',
  'memory/guide',
  'thread/dm',
  // 提交 3：有变量、且在快照里的段（§1.1 的 #3 / #8 / #10 / #11 / #12 / #13 / #18 / #20 / #21）
  'kernel/cwd',
  'kernel/identity',
  'kernel/remote-environments',
  'kernel/remote-machine',
  'kernel/rigid',
  'kernel/workspace-preamble',
  'thread/routine',
  'thread/subagent',
  'thread/task',
  // 提交 4：bot-comm 的 11 个工具描述（§1.2），无变量
  'tools/assign_task',
  'tools/message_task',
  'tools/cancel_task',
  'tools/spawn_subagent',
  'tools/cancel_subagent',
  'tools/list_tasks',
  'tools/get_task',
  'tools/send_message',
  'tools/send_file',
  'tools/report_to_user',
  'tools/share_workspace',
  'tools/request_secret',
  'tools/list_secrets',
  'tools/list_bots',
  // 提交 5：platform.ts 的用户正文前缀（§1.3 #23），无变量
  'events/user-prefix',
  'events/interjection-note',
  // 提交 6：subagent.ts 的分身 spec 与回执（§1.3 #24 / #26）
  'events/subagent-empty',
  'events/subagent-header-completed',
  'events/subagent-header-failed',
  'events/subagent-header-timeout',
  'events/subagent-spec',
  // 提交 7：assignment.ts 的工单 spec 与回执（§1.3 #25 / #27）
  'events/task-empty',
  // P1 / D228：任务、分身、批量回执共用一个页脚（原 task-footer / subagent-footer 两种说法）
  'events/receipt-footer',
  'events/work-receipt',
  'events/work-batch',
  'events/task-header-completed',
  'events/task-header-failed',
  'events/task-header-timeout',
  'events/task-spec',
  // 提交 8：work.ts 的追加要求 / 派单成功 / 开分身成功（§1.3 #28 / #30 / #29）
  'events/append',
  'events/assign-result',
  'events/spawn-result',
  // 提交 9：scheduler.ts 的定时任务执行提示（§1.3 #31）
  'events/routine',
  'events/routine-trigger-manual',
  'events/routine-trigger-scheduled',
  // D220：叫醒主对话的定时任务结果（D227 起巡检 / 执行两类共用）（原先内联在 routine-delivery.ts，S-a 的「逐字不改」由 D220 取消）
  'events/routine-wake',
  // Bot 之间的单向传话（原先内联在 collab-service.ts 的 sendBotMessage）：标记带发送方显示名与 id
  'events/bot-message',
  // 外部 MCP 接入的单向消息（来源固定为「外部接入」）
  'events/external-mcp-message',
  // 主对话内 `app.task-card` 写入模型上下文的被动知情事件
  'events/task-card-context',
  // 提交 10：distill.ts 的工作记忆提炼器 system 提示（§1.3 #32）
  'memory/distill-system',
  // 提示词抽离收尾：distill.ts 的会话（DM）记忆提炼器 system 提示（M-e），逐字搬运
  'memory/distill-dm-system',
  // P1：两个提炼器的 user 提示与容量提示（原先在 distill-trace.ts 里用数组拼），逐字搬运
  'memory/distill-user',
  'memory/distill-capacity-near',
  'memory/distill-capacity-normal',
  'memory/distill-dm-user',
  'memory/distill-dm-capacity-near',
  'memory/distill-dm-capacity-normal',
  // Phase 1：后台自动记忆整合器提示词
  'memory/consolidate-system',
  'memory/consolidate-user',
  'security/risk-classifier',
  // 提示词抽离收尾：其余插件仍内联在 TS 里的工具描述（T-f 已改好文字，这里只搬家，逐字不变）。
  'tools/tool_search',
  'tools/memory',
  'tools/memory_files',
  'tools/memory_search',
  'tools/session_read',
  'tools/read',
  'tools/write',
  'tools/edit',
  'tools/list_dir',
  'tools/grep',
  'tools/glob',
  'tools/bash',
  'tools/env_list',
  'tools/remote_bash',
  'tools/remote_read',
  'tools/remote_edit',
  'tools/remote_write',
  'tools/remote_grep',
  'tools/remote_glob',
  'tools/web_fetch',
  'tools/todo_write',
  'tools/todo_update',
  'tools/todo_read',
  'tools/skill_list',
  'tools/skill_read',
  'tools/skill_save',
  'tools/stop_all_work',
  // D220：定时执行会话专用的结构化收尾
  'tools/routine_complete',
  'tools/routine_list',
  'tools/routine_create',
  'tools/routine_update',
  'tools/routine_pause',
  'tools/routine_resume',
  'tools/routine_delete',
  'tools/routine_run_now',
  'tools/routine_cancel_run',
  'tools/routine_history',
  // D219：skill_promote 的工具描述
  'tools/skill_promote',
  // P1：最后一个内联的工具描述（platform），逐字搬运
  'tools/platform',
  // 会话轻量跟进提醒工具与唤醒提示
  'tools/followup_set',
  'tools/followup_cancel',
  'tools/followup_list',
  'events/followup-wake',
  // 平台托管后台命令工具与完成通知
  'tools/bg_job_list',
  'tools/bg_job_logs',
  'tools/bg_job_stop',
  'events/bg-job-done',
  // 浏览器扩展工具（经扩展中继操作用户真实浏览器）
  'tools/browser_snapshot',
  'tools/browser_find',
  'tools/browser_select',
  'tools/browser_click',
  'tools/browser_fill',
  'tools/browser_upload',
  'tools/browser_read',
  'tools/browser_scroll',
  'tools/browser_navigate',
  'tools/browser_close',
  'tools/browser_screenshot',
  'tools/browser_wait',
  'tools/browser_act',
  'tools/browser_network',
  'tools/browser_network_detail',
  'tools/browser_har',
  'tools/browser_emulate',
  'tools/browser_eval',
  // 外部智能体后台任务的完成通知（按 kind 区分文案）
  'events/bg-acp-job-done',
  // 功能扩展自建与管理延迟工具
  'tools/ext_inspect',
  'tools/ext_save',
  'tools/ext_test',
  'tools/ext_apply',
  'tools/ext_manage',
  // 外部 ACP 智能体延迟工具
  'tools/acp_list',
  'tools/acp_run',
  // Swarm 有界协作房间（原生 Bot + 同 Bot 命名分身）
  'thread/swarm-member',
  'thread/swarm-coordinator',
  'events/swarm-board',
  'events/swarm-kickoff',
  'tools/swarm',
  'tools/swarm_post',
  'tools/swarm_read',
  'tools/swarm_status',
];
