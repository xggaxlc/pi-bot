import type { DatabaseSync } from 'node:sqlite';
import { sanitizeSwarmInlineText, type SwarmMemberActivity, type SwarmMemberView } from '../../contracts/swarm.js';
import {
  type SwarmCoordinatorWakeSummary,
  type SwarmRow,
  getActiveSwarmByConversation,
  getSwarmCoordinatorWakeSummary,
  listSwarmMemberRows,
  memberCountsOf,
  parseMentions,
} from '../../db/swarms.js';
import { neutralizeIdentityPrefixes } from '../../security/external-content.js';
import { cachedPrepare } from '../../util/db.js';
import { formatActiveDmSwarmNote } from './coordinator-kickoff.js';
import {
  neutralizeAutoFallbackMarker,
  neutralizeSwarmBoardBody,
  stripLeadingMentions,
  stripVerifiedAutoFallbackHeader,
} from './mentions.js';
import { loadLatestMemberDispatches, type MemberDispatchEntry } from './member-summary.js';
import { attachMemberReviews } from './review-state.js';
import { pauseReasonText } from './router-notices.js';

export const MAX_DM_PROGRESS_NOTE_CHARS = 1200;
export const DM_PROGRESS_MEMBER_LINE_CHARS = 80;
/** 连续无变化达到该次数时强制重发一次完整快照（兜底外部 ACP 压缩或其它未感知到的上下文裁剪）。 */
export const DM_PROGRESS_FORCE_RESEND_AFTER = 5;

export interface DmProgressDbLike {
  readonly db: DatabaseSync;
  listOpenWorkDecisions?(workId: string): ReadonlyArray<{ progressId: string }>;
}

interface MemberSummaryEntry {
  seq: number;
  dispatchSeq: number;
  dispatchTitle: string;
  text: string;
}

interface CachedDmSnapshot {
  swarmId: string;
  signature: string;
  unchangedCount: number;
}

function charLen(text: string): number {
  return Array.from(text).length;
}

function clipChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, maxChars).join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

function sanitizeInline(raw: string | undefined, maxChars: number): string {
  const neutralized = neutralizeIdentityPrefixes(raw ?? '');
  const single = sanitizeSwarmInlineText(neutralized, maxChars + 1);
  return clipChars(single, maxChars);
}

function sanitizeMemberPostFirstLine(
  msg: { author: string; kind: string; mentions: readonly string[]; body: string },
  maxChars: number,
): string {
  const unwrapped = stripVerifiedAutoFallbackHeader(msg);
  const neutralized = neutralizeSwarmBoardBody(unwrapped.body);
  const lines = neutralized.split(/[\r\n\v\f\u0085\u2028\u2029]+/);
  let effective = '';
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const withoutMentions = stripLeadingMentions(trimmed);
    if (!withoutMentions) continue;
    effective = withoutMentions;
    break;
  }
  return sanitizeInline(neutralizeAutoFallbackMarker(effective), maxChars);
}

function formatTitleWithPost(title: string, post: string, maxChars: number): string {
  const sep = '｜';
  if (!post) return clipChars(title, maxChars);
  if (charLen(title) + 1 + charLen(post) <= maxChars) {
    return `${title}${sep}${post}`;
  }
  const titleBudget = Math.min(charLen(title), 32);
  const clippedTitle = clipChars(title, titleBudget);
  const postBudget = Math.max(4, maxChars - charLen(clippedTitle) - 1);
  return `${clippedTitle}${sep}${clipChars(post, postBudget)}`;
}

