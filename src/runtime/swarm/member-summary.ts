import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_MEMBER_TITLE_CHARS,
  sanitizeSwarmInlineText,
  type SwarmMemberView,
  type SwarmMessageView,
} from '../../contracts/swarm.js';
import { listSwarmMemberRows, parseMentions } from '../../db/swarms.js';
import { neutralizeIdentityPrefixes } from '../../security/external-content.js';
import { cachedPrepare } from '../../util/db.js';
import { neutralizeSwarmBoardBody } from './mentions.js';

export const MEMBER_TITLE_PREFIX = '任务：';
const TITLE_LINE_RE = /^任务[：:]\s*(.+)$/;
const WORK_DIR_META_RE = /^(?:工作目录|分支|worktree)[：:][^\r\n]*(?:[\r\n]+)+([\s\S]+)$/i;
const SHARD_SECTION_RE = /(?:^|[\r\n]+)\s*本分片负责[：:]\s*([^\r\n]+)/;
const LEADING_FILLER_RE =
  /^(?:你是[^，,。：:\r\n]{0,20}[，,。：:\s]+)?(?:你(?:现在)?(?:的?任务是|负责|来负责|来|需要)|请(?:你)?(?:负责|协助|帮忙|先)?|本次任务[：:]|任务说明[：:]|任务[：:]|目标[：:]|本分片负责[：:])\s*/;
const TRAILING_NOISE_RE = /[。；;]\s*(?:issue\s*原文|原文(?:用|请|在)|详情(?:用|请|见)|请?先(?:用|看|读))[\s\S]*$/i;

export const MAX_FALLBACK_SUMMARY_CHARS = 80;

export function clipSummaryChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, maxChars).join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

function charLen(text: string): number {
  return Array.from(text).length;
}

/** 单行清洗并中和身份前缀、伪造 `[主对话转达]` 与 `[#N ...]` 块头。 */
export function sanitizeMemberSummaryText(raw: string | undefined, maxChars: number): string {
  const neutralized = neutralizeIdentityPrefixes(neutralizeSwarmBoardBody(raw ?? ''));
  const single = sanitizeSwarmInlineText(neutralized.replace(/\s+/g, ' '), maxChars + 1);
  return clipSummaryChars(single, maxChars);
}

/** 校验并清洗显式传入的成员短说明（去换行/伪造标记/重复 `任务：` 前缀，限 40 字）。 */
export function normalizeMemberTitle(raw: string | undefined, maxChars = MAX_MEMBER_TITLE_CHARS): string {
  if (typeof raw !== 'string') return '';
  const collapsed = sanitizeSwarmInlineText(neutralizeIdentityPrefixes(neutralizeSwarmBoardBody(raw)), maxChars * 2)
    .replace(/\s+/g, ' ')
    .replace(TITLE_LINE_RE, '$1')
    .trim();
  if (!collapsed) return '';
  return clipSummaryChars(collapsed, maxChars);
}

/** 仅在无显式 `任务：` 时剥离常见口语铺垫，避免删掉用户显式写的短说明或短任务正文。 */
export function stripBriefBoilerplate(raw: string): string {
  let text = raw.trim();
  if (!text) return '';
  const withoutNoise = text.replace(TRAILING_NOISE_RE, '').trim();
  if (charLen(withoutNoise) >= 4) text = withoutNoise;
  const withoutLead = text.replace(LEADING_FILLER_RE, '').trim();
  if (charLen(withoutLead) >= 2) text = withoutLead;
  return text.replace(/[。；;]+$/, '').trim() || raw.trim();
}

/** 从一段任务文本取适合短说明的首行片段（用于 `tasks` 批量分片区分）。 */
function extractShardLabel(raw: string, maxChars: number): string {
  const firstLine = (raw ?? '')
    .split(/[\r\n\v\f\u0085\u2028\u2029]+/)
    .map((line) => line.trim())
    .find(Boolean) ?? '';
  const neutralized = neutralizeIdentityPrefixes(neutralizeSwarmBoardBody(firstLine));
  const cleaned = stripBriefBoilerplate(sanitizeSwarmInlineText(neutralized.replace(/\s+/g, ' '), maxChars * 2));
  return clipSummaryChars(cleaned, maxChars);
}

/**
 * 为 `addMembers` 的每个分片计算要写入 `brief` 首行的短说明：
 * - 未传 `title` 时全部返回 `undefined`，保持原有 brief 文本与旧测试行为不变。
 * - 单成员：直接使用清洗后的 `title`。
 * - `tasks` 批量（>1）：优先拼 `baseTitle：shardTask`；超长或发生重名时带 `i/k` 编号保证各分片可区分。
 * - `n` 批量（>1）：追加 `（i/n）` 区分各分片。
 */
