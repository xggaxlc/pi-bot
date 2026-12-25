import {
  MAX_MEMBER_ACTIVITY_LABEL_CHARS,
  sanitizeSwarmInlineText,
  type SwarmMemberActivity,
  type SwarmMemberActivityKind,
} from '../../contracts/swarm.js';
import type { LiveStateView } from '../../contracts/thread.js';
import { extractTrustedPlatformToolName } from '../acp/tool-mapping.js';
import type { ThreadListener } from '../live-view/types.js';
import type { SwarmActivitySubscriber } from './types.js';

export const SWARM_ACTIVITY_THROTTLE_MS = 3_000;

const ACTIVE_TOOL_STATUSES = new Set(['running', 'pending', 'in_progress']);

const FILE_READ_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'view_image',
  'notebookread',
]);

const NON_FILE_READ_TOOLS = new Set([
  'list_dir',
  'list_directory',
  'ls',
  'glob',
  'find_by_name',
  'find_files',
  'grep',
  'grep_search',
  'search_files',
  'ripgrep',
  'web_fetch',
  'webfetch',
  'fetch_url',
  'read_url_content',
  'web_search',
  'websearch',
  'search_web',
  'session_read',
  'memory_search',
  'skill_read',
  'skill_list',
  'swarm_read',
  'swarm_status',
]);

const FILE_EDIT_TOOLS = new Set([
  'write',
  'write_file',
  'write_to_file',
  'create_file',
  'edit',
  'edit_file',
  'apply_patch',
  'replace_file_content',
  'multi_replace_file_content',
  'multiedit',
  'notebookedit',
  'acp_delete',
  'acp_move',
]);

const NON_FILE_EDIT_TOOLS = new Set([
  'skill_save',
  'memory',
  'memory_files',
]);

const COMMAND_TOOLS = new Set([
  'bash',
  'powershell',
  'remote_bash',
  'secret_bash',
  'shell',
  'shell_command',
  'local_shell',
  'exec_command',
  'run_command',
]);

const MESSAGING_TOOLS = new Set([
  'swarm_post',
  'send_message',
  'report_to_user',
  'feishu_send',
]);

const FILENAME_ARG_KEYS = [
  'file_path',
  'filePath',
  'path',
  'Path',
  'AbsolutePath',
  'TargetFile',
  'target_file',
  'filename',
  'file',
] as const;

const COMMAND_ARG_KEYS = ['command', 'CommandLine', 'cmd'] as const;