function buildMemberSummaryEntry(
  post: { seq: number; text: string } | undefined,
  dispatch: MemberDispatchEntry | undefined,
): MemberSummaryEntry | undefined {
  if (!dispatch && !post) return undefined;
  if (dispatch && (!post || post.seq < dispatch.seq)) {
    return {
      seq: dispatch.seq,
      dispatchSeq: dispatch.seq,
      dispatchTitle: dispatch.title,
      text: clipChars(dispatch.snapshotFallbackText, DM_PROGRESS_MEMBER_LINE_CHARS),
    };
  }
  if (dispatch && dispatch.hasExplicitTitle && dispatch.title && post) {
    return {
      seq: post.seq,
      dispatchSeq: dispatch.seq,
      dispatchTitle: dispatch.title,
      text: formatTitleWithPost(dispatch.title, post.text, DM_PROGRESS_MEMBER_LINE_CHARS),
    };
  }
  return {
    seq: post!.seq,
    dispatchSeq: dispatch?.seq ?? 0,
    dispatchTitle: dispatch?.title ?? '',
    text: post!.text,
  };
}

export function formatCompactDuration(ms: number): string {
  const safeMs = Math.max(0, Math.floor(ms));
  const totalSec = Math.floor(safeMs / 1000);
  if (totalSec < 60) return `${totalSec}秒`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}分`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return remMin > 0 ? `${totalHours}小时${remMin}分` : `${totalHours}小时`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}天${remHours}小时` : `${days}天`;
}

function loadRunningWakeStartedAt(db: DatabaseSync, swarmId: string): Map<string, number> {
  const rows = cachedPrepare(
    db,
    `SELECT id, started_at, created_at FROM swarm_wakes
     WHERE swarm_id = ? AND status = 'running' AND member_name <> 'coordinator'`,
  ).all(swarmId) as Array<{ id?: unknown; started_at?: unknown; created_at?: unknown }>;
  const map = new Map<string, number>();
  for (const row of rows) {
    const id = String(row.id ?? '');
    const startedAt = typeof row.started_at === 'number' ? row.started_at : Number(row.created_at ?? 0);
    if (id && Number.isFinite(startedAt) && startedAt > 0) {
      map.set(id, startedAt);
    }
  }
  return map;
}

function loadLatestMemberPosts(db: DatabaseSync, swarmId: string): Map<string, { seq: number; text: string }> {
  const rows = cachedPrepare(
    db,
    `SELECT m.author, m.seq, m.kind, m.mentions_json, m.body
     FROM swarm_messages m
     INNER JOIN (
       SELECT author, MAX(seq) AS max_seq
       FROM swarm_messages
       WHERE swarm_id = ?
       GROUP BY author
     ) latest ON latest.author = m.author AND latest.max_seq = m.seq
     WHERE m.swarm_id = ?`,
  ).all(swarmId, swarmId) as Array<{
    author?: unknown;
    seq?: unknown;
    kind?: unknown;
    mentions_json?: unknown;
    body?: unknown;
  }>;
  const map = new Map<string, { seq: number; text: string }>();
  for (const row of rows) {
    const author = String(row.author ?? '');
    if (!author || author === 'coordinator' || author === 'user' || author === 'system') continue;
    const text = sanitizeMemberPostFirstLine(
      {
        author,
        kind: String(row.kind ?? ''),
        mentions: parseMentions(row.mentions_json),
        body: String(row.body ?? ''),
      },
      DM_PROGRESS_MEMBER_LINE_CHARS,
    );
    map.set(author, { seq: Number(row.seq ?? 0), text });
  }
  return map;
}



function memberPriority(member: SwarmMemberView): number {
  if (member.state === 'stopped' && member.error.trim() !== '') return 0;
  if (member.state === 'working') return 1;
  if (member.state === 'stopped') return 2;
  return 3;
}

