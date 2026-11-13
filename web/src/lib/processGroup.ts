import type { ThreadEntry } from '../types';
import { isDispatchToolEntry } from './dispatchCollapse';

const TOOL_LABELS: Record<string, string> = {
  bash: '终端命令调用',
  powershell: '终端命令调用',
  read: '文件读取',
  read_file: '文件读取',
  write: '文件写入/编辑',
  edit: '文件写入/编辑',
  list_dir: '目录扫描',
  web_search: '联网检索',
  web_fetch: '网页抓取',
  assign_task: '任务委派调度',
  delegate_task: '任务委派调度',
};

/** 将内部工具名映射为面向用户的简短中文标签。 */
export function getToolLabel(toolName?: string): string {
  if (!toolName) return '工具调用';
  return TOOL_LABELS[toolName] ?? toolName;
}

export interface ProcessGroupItem {
  key: string;
  kind: 'thinking' | 'tool';
  toolName?: string;
  text: string;
  failed?: boolean;
}

export interface ProcessGroupView {
  id: string;
  items: ProcessGroupItem[];
  thinkingCount: number;
  toolCount: number;
  failedCount: number;
  /** 去重后的工具显示名列表（保持首次出现顺序），用于折叠摘要预览。 */
  toolLabels: string[];
}

export interface ProcessGroupLayout {
  anchors: Map<number, ProcessGroupView>;
  hidden: Set<number>;
}

/**
 * 判断某条 entry 是否属于「纯中间过程」（非派单的工具调用，或只有思考、没有正文的 assistant 回合）。
 * 这类条目在时间线上会被合并成单个可折叠的 `ProcessGroupView`，避免刷屏和重复头像气泡。
 */
export function isStandaloneProcessEntry(
  entry: ThreadEntry,
  options: { showThinking: boolean; showTools: boolean },
): boolean {
  if (entry.role === 'tool') {
    if (isDispatchToolEntry(entry)) return false;
    return options.showTools;
  }

  if (entry.role === 'assistant') {
    if (!options.showThinking) return false;
    if (entry.error) return false;
    if (entry.attachments && entry.attachments.length > 0) return false;
    if (entry.text.trim().length > 0) return false;
    return Boolean(entry.thinking && entry.thinking.trim().length > 0);
  }

  return false;
}

/**
 * 这一行在当前开关下本来就不画（`ChatEntryRow` 返回 null）：关掉工具时的非派单工具结果，
 * 以及没有正文、没有附件、没有错误、（按当前开关）也没有可显示思考的 assistant 回合（常见于只发工具调用的那一轮）。
 * 这类行对时间线不可见，不能把一个过程组从中间切成两段，所以聚合时当作「透明」跳过。
 */
function isInvisibleEntry(
  entry: ThreadEntry,
  options: { showThinking: boolean; showTools: boolean },
): boolean {
  if (entry.role === 'tool') return !isDispatchToolEntry(entry) && !options.showTools;
  if (entry.role !== 'assistant') return false;
  if (entry.error) return false;
  if (entry.attachments && entry.attachments.length > 0) return false;
  // 只有空白的正文等于没有正文（D220，与 `shouldRenderChatEntry` 同一条口径）。
  if ((entry.text ?? '').trim().length > 0) return false;
  return !(options.showThinking && entry.thinking);
}

function toProcessItem(entry: ThreadEntry, index: number): ProcessGroupItem {
  const key = entry.id ? `${entry.id}:${entry.seq ?? index}` : `proc-${index}`;
  if (entry.role === 'tool') {
    return {
      key,
      kind: 'tool',
      toolName: entry.toolName,
      text: entry.text,
      failed: entry.failed,
    };
  }
  return {
    key,
    kind: 'thinking',
    text: (entry.thinking ?? '').trim(),
  };
}

/**
 * 把时间线上连续的中间过程条目（thinking-only 回合与非派单工具调用）聚合成一个组，
 * 锚定在连续段的第一行，其余行标为 `hidden`。
 */
export function buildProcessGroupLayout(
  entries: readonly ThreadEntry[],
  hiddenIndexes: ReadonlySet<number>,
  options: { showThinking: boolean; showTools: boolean },
): ProcessGroupLayout {
  const anchors = new Map<number, ProcessGroupView>();
  const hidden = new Set<number>();

  let runStart = -1;
  let runItems: ProcessGroupItem[] = [];

  const flush = () => {
    if (runStart < 0 || runItems.length === 0) {
      runStart = -1;
      runItems = [];
      return;
    }

    let thinkingCount = 0;
    let toolCount = 0;
    let failedCount = 0;
    const labelSet = new Set<string>();

    for (const item of runItems) {
      if (item.kind === 'thinking') {
        thinkingCount += 1;
      } else {
        toolCount += 1;
        if (item.failed) failedCount += 1;
        labelSet.add(getToolLabel(item.toolName));
      }
    }

    anchors.set(runStart, {
      id: runItems[0].key,
      items: runItems,
      thinkingCount,
      toolCount,
      failedCount,
      toolLabels: Array.from(labelSet),
    });

    runStart = -1;
    runItems = [];
  };

  for (let i = 0; i < entries.length; i += 1) {
    if (hiddenIndexes.has(i)) {
      flush();
      continue;
    }

    const entry = entries[i];
    if (isStandaloneProcessEntry(entry, options)) {
      const item = toProcessItem(entry, i);
      if (runStart < 0) {
        runStart = i;
      } else {
        hidden.add(i);
      }
      runItems.push(item);
    } else if (isInvisibleEntry(entry, options)) {
      // 不可见的行不打断当前组，也不开新组（它自己照旧渲染成 null）。
      continue;
    } else {
      flush();
    }
  }

  flush();
  return { anchors, hidden };
}

/** `ChatEntryRow` memo 比较用：只在组内容真变了时返回 false。 */
export function processGroupEqual(a?: ProcessGroupView, b?: ProcessGroupView): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.id !== b.id ||
    a.items.length !== b.items.length ||
    a.thinkingCount !== b.thinkingCount ||
    a.toolCount !== b.toolCount ||
    a.failedCount !== b.failedCount
  ) {
    return false;
  }
  for (let i = 0; i < a.items.length; i += 1) {
    const x = a.items[i];
    const y = b.items[i];
    if (
      x.key !== y.key ||
      x.kind !== y.kind ||
      x.toolName !== y.toolName ||
      x.text !== y.text ||
      x.failed !== y.failed
    ) {
      return false;
    }
  }
  return true;
}
