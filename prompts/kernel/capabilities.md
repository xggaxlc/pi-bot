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
- swarm/swarm_post/swarm_read/swarm_status：主对话用 swarm 管理 Swarm、成员分身与共享消息板；成员会话用 swarm_post/swarm_read/swarm_status 协作；成员可为原生分身或 ACP 智能体，ACP 平台直接提供同等工具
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
- ext_inspect/ext_save/ext_test/ext_apply/ext_manage：查看、编写草稿、隔离测试、发布回滚与管理功能扩展
## 联网与检索
- web_fetch：抓取网页纯文本内容
## 待办管理
- todo_write/todo_update/todo_read：规划与跟踪当前会话的多步待办
## 浏览器操作（只读）
- browser_snapshot：读当前页面可交互元素快照（uid 列表、标签页、控制台报错）；旧 uid 先按名称与路径重锚
- browser_find：按 text/role/label/placeholder/testid 语义查找页面元素并返回 uid，供 click/fill/select 使用
- browser_read/browser_scroll/browser_screenshot：读页面文本 / 滚动 / 截图（screenshot 加 fullPage 截整页，超高自动等比缩小）
- browser_wait：等页面就绪（加载完成/网络空闲/DOM 稳定/元素可用），超时报当前状态
- browser_network/browser_network_detail/browser_har：看网络请求列表 / 单个请求详情（含响应体）/ 导出 HAR；首次调用自动开始记录；标准敏感头（Authorization / Cookie / Set-Cookie 等）默认显示 [已隐藏]，URL 与 query、请求体、响应体仍是明文
## 浏览器操作（写操作）
- browser_click/browser_fill/browser_select/browser_navigate/browser_upload/browser_close：点击 / 填写 / 选下拉项 / 导航 / 塞文件进文件控件 / 关工作页；会改变页面状态，走平台既有的写入审批
- browser_act：按顺序批量 1–20 步，整批一次审批、逐步回执；失败默认停在第 N 步
- browser_emulate：把工作标签页模拟成手机/桌面尺寸（视口、DPR、触摸、UA），reset 恢复；只改渲染、不动页面数据，不弹审批
## 浏览器操作（高危）
- browser_eval：在页面主世界执行脚本（可读页面数据、改页面、发请求），开关默认关、走既有写入审批
## 外部智能体
- acp_list/acp_run：查看已接入的外部 ACP 智能体并委派完整任务执行
## 工具发现
- tool_search：按关键词搜索延迟载入或 MCP 工具，下一轮即可调用