function formatReminder(swarm: SwarmRow, conversationId: string): string {
  const safeTitle = sanitizeInline(swarm.title, 200) || swarm.id;
  if (swarm.status === 'paused') {
    const safeReason = sanitizeInline(pauseReasonText(swarm.pauseReason), 120);
    return [
      `[Swarm 已暂停] 当前主对话的 Swarm「${safeTitle}」（${swarm.id}）已暂停（原因：${safeReason}）。`,
      '若用户问进度请直接依据下方快照回答；如需继续请调用 swarm({ action: "resume" }) 或提示用户恢复，如需收口请调用 close。',
    ].join('\n');
  }
  if (swarm.coordinatorWorkConversationId.trim()) {
    return formatActiveDmSwarmNote(swarm, conversationId);
  }
  return [
    `[Swarm 运行中] 当前主对话的 Swarm「${safeTitle}」（${swarm.id}）尚未创建独立协调者会话，将在成员首次 @coordinator 或全员待命时自动启动。`,
    '请勿在主对话另起竞争性编排循环；若用户本条是中途指示，请用 swarm_post（@coordinator）转交，或仅做高层 pause / close。',
  ].join('\n');
}

function formatOmittedFooter(omitted: readonly SwarmMemberView[]): string {
  if (omitted.length === 0) return '';
  const omittedWaiting = omitted.filter((m) => m.state === 'waiting').length;
  if (omittedWaiting === omitted.length) return `另有 ${omitted.length} 个待命`;
  if (omittedWaiting > 0) return `另有 ${omitted.length} 个成员未展开（其中 ${omittedWaiting} 个待命）`;
  return `另有 ${omitted.length} 个成员未展开`;
}

function buildSnapshotSignature(input: {
  swarm: SwarmRow;
  coordSummary: SwarmCoordinatorWakeSummary;
  openDecisionIds: readonly string[];
  aliveMembers: readonly SwarmMemberView[];
  killedCount: number;
  summaryByMember: ReadonlyMap<string, MemberSummaryEntry>;
}): string {
  const { swarm, coordSummary, openDecisionIds, aliveMembers, killedCount, summaryByMember } = input;
  const sortedMembers = [...aliveMembers].sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify({
    swarmId: swarm.id,
    status: swarm.status,
    pauseReason: swarm.pauseReason,
    hasWorkSession: Boolean(swarm.coordinatorWorkConversationId.trim()),
    coordFailed: coordSummary.status === 'failed',
    coordError: coordSummary.status === 'failed' ? coordSummary.lastError : '',
    openDecisionIds: [...openDecisionIds].sort(),
    killedCount,
    members: sortedMembers.map((m) => {
      const summary = summaryByMember.get(m.name);
      return [
        m.name,
        m.state,
        m.error.trim(),
        m.review?.state ?? '',
        m.review?.rejectCount ?? 0,
        summary?.seq ?? 0,
        summary?.dispatchSeq ?? 0,
        summary?.dispatchTitle ?? '',
        summary?.text ?? '',
      ];
    }),
  });
}

/** Safe Chinese summary of current member activity (never includes raw command text). */
export function formatSafeActivityHint(activity: SwarmMemberActivity | undefined): string {
  if (!activity) return '';
  const file = activity.label ? sanitizeInline(activity.label, 32) : '';
  switch (activity.kind) {
    case 'thinking':
      return '思考中';
    case 'reading':
      return file ? `正在读 ${file}` : '正在读取文件';
    case 'editing':
      return file ? `正在改 ${file}` : '正在修改文件';
    case 'testing':
      return '正在跑测试';
    case 'command':
      return '正在执行命令';
    case 'messaging':
      return '正在发消息';
    default:
      return '';
  }
}

function formatReviewTag(member: SwarmMemberView): string {
  const state = member.review?.state;
  if (state === 'rejected') {
    return member.review && member.review.rejectCount > 1 ? `·已退回${member.review.rejectCount}次` : '·已退回';
  }
  if (state === 'pending_review') return '·待复查';
  return '';
}

