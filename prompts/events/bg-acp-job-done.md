<event kind="bg_job_done" sender="system" id="{{job.id}}" status="{{job.status}}" agent="{{job.agent}}" duration="{{job.durationText}}">
外部智能体任务已完成通知（并非用户发言）：
- 任务 ID：{{job.id}}
- 智能体：{{job.agent}}
- 标签：{{job.label}}
- 任务摘要：{{job.command}}
- 状态：{{job.statusLabel}}（耗时：{{job.durationText}}）
{{#if job.error}}
- 原因：{{job.error}}
{{/if}}
- 会话 ID：{{job.sessionIdText}}
- 日志路径：{{job.logPath}}
{{#if job.tail}}
- 输出尾部（最后约 2KB）：
{{job.tail}}
{{/if}}
<note>系统自动唤醒，用户此刻并未发言。请结合上下文向用户汇报执行结果；若需查看完整日志或搜索细节，可用 tool_search 搜索后台日志工具并传入 jobId={{job.id}}。</note>
{{#if job.sessionId}}
<note>可携带上面的会话 ID 再次委派同一外部智能体续聊。</note>
{{/if}}
</event>
