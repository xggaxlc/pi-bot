/**
 * 把工具执行期间先发出的产物消息对齐到工具结果之后。
 *
 * 从 lib/processGroup.ts 原样拆出（行为不变）。
 */

import type { ThreadEntry } from '../../types';
import { entryHasThinking } from '../entryThinking.js';

function isInvisibleProcessBridge(entry: ThreadEntry): boolean {
  if (entry.role !== 'assistant') return false;
  if (entry.error) return false;
  if (entry.attachments && entry.attachments.length > 0) return false;
  if ((entry.text ?? '').trim().length > 0) return false;
  return !entryHasThinking(entry);
}

const TOOL_ARTIFACT_ROLES: Readonly<Record<string, ThreadEntry['role']>> = {
  send_file: 'bot-file',
  report_to_user: 'work-progress',
  request_secret: 'secret-request',
};

function isAlignableWorkProgress(entry: ThreadEntry): boolean {
  if (entry.role !== 'work-progress') return false;
  const workId = (entry.workId ?? '').trim();
  if (!workId || workId.startsWith('dm:')) return true;
  return (entry.conversationId ?? '').startsWith('sched:');
}

function progressScope(entry: ThreadEntry): string {
  return entry.workId && !entry.workId.startsWith('dm:') ? entry.workId : '';
}

export function alignSendFileEntries<T extends ThreadEntry>(entries: readonly T[]): T[] {
  if (entries.length < 2) return entries.slice();
  const result: T[] = [];
  for (const entry of entries) {
    const targetRole =
      entry.role === 'tool' && !entry.failed && entry.toolName
        ? TOOL_ARTIFACT_ROLES[entry.toolName]
        : undefined;
    if (targetRole) {
      let pos = result.length;
      let seenArtifact = false;
      let targetScope: string | null = null;
      while (pos > 0) {
        const prev = result[pos - 1]!;
        if (prev.role === targetRole) {
          if (targetRole === 'work-progress') {
            if (!isAlignableWorkProgress(prev)) break;
            const scope = progressScope(prev);
            if (targetScope === null) targetScope = scope;
            else if (scope !== targetScope) break;
          }
          seenArtifact = true;
          pos -= 1;
          continue;
        }
        if (isInvisibleProcessBridge(prev)) {
          pos -= 1;
          continue;
        }
        break;
      }
      if (seenArtifact) {
        // 停在前方的纯空 tool-call assistant 之后、第一个目标产物之前，保留原相邻关系。
        while (pos < result.length && result[pos]!.role !== targetRole) {
          pos += 1;
        }
        result.splice(pos, 0, entry);
        continue;
      }
    }
    result.push(entry);
  }
  return result;
}
