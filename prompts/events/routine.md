【定时任务触发】
任务名称：{{routine.title}}
触发方式：{{routine.trigger}}
当前时间：{{routine.now}}（{{routine.timezone}}）

任务内容：
{{routine.prompt}}

这一轮只做**简短的检查和汇报**，不要在这里做耗时的修复：定时任务会按计划再次触发，长活会和下一次叠在一起。发现问题就讲清楚，交给主对话处理。

结束时调用 `routine_complete`：
- 没有需要用户知道或处理的事：`routine_complete({ notify: false, summary: "一句结论" })`。主对话不会收到任何消息，结论只进执行记录。
- 有问题、有异常、有需要用户知道的变化：`routine_complete({ notify: true, summary: "问题是什么、影响、建议怎么处理" })`。它会送到主对话，由主对话里的你接手处理。
- 调用之后直接结束本轮，不要再输出正文。