export function resolveMemberShardTitles(input: {
  title?: string;
  tasks?: readonly string[];
  count: number;
}): Array<string | undefined> {
  const baseTitle = normalizeMemberTitle(input.title, MAX_MEMBER_TITLE_CHARS);
  if (!baseTitle) {
    return Array.from({ length: input.count }, () => undefined);
  }
  const tasks = input.tasks && input.tasks.length > 0 ? input.tasks : undefined;
  if (tasks && tasks.length > 1) {
    const rawCandidates = tasks.map((task) => {
      const shard = extractShardLabel(task, MAX_MEMBER_TITLE_CHARS);
      if (!shard) return '';
      if (charLen(baseTitle) + 1 + charLen(shard) <= MAX_MEMBER_TITLE_CHARS) {
        return `${baseTitle}：${shard}`;
      }
      const baseBudget = Math.min(charLen(baseTitle), 16);
      const shardBudget = Math.max(4, MAX_MEMBER_TITLE_CHARS - baseBudget - 1);
      return `${clipSummaryChars(baseTitle, baseBudget)}：${clipSummaryChars(shard, shardBudget)}`;
    });
    const seen = new Set<string>();
    const hasDuplicate = rawCandidates.some((item) => {
      if (!item || seen.has(item)) return true;
      seen.add(item);
      return false;
    });
    if (!hasDuplicate) return rawCandidates;
    return tasks.map((task, idx) => {
      const tag = `（${idx + 1}/${tasks.length}）`;
      const avail = Math.max(4, MAX_MEMBER_TITLE_CHARS - charLen(tag));
      const shard = extractShardLabel(task, avail);
      const combined = shard && charLen(baseTitle) + 1 + charLen(shard) <= avail
        ? `${baseTitle}：${shard}${tag}`
        : shard
          ? `${clipSummaryChars(baseTitle, Math.min(charLen(baseTitle), 12))}：${clipSummaryChars(shard, Math.max(3, avail - Math.min(charLen(baseTitle), 12) - 1))}${tag}`
          : `${clipSummaryChars(baseTitle, avail)}${tag}`;
      return clipSummaryChars(combined, MAX_MEMBER_TITLE_CHARS);
    });
  }
  if (input.count > 1) {
    return Array.from({ length: input.count }, (_, idx) => {
      const tag = `（${idx + 1}/${input.count}）`;
      const baseAvail = Math.max(1, MAX_MEMBER_TITLE_CHARS - charLen(tag));
      return `${clipSummaryChars(baseTitle, baseAvail)}${tag}`;
    });
  }
  return [baseTitle];
}

export interface ParsedDispatchSummary {
  hasExplicitTitle: boolean;
  /** 仅当消息显式携带 `任务：` 行时非空（已清洗、<=40 字）。 */
  title: string;
  /** 成员卡片展示的短说明（<=40 字）。 */
  summaryText: string;
  /** 进展快照在该成员尚未回复此派活时展示的文本（<=80 字）。 */
  snapshotFallbackText: string;
}

/** 解析派发给某个成员的 `brief` / `handoff` 消息正文。 */
export function parseDispatchSummary(memberName: string, rawBody: string): ParsedDispatchSummary {
  const escaped = memberName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let cleaned = (rawBody ?? '').replace(new RegExp(`^@${escaped}\\s+`, 'i'), '').trim();
  const neutralizedBody = neutralizeSwarmBoardBody(cleaned);
  const rawLines = neutralizedBody.split(/[\r\n\v\f\u0085\u2028\u2029]+/);
  const firstNonEmpty = rawLines.find((line) => line.trim() !== '')?.trim() ?? '';
  const explicitMatch = firstNonEmpty.match(TITLE_LINE_RE);
  if (explicitMatch?.[1]?.trim()) {
    const title = sanitizeMemberSummaryText(explicitMatch[1], MAX_MEMBER_TITLE_CHARS);
    if (title) {
      return {
        hasExplicitTitle: true,
        title,
        summaryText: title,
        snapshotFallbackText: title,
      };
    }
  }

  let body = cleaned;
  for (let i = 0; i < 3; i += 1) {
    const metaMatch = body.match(WORK_DIR_META_RE);
    if (metaMatch?.[1]?.trim()) {
      body = metaMatch[1].trim();
      continue;
    }
    break;
  }
  const shardMatch = body.match(SHARD_SECTION_RE);
  const candidateSource = shardMatch?.[1]?.trim() ? shardMatch[1].trim() : body;
  const candidateLine =
    neutralizeSwarmBoardBody(candidateSource)
      .split(/[\r\n\v\f\u0085\u2028\u2029]+/)
      .find((line) => line.trim() !== '') ?? '';
  const stripped = stripBriefBoilerplate(candidateLine);
  const fallbackText = sanitizeMemberSummaryText(stripped, MAX_FALLBACK_SUMMARY_CHARS);
  return {
    hasExplicitTitle: false,
    title: '',
    summaryText: clipSummaryChars(fallbackText, MAX_MEMBER_TITLE_CHARS),
    snapshotFallbackText: fallbackText,
  };
}

