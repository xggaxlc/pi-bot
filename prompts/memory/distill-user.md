执行 Bot：{{bot.name}} ({{bot.id}})
任务标题：{{task.title}}
任务要求：
{{task.spec}}

工具执行轨迹（共 {{trace.count}} 次实质调用，其中报错 {{trace.errors}} 次）：
{{trace.summary}}

任务最终结论：
{{task.answer}}

--- 当前 Bot 记忆（bots/{{bot.id}}/memory/MEMORY.md）---
{{memory.capacity}}
{{memory.entries}}

--- 现有 L3 主题文件索引（topics/*.md，不占 L1 容量）---
{{memory.topics}}

请仅输出一个 JSON 对象（none / add / replace / archive_to_topic）：
