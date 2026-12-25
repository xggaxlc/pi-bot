import type { SwarmMemberView, SwarmVerdict } from '../../contracts/swarm.js';
import { extractUnexpandedMentionTokens } from './mentions.js';
import { MEMBER_NAME_RE, RESERVED_MEMBER_NAMES } from './types.js';

export const VERDICT_MEMBER_ONLY_ERROR =
  '只有 Swarm 成员会话可以填写 verdict，协调者、主对话和用户发言不能填。';
export const VERDICT_REQUIRED_WITH_REVIEWED_ERROR =
  '不能只传 reviewed 而不传 verdict（请同时指定 verdict: "pass" 或 "fail"）。';
export const VERDICT_INVALID_VALUE_ERROR =
  '无效的 verdict 值（仅支持 "pass" 或 "fail"）。';

export interface ValidateVerdictInput {
  author: string;
  rawVerdict: unknown;
  rawReviewed: unknown;
  body: string;
  explicitMentions?: readonly string[];
  ignoreProseMentions?: boolean;
  members: readonly SwarmMemberView[];
}

export type ValidateVerdictResult =
  | {
      ok: true;
      verdict?: SwarmVerdict;
      reviewed?: string[];
      hint?: string;
    }
  | { ok: false; error: string };

function normalizeMemberToken(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

export function validateAndResolveVerdict(input: ValidateVerdictInput): ValidateVerdictResult {
  const hasVerdict = input.rawVerdict !== undefined;
  const hasReviewed = input.rawReviewed !== undefined;
  if (!hasVerdict && !hasReviewed) {
    return { ok: true };
  }

  const authorLower = input.author.trim().toLowerCase();
  if (authorLower === 'coordinator' || authorLower === 'user' || authorLower === 'system') {
    return { ok: false, error: VERDICT_MEMBER_ONLY_ERROR };
  }

  if (!hasVerdict) {
    return { ok: false, error: VERDICT_REQUIRED_WITH_REVIEWED_ERROR };
  }

  if (typeof input.rawVerdict !== 'string') {
    return { ok: false, error: VERDICT_INVALID_VALUE_ERROR };
  }
  const normalizedVerdict = input.rawVerdict.trim().toLowerCase();
  if (normalizedVerdict !== 'pass' && normalizedVerdict !== 'fail') {
    return { ok: false, error: VERDICT_INVALID_VALUE_ERROR };
  }
  const verdict: SwarmVerdict = normalizedVerdict;

  const memberByName = new Map<string, SwarmMemberView>();
  for (const m of input.members) {
    memberByName.set(m.name.trim().toLowerCase(), m);
  }

  if (hasReviewed) {
    if (!Array.isArray(input.rawReviewed)) {
      return { ok: false, error: 'reviewed 必须是成员名数组。' };
    }
    if (input.rawReviewed.length === 0) {
      return { ok: false, error: 'reviewed 不能为空数组；如需省略请直接不传该参数。' };
    }
    const seen = new Set<string>();
    const resolved: string[] = [];
    for (const item of input.rawReviewed) {
      if (typeof item !== 'string') {
        return { ok: false, error: 'reviewed 里的成员名必须是字符串。' };
      }
      const norm = normalizeMemberToken(item);
      if (!norm || !MEMBER_NAME_RE.test(norm)) {
        return { ok: false, error: `reviewed 包含非法成员名「${item}」。` };
      }
      if (RESERVED_MEMBER_NAMES.has(norm)) {
        return { ok: false, error: `reviewed 只能填写本 Swarm 的 worker 成员名，不能填写「${norm}」。` };
      }
      if (norm === authorLower) {
        return { ok: false, error: 'reviewed 不能包含自己。' };
      }
      const member = memberByName.get(norm);
      if (!member) {
        return { ok: false, error: `reviewed 包含未知成员「${norm}」。` };
      }
      if (member.role !== 'worker') {
        return { ok: false, error: `reviewed 只能填写 worker 成员，不能填写 ${member.role}「${member.name}」。` };
      }
      if (!seen.has(member.name)) {
        seen.add(member.name);
        resolved.push(member.name);
      }
    }
    return { ok: true, verdict, reviewed: resolved };
  }

  // reviewed omitted
  if (verdict === 'pass') {
    return {
      ok: true,
      verdict,
      hint: '提示：pass 未填写 reviewed，仅记录为你的通过结论；下次请补充 reviewed: ["成员名"] 以便标记对应成员已通过。',
    };
  }

  // verdict === 'fail': infer from @-mentioned workers (excluding coordinator/verifier/@all/self).
  const tokens = extractUnexpandedMentionTokens(input.body, input.explicitMentions, input.ignoreProseMentions);
  const seen = new Set<string>();
  const inferred: string[] = [];
  for (const token of tokens) {
    if (token === authorLower || RESERVED_MEMBER_NAMES.has(token)) continue;
    const member = memberByName.get(token);
    if (!member || member.role !== 'worker') continue;
    if (!seen.has(member.name)) {
      seen.add(member.name);
      inferred.push(member.name);
    }
  }
  if (inferred.length === 0) {
    return {
      ok: true,
      verdict,
      hint: '提示：fail 未填写 reviewed 且消息中未 @ 到 worker，建议下次 @ 作者或填写 reviewed。',
    };
  }
  return { ok: true, verdict, reviewed: inferred };
}

/** Format board message kind tag with optional structured verdict metadata. */
export function formatVerdictHeaderTag(msg: {
  kind: string;
  verdict?: SwarmVerdict;
  reviewed?: readonly string[];
}): string {
  if (!msg.verdict) return msg.kind;
  const target = msg.reviewed && msg.reviewed.length > 0 ? `, reviewed=${msg.reviewed.join(',')}` : '';
  return `verdict:${msg.verdict}${target}`;
}
