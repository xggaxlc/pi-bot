/**
 * 过程组（折叠的思考 / 工具调用）的数据结构与布局结果。
 *
 * 从 lib/processGroup.ts 原样拆出（行为不变）。
 */

import type { ProcessGroupToolSample } from '../../types';

export interface ProcessNestedToolItem {
  key: string;
  name: string;
  args?: string;
  status: 'pending' | 'running' | 'done' | 'error';
  durationMs?: number;
  error?: string;
}

export interface ProcessGroupItem {
  key: string;
  kind: 'thinking' | 'tool';
  toolName?: string;
  text: string;
  /** 正文未随窗下发时按需拉取所需的条目 / 会话定位（D264）。 */
  entryId?: string;
  conversationId?: string;
  /** 原始记录序号（`ThreadEntry.seq`）：懒加载明细与窗内步骤合并时按它归位时间线顺序（#732）。 */
  seq?: number;
  thinkingChars?: number;
  textChars?: number;
  toolArgs?: Record<string, unknown>;
  /** 超长入参被列表投影省略时随附的轻量预览字段（只用于标签细化与单行摘要，绝不当完整参数展示）。 */
  toolArgsPreview?: Record<string, unknown>;
  toolArgsChars?: number;
  /** 手里这份 `toolArgs` 只是截断预览（实时行）：不能当完整参数展示/复制，需 `/content` 补拉。 */
  toolArgsTruncated?: boolean;
  failed?: boolean;
  /** 进行中条目的实时状态；已落库条目省略此字段，视为已完成。 */
  status?: 'pending' | 'running' | 'done';
  /** 该步骤的耗时（毫秒，单调时钟测量）。 */
  durationMs?: number;
  /** 该步骤的开始墙钟时间戳（毫秒，仅用于合并并行调用的重叠区间）。 */
  startedAt?: number;
  /** `codemode` 等容器工具内部的嵌套工具调用步骤。 */
  nestedTools?: readonly ProcessNestedToolItem[];
}

export interface ProcessGroupLazyRange {
  conversationId: string;
  startSeq: number;
  endSeq: number;
  thinkingCount: number;
  toolCount: number;
  failedCount: number;
  durationMs?: number;
  toolSamples?: readonly ProcessGroupToolSample[];
}

export interface ProcessGroupView {
  id: string;
  items: ProcessGroupItem[];
  /** 服务端折叠的过程摘要区间，点开折叠条时按 `[startSeq, endSeq]` 懒加载明细步骤（D281）。 */
  lazyRanges?: readonly ProcessGroupLazyRange[];
  thinkingCount: number;
  toolCount: number;
  failedCount: number;
  /** 去重后的工具显示名列表（保持首次出现顺序），用于折叠摘要预览。 */
  toolLabels: string[];
  /** 当前组是否仍处于未出正文/仍在执行的活跃回合中。 */
  live?: boolean;
  /** 过程组内已完成步骤的合并耗时（毫秒，并行重叠区间已去重）。 */
  durationMs?: number;
}

export interface LiveToolProgress {
  callId: string;
  name: string;
  status: string;
  output?: string;
  args?: Record<string, unknown>;
  /** `args` 是截断预览（服务端裁剪过），完整参数要按需补拉。 */
  argsTruncated?: boolean;
  /** 完整参数的序列化长度，用于「共 N 字符」提示。 */
  argsChars?: number;
  entryId?: string;
}

export interface ProcessGroupLayout {
  anchors: Map<number, ProcessGroupView>;
  hidden: Set<number>;
}
