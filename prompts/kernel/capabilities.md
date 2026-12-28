## 平台管理
- platform：管理 Bot 与分组、查看模型目录
## 任务协作
- assign_task：派发正式任务，在对方的任务会话里执行并自动回执
- message_task：向进行中的任务会话补话或改需求
- cancel_task：中止任务及其任务会话
- stop_all_work：批量中止本 Bot 发起的所有任务与私有分身
- get_task/list_tasks：查看任务状态与进度
## 私有分身
- spawn_subagent：在当前会话名下开一个私有分身，跑完自动回投
- cancel_subagent：中止一个自己的私有分身
## Swarm
- swarm：主对话管理 Swarm 与成员分身（原生或 ACP，ACP 平台提供同等工具）；成员会话仅开放受限子集
- swarm_post/swarm_read/swarm_status：共享消息板发言、按序号翻页读取、查看成员花名册与剩余预算
## 定时任务
- routine_list：列出属于你自己的定时任务；新建 / 改 / 触发先 tool_search
- routine_complete：收尾这一次执行：说明要不要找主对话，附一句结论
- routine_create/routine_update/routine_pause/routine_resume/routine_delete/routine_run_now/routine_cancel_run/routine_history：创建、管理与追溯定时任务
## 提醒与跟进
- followup_set/followup_cancel/followup_list：设置、取消与查看当前对话的定时跟进提醒
## 代码与工程
- bash：执行 shell 命令
- read/write/edit：文件读写与精确替换
- list_dir：列出目录树
- grep/glob：全文检索代码与按模式找文件
## 后台命令
- bg_job_list/bg_job_logs/bg_job_stop：查看后台命令状态、读取输出日志或终止后台命令
## 远程机器执行
- env_list：列出已接入的远程服务器环境
- remote_bash：在远程服务器执行 shell 命令
- remote_read/remote_edit/remote_write：在远程服务器读写与编辑文件（相对路径默认以 cwd 为起点，也支持绝对路径与 ../；readOnly 机器拒写）
- remote_grep/remote_glob：在远程服务器搜索内容与按模式找文件（省略 path 默认搜 cwd，也支持绝对路径与 ../）
## 脚本编排
- codemode：在沙箱内用 JS 批量编排工具与 MCP 调用（亦可调用 models 分类与出图），减少多轮往返
## 记忆与知识
- memory：读写当前 Bot 长期记忆事实
- memory_files：读写主题记忆文件
- memory_search：语义与全文检索历史对话及记忆文件
- session_read：翻阅会话历史细节
## 沟通与投递
- send_message：发送普通即时消息给同伴
- send_file：向当前会话投递一个文件（图片/视频可预览，其它可下载）
- report_to_user：向用户推送进度简报或发起交互选项卡
- share_workspace：在聊天里发一张工作区卡片，只展示路径与备注：用户可一键在 VS Code 中打开或复制路径
- request_secret：向用户发起凭据输入卡片，安全收集密码或 API Key
- list_secrets：列出当前可用的凭据变量名（不含明文）
- list_bots：查看可协作的 Bot 列表
## 技能扩展
- skill_list/skill_read：查看与加载特定技能说明
- skill_save：保存可复用的多步流程为私有技能
- skill_promote：将私有技能提升为全平台共享技能
## 功能扩展
- ext_inspect/ext_save/ext_test/ext_apply/ext_manage：查看、编写草稿、隔离测试、发布回滚与管理 Cordis 内核插件
## 联网与检索
- web_fetch：抓取网页纯文本内容
## 待办管理
- todo_write/todo_update/todo_read：规划与跟踪当前会话的多步待办
## 浏览器操作（只读）
- browser_snapshot/browser_find：页面交互快照与语义查找元素
- browser_read/browser_scroll/browser_screenshot/browser_wait：读正文 / 滚动 / 截屏 / 等就绪
- browser_network/browser_network_detail/browser_har：网络请求列表 / 详情 / 导出 HAR
## 浏览器操作（写操作）
- browser_click/browser_fill/browser_select/browser_navigate/browser_upload/browser_close/browser_act：页面交互与批量操作（走写入审批）
- browser_emulate：模拟设备视口与 UA
## 浏览器操作（高危）
- browser_eval：在页面主世界执行脚本（需开启开关并走写入审批）
## 外部智能体
- acp_list/acp_run：查看已接入的外部 ACP 智能体并委派完整任务执行
## 工具发现
- tool_search：按关键词搜索延迟载入或 MCP 工具，下一轮即可调用
