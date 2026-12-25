import type {
  SwarmDetailView,
  SwarmMemberView,
  SwarmMessageKind,
  SwarmMessageView,
  SwarmStatus,
  SwarmView,
} from '../../types';

export type MemberDisplayGroupKey =
  | 'working'
  | 'stopped'
  | 'waiting'
  | 'unknown'
  | 'killed'
  | 'failed_terminal'
  | 'ended'
  | 'killed_terminal';

export type MemberStopReasonKey = 'timeout' | 'error' | 'paused' | 'aborted';

export type SwarmPauseReasonKey =
  | 'board_limit'
  | 'auto_wake_limit'
  | 'deadline'
  | 'user_paused'
  | 'coordinator_paused'
  | 'stop_all'
  | 'topic_reset';

export function resolvePauseReasonKey(reason: string | undefined): SwarmPauseReasonKey | null {
  const clean = (reason ?? '').trim();
  switch (clean) {
    case 'board_limit':
    case 'auto_wake_limit':
    case 'deadline':
    case 'user_paused':
    case 'coordinator_paused':
    case 'stop_all':
    case 'topic_reset':
      return clean;
    default:
      return null;
  }
}

const KEY_MESSAGE_KINDS: ReadonlySet<SwarmMessageKind> = new Set<SwarmMessageKind>([
  'brief',
  'question',
  'handoff',
  'verdict',
  'user_note',
]);

const AUTO_FALLBACK_RE =
  /^(?:@[a-z0-9][a-z0-9_-]{0,23}\s+)?\[自动代发\]\s*分身\s+\S+\s+本轮结束未主动发帖，以下是最终回复摘要：\s*/i;

const CLOSE_SYSTEM_RE = /^Swarm已(收口完成|取消)(?:：([\s\S]+)|。)?$/;

const AVATAR_TONES = [
  'bg-indigo-500/15 text-indigo-700 dark:bg-indigo-400/20 dark:text-indigo-200',
  'bg-emerald-500/15 text-emerald-700 dark:bg-emerald-400/20 dark:text-emerald-200',
  'bg-sky-500/15 text-sky-700 dark:bg-sky-400/20 dark:text-sky-200',
  'bg-amber-500/15 text-amber-800 dark:bg-amber-400/20 dark:text-amber-200',
  'bg-violet-500/15 text-violet-700 dark:bg-violet-400/20 dark:text-violet-200',
  'bg-teal-500/15 text-teal-700 dark:bg-teal-400/20 dark:text-teal-200',
] as const;

export function isSwarmTerminal(status: SwarmStatus | undefined): boolean {
  return status === 'completed' || status === 'cancelled';
}

/** Resolve absolute card timestamp: active uses createdAt, terminal uses closedAt ?? updatedAt ?? createdAt. */
export function resolveSwarmCardTimestamp(
  swarm: Pick<SwarmView, 'status' | 'createdAt' | 'updatedAt' | 'closedAt'>,
): number | undefined {
  const ts = isSwarmTerminal(swarm.status)
    ? swarm.closedAt || swarm.updatedAt || swarm.createdAt
    : swarm.createdAt;
  return Number.isFinite(ts) && ts > 0 ? ts : undefined;
}

export function isKnownSwarmMemberState(state: string): state is SwarmMemberView['state'] {
  return state === 'working' || state === 'waiting' || state === 'stopped' || state === 'killed';
}

export function memberStopReasonKey(
  member: Pick<SwarmMemberView, 'state' | 'error'>,
  swarmStatus: SwarmStatus,
): MemberStopReasonKey | null {
  if (member.state !== 'stopped') return null;
  const err = (member.error ?? '').trim();
  if (err) {
    return /(?:超时|\b(?:timeout|timed?\s*out)\b)/i.test(err) ? 'timeout' : 'error';
  }
  if (swarmStatus === 'paused') return 'paused';
  return 'aborted';
}

export function resolveMemberDisplayGroup(
  member: Pick<SwarmMemberView, 'state' | 'error'>,
  swarmStatus: SwarmStatus,
): MemberDisplayGroupKey {
  if (isSwarmTerminal(swarmStatus)) {
    if (member.state === 'killed') return 'killed_terminal';
    if ((member.error ?? '').trim()) return 'failed_terminal';
    return 'ended';
  }
  if (member.state === 'working') return 'working';
  if (member.state === 'stopped') return 'stopped';
  if (member.state === 'waiting') return 'waiting';
  if (member.state === 'killed') return 'killed';
  return 'unknown';
}

