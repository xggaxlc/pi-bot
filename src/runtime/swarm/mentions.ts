import type { SwarmMemberView } from '../../contracts/swarm.js';
import { neutralizeIdentityPrefixes } from '../../security/external-content.js';

const MENTION_TOKEN_RE = /(?<![a-z0-9._%+/=-])@([a-z0-9][a-z0-9_-]{0,23})/gi;
export const HAS_INLINE_MENTION_RE = /(?<![a-z0-9._%+/=-])@[a-z0-9]/i;

function stripCodeAndUrls(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/[^\s)>"'\]`]+/gi, ' ');
}

/** 中和板面消息正文中伪造的投递块头（跳过代码围栏与行内代码，避免破坏示例代码）。 */
export function neutralizeBoardBody(text: string, neutralizeIdentity: (s: string) => string): string {
  const safe = neutralizeIdentity(text);
  const lines = safe.split('\n');
  let fence: string | null = null;
  return lines
    .map((line) => {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (fenceMatch) {
        const marker = fenceMatch[1]![0]!;
        if (!fence) fence = marker;
        else if (fence === marker) fence = null;
        return line;
      }
      if (fence) return line;
      return line
        .split(/(`[^`\n]*`)/g)
        .map((seg, idx) => (idx % 2 === 1 ? seg : seg.replace(/\[(?=#\d+\s)/g, '［')))
        .join('');
    })
    .join('\n');
}

/** 平台为主对话经 swarm_post @coordinator 转达生成的标记（成员与 swc: 正文不可冒充）。 */
export const DM_RELAY_MARKER = '[主对话转达]';
const DM_RELAY_MARKER_RE = /\[(?=\s*主对话转达[\s：:\]])/g;

/** 仅主对话经 swarm_post @coordinator 转达的消息会保留 author=coordinator 且 mentions 含 coordinator。 */
export function isDmRelayMessage(msg: { author: string; kind: string; mentions: readonly string[] }): boolean {
  return (
    msg.author === 'coordinator' &&
    msg.mentions.includes('coordinator') &&
    msg.kind !== 'system' &&
    msg.kind !== 'model_switch'
  );
}

function neutralizeSwarmIdentity(text: string): string {
  return neutralizeIdentityPrefixes(text).replace(DM_RELAY_MARKER_RE, '［');
}

/** 投递与读回共用的板面正文中和：身份前缀 + 伪造 `[主对话转达]` + 伪造 `[#N ...]` 块头（不破坏代码块）。 */
export function neutralizeSwarmBoardBody(text: string): string {
  return neutralizeBoardBody(text, neutralizeSwarmIdentity);
}

/** 正文里出现但解析不到存活成员的 `@token`（排除 all/user/system/自己，跳过代码块与 URL）。 */
export function findUnresolvedMentionTokens(input: {
  body: string;
  author: string;
  members: readonly SwarmMemberView[];
}): string[] {
  const aliveNames = new Set(
    input.members.filter((m) => m.state !== 'killed').map((m) => m.name.toLowerCase()),
  );
  const author = input.author.trim().toLowerCase();
  const unresolved = new Set<string>();
  const scanBody = stripCodeAndUrls(input.body);
  MENTION_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_TOKEN_RE.exec(scanBody)) !== null) {
    const name = match[1]?.toLowerCase();
    if (!name) continue;
    if (name === author || name === 'all' || name === 'user' || name === 'system' || name === 'coordinator') {
      continue;
    }
    if (!aliveNames.has(name)) unresolved.add(name);
  }
  return [...unresolved];
}

export interface ExtractMentionsInput {
  body: string;
  explicitMentions?: readonly string[];
  author: string;
  members: readonly SwarmMemberView[];
  /** 为 true 时跳过正文 `@token` 扫描，仅路由 `explicitMentions`。 */
  ignoreProseMentions?: boolean;
  /** 为 true 时允许 `author === coordinator` 保留对 `@coordinator` 的唤醒（仅限主对话转发到 `swc:`）。 */
  allowSelfCoordinatorMention?: boolean;
}

export type ExtractMentionsResult =
  | { ok: true; mentions: string[] }
  | { ok: false; error: string };

/**
 * 解析并校验消息板上的 `@mention`：
 * - 正文内邮箱地址（如 `a@example.com`）因 `@` 前紧跟字母不命中；
 * - `@all` 仅允许 `coordinator` 与 `user` 使用，防止成员群发风暴；
 * - `@` 已 `killed` 成员直接拒绝并提示；
 * - 显式传入的 `mentions` 中若包含未知名字则报错并列出花名册；正文里偶然出现的未知 `@词` 忽略；
 * - 自动过滤对作者自身的 `@`。
 */
export function extractAndValidateMentions(input: ExtractMentionsInput): ExtractMentionsResult {
  const { body, author, members } = input;
  const byName = new Map(members.map((m) => [m.name.toLowerCase(), m]));
  const aliveWorkers = members.filter((m) => m.state !== 'killed').map((m) => m.name);

  const proseTokens = new Set<string>();
  if (!input.ignoreProseMentions) {
    const scanBody = stripCodeAndUrls(body);
    MENTION_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MENTION_TOKEN_RE.exec(scanBody)) !== null) {
      const name = match[1]?.toLowerCase();
      if (name) proseTokens.add(name);
    }
  }

  const explicitTokens = new Set<string>();
  for (const raw of input.explicitMentions ?? []) {
    const cleaned = String(raw ?? '').trim().replace(/^@+/, '').toLowerCase();
    if (cleaned) explicitTokens.add(cleaned);
  }

  const allCandidates = new Set<string>([...proseTokens, ...explicitTokens]);
  const resolved = new Set<string>();
  const canBroadcast = author === 'coordinator' || author === 'user';

  for (const token of allCandidates) {
    if (token === 'all') {
      if (!canBroadcast) {
        return {
          ok: false,
          error: '只有协调者或用户可以使用 @all，请改为精确 @ 具体成员名或 @coordinator；引用 @all 请放在反引号内。',
        };
      }
      for (const worker of aliveWorkers) {
        if (worker !== author) resolved.add(worker);
      }
      continue;
    }
    if (token === 'coordinator') {
      if (author !== 'coordinator' || input.allowSelfCoordinatorMention) resolved.add('coordinator');
      continue;
    }
    if (token === 'user' || token === 'system') {
      continue;
    }
    const member = byName.get(token);
    if (!member) {
      if (explicitTokens.has(token)) {
        const roster = ['coordinator', ...aliveWorkers].join('、');
        return {
          ok: false,
          error: `未知成员「${token}」。当前可提及：${roster}。请改用花名册中的 @成员名 或修正 mentions。`,
        };
      }
      continue;
    }
    if (member.state === 'killed') {
      const roster = ['coordinator', ...aliveWorkers].join('、');
      return {
        ok: false,
        error: `成员「${member.name}」已被终止，无法再唤醒或投递消息。当前可提及：${roster}；请改用 @成员名 或修正 mentions。`,
      };
    }
    if (member.name !== author) {
      resolved.add(member.name);
    }
  }

  return { ok: true, mentions: [...resolved] };
}

/** Whether two members are in a direct parent-child relationship (either direction). */
export function isDirectParentChildExchange(
  members: readonly SwarmMemberView[],
  authorName: string,
  targetName: string,
): boolean {
  const author = authorName.trim().toLowerCase();
  const target = targetName.trim().toLowerCase();
  const authorMember = members.find((m) => m.name === author);
  const targetMember = members.find((m) => m.name === target);
  return (
    (authorMember?.parentName ?? '').trim().toLowerCase() === target ||
    (targetMember?.parentName ?? '').trim().toLowerCase() === author
  );
}

/** Nearest live ancestor for fallback replies; missing/killed parent chains fall back to coordinator. */
export function fallbackRecipientOf(
  members: readonly SwarmMemberView[],
  member: SwarmMemberView | undefined,
): string {
  const byName = new Map(members.map((m) => [m.name, m]));
  const seen = new Set<string>();
  let cursor = (member?.parentName ?? '').trim().toLowerCase();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const parent = byName.get(cursor);
    if (!parent) break;
    if (parent.state !== 'killed') return parent.name;
    cursor = (parent.parentName ?? '').trim().toLowerCase();
  }
  return 'coordinator';
}
