整理目标 Bot：{{bot.name}} ({{bot.id}})
回顾窗口：最近 {{dream.lookbackDays}} 天（截至 {{dream.today}}）

--- 当前 Bot 核心记忆（bots/{{bot.id}}/memory/MEMORY.md）---
{{memory.capacity}}
{{memory.entries}}

--- 现有主题文件索引（topics/*.md，不占核心容量）---
{{memory.topics}}

--- 近期每日记录（journal/YYYY-MM-DD.md）---
{{dream.journals}}

请仅输出一个 JSON 对象（{"ops":[...]}）：