function formatMemberLine(
  member: SwarmMemberView,
  summary: MemberSummaryEntry | undefined,
  hasPosted: boolean,
  activity: SwarmMemberActivity | undefined,
  startedAtMap: ReadonlyMap<string, number>,
  now: number,
): string {
  const activityHint = member.state === 'working' && !hasPosted ? formatSafeActivityHint(activity) : '';
  const baseText = summary?.text || '（暂无发言）';
  const text = activityHint
    ? summary?.dispatchTitle
      ? formatTitleWithPost(summary.dispatchTitle, activityHint, DM_PROGRESS_MEMBER_LINE_CHARS)
      : activityHint
    : baseText;
  const reviewTag = formatReviewTag(member);
  if (member.state === 'working') {
    const startAt = (member.activeWakeId ? startedAtMap.get(member.activeWakeId) : undefined) ?? member.updatedAt;
    const elapsed = formatCompactDuration(Math.max(0, now - startAt));
    return `- ${member.name} [工作中 ${elapsed}${reviewTag}] ${text}`;
  }
  if (member.state === 'stopped' && member.error.trim()) {
    const safeErr = sanitizeInline(member.error, 60);
    return `- ${member.name} [失败${reviewTag}] ${text}（错误：${safeErr}）`;
  }
  if (member.state === 'stopped') {
    return `- ${member.name} [停止${reviewTag}] ${text}`;
  }
  return `- ${member.name} [待命${reviewTag}] ${text}`;
}

export function buildDmSwarmProgressNote(input: {
  swarm: SwarmRow;
  conversationId: string;
  members: readonly SwarmMemberView[];
  coordSummary: SwarmCoordinatorWakeSummary;
  openDecisionIds: readonly string[];
  runningWakeStartedAt: ReadonlyMap<string, number>;
  summaryByMember: ReadonlyMap<string, MemberSummaryEntry>;
  postedMembers?: ReadonlySet<string>;
  getMemberActivity?: (conversationId: string) => SwarmMemberActivity | undefined;
  now: number;
}): { reminder: string; fullNote: string; signature: string } {
  const { swarm, conversationId, members, coordSummary, openDecisionIds, runningWakeStartedAt, summaryByMember, postedMembers, getMemberActivity, now } = input;
  const reminder = formatReminder(swarm, conversationId);
  const counts = memberCountsOf(members);
  const aliveMembers = members.filter((m) => m.state !== 'killed');
  const elapsed = formatCompactDuration(Math.max(0, now - swarm.createdAt));
  const killedPart = counts.killed > 0 ? ` / 已终止 ${counts.killed}` : '';
  const summaryLine = `[进展快照] 成员 ${counts.total}（工作中 ${counts.working} / 待命 ${counts.waiting} / 停止或失败 ${counts.stopped}${killedPart}）· 已进行 ${elapsed}`;

  const failedMembers = aliveMembers
    .filter((m) => m.state === 'stopped' && m.error.trim() !== '')
    .sort((a, b) => a.name.localeCompare(b.name));
  const attentionParts: string[] = [];
  if (failedMembers.length > 0) {
    attentionParts.push(`唤醒失败：${failedMembers.map((m) => m.name).join('、')}`);
  }
  if (coordSummary.status === 'failed') {
    const safeCoordErr = sanitizeInline(coordSummary.lastError, 60);
    attentionParts.push(`协调者唤醒失败${safeCoordErr ? `（${safeCoordErr}）` : ''}`);
  }
  if (openDecisionIds.length > 0) {
    attentionParts.push(`未回答决定卡：${openDecisionIds.length} 张`);
  }

  const headerParts = [reminder, summaryLine];
  if (attentionParts.length > 0) {
    headerParts.push(`注意：${attentionParts.join('；')}`);
  }

  const orderedMembers = [...aliveMembers].sort((a, b) => {
    const pa = memberPriority(a);
    const pb = memberPriority(b);
    return pa !== pb ? pa - pb : a.name.localeCompare(b.name);
  });

  const shownLines: string[] = [];
  for (let i = 0; i < orderedMembers.length; i += 1) {
    const target = orderedMembers[i]!;
    const line = formatMemberLine(
      target,
      summaryByMember.get(target.name),
      postedMembers?.has(target.name) ?? false,
      getMemberActivity?.(target.conversationId),
      runningWakeStartedAt,
      now,
    );
    const nextFooter = formatOmittedFooter(orderedMembers.slice(i + 1));
    const candidate = [...headerParts, ...shownLines, line, ...(nextFooter ? [nextFooter] : [])].join('\n');
    if (charLen(candidate) <= MAX_DM_PROGRESS_NOTE_CHARS) {
      shownLines.push(line);
      continue;
    }
    break;
  }

  const omittedFooter = formatOmittedFooter(orderedMembers.slice(shownLines.length));
  const combined = [...headerParts, ...shownLines, ...(omittedFooter ? [omittedFooter] : [])].join('\n');
  const fullNote = clipChars(combined, MAX_DM_PROGRESS_NOTE_CHARS);
  const signature = buildSnapshotSignature({
    swarm,
    coordSummary,
    openDecisionIds,
    aliveMembers,
    killedCount: counts.killed,
    summaryByMember,
  });
  return { reminder, fullNote, signature };
}