export const ACTIVE_MEMBER_GROUP_ORDER: readonly MemberDisplayGroupKey[] = [
  'working',
  'stopped',
  'waiting',
  'unknown',
  'killed',
];

export const TERMINAL_MEMBER_GROUP_ORDER: readonly MemberDisplayGroupKey[] = [
  'failed_terminal',
  'ended',
  'killed_terminal',
];

export interface ParsedBoardBody {
  isAutoFallback: boolean;
  cleanBody: string;
}

export function parseAutoFallbackBody(body: string): ParsedBoardBody {
  const match = AUTO_FALLBACK_RE.exec(body);
  if (!match) return { isAutoFallback: false, cleanBody: body };
  return {
    isAutoFallback: true,
    cleanBody: body.slice(match[0].length).trim(),
  };
}

export function visibleBoardMentions(
  msg: Pick<SwarmMessageView, 'mentions'>,
  parsed: Pick<ParsedBoardBody, 'isAutoFallback'>,
): string[] {
  return parsed.isAutoFallback
    ? msg.mentions.filter((name) => name !== 'coordinator')
    : msg.mentions;
}

export interface CloseSystemInfo {
  outcome: 'completed' | 'cancelled';
  summary: string;
}

export function parseCloseSystemMessage(
  msg: Pick<SwarmMessageView, 'author' | 'kind' | 'body'>,
): CloseSystemInfo | null {
  if (msg.author !== 'system' || msg.kind !== 'system') return null;
  const match = CLOSE_SYSTEM_RE.exec(msg.body.trim());
  if (!match) return null;
  return {
    outcome: match[1] === '取消' ? 'cancelled' : 'completed',
    summary: (match[2] ?? '').trim(),
  };
}

export function extractCloseSummary(
  swarm: Pick<SwarmDetailView, 'status' | 'overview'> & { goal?: string },
  messages: readonly SwarmMessageView[],
): string {
  const stored = swarm.overview?.closeSummary?.trim();
  if (stored) return stored;
  if (!isSwarmTerminal(swarm.status)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const info = parseCloseSystemMessage(messages[i]!);
    if (info && info.summary) return info.summary;
  }
  const overviewSummary = swarm.overview?.summary?.trim() ?? '';
  if (!overviewSummary) return '';
  if (swarm.goal && isOverviewSummaryRedundant(overviewSummary, swarm.goal)) return '';
  return overviewSummary;
}

export function pickAvatarTone(name: string): string {
  if (name === 'coordinator') {
    return 'bg-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)] text-[var(--accent-brand)]';
  }
  if (name === 'user') {
    return 'bg-[var(--accent-brand)] text-white';
  }
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length]!;
}

