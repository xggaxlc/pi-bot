/**
 * 兜底识别模型正文中异常回显的拍平工具调用轨迹，例如上游代理把多轮 `tool_use` / `tool_result`
 * 序列化为纯文本后，模型将其复读进 `assistant` 回复正文：
 *
 *   Assistant: [tool call remote_bash id=toolu_xxx args={...}]
 *   Human: [tool result id=toolu_xxx] <untrusted_data ...>...</untrusted_data> [end of tool result]
 *
 * 这属于展示层的纯渲染保护（与 `MessageRenderer` 的 `<think>` 剥离同类）：
 * - 不修改任何历史入库数据；
 * - 不用于推断消息归属/任务关系/卡片类型；
 * - 命中时将其折叠为默认收起的只读原文块（展开后以 `<pre>` 纯文本展示，避免其中的 `git diff`
 *   被 Markdown 解析成杂乱的无序列表和嵌套代码块）；
 * - 忽略 Markdown 围栏代码块（``` / ~~~）内的示例文本，避免误折正常技术讨论。
 */

export type MessageContentSegment =
  | { type: 'markdown'; text: string }
  | {
      type: 'leaked-tool-transcript';
      raw: string;
      callCount: number;
      resultCount: number;
    };

const TOOL_CALL_HEADER_RE = /Assistant:\s*\[tool call\s+[a-zA-Z0-9_.:-]+\s+id=[^\s\]]+\s+args=/y;
const TOOL_RESULT_HEADER_RE = /Human:\s*\[tool result\s+id=[^\s\]]+\]/y;
const ANY_MARKER_RE =
  /(?:Assistant:\s*\[tool call\s+[a-zA-Z0-9_.:-]+\s+id=[^\s\]]+\s+args=|Human:\s*\[tool result\s+id=[^\s\]]+\])/g;
const END_OF_TOOL_RESULT = '[end of tool result]';

