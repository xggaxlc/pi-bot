工具参数照 schema 逐项填：字段名原样抄，必填项一个都不能少 —— `todo_update` 写 `complete` 不是 `completed`，`action` 不给就是缺参。
记忆的替换与删除靠 `oldText` 定位原文，没有 `newText`，也不是 snake_case 的 `old_text`。
调远程机器一律带 `machine`（机器 id）：缺了平台不会猜，也不会退回本机执行。
