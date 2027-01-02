import { num, obj, opt, str, type Schema } from '@earendil-works/pi-schema';

/**
 * `memory` / `memory_files` / `memory_search` 三个工具的参数字段与描述单一来源：
 * 原生 `defineTool.parameters`（pi-schema）与 ACP 桥 `tool-definitions/memory.ts`
 * 都从这里生成，避免两份手写定义漂移。
 */
export function memoryToolParameters(): Schema {
  return obj({
    action: str({ description: 'view 列条目；add 新增；replace 替换；remove 删除；history 看写入账本；undo 撤销一条；briefing 看最近一次后台整合简报（含待确认冲突与技能建议）。' }),
    scope: opt(str({ description: 'user 全部 Bot 共享，只放与项目无关的用户偏好；bot 只自己可见，项目相关的都写这里；默认 bot。' })),
    content: opt(str({ description: '要写进去的事实，一条一个，短而具体。' })),
    oldText: opt(str({ description: 'replace / remove 用来定位旧条目的片段，必须在条目里唯一。' })),
    limit: opt(num({ description: 'history 看最近几条账本，默认 30。' })),
    eventId: opt(num({ description: 'undo 要撤销的账本编号，来自 history 的 #号。' })),
  });
}

export function memoryFilesToolParameters(): Schema {
  return obj({
    command: str({ description: 'view 读；create 新建；str_replace 替换；insert 插入；delete 删除；rename 改名。' }),
    scope: opt(str({ description: 'user 或 bot，默认 bot；项目相关的写 bot。' })),
    path: str({ description: '主题文件名，如 topics/pi-bot-web.md。' }),
    oldText: opt(str({ description: 'str_replace 要替换掉的原文。' })),
    newText: opt(str({ description: 'str_replace / insert 写入的新文本。' })),
    insertLine: opt(str({ description: 'insert：新内容插在这一行之后。' })),
    newPath: opt(str({ description: 'rename 的新文件名。' })),
    fileText: opt(str({ description: 'create 的正文。' })),
  });
}

export function memorySearchToolParameters(): Schema {
  return obj({
    query: str({ description: '要检索的内容，自然语言问题也行。' }),
    scope: opt(str({ description: 'all / conversations / memory，默认 all。' })),
    limit: opt(str({ description: '最多几条，默认 8。' })),
    since: opt(str({ description: '只看这之后更新的：ISO 日期或毫秒时间戳。' })),
  });
}
