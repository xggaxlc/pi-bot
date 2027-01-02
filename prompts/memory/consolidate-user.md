Bot：{{bot.name}} ({{bot.id}})
当前日期：{{today}}

--- 当前 Bot 记忆（bots/{{bot.id}}/memory/MEMORY.md）---
{{memory.capacity}}
{{memory.entries}}

--- 现有 L3 主题文件（topics/*.md）---
{{memory.topics}}

--- 上次整合以来的增量 journal ---
{{journal}}

--- 高频检索信号（recall_signals，不含原始查询文本）---
{{signals}}

请仅输出一个符合要求的 JSON 对象（含 ops 与 briefing）：
