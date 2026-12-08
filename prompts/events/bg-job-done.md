<event kind="bg_job_done" sender="system" id="{{job.id}}" status="{{job.status}}" env="{{job.envId}}" exit_code="{{job.exitCodeText}}" duration="{{job.durationText}}">
后台命令已完成通知（并非用户发言）：
- 任务 ID：{{job.id}}
- 标签：{{job.label}}
- 环境：{{job.envLabel}}
- 状态：{{job.statusLabel}}（退出码：{{job.exitCodeText}}，耗时：{{job.durationText}}）
- 命令：{{job.command}}
{{#if job.error}}
- 原因：{{job.error}}
{{/if}}
- 日志路径：{{job.logPath}}
{{#if job.tail}}
- 输出尾部（最后约 2KB）：
{{job.tail}}
{{/if}}
<note>系统自动唤醒，用户此刻并未发言。请结合上下文向用户汇报执行结果；若需查看完整日志或搜索细节，可用 tool_search 搜索后台日志工具并传入 jobId={{job.id}}。</note>
</event>