const TEST_COMMAND_RE =
  /(?:^|[;&|(\n]\s*)(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:npm\s+(?:test\b|run\s+(?:test|check|typecheck|lint)(?:[:\w-]*)?)|pnpm\s+(?:test\b|run\s+(?:test|check|typecheck|lint)(?:[:\w-]*)?)|yarn\s+(?:test|check|typecheck|lint)(?:[:\w-]*)?|npx\s+(?:vitest|jest|mocha|playwright|tsx\s+--test|tsc)\b|pytest\b|go\s+test\b|cargo\s+test\b|node\s+--test\b|vitest\b|jest\b|mocha\b)/i;

function normalizeToolName(raw: string): string {
  const trusted = extractTrustedPlatformToolName(raw);
  if (trusted) return trusted.toLowerCase();
  return raw.trim().toLowerCase();
}

function extractSafeBasename(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  for (const key of FILENAME_ARG_KEYS) {
    const raw = args[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) continue;
    const segments = trimmed.split(/[/\\]+/).filter(Boolean);
    const base = segments[segments.length - 1];
    if (!base || base === '.' || base === '..') continue;
    const safe = sanitizeSwarmInlineText(base, MAX_MEMBER_ACTIVITY_LABEL_CHARS);
    if (safe && safe !== '.' && safe !== '..') return safe;
  }
  return undefined;
}

function classifyCommandKind(args: Record<string, unknown> | undefined): SwarmMemberActivityKind {
  if (!args) return 'command';
  for (const key of COMMAND_ARG_KEYS) {
    const cmd = args[key];
    if (typeof cmd !== 'string' || !cmd.trim()) continue;
    if (TEST_COMMAND_RE.test(cmd)) return 'testing';
  }
  return 'command';
}

function activityKey(activity: SwarmMemberActivity | undefined): string {
  if (!activity) return '';
  return `${activity.kind}:${activity.label ?? ''}`;
}

/**
 * 从会话的实时态快照提取安全的成员动作摘要（纯函数）：
 * - 仅允许固定枚举 `kind` 与读写文件的文件名（不含目录）；
 * - 绝不把命令正文、工具参数、工具输出或思考内容放入返回值；
 * - 无法确定语义的工具（如 ACP `acp_step` / 未知 MCP 调用）返回 `null`，不编造动作。
 */
export function extractSwarmMemberActivity(
  live: LiveStateView | undefined,
  at: number,
): SwarmMemberActivity | null {
  if (!live || live.running !== true) return null;
  const tools = Array.isArray(live.tools) ? live.tools : [];
  let activeTool: LiveStateView['tools'][number] | undefined;
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i];
    if (!tool) continue;
    const status = (tool.status ?? '').trim().toLowerCase();
    if (ACTIVE_TOOL_STATUSES.has(status)) {
      activeTool = tool;
      break;
    }
  }
  if (activeTool) {
    const name = normalizeToolName(activeTool.name ?? '');
    if (FILE_READ_TOOLS.has(name)) {
      const label = extractSafeBasename(activeTool.args);
      return { kind: 'reading', ...(label ? { label } : {}), at };
    }
    if (NON_FILE_READ_TOOLS.has(name)) {
      return { kind: 'reading', at };
    }
    if (FILE_EDIT_TOOLS.has(name)) {
      const label = extractSafeBasename(activeTool.args);
      return { kind: 'editing', ...(label ? { label } : {}), at };
    }
    if (NON_FILE_EDIT_TOOLS.has(name)) {
      return { kind: 'editing', at };
    }
    if (COMMAND_TOOLS.has(name)) {
      return { kind: classifyCommandKind(activeTool.args), at };
    }
    if (MESSAGING_TOOLS.has(name)) {
      return { kind: 'messaging', at };
    }
    return null;
  }
  if (live.statusHint?.trim()) return null;
  return { kind: 'thinking', at };
}

/**
 * 把平台的会话订阅（`ConversationService.subscribe`）适配成 Swarm 回合的「活动信号」。
 * 一轮唤醒期间只要有新的实时状态（流式输出、工具调用、用量更新）或新条目落盘就算一次活动：
 * 空闲计时器据此续期，连续无活动达到 `swarm.idleTimeoutMin` 才判超时。
 * 同时将实时态 `state` 传递给 `SwarmActivityTracker` 提取脱敏后的当前动作。
 */
export function createSwarmActivitySubscriber(
  subscribe: (conversationId: string, listener: ThreadListener) => () => void,
): SwarmActivitySubscriber {
  return (conversationId, onActivity) =>
    subscribe(conversationId, {
      onLive: (state) => onActivity({ live: state }),
      onEntries: (entries) => onActivity({ entries }),
    });
}

export interface SwarmActivityTrackerOptions {
  readonly throttleMs?: number;
  readonly onMemberActivity?: (conversationId: string, activity: SwarmMemberActivity | undefined) => void;
}

interface TrackedActivityEntry {
  latest: SwarmMemberActivity | undefined;
  lastEmittedKey: string;
  lastEmittedAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * 内存级活跃时间戳与当前动作追踪器：
 * - 按引用计数在回合订阅期间记录最近一次流式/落盘活动时间（供 SwarmStallMonitor 避免误报）；
 * - 从 `onLive` 提取固定枚举 + 文件名（不含目录）的脱敏动作，同一会话按节流窗口（默认 3s）
 *   且仅在动作变化时回调 `onMemberActivity`；
 * - 所有订阅释放后立即清理并清除定时器。
 */
export class SwarmActivityTracker {
  private readonly lastActivityAt = new Map<string, number>();
  private readonly refCounts = new Map<string, number>();
  private readonly entries = new Map<string, TrackedActivityEntry>();
  private readonly throttleMs: number;
  private readonly onMemberActivity?: (conversationId: string, activity: SwarmMemberActivity | undefined) => void;

