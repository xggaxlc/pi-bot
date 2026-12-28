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
export const SWARM_LAST_ACTIVITY_PUSH_THROTTLE_MS = 30_000;

const ACTIVE_TOOL_STATUSES = new Set(['running', 'pending', 'in_progress']);

const FILE_READ_TOOLS = new Set([
  'read',
  'read_file',
  'remote_read',
  'view_file',
  'view_image',
  'notebookread',
]);

const NON_FILE_READ_TOOLS = new Set([
  'list_dir',
  'list_directory',
  'ls',
  'glob',
  'remote_glob',
  'find_by_name',
  'find_files',
  'grep',
  'remote_grep',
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
  'remote_write',
  'write_to_file',
  'create_file',
  'edit',
  'edit_file',
  'remote_edit',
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

const MAX_COMMAND_SCAN_CHARS = 16_384;

const TEST_COMMAND_HEAD_RE =
  /^(?:npm\s+(?:test\b|run\s+(?:test|check|typecheck|lint)(?:[:\w-]*)?)|pnpm\s+(?:test\b|run\s+(?:test|check|typecheck|lint)(?:[:\w-]*)?)|yarn\s+(?:test|check|typecheck|lint)(?:[:\w-]*)?|npx\s+(?:vitest|jest|mocha|playwright|tsx\s+--test|tsc)\b|pytest\b|go\s+test\b|cargo\s+test\b|node\s+--test\b|vitest\b|jest\b|mocha\b)/i;

function isWsChar(code: number): boolean {
  return code === 32 || code === 9 || code === 13 || code === 10 || code === 12 || code === 11;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isCommandSep(code: number): boolean {
  return code === 59 || code === 38 || code === 124 || code === 10 || code === 40;
}

/** 线性跳过 `$(...)` 替换块（支持嵌套括号与内部引号），返回闭合 `)` 后的下标；未闭合返回 -1。 */
function skipCmdSubst(cmd: string, startAfterOpen: number): number {
  let i = startAfterOpen;
  let depth = 1;
  while (i < cmd.length) {
    const ch = cmd.charCodeAt(i);
    if (ch === 92 && i + 1 < cmd.length) {
      i += 2;
      continue;
    }
    if (ch === 39) {
      i = skipSingleQuoted(cmd, i + 1);
      if (i < 0) return -1;
      continue;
    }
    if (ch === 34) {
      i = skipDoubleQuoted(cmd, i + 1);
      if (i < 0) return -1;
      continue;
    }
    if (ch === 36 && cmd.charCodeAt(i + 1) === 40) {
      depth += 1;
      i += 2;
      continue;
    }
    if (ch === 40) {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === 41) {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }
  return -1;
}

function skipSingleQuoted(cmd: string, startAfterOpen: number): number {
  const end = cmd.indexOf("'", startAfterOpen);
  return end < 0 ? -1 : end + 1;
}

function skipDoubleQuoted(cmd: string, startAfterOpen: number): number {
  let i = startAfterOpen;
  while (i < cmd.length) {
    const ch = cmd.charCodeAt(i);
    if (ch === 92 && i + 1 < cmd.length) {
      i += 2;
      continue;
    }
    if (ch === 36 && cmd.charCodeAt(i + 1) === 40) {
      i = skipCmdSubst(cmd, i + 2);
      if (i < 0) return -1;
      continue;
    }
    if (ch === 34) return i + 1;
    i += 1;
  }
  return -1;
}

/** 跳过一段前置环境变量赋值 `NAME=VALUE`（支持引号与 `$(...)`），不匹配或未闭合返回 -1。 */
function skipEnvAssignment(cmd: string, start: number): number {
  if (start >= cmd.length || !isIdentStart(cmd.charCodeAt(start))) return -1;
  let i = start + 1;
  while (i < cmd.length && isIdentPart(cmd.charCodeAt(i))) i += 1;
  if (i >= cmd.length || cmd.charCodeAt(i) !== 61) return -1;
  i += 1;
  while (i < cmd.length) {
    const ch = cmd.charCodeAt(i);
    if (isWsChar(ch) || isCommandSep(ch)) break;
    if (ch === 92 && i + 1 < cmd.length) {
      i += 2;
      continue;
    }
    if (ch === 39) {
      i = skipSingleQuoted(cmd, i + 1);
      if (i < 0) return -1;
      continue;
    }
    if (ch === 34) {
      i = skipDoubleQuoted(cmd, i + 1);
      if (i < 0) return -1;
      continue;
    }
    if (ch === 36 && cmd.charCodeAt(i + 1) === 40) {
      i = skipCmdSubst(cmd, i + 2);
      if (i < 0) return -1;
      continue;
    }
    i += 1;
  }
  if (i >= cmd.length || !isWsChar(cmd.charCodeAt(i))) return -1;
  while (i < cmd.length && isWsChar(cmd.charCodeAt(i))) i += 1;
  return i;
}

/** 线性扫描命令各段开头（跳过引号内的文本与前置环境变量），杜绝正则回溯。 */
function isTestCommand(raw: string): boolean {
  const cmd = raw.length > MAX_COMMAND_SCAN_CHARS ? raw.slice(0, MAX_COMMAND_SCAN_CHARS) : raw;
  let i = 0;
  let atSegmentStart = true;
  while (i < cmd.length) {
    if (atSegmentStart) {
      while (i < cmd.length && isWsChar(cmd.charCodeAt(i))) i += 1;
      if (i >= cmd.length) break;
      if (isCommandSep(cmd.charCodeAt(i))) {
        i += 1;
        continue;
      }
      while (i < cmd.length) {
        const next = skipEnvAssignment(cmd, i);
        if (next < 0) break;
        i = next;
      }
      if (i < cmd.length && TEST_COMMAND_HEAD_RE.test(cmd.slice(i, i + 128))) {
        return true;
      }
      atSegmentStart = false;
      continue;
    }
    const ch = cmd.charCodeAt(i);
    if (ch === 92 && i + 1 < cmd.length) {
      i += 2;
      continue;
    }
    if (ch === 39) {
      const next = skipSingleQuoted(cmd, i + 1);
      if (next < 0) break;
      i = next;
      continue;
    }
    if (ch === 34) {
      const next = skipDoubleQuoted(cmd, i + 1);
      if (next < 0) break;
      i = next;
      continue;
    }
    if (ch === 36 && cmd.charCodeAt(i + 1) === 40) {
      const next = skipCmdSubst(cmd, i + 2);
      if (next < 0) break;
      i = next;
      continue;
    }
    if (isCommandSep(ch)) {
      i += 1;
      atSegmentStart = true;
      continue;
    }
    i += 1;
  }
  return false;
}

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
    if (isTestCommand(cmd)) return 'testing';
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
export function hasActiveToolInLive(live: LiveStateView | undefined): boolean {
  if (!live || live.running !== true) return false;
  const tools = Array.isArray(live.tools) ? live.tools : [];
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i];
    if (!tool) continue;
    const status = (tool.status ?? '').trim().toLowerCase();
    if (ACTIVE_TOOL_STATUSES.has(status)) return true;
  }
  return false;
}

export interface SwarmMemberHeartbeat {
  lastActivityAt: number;
  hasActiveTool: boolean;
}

export type ToolActivityCategory = 'messaging' | 'file' | 'command';
export type ToolActivityCategoryLookup = (toolName: string) => ToolActivityCategory | undefined;

export function extractSwarmMemberActivity(
  live: LiveStateView | undefined,
  at: number,
  activityCategoryOf?: ToolActivityCategoryLookup,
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
    const rawName = activeTool.name ?? '';
    const trusted = extractTrustedPlatformToolName(rawName);
    const name = normalizeToolName(rawName);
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
    const dynamicCategory =
      activityCategoryOf?.(trusted ?? rawName.trim()) ??
      (trusted ? undefined : activityCategoryOf?.(name));
    if (dynamicCategory === 'messaging') {
      return { kind: 'messaging', at };
    }
    if (dynamicCategory === 'command') {
      return { kind: classifyCommandKind(activeTool.args), at };
    }
    if (dynamicCategory === 'file') {
      const label = extractSafeBasename(activeTool.args);
      return { kind: 'editing', ...(label ? { label } : {}), at };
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
  readonly lastActivityThrottleMs?: number;
  readonly onMemberActivity?: (conversationId: string, activity: SwarmMemberActivity | undefined) => boolean | void;
  readonly onMemberHeartbeat?: (conversationId: string, heartbeat: SwarmMemberHeartbeat) => void;
  readonly activityCategoryOf?: ToolActivityCategoryLookup;
}

interface TrackedActivityEntry {
  latest: SwarmMemberActivity | undefined;
  lastEmittedActivity: SwarmMemberActivity | undefined;
  lastEmittedKey: string;
  lastEmittedAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface TrackedHeartbeatEntry {
  lastActivityAt: number;
  hasActiveTool: boolean;
  lastEmittedAt: number;
  lastEmittedActivityAt: number;
  lastEmittedHasTool: boolean;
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
  private readonly heartbeats = new Map<string, TrackedHeartbeatEntry>();
  private readonly throttleMs: number;
  private readonly lastActivityThrottleMs: number;
  private readonly onMemberActivity?: (conversationId: string, activity: SwarmMemberActivity | undefined) => boolean | void;
  private readonly onMemberHeartbeat?: (conversationId: string, heartbeat: SwarmMemberHeartbeat) => void;
  private readonly activityCategoryOf?: ToolActivityCategoryLookup;

  constructor(options: SwarmActivityTrackerOptions = {}) {
    this.throttleMs =
      typeof options.throttleMs === 'number' && Number.isFinite(options.throttleMs) && options.throttleMs >= 0
        ? options.throttleMs
        : SWARM_ACTIVITY_THROTTLE_MS;
    this.lastActivityThrottleMs =
      typeof options.lastActivityThrottleMs === 'number' &&
      Number.isFinite(options.lastActivityThrottleMs) &&
      options.lastActivityThrottleMs >= 0
        ? options.lastActivityThrottleMs
        : SWARM_LAST_ACTIVITY_PUSH_THROTTLE_MS;
    this.onMemberActivity = options.onMemberActivity;
    this.onMemberHeartbeat = options.onMemberHeartbeat;
    this.activityCategoryOf = options.activityCategoryOf;
  }

  private clearTimer(entry: { timer?: ReturnType<typeof setTimeout> }): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  private emitHeartbeat(conversationId: string, hb: TrackedHeartbeatEntry, now: () => number): void {
    if (hb.lastActivityAt === hb.lastEmittedActivityAt && hb.hasActiveTool === hb.lastEmittedHasTool) {
      return;
    }
    hb.lastEmittedActivityAt = hb.lastActivityAt;
    hb.lastEmittedHasTool = hb.hasActiveTool;
    hb.lastEmittedAt = now();
    try {
      this.onMemberHeartbeat?.(conversationId, {
        lastActivityAt: hb.lastActivityAt,
        hasActiveTool: hb.hasActiveTool,
      });
    } catch {
      // Heartbeat push failure must never disrupt turn activity tracking.
    }
  }

  private recordHeartbeat(
    conversationId: string,
    hasActiveToolUpdate: boolean | undefined,
    now: () => number,
    alreadyEmittedViaActivity = false,
  ): void {
    const ts = now();
    this.lastActivityAt.set(conversationId, ts);
    let hb = this.heartbeats.get(conversationId);
    if (!hb) {
      hb = {
        lastActivityAt: ts,
        hasActiveTool: hasActiveToolUpdate ?? false,
        lastEmittedAt: -Infinity,
        lastEmittedActivityAt: 0,
        lastEmittedHasTool: false,
      };
      this.heartbeats.set(conversationId, hb);
    } else {
      hb.lastActivityAt = ts;
      if (hasActiveToolUpdate !== undefined) {
        hb.hasActiveTool = hasActiveToolUpdate;
      }
    }
    if (!this.onMemberHeartbeat || alreadyEmittedViaActivity) {
      this.clearTimer(hb);
      hb.lastEmittedActivityAt = hb.lastActivityAt;
      hb.lastEmittedHasTool = hb.hasActiveTool;
      hb.lastEmittedAt = ts;
      return;
    }
    const elapsed = ts - hb.lastEmittedAt;
    if (elapsed >= this.lastActivityThrottleMs) {
      this.clearTimer(hb);
      this.emitHeartbeat(conversationId, hb, now);
      return;
    }
    if (hb.timer === undefined) {
      const waitMs = Math.max(0, this.lastActivityThrottleMs - elapsed);
      hb.timer = setTimeout(() => {
        hb.timer = undefined;
        if (this.heartbeats.get(conversationId) !== hb) return;
        this.emitHeartbeat(conversationId, hb, now);
      }, waitMs);
      hb.timer.unref?.();
    }
  }

  private emitEntry(conversationId: string, entry: TrackedActivityEntry, now: () => number): boolean {
    const nextKey = activityKey(entry.latest);
    if (nextKey === entry.lastEmittedKey) return false;
    const snapshot = entry.latest ? { ...entry.latest } : undefined;
    entry.lastEmittedKey = nextKey;
    entry.lastEmittedActivity = snapshot;
    entry.lastEmittedAt = now();
    if (!this.onMemberActivity) return false;
    try {
      return this.onMemberActivity(conversationId, snapshot ? { ...snapshot } : undefined) !== false;
    } catch {
      // 通知 UI 失败不能影响回合活动续期。
      return false;
    }
  }

  private recordLiveActivity(conversationId: string, live: LiveStateView, now: () => number): boolean {
    const ts = now();
    const extracted = extractSwarmMemberActivity(live, ts, this.activityCategoryOf) ?? undefined;
    let entry = this.entries.get(conversationId);
    if (!entry) {
      entry = { latest: undefined, lastEmittedActivity: undefined, lastEmittedKey: '', lastEmittedAt: -Infinity };
      this.entries.set(conversationId, entry);
    }
    const prevKey = activityKey(entry.latest);
    const nextKey = activityKey(extracted);
    if (extracted && entry.latest && nextKey === prevKey) {
      // 动作未变化（kind + label 相同）时保留动作开始时间，保证推送与 getActivity 一致。
      entry.latest = { ...extracted, at: entry.latest.at };
    } else if (extracted && nextKey === entry.lastEmittedKey && entry.lastEmittedActivity) {
      // 节流窗口内短时抖动后回到已推送动作时，沿用已推送的开始时间。
      entry.latest = { ...extracted, at: entry.lastEmittedActivity.at };
    } else {
      entry.latest = extracted;
    }
    if (nextKey === entry.lastEmittedKey) {
      // 动作回到已推送状态，取消未触发的尾随推送。
      this.clearTimer(entry);
      return false;
    }
    if (!this.onMemberActivity) {
      entry.lastEmittedKey = nextKey;
      entry.lastEmittedActivity = entry.latest ? { ...entry.latest } : undefined;
      entry.lastEmittedAt = ts;
      return false;
    }
    const elapsed = ts - entry.lastEmittedAt;
    if (elapsed >= this.throttleMs) {
      this.clearTimer(entry);
      return this.emitEntry(conversationId, entry, now);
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
    return false;
  }

  wrap(subscribe: SwarmActivitySubscriber, now: () => number): SwarmActivitySubscriber {
    return (conversationId, onActivity) => {
      this.refCounts.set(conversationId, (this.refCounts.get(conversationId) ?? 0) + 1);
      const unsub = subscribe(conversationId, (signal) => {
        const hasActiveToolUpdate = signal?.live ? hasActiveToolInLive(signal.live) : undefined;
        // Update timestamp BEFORE emitting activity so decorateSwarmMemberActivity includes fresh lastActivityAt.
        this.lastActivityAt.set(conversationId, now());
        const existingHb = this.heartbeats.get(conversationId);
        const ts = now();
        if (existingHb) {
          existingHb.lastActivityAt = ts;
          if (hasActiveToolUpdate !== undefined) existingHb.hasActiveTool = hasActiveToolUpdate;
        } else {
          this.heartbeats.set(conversationId, {
            lastActivityAt: ts,
            hasActiveTool: hasActiveToolUpdate ?? false,
            lastEmittedAt: -Infinity,
            lastEmittedActivityAt: 0,
            lastEmittedHasTool: false,
          });
        }
        const emittedActivity = signal?.live ? this.recordLiveActivity(conversationId, signal.live, now) : false;
        this.recordHeartbeat(conversationId, hasActiveToolUpdate, now, emittedActivity);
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
            this.clearConversation(conversationId, true);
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

  getHeartbeat(conversationId: string): SwarmMemberHeartbeat | undefined {
    const hb = this.heartbeats.get(conversationId);
    if (!hb || hb.lastActivityAt <= 0) return undefined;
    return { lastActivityAt: hb.lastActivityAt, hasActiveTool: hb.hasActiveTool };
  }

  clearConversation(conversationId: string, notifyActivityClear = false): void {
    this.refCounts.delete(conversationId);
    this.lastActivityAt.delete(conversationId);
    const hb = this.heartbeats.get(conversationId);
    if (hb) {
      this.clearTimer(hb);
      this.heartbeats.delete(conversationId);
    }
    const entry = this.entries.get(conversationId);
    if (entry) {
      this.clearTimer(entry);
      const hadEmitted = entry.lastEmittedKey !== '';
      this.entries.delete(conversationId);
      if (notifyActivityClear && hadEmitted) {
        try {
          this.onMemberActivity?.(conversationId, undefined);
        } catch {
          // 清理通知失败不影响退订。
        }
      }
    }
  }

  stop(): void {
    for (const entry of this.entries.values()) {
      this.clearTimer(entry);
    }
    for (const hb of this.heartbeats.values()) {
      this.clearTimer(hb);
    }
    this.entries.clear();
    this.heartbeats.clear();
    this.lastActivityAt.clear();
    this.refCounts.clear();
  }
}