/** 维护每个主对话最近一次发送的 Swarm 进展快照签名，实现无变化去重、重启与压缩后重发。 */
export class DmProgressNoteTracker {
  private readonly lastSent = new Map<string, CachedDmSnapshot>();

  clear(conversationId?: string): void {
    if (conversationId) {
      this.lastSent.delete(conversationId);
      return;
    }
    this.lastSent.clear();
  }

  build(
    db: DmProgressDbLike,
    conversationId: string,
    now: number,
    getMemberActivity?: (conversationId: string) => SwarmMemberActivity | undefined,
  ): string {
    const swarm = getActiveSwarmByConversation(db.db, conversationId);
    if (
      !swarm ||
      swarm.coordinatorConversationId !== conversationId ||
      swarm.coordinatorWorkConversationId === conversationId ||
      (swarm.status !== 'active' && swarm.status !== 'paused')
    ) {
      this.lastSent.delete(conversationId);
      return '';
    }

    const rawMembers = listSwarmMemberRows(db.db, swarm.id);
    const { members } = attachMemberReviews(db.db, swarm.id, rawMembers);
    const aliveMembers = members.filter((m) => m.state !== 'killed');
    const coordSummary = getSwarmCoordinatorWakeSummary(db.db, swarm.id);
    const openDecisionIds = db.listOpenWorkDecisions
      ? db.listOpenWorkDecisions(`swarm:${swarm.id}`).map((row) => row.progressId)
      : [];
    const runningWakeStartedAt = loadRunningWakeStartedAt(db.db, swarm.id);
    const latestPosts = loadLatestMemberPosts(db.db, swarm.id);
    const latestDispatches = loadLatestMemberDispatches(db.db, swarm.id, aliveMembers);
    const summaryByMember = new Map<string, MemberSummaryEntry>();
    for (const member of aliveMembers) {
      const entry = buildMemberSummaryEntry(latestPosts.get(member.name), latestDispatches.get(member.name));
      if (entry) summaryByMember.set(member.name, entry);
    }

    const { reminder, fullNote, signature } = buildDmSwarmProgressNote({
      swarm,
      conversationId,
      members,
      coordSummary,
      openDecisionIds,
      runningWakeStartedAt,
      summaryByMember,
      postedMembers: new Set(latestPosts.keys()),
      getMemberActivity,
      now,
    });

    const prev = this.lastSent.get(conversationId);
    if (prev && prev.swarmId === swarm.id && prev.signature === signature) {
      const nextUnchanged = prev.unchangedCount + 1;
      if (nextUnchanged < DM_PROGRESS_FORCE_RESEND_AFTER) {
        this.lastSent.set(conversationId, { swarmId: swarm.id, signature, unchangedCount: nextUnchanged });
        return `${reminder}\n进展与上次快照相同；上文找不到快照时用 swarm 工具（action=status）查询。`;
      }
    }

    this.lastSent.set(conversationId, { swarmId: swarm.id, signature, unchangedCount: 0 });
    return fullNote;
  }
}