  constructor(options: SwarmActivityTrackerOptions = {}) {
    this.throttleMs =
      typeof options.throttleMs === 'number' && Number.isFinite(options.throttleMs) && options.throttleMs >= 0
        ? options.throttleMs
        : SWARM_ACTIVITY_THROTTLE_MS;
    this.onMemberActivity = options.onMemberActivity;
  }

  private clearTimer(entry: TrackedActivityEntry): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  private emitEntry(conversationId: string, entry: TrackedActivityEntry, now: () => number): void {
    const nextKey = activityKey(entry.latest);
    if (nextKey === entry.lastEmittedKey) return;
    entry.lastEmittedKey = nextKey;
    entry.lastEmittedAt = now();
    try {
      this.onMemberActivity?.(conversationId, entry.latest ? { ...entry.latest } : undefined);
    } catch {
      // 通知 UI 失败不能影响回合活动续期。
    }
  }

  private recordLiveActivity(conversationId: string, live: LiveStateView, now: () => number): void {
    const ts = now();
    const extracted = extractSwarmMemberActivity(live, ts) ?? undefined;
    let entry = this.entries.get(conversationId);
    if (!entry) {
      entry = { latest: undefined, lastEmittedKey: '', lastEmittedAt: -Infinity };
      this.entries.set(conversationId, entry);
    }
    entry.latest = extracted;
    const nextKey = activityKey(extracted);
    if (nextKey === entry.lastEmittedKey) {
      // 动作回到已推送状态，取消未触发的尾随推送。
      this.clearTimer(entry);
      return;
    }
    if (!this.onMemberActivity) {
      entry.lastEmittedKey = nextKey;
      entry.lastEmittedAt = ts;
      return;
    }
    const elapsed = ts - entry.lastEmittedAt;
    if (elapsed >= this.throttleMs) {
      this.clearTimer(entry);
      this.emitEntry(conversationId, entry, now);
      return;
    }
    if (entry.timer === undefined) {
      const waitMs = Math.max(0, this.throttleMs - elapsed);
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        if (this.entries.get(conversationId) !== entry) return;
        this.emitEntry(conversationId, entry, now);
      }, waitMs);
      entry.timer.unref?.();
    }
  }

  wrap(subscribe: SwarmActivitySubscriber, now: () => number): SwarmActivitySubscriber {
    return (conversationId, onActivity) => {
      this.refCounts.set(conversationId, (this.refCounts.get(conversationId) ?? 0) + 1);
      const unsub = subscribe(conversationId, (signal) => {
        this.lastActivityAt.set(conversationId, now());
        if (signal?.live) {
          this.recordLiveActivity(conversationId, signal.live, now);
        }
        onActivity();
      });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          unsub();
        } finally {
          const next = (this.refCounts.get(conversationId) ?? 1) - 1;
          if (next <= 0) {
            this.refCounts.delete(conversationId);
            this.lastActivityAt.delete(conversationId);
            const entry = this.entries.get(conversationId);
            if (entry) {
              this.clearTimer(entry);
              const hadEmitted = entry.lastEmittedKey !== '';
              this.entries.delete(conversationId);
              if (hadEmitted) {
                try {
                  this.onMemberActivity?.(conversationId, undefined);
                } catch {
                  // 清理通知失败不影响退订。
                }
              }
            }
          } else {
            this.refCounts.set(conversationId, next);
          }
        }
      };
    };
  }

  getLastActivityAt(conversationIds: readonly string[]): number {
    let max = 0;
    for (const id of conversationIds) {
      if (!id) continue;
      const ts = this.lastActivityAt.get(id) ?? 0;
      if (ts > max) max = ts;
    }
    return max;
  }

  getActivity(conversationId: string): SwarmMemberActivity | undefined {
    const latest = this.entries.get(conversationId)?.latest;
    return latest ? { ...latest } : undefined;
  }

  stop(): void {
    for (const entry of this.entries.values()) {
      this.clearTimer(entry);
    }
    this.entries.clear();
    this.lastActivityAt.clear();
    this.refCounts.clear();
  }
}