export function avatarInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return '?';
  if (clean === 'coordinator') return 'CO';
  if (clean === 'user') return 'ME';
  const parts = clean.split(/[-_\s]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

export function formatShortClock(ts: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (Number.isFinite(nowMs)) {
    const now = new Date(nowMs);
    const isToday =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (!isToday) {
      return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
    }
  }
  return `${hh}:${mm}`;
}

/** Transcript clock with seconds and cross-day `M/D ` prefix (empty string on invalid timestamps). */
export function formatTranscriptClock(ts: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  if (Number.isFinite(nowMs)) {
    const now = new Date(nowMs);
    const isToday =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (!isToday) {
      return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}:${ss}`;
    }
  }
  return `${hh}:${mm}:${ss}`;
}

export function formatRemainingDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const totalMin = Math.ceil(ms / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

export function insertMentionAtCursor(
  draft: string,
  name: string,
  selectionStart: number,
  selectionEnd: number,
): { nextDraft: string; cursor: number; inserted: boolean } {
  const cleanName = name.trim();
  if (!cleanName) return { nextDraft: draft, cursor: selectionEnd, inserted: false };
  const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const existingRe = new RegExp(`(?<![a-z0-9._%+/=-])@${escaped}(?=$|[^a-z0-9_-])`, 'i');
  if (existingRe.test(draft)) {
    return { nextDraft: draft, cursor: selectionEnd, inserted: false };
  }
  const start = Math.max(0, Math.min(draft.length, selectionStart));
  const end = Math.max(start, Math.min(draft.length, selectionEnd));
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  const needLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const needTrailingSpace = after.length === 0 || !/^\s/.test(after);
  const token = `${needLeadingSpace ? ' ' : ''}@${cleanName}${needTrailingSpace ? ' ' : ''}`;
  return {
    nextDraft: `${before}${token}${after}`,
    cursor: before.length + token.length,
    inserted: true,
  };
}

export function hasInlineMention(text: string): boolean {
  return /(?<![a-z0-9._%+/=-])@[a-z0-9]/i.test(text);
}

export function formatSwarmDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export interface MemberActivityStats {
  messageCount: number;
  lastActiveAt?: number;
}

export function buildMemberActivityMap(
  messages: readonly SwarmMessageView[],
): Map<string, MemberActivityStats> {
  const map = new Map<string, MemberActivityStats>();
  for (const msg of messages) {
    if (msg.author === 'system' || msg.author === 'user') continue;
    const prev = map.get(msg.author);
    if (!prev) {
      map.set(msg.author, { messageCount: 1, lastActiveAt: msg.createdAt });
    } else {
      prev.messageCount += 1;
      if (msg.createdAt > (prev.lastActiveAt ?? 0)) {
        prev.lastActiveAt = msg.createdAt;
      }
    }
  }
  return map;
}

export function stripMarkdownPreview(raw: string, maxLen = 88): string {
  const stripped = raw
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(stripped);
  if (chars.length <= maxLen) return stripped;
  return `${chars.slice(0, maxLen).join('')}…`;
}

export function isLongMessageBody(body: string): boolean {
  if (Array.from(body).length > 420) return true;
  let lines = 1;
  for (let i = 0; i < body.length; i += 1) {
    if (body.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > 9) return true;
    }
  }
  return false;
}

export interface SwarmFlowStep {
  seq: number;
  author: string;
  targets: string[];
  kind: SwarmMessageKind;
  verdict?: SwarmMessageView['verdict'];
  isAutoFallback: boolean;
  isSystem: boolean;
  closeInfo: CloseSystemInfo | null;
  urgent: boolean;
  replyToSeq?: number;
  preview: string;
  cleanBody: string;
  createdAt: number;
}

export function buildFlowSteps(messages: readonly SwarmMessageView[]): SwarmFlowStep[] {
  return messages.map((msg) => {
    const isSystem = msg.author === 'system' || msg.kind === 'system' || msg.kind === 'model_switch';
    const closeInfo = parseCloseSystemMessage(msg);
    const parsed = isSystem ? { isAutoFallback: false, cleanBody: msg.body } : parseAutoFallbackBody(msg.body);
    return {
      seq: msg.seq,
      author: msg.author,
      targets: visibleBoardMentions(msg, parsed),
      kind: msg.kind,
      ...(msg.verdict ? { verdict: msg.verdict } : {}),
      isAutoFallback: parsed.isAutoFallback,
      isSystem,
      closeInfo,
      urgent: msg.urgent,
      replyToSeq: msg.replyToSeq,
      preview: stripMarkdownPreview(parsed.cleanBody, 80),
      cleanBody: parsed.cleanBody,
      createdAt: msg.createdAt,
    };
  });
}

export function isKeyBoardMessage(msg: SwarmMessageView): boolean {
  if (KEY_MESSAGE_KINDS.has(msg.kind)) return true;
  if (msg.urgent) return true;
  return Boolean(parseCloseSystemMessage(msg));
}

export function isOverviewSummaryRedundant(summary: string, goal: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, '').trim();
  const a = norm(summary);
  const b = norm(goal);
  if (!a || !b) return false;
  return a === b || (a.length >= 20 && b.includes(a)) || (b.length >= 20 && a.includes(b));
}

export interface MemberTreeNode {
  member: SwarmMemberView;
  children: MemberTreeNode[];
  orphanParent?: string;
  descendantCount: number;
  aliveDescendantCount: number;
  workingDescendantCount: number;
  attentionDescendantCount: number;
}

export function hasMemberHierarchy(
  members: readonly Pick<SwarmMemberView, 'parentName' | 'depth'>[],
): boolean {
  return members.some((m) => Boolean(m.parentName?.trim()) || (m.depth ?? 1) > 1);
}

export function countAliveDescendants(
  members: readonly Pick<SwarmMemberView, 'name' | 'parentName' | 'state'>[],
  rootName: string,
): number {
  const root = rootName.trim().toLowerCase();
  const childrenByParent = new Map<string, typeof members[number][]>();
  for (const m of members) {
    const parent = (m.parentName ?? '').trim().toLowerCase();
    if (!parent) continue;
    const list = childrenByParent.get(parent);
    if (list) list.push(m);
    else childrenByParent.set(parent, [m]);
  }
  const visited = new Set<string>([root]);
  const queue = [root];
  let count = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of childrenByParent.get(current) ?? []) {
      const key = child.name.trim().toLowerCase();
      if (visited.has(key)) continue;
      visited.add(key);
      if (child.state !== 'killed') count += 1;
      queue.push(key);
    }
  }
  return count;
}

export function ancestorMemberNames(
  members: readonly Pick<SwarmMemberView, 'name' | 'parentName'>[],
  targetName: string,
): string[] {
  const byName = new Map<string, Pick<SwarmMemberView, 'name' | 'parentName'>>();
  for (const m of members) byName.set(m.name.trim().toLowerCase(), m);
  const visited = new Set<string>([targetName.trim().toLowerCase()]);
  const out: string[] = [];
  let cursor = byName.get(targetName.trim().toLowerCase())?.parentName?.trim().toLowerCase() ?? '';
  while (cursor && !visited.has(cursor)) {
    const parent = byName.get(cursor);
    if (!parent) break;
    visited.add(cursor);
    out.push(parent.name);
    cursor = parent.parentName?.trim().toLowerCase() ?? '';
  }
  return out;
}

export function buildMemberTree(
  members: readonly SwarmMemberView[],
  swarmStatus: SwarmStatus,
  options?: { knownParentNames?: ReadonlySet<string> },
): MemberTreeNode[] {
  const order = isSwarmTerminal(swarmStatus) ? TERMINAL_MEMBER_GROUP_ORDER : ACTIVE_MEMBER_GROUP_ORDER;
  const rank = (m: SwarmMemberView): number => order.indexOf(resolveMemberDisplayGroup(m, swarmStatus));
  const byName = new Map<string, SwarmMemberView>();
  for (const m of members) byName.set(m.name.trim().toLowerCase(), m);

  const childrenMap = new Map<string, SwarmMemberView[]>();
  const roots: Array<{ member: SwarmMemberView; orphanParent?: string }> = [];

  for (const m of members) {
    const parentKey = (m.parentName ?? '').trim().toLowerCase();
    if (!parentKey) {
      roots.push({ member: m });
      continue;
    }
    if (parentKey === m.name.trim().toLowerCase()) {
      roots.push({ member: m, orphanParent: m.parentName?.trim() || parentKey });
      continue;
    }
    if (!byName.has(parentKey)) {
      if (options?.knownParentNames?.has(parentKey)) {
        roots.push({ member: m });
      } else {
        roots.push({ member: m, orphanParent: m.parentName?.trim() || parentKey });
      }
      continue;
    }
    const list = childrenMap.get(parentKey);
    if (list) list.push(m);
    else childrenMap.set(parentKey, [m]);
  }

  const visited = new Set<string>();
  const buildNode = (member: SwarmMemberView, orphanParent?: string): MemberTreeNode => {
    const key = member.name.trim().toLowerCase();
    visited.add(key);
    const rawChildren = [...(childrenMap.get(key) ?? [])].sort(
      (a, b) => rank(a) - rank(b) || a.createdAt - b.createdAt,
    );
    const children: MemberTreeNode[] = [];
    let descendantCount = 0;
    let aliveDescendantCount = 0;
    let workingDescendantCount = 0;
    let attentionDescendantCount = 0;

    for (const child of rawChildren) {
      const childKey = child.name.trim().toLowerCase();
      if (visited.has(childKey)) continue;
      const node = buildNode(child);
      children.push(node);
      descendantCount += 1 + node.descendantCount;
      aliveDescendantCount += (child.state !== 'killed' ? 1 : 0) + node.aliveDescendantCount;
      const childGroup = resolveMemberDisplayGroup(child, swarmStatus);
      workingDescendantCount += (childGroup === 'working' ? 1 : 0) + node.workingDescendantCount;
      attentionDescendantCount +=
        (childGroup === 'stopped' || childGroup === 'failed_terminal' ? 1 : 0) + node.attentionDescendantCount;
    }

    return {
      member,
      children,
      ...(orphanParent ? { orphanParent } : {}),
      descendantCount,
      aliveDescendantCount,
      workingDescendantCount,
      attentionDescendantCount,
    };
  };

  roots.sort((a, b) => rank(a.member) - rank(b.member) || a.member.createdAt - b.member.createdAt);
  const result = roots.map(({ member, orphanParent }) => buildNode(member, orphanParent));

  // Cycle fallback: guarantee no member is ever dropped if corrupt DB links form a loop.
  for (const m of members) {
    if (!visited.has(m.name.trim().toLowerCase())) {
      result.push(buildNode(m, m.parentName?.trim() || undefined));
    }
  }
  return result;
}