/** 计算所有 Markdown 围栏代码块（``` / ~~~）的字符区间 `[start, end)`，避免把代码例句当异常回显。 */
function findFencedCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let offset = 0;
  let openChar: string | null = null;
  let openLen = 0;
  let openStart = 0;

  while (offset < text.length) {
    const nl = text.indexOf('\n', offset);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(offset, lineEnd);
    const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (match) {
      const fence = match[1]!;
      if (openChar === null) {
        openChar = fence[0]!;
        openLen = fence.length;
        openStart = offset;
      } else if (fence[0] === openChar && fence.length >= openLen && /^\s{0,3}(?:`{3,}|~{3,})\s*$/.test(line)) {
        ranges.push([openStart, nl === -1 ? text.length : nl + 1]);
        openChar = null;
        openLen = 0;
      }
    }
    if (nl === -1) break;
    offset = nl + 1;
  }

  if (openChar !== null) {
    ranges.push([openStart, text.length]);
  }
  return ranges;
}

function isInsideRanges(index: number, ranges: ReadonlyArray<[number, number]>): boolean {
  for (const [start, end] of ranges) {
    if (index < start) return false;
    if (index < end) return true;
  }
  return false;
}

function isBoundaryBefore(text: string, index: number): boolean {
  if (index === 0) return true;
  return /\s/.test(text[index - 1]!);
}

/** 扫描 `args=` 后的载荷，寻找外层 `[tool call ...]` 的闭合 `]`。 */
function scanToolCallEnd(text: string, argsStart: number): number {
  // 1. 严格 JSON 字符串/括号深度扫描
  let inString = false;
  let escaped = false;
  let braceDepth = 0;
  let bracketDepth = 1; // 外层 `[tool call ...` 的开方括号
  let strictEnd = -1;

  for (let i = argsStart; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth -= 1;
      if (bracketDepth === 0 && braceDepth === 0) {
        strictEnd = i + 1;
        break;
      }
    }
  }

  // 检查下一个协议标记：模型复读 JSON 时可能丢失内部引号转义（如 `"node -e " ..."`），
  // 导致严格扫描跨过真实的 `}]`；若下一个标记出现在 strictEnd 之前（或严格扫描失败），回退到标记前。
  ANY_MARKER_RE.lastIndex = argsStart;
  const nextMarker = ANY_MARKER_RE.exec(text);
  const nextMarkerIdx = nextMarker ? nextMarker.index : -1;

  if (strictEnd !== -1 && (nextMarkerIdx === -1 || strictEnd <= nextMarkerIdx)) {
    return strictEnd;
  }

  if (nextMarkerIdx !== -1) {
    let end = nextMarkerIdx;
    while (end > argsStart && /\s/.test(text[end - 1]!)) {
      end -= 1;
    }
    return end;
  }

  // 无后续标记且严格扫描未闭合：尝试匹配段落/文末的 `}]`
  const tail = text.slice(argsStart);
  const closeMatch = /\}\](?=\s*(?:\r?\n\s*\r?\n|$))/.exec(tail);
  if (closeMatch) {
    return argsStart + closeMatch.index + 2;
  }

  // 流式截断或未闭合：归入当前折叠块直到文末
  return text.length;
}

/** 扫描 `Human: [tool result id=...]` 后的载荷，直到 `[end of tool result]` 或下一个协议标记。 */
function scanToolResultEnd(text: string, bodyStart: number): number {
  const endMarkerIdx = text.indexOf(END_OF_TOOL_RESULT, bodyStart);
  ANY_MARKER_RE.lastIndex = bodyStart;
  const nextMarker = ANY_MARKER_RE.exec(text);
  const nextMarkerIdx = nextMarker ? nextMarker.index : -1;

  if (endMarkerIdx !== -1 && (nextMarkerIdx === -1 || endMarkerIdx < nextMarkerIdx)) {
    return endMarkerIdx + END_OF_TOOL_RESULT.length;
  }

  if (nextMarkerIdx !== -1) {
    let end = nextMarkerIdx;
    while (end > bodyStart && /\s/.test(text[end - 1]!)) {
      end -= 1;
    }
    return end;
  }

  return text.length;
}

function matchSegmentAt(
  text: string,
  pos: number,
): { kind: 'call' | 'result'; end: number } | null {
  TOOL_CALL_HEADER_RE.lastIndex = pos;
  const callMatch = TOOL_CALL_HEADER_RE.exec(text);
  if (callMatch) {
    return {
      kind: 'call',
      end: scanToolCallEnd(text, pos + callMatch[0].length),
    };
  }

  TOOL_RESULT_HEADER_RE.lastIndex = pos;
  const resultMatch = TOOL_RESULT_HEADER_RE.exec(text);
  if (resultMatch) {
    return {
      kind: 'result',
      end: scanToolResultEnd(text, pos + resultMatch[0].length),
    };
  }

  return null;
}

/**
 * 将消息正文切分为普通 Markdown 段与异常回显的工具调用段。
 * 绝大多数正常消息在快速路径直接原样返回，无额外正则开销。
 */
export function splitLeakedToolTranscript(text: string): MessageContentSegment[] {
  if (!text) return [];
  if (!text.includes('[tool call ') && !text.includes('[tool result ')) {
    return [{ type: 'markdown', text }];
  }

  const fencedRanges = findFencedCodeRanges(text);
  const segments: MessageContentSegment[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    ANY_MARKER_RE.lastIndex = cursor;
    let foundIdx = -1;
    let match: RegExpExecArray | null;
    while ((match = ANY_MARKER_RE.exec(text)) !== null) {
      if (isBoundaryBefore(text, match.index) && !isInsideRanges(match.index, fencedRanges)) {
        foundIdx = match.index;
        break;
      }
    }

    if (foundIdx === -1) break;

    const first = matchSegmentAt(text, foundIdx);
    if (!first) {
      cursor = foundIdx + 1;
      continue;
    }

    if (foundIdx > cursor) {
      const before = text.slice(cursor, foundIdx);
      if (before.trim()) {
        segments.push({ type: 'markdown', text: before.trimEnd() });
      }
    }

    let blockEnd = first.end;
    let callCount = first.kind === 'call' ? 1 : 0;
    let resultCount = first.kind === 'result' ? 1 : 0;

    // 连续的 tool call / tool result 合并进同一个折叠块
    while (blockEnd < text.length) {
      let nextPos = blockEnd;
      while (nextPos < text.length && /\s/.test(text[nextPos]!)) {
        nextPos += 1;
      }
      if (nextPos >= text.length) break;
      const next = matchSegmentAt(text, nextPos);
      if (!next) break;
      blockEnd = next.end;
      if (next.kind === 'call') callCount += 1;
      else resultCount += 1;
    }

    segments.push({
      type: 'leaked-tool-transcript',
      raw: text.slice(foundIdx, blockEnd).trim(),
      callCount,
      resultCount,
    });
    cursor = blockEnd;
  }

  if (segments.length === 0) {
    return [{ type: 'markdown', text }];
  }

  if (cursor < text.length) {
    const tail = text.slice(cursor);
    if (tail.trim()) {
      segments.push({ type: 'markdown', text: tail.trimStart() });
    }
  }

  return segments;
}

/** 折叠条标题：不暴露内部工具原名，只概括回显数量。 */
export function formatLeakedTranscriptLabel(segment: { callCount: number; resultCount: number }): string {
  if (segment.callCount > 0) {
    return `已折叠异常回显的内部工具记录（${segment.callCount} 次调用）`;
  }
  if (segment.resultCount > 0) {
    return `已折叠异常回显的内部工具记录（${segment.resultCount} 条结果）`;
  }
  return '已折叠异常回显的内部工具记录';
}