export interface MemberDispatchEntry extends ParsedDispatchSummary {
  seq: number;
  kind: 'brief' | 'handoff';
}

function isAllowedDispatcher(author: string, parentName: string | undefined): boolean {
  const normalizedAuthor = author.trim().toLowerCase();
  if (normalizedAuthor === 'coordinator') return true;
  const parent = (parentName ?? '').trim().toLowerCase();
  return parent !== '' && normalizedAuthor === parent;
}

/**
 * 批量读取每个成员最新一条来自协调者或其父成员的派活消息（`brief` 或 `handoff`）。
 * 规则：
 * - 同级互 @（`handoff`）不覆盖目标成员的任务说明；
 * - 协调者/父成员的 `update` / `question` 视为当前任务的沟通，不清掉说明；
 * - 协调者/父成员发出的新 `brief` 或 `handoff` 视为新派活（复用成员）：
 *   有 `任务：` 时更新为新标题，无 `任务：` 时旧标题自动失效并回退新派活的首行摘要。
 */
export function loadLatestMemberDispatches(
  db: DatabaseSync,
  swarmId: string,
  members: ReadonlyArray<Pick<SwarmMemberView, 'name' | 'parentName'>>,
): Map<string, MemberDispatchEntry> {
  const map = new Map<string, MemberDispatchEntry>();
  if (members.length === 0) return map;
  const parentByName = new Map<string, string>();
  for (const m of members) {
    parentByName.set(m.name, (m.parentName ?? '').trim().toLowerCase());
  }
  const rows = cachedPrepare(
    db,
    `SELECT seq, author, kind, mentions_json, body FROM swarm_messages
     WHERE swarm_id = ? AND kind IN ('brief', 'handoff')
     ORDER BY seq DESC`,
  ).all(swarmId) as Array<{
    seq?: unknown;
    author?: unknown;
    kind?: unknown;
    mentions_json?: unknown;
    body?: unknown;
  }>;
  for (const row of rows) {
    if (map.size >= parentByName.size) break;
    const author = String(row.author ?? '');
    const kind = String(row.kind ?? '') === 'handoff' ? 'handoff' : 'brief';
    const seq = Number(row.seq ?? 0);
    const body = String(row.body ?? '');
    const mentions = parseMentions(row.mentions_json);
    for (const target of mentions) {
      if (!parentByName.has(target) || map.has(target)) continue;
      if (!isAllowedDispatcher(author, parentByName.get(target))) continue;
      const parsed = parseDispatchSummary(target, body);
      map.set(target, { seq, kind, ...parsed });
    }
  }
  return map;
}

/** 将最新派活摘要挂载到成员视图数组（无说明时保持省略）。 */
export function attachMemberSummaries(
  db: DatabaseSync,
  swarmId: string,
  members: readonly SwarmMemberView[],
): SwarmMemberView[] {
  if (members.length === 0) return [...members];
  const dispatches = loadLatestMemberDispatches(db, swarmId, members);
  return members.map((member) => {
    const summary = dispatches.get(member.name)?.summaryText ?? '';
    return summary ? { ...member, summary } : member;
  });
}

/** 某条消息落盘后，找出受其影响需要通过 SSE 刷新 `summary` 的存活成员。 */
export function membersWithUpdatedSummary(
  db: DatabaseSync,
  swarmId: string,
  message: Pick<SwarmMessageView, 'author' | 'kind' | 'mentions'>,
): SwarmMemberView[] {
  if (message.kind !== 'brief' && message.kind !== 'handoff') return [];
  if (message.mentions.length === 0) return [];
  const mentionSet = new Set(message.mentions);
  const candidates = listSwarmMemberRows(db, swarmId).filter(
    (m) => m.state !== 'killed' && mentionSet.has(m.name) && isAllowedDispatcher(message.author, m.parentName),
  );
  if (candidates.length === 0) return [];
  return attachMemberSummaries(db, swarmId, candidates);
}
