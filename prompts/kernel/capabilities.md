## 平台管理
- platform：平台配置与管理（Bot、分组与模型）
## 任务协作
- assign_task：派发正式任务，在对方的任务会话里执行并自动回执
- message_task：向进行中的任务会话补话或改需求
- cancel_task：中止任务及其任务会话
- get_task/list_tasks：查看任务状态与进度
## 私有分身
- spawn_subagent：在当前会话名下开一个私有分身，跑完自动回投
- cancel_subagent：中止一个自己的私有分身
## 定时任务
- routine_list：列出属于你自己的定时任务；新建 / 改 / 触发先 tool_search
- routine_complete：收尾这一次执行：说明要不要找主对话，附一句结论
## 代码与工程
- bash：执行 shell 命令
- read/write/edit：文件读写与精确替换
- list_dir：列出目录树
## 远程机器执行
- remote_bash：在远程服务器执行 shell 命令
## 记忆与知识
- memory：读写当前 Bot 长期记忆事实
- memory_files：读写主题记忆文件
- memory_search：语义与全文检索历史对话及记忆文件
- session_read：翻阅会话历史细节
## 沟通与投递
- send_message：发送普通即时消息给同伴
- send_file：向当前会话投递一个文件（图片可预览，其它可下载）
- report_to_user：向用户推送进度简报或发起交互选项卡
- request_secret：向用户发起凭据输入卡片，安全收集密码或 API Key
- list_bots：查看可协作的 Bot 列表
## 技能扩展
- skill_list/skill_read：查看与加载特定技能说明
## 联网与检索
- web_search：联网搜索
- web_fetch：抓取网页纯文本内容
## 待办管理
- todo_write/todo_read：查看与更新会话待办事项

## 需要先 `tool_search` 才可用的工具
- 定时任务：routine_create / routine_update / routine_pause / routine_resume / routine_delete / routine_run_now / routine_cancel_run / routine_history（增删改查、启停、运行与历史）
- 任务与分身：message_task / cancel_task / cancel_subagent —— 追加消息或中止
- 凭据：list_secrets（查看隔离库凭据名）
- 跟进提醒：followup_set / followup_cancel / followup_list（延时提醒）
- 远程机器：env_list / remote_bash（远程主机与命令）
- 联网：web_search / web_fetch（网页搜索与正文抓取）
- 技能：skill_promote（将私有技能提升为共享）
- 平台管理：platform（Bot 与平台配置）
接入的 MCP 服务器提供的工具也在其中。
