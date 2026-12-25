/**
 * 从一条 shell 命令行里挑出「可能是文件路径」的 token，供调用方用 `isProtectedSecretsTarget` 判归属。
 *
 * 为什么需要它：文件工具（`read` / `write` / `send_file`）有 `path` 参数，`evaluateCall` 里那条「凭据目录
 * 永不可访问」的硬规则直接看参数就够了。`bash` 没有 `path`，命令是一整条字符串 —— 不扫命令行，
 * `bash: command="cat ~/.pi-bot/secrets/xxx"` 就只按普通 `shell` 能力走策略，策略 allow 时明文凭据直接出来。
 *
 * 这个模块**只做续行折叠、分词、变量/花括号展开与 glob 计算，不做归属判定**。这是刻意的分工：
 * - 归属判定只有一个实现（`runtime/approval-helpers.ts` 的 `isProtectedSecretsTarget`，走 realpath + 大小写
 *   归一），扫出来的候选原样交给它，两侧不可能给出不同答案；
 * - 因此「命令里出现 secrets 这个词」不会命中：`secrets` 这个词解析成 `<cwd>/secrets`，除非 cwd 真的就是数据
 *   目录，否则不满足归属判定。人话（`echo "不要读 secrets 目录"`）正因为是这条规则才不被误杀，而不是靠一份
 *   中文关键词黑名单。
 *
 * 已知挡不住的形态（我们**不是**沙箱，见 `docs/trust-model.md`）：
 * - 运行时才产生的路径：`$(echo c2VjcmV0cw== | base64 -d)`、`X=secret; cat ~/.pi-bot/$X/...`、从文件里读出来的路径；
 * - 不出现凭据路径的遍历：`find ~ -name '*.token'`、`grep -r xxx ~`（读的是整棵家目录，候选里没有 secrets）；
 * - `cd <data> && cat secrets/x`：相对路径按本命令的 cwd 判，`cd` 之后的隐含 cwd 不建模；
 * - 未知变量的拼接结果（`$FOO/...` 里 FOO 没有值时原样保留，解析成 `<cwd>/$FOO/...`，不算命中）；
 * - `$'...'` ANSI-C 引号、`"` 以外的复杂 shell 转义细节、以及“先写到临时文件再读”的两步操作。
 *
 * 口径：「100% 知道是敏感的就拦，无法确认的就全部不拦」。
 * - **确定命中**：命令里明确写出来的路径（经已知变量、`~`、引号、反斜杠、`..`、软链、正常花括号展开后）落在
 *   `<data>/secrets`（含其下）或 `<data>/auth.password` —— 归属判定只有 `isProtectedSecretsTarget` 一份，
 *   扫描器不做归属判定；锚在凭据目录内的通配符（如 `<data>/secrets/*`）字面上已落进凭据目录，同样由它判命中。
 * - **不作为命中**：只靠通配符“可能碰到”的（`/**`、`~/**`、`<data>/*`、`<data>/secr*` 等，调用方可用
 *   `globCouldReachProtectedSecrets` 识别但只记日志）、花括号展开溢出后未枚举出的备选分支（`truncated`）、
 *   超出扫描预算后未扫到的尾部（`truncated`）、以及 `~user/` 这种无法确认家目录的写法。调用方不得因
 *   `truncated` 或“可能碰到”本身拒绝。
 *
 * 分词前会折叠 POSIX `\\\r?\n` 行续接；参数展开支持花括号配平与嵌套（如 `${PI_BOT_DATA:+$PI_BOT_DATA/secrets/x}`、
 * `${UNSET:-${PI_BOT_DATA}}`）；花括号（`{a,b}`）展开受分支上限约束，超出时只返回已枚举分支并置 `truncated`；
 * glob（`*` / `?` / `[...]`）使用 O(n×m) 非回溯双指针匹配（支持 POSIX `[]s]`）。
 */

import { CASE_INSENSITIVE_FS, normalizePathSegmentKey, POSIX_BACKSLASH_ESCAPE } from './path-normalize.js';

const TOKEN_DELIM_RE = /[\s|;&()<>=]/;

/**
 * 线性切出下一个 token：在配平的 `${...}` 参数展开内部不切分 `=` 或其他分隔符
 * （修复 `${UNSET:=${PI_BOT_DATA}}/secrets/x` 被 `=` 拦腰截断）；外部仍按 `[\s|;&()<>=]` 切分。
 * 未闭合的 `${` 不会吞没后续命令。
 */
function nextShellToken(text: string, from: number, lastCloseBrace: number): { index: number; piece: string; end: number } | null {
  const len = text.length;
  let start = from;
  while (start < len && TOKEN_DELIM_RE.test(text[start]!)) start += 1;
  if (start >= len) return null;
  let i = start;
  while (i < len && !TOKEN_DELIM_RE.test(text[i]!)) {
    if (text[i] === '$' && text[i + 1] === '{' && i + 2 <= lastCloseBrace) {
      const close = findMatchingBrace(text, i + 1);
      if (close > i + 1) {
        i = close + 1;
        continue;
      }
    }
    i += 1;
  }
  return { index: start, piece: text.slice(start, i), end: i };
}

/** Windows 的 `%NAME%`。POSIX 上 `%` 只是普通字符，展开不到东西就原样留下。 */
const PERCENT_VAR = /%([A-Za-z_][A-Za-z0-9_]*)%/g;

const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const VAR_MODIFIER_RE = /^([A-Za-z_][A-Za-z0-9_]*)(:\+|\+|:-|:=|-|=)(.*)$/s;
const VAR_OTHER_MOD_RE = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/s;

/** 单条命令常规去重候选上限（超出后停止扫描并置 `truncated: true`，已取出的候选照常判断）。 */
const DEFAULT_MAX_TOKENS = 512;
/** 单条命令扫描字符预算（超出后停止扫描并置 `truncated: true`）。 */
const DEFAULT_MAX_CHARS = 32_768;
/** 单条命令扫描时间预算（毫秒；超出后停止扫描并置 `truncated: true`，保证扫描不会卡顿）。 */
const DEFAULT_MAX_MS = 25;
/** 参数展开的嵌套深度与单 token 候选上限。 */
const MAX_VAR_EXPAND_DEPTH = 8;
const MAX_VAR_CANDIDATES = 32;

export interface ShellPathCandidateOptions {
  /**
   * 变量表。至少给 `HOME` 与 `PI_BOT_DATA`：
   * `$HOME` / `${HOME}` / `~` 之后的路径要能与数据目录比较，`$PI_BOT_DATA` 是凭据目录的父目录。
   * 不给也行 —— 那么 `$HOME/...` 这类写法解析不出来，`~` 仍由 `expandToolPath` 展开。
   */
  env?: Record<string, string | undefined>;
  /** 见 {@link DEFAULT_MAX_TOKENS}。 */
  maxTokens?: number;
  /** 见 {@link DEFAULT_MAX_CHARS}。 */
  maxChars?: number;
  /** 见 {@link DEFAULT_MAX_MS}。 */
  maxMs?: number;
}

export interface ShellPathScanResult {
  candidates: string[];
  /**
   * 是否触发了 token / 字符 / 时间预算截断：截断后只保留之前已取出的候选，剩余命令文本不再扫描。
   * 调用方不得因 `truncated` 本身拒绝（拿不准就放行），只按 `candidates` 里的候选判断。
   */
  truncated: boolean;
}

export interface ShellBraceExpansionResult {
  variants: string[];
  /** 是否触发分支上限或嵌套轮次上限；被跳过的分支不在 `variants` 里，不作为命中依据。 */
  truncated: boolean;
}

/** 折叠 POSIX 行续接（奇数个连续 `\\` 后紧跟 `\r?\n`）；偶数个 `\\` 保留字面量。 */
function foldPosixLineContinuations(command: string): string {
  if (!command.includes('\\')) return command;
  return command.replace(/(\\+)\r?\n/g, (match, slashes: string) =>
    slashes.length % 2 === 1 ? slashes.slice(0, -1) : match,
  );
}

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 1;
  for (let i = openIndex + 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (POSIX_BACKSLASH_ESCAPE && ch === '\\' && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function addUniqueCapped(target: string[], seen: Set<string>, value: string, cap: number): void {
  if (target.length >= cap || seen.has(value)) return;
  seen.add(value);
  target.push(value);
}

function combineExpansionLists(
  prefixes: string[],
  choices: string[],
  cap: number,
  greedyFirst: string,
  greedyAlt: string,
): { list: string[]; greedyFirst: string; greedyAlt: string } {
  const out: string[] = [];
  const seen = new Set<string>();
  const nextFirst = greedyFirst + (choices[0] ?? '');
  const nextAlt = greedyAlt + (choices[choices.length - 1] ?? choices[0] ?? '');
  for (const p of prefixes) {
    for (const c of choices) {
      addUniqueCapped(out, seen, p + c, cap);
      if (out.length >= cap) break;
    }
    if (out.length >= cap) break;
  }
  // 防止前导多个无害修饰符把上限占满，挤掉尾部关键分支。
  if (!seen.has(nextFirst)) out.push(nextFirst);
  if (!seen.has(nextAlt)) out.push(nextAlt);
  return { list: out.length > cap ? out.slice(0, cap - 2).concat([nextFirst, nextAlt].filter((v, idx, arr) => arr.indexOf(v) === idx)) : out, greedyFirst: nextFirst, greedyAlt: nextAlt };
}

function expandDollarCandidates(
  text: string,
  env: Record<string, string | undefined>,
  depth: number,
  cap: number,
): string[] {
  if (depth > MAX_VAR_EXPAND_DEPTH || !text.includes('$')) return [text];
  let acc = [''];
  let greedyFirst = '';
  let greedyAlt = '';
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    if (ch !== '$') {
      const nextDollar = text.indexOf('$', i);
      const literal = nextDollar < 0 ? text.slice(i) : text.slice(i, nextDollar);
      acc = acc.map((p) => p + literal);
      greedyFirst += literal;
      greedyAlt += literal;
      i = nextDollar < 0 ? text.length : nextDollar;
      continue;
    }

    let matchText = '$';
    let choices: string[] = ['$'];

    if (text[i + 1] === '{') {
      const close = findMatchingBrace(text, i + 1);
      if (close > i + 1) {
        matchText = text.slice(i, close + 1);
        const inner = text.slice(i + 2, close);
        const modMatch = VAR_MODIFIER_RE.exec(inner);
        if (modMatch) {
          const [, name, op, word] = modMatch;
          const envVal = env[name!];
          const isSet = op === ':+' || op === ':-' || op === ':=' ? envVal !== undefined && envVal !== '' : envVal !== undefined;
          const bodyChoices = expandDollarCandidates(word ?? '', env, depth + 1, cap);
          const merged: string[] = [];
          const seen = new Set<string>();
          if (op === ':+' || op === '+') {
            if (isSet) {
              for (const b of bodyChoices) addUniqueCapped(merged, seen, b, cap);
              addUniqueCapped(merged, seen, envVal!, cap);
            } else {
              addUniqueCapped(merged, seen, matchText, cap);
              for (const b of bodyChoices) addUniqueCapped(merged, seen, b, cap);
            }
          } else {
            if (isSet) {
              addUniqueCapped(merged, seen, envVal!, cap);
              for (const b of bodyChoices) addUniqueCapped(merged, seen, b, cap);
            } else {
              for (const b of bodyChoices) addUniqueCapped(merged, seen, b, cap);
              addUniqueCapped(merged, seen, matchText, cap);
            }
          }
          choices = merged.length > 0 ? merged : [matchText];
        } else {
          const otherMatch = VAR_OTHER_MOD_RE.exec(inner);
          if (otherMatch) {
            const envVal = env[otherMatch[1]!];
            choices = [envVal === undefined ? matchText : envVal];
          } else {
            choices = [matchText];
          }
        }
        i = close + 1;
      } else {
        i += 1;
      }
    } else {
      const bareMatch = VAR_NAME_RE.exec(text.slice(i + 1));
      if (bareMatch) {
        const name = bareMatch[0];
        matchText = `$${name}`;
        const envVal = env[name];
        choices = [envVal === undefined ? matchText : envVal];
        i += 1 + name.length;
      } else {
        i += 1;
      }
    }

    if (choices.length === 1) {
      const only = choices[0]!;
      acc = acc.map((p) => p + only);
      greedyFirst += only;
      greedyAlt += only;
    } else {
      const combined = combineExpansionLists(acc, choices, cap, greedyFirst, greedyAlt);
      acc = combined.list;
      greedyFirst = combined.greedyFirst;
      greedyAlt = combined.greedyAlt;
    }
  }
  return acc;
}

/**
 * 展开 `$NAME` / `${NAME}` / `%NAME%` 并产出所有保守候选（带花括号配平与嵌套）。
 * 遇到 `:+`/`+`/`:-`/`-`/`:=`/`=` 时同时保留「变量值」与「展开后的修饰符体」，宁可多拒不漏报。
 */
export function expandShellVariablesCandidates(
  text: string,
  env: Record<string, string | undefined> = {},
): string[] {
  const dollarVariants = expandDollarCandidates(text, env, 0, MAX_VAR_CANDIDATES);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const variant of dollarVariants) {
    const expanded = variant.includes('%')
      ? variant.replace(PERCENT_VAR, (match, name: string) => {
          const value = env[name];
          return value === undefined ? match : value;
        })
      : variant;
    addUniqueCapped(out, seen, expanded, MAX_VAR_CANDIDATES);
  }
  return out.length > 0 ? out : [text];
}

/** 展开 `$NAME` / `${NAME}` / `%NAME%`；返回首候选（兼容既有签名）。 */
export function expandShellVariables(text: string, env: Record<string, string | undefined> = {}): string {
  return expandShellVariablesCandidates(text, env)[0] ?? text;
}

function normalizeTokenCandidatesFast(piece: string, env: Record<string, string | undefined> | undefined): string[] {
  // 引号只是引用，不是路径的一部分：`cat "$HOME/x"` 与 `cat $HOME/x` 是同一个文件。
  const unquoted = piece.includes('"') || piece.includes("'") ? piece.replace(/["']/g, '') : piece;
  const expanded =
    unquoted.includes('$') || unquoted.includes('%') ? expandShellVariablesCandidates(unquoted, env) : [unquoted];
  const out: string[] = [];
  for (const item of expanded) {
    const trimmed = item.trim();
    if (trimmed !== '') out.push(trimmed);
  }
  return out;
}

/**
 * 命令行 → 去重后的路径候选与截断标志。
 *
 * 分词前折叠 POSIX `\\\r?\n` 行续接；超出 token / 字符 / 时间预算时停止扫描并置 `truncated: true`：
 * 之前已取出的候选照常交给归属判定，剩余命令文本不再猜测（拿不准就放行）。
 */
export function scanShellPathCandidates(command: string, options: ShellPathCandidateOptions = {}): ShellPathScanResult {
  const foldedCommand = foldPosixLineContinuations(command);
  const maxTokens = Math.max(0, options.maxTokens ?? DEFAULT_MAX_TOKENS);
  const maxChars = Math.max(0, options.maxChars ?? DEFAULT_MAX_CHARS);
  const maxMs = Math.max(0, options.maxMs ?? DEFAULT_MAX_MS);
  const candidates = new Set<string>();
  const lastCloseBrace = foldedCommand.lastIndexOf('}');
  const deadline = Date.now() + maxMs;
  let scannedChars = 0;
  let tokenCount = 0;
  let truncated = false;
  let cursor = 0;
  let match: { index: number; piece: string; end: number } | null;

  while ((match = nextShellToken(foldedCommand, cursor, lastCloseBrace)) !== null) {
    cursor = match.end;
    const piece = match.piece;
    scannedChars += piece.length;
    tokenCount += 1;
    if (
      candidates.size >= maxTokens ||
      scannedChars > maxChars ||
      (tokenCount % 32 === 0 && Date.now() >= deadline)
    ) {
      truncated = true;
      break;
    }
    const tokens = normalizeTokenCandidatesFast(piece, options.env);
    for (const token of tokens) {
      candidates.add(token);
    }
  }

  return { candidates: [...candidates], truncated };
}

/**
 * 命令行 → 去重后的路径候选（兼容既有调用方；截断语义见 {@link scanShellPathCandidates}）。
 *
 * 不过滤「不像路径」的 token：过滤规则越聪明，漏掉的形态越多。把每个 token 都交给归属判定，
 * 命中与否只看确定归属；预算截断本身不构成拒绝理由。
 */
export function extractShellPathCandidates(command: string, options: ShellPathCandidateOptions = {}): string[] {
  return scanShellPathCandidates(command, options).candidates;
}

/** 一个 token 里有没有 shell 的分量通配符（`*` / `?` / `[`）。 */
export function hasGlobMeta(token: string): boolean {
  return /[*?[]/.test(token);
}

function hasCommaBraceGroup(text: string): boolean {
  for (const match of text.matchAll(/\{([^{}]*)\}/g)) {
    if ((match[1] ?? '').includes(',')) return true;
  }
  return false;
}

/**
 * bash 的花括号展开：`{a,b}` → `a` / `b`，可以嵌套但要有限（`{a,b}{c,d}` = 4 个）。
 * 没有逗号的花括号（`{x}`）在 bash 里保持字面量。
 *
 * 分支数封顶 `maxAlternatives`；发生截断时 `truncated: true`，被跳过的分支不再枚举、也不作为命中依据
 * （调用方只能按已展开的 `variants` 判断确定命中）。
 *
 * 注：发生展开时 `variants` **不包含**原始带花括号 token，调用方需自行保留原样拼写再判一次。
 */
export function expandShellBracesWithStatus(token: string, maxAlternatives = 32): ShellBraceExpansionResult {
  if (!token.includes('{')) {
    return { variants: [token], truncated: false };
  }
  let results = [token];
  let truncated = false;

  for (let round = 0; round < 8; round += 1) {
    let expanded = false;
    const next: string[] = [];
    for (let rIdx = 0; rIdx < results.length; rIdx += 1) {
      const current = results[rIdx]!;
      const groups = [...current.matchAll(/\{([^{}]*)\}/g)];
      const group = groups.find((match) => (match[1] ?? '').includes(','));
      if (!group) {
        if (next.length < maxAlternatives) next.push(current);
        else truncated = true;
        continue;
      }
      expanded = true;
      const start = group.index ?? 0;
      const before = current.slice(0, start);
      const after = current.slice(start + group[0].length);
      const alternatives = (group[1] ?? '').split(',');
      for (const alternative of alternatives) {
        if (next.length >= maxAlternatives) {
          truncated = true;
          continue;
        }
        next.push(`${before}${alternative}${after}`);
      }
    }
    results = next;
    if (!expanded) break;
    if (round === 7 && results.some(hasCommaBraceGroup)) {
      truncated = true;
    }
  }
  return { variants: results.slice(0, maxAlternatives), truncated };
}

/** 兼容既有签名：只返回上限内的展开分支（不包含展开前的原 token）。 */
export function expandShellBraces(token: string, maxAlternatives = 32): string[] {
  return expandShellBracesWithStatus(token, maxAlternatives).variants;
}

type GlobAtom =
  | { kind: 'star' }
  | { kind: 'any' }
  | { kind: 'lit'; ch: string }
  | { kind: 'class'; negated: boolean; ranges: Array<[string, string]> };

function foldChar(ch: string, caseInsensitive: boolean): string {
  return caseInsensitive ? ch.toLowerCase() : ch;
}

function tokenizeGlobComponent(pattern: string, caseInsensitive: boolean): GlobAtom[] {
  const atoms: GlobAtom[] = [];
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (atoms[atoms.length - 1]?.kind !== 'star') atoms.push({ kind: 'star' });
      continue;
    }
    if (ch === '?') {
      atoms.push({ kind: 'any' });
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      let negated = false;
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) {
        negated = true;
        j += 1;
      }
      const ranges: Array<[string, string]> = [];
      // POSIX：`[` 或 `[!]` / `[^]` 之后的首字符若为 `]`，表示字面量 `]` 成员而非闭合符。
      if (j < pattern.length && pattern[j] === ']') {
        ranges.push([']', ']']);
        j += 1;
      }
      while (j < pattern.length && pattern[j] !== ']') {
        const startCh = pattern[j]!;
        if (j + 2 < pattern.length && pattern[j + 1] === '-' && pattern[j + 2] !== ']') {
          const endCh = pattern[j + 2]!;
          ranges.push([startCh, endCh]);
          j += 3;
        } else {
          ranges.push([startCh, startCh]);
          j += 1;
        }
      }
      if (j < pattern.length && pattern[j] === ']') {
        atoms.push({ kind: 'class', negated, ranges });
        i = j;
        continue;
      }
    }
    atoms.push({ kind: 'lit', ch: foldChar(ch, caseInsensitive) });
  }
  return atoms;
}

function charInRange(ch: string, lo: string, hi: string, caseInsensitive: boolean): boolean {
  if (ch >= lo && ch <= hi) return true;
  if (!caseInsensitive) return false;
  const fCh = ch.toLowerCase();
  const fLo = lo.toLowerCase();
  const fHi = hi.toLowerCase();
  if (fCh >= fLo && fCh <= fHi) return true;
  const uCh = ch.toUpperCase();
  return uCh >= lo && uCh <= hi;
}

function matchGlobAtom(atom: GlobAtom, rawCh: string, caseInsensitive: boolean): boolean {
  if (atom.kind === 'any') return rawCh !== '/';
  if (atom.kind === 'lit') return foldChar(rawCh, caseInsensitive) === atom.ch;
  if (atom.kind === 'class') {
    if (rawCh === '/') return false;
    const hit = atom.ranges.some(([lo, hi]) => charInRange(rawCh, lo, hi, caseInsensitive));
    return atom.negated ? !hit : hit;
  }
  return false;
}

/**
 * 单个路径分量上的非回溯 shell glob 匹配（O(n×m)，`*` 不跨 `/`，`?` 一个字符，`[...]` 支持 POSIX `[]s]`）。
 * 未闭合的 `[` 按普通字符处理，不会抛异常也不会发生指数回溯（ReDoS）。
 */
export function matchGlobComponent(pattern: string, name: string, caseInsensitive = CASE_INSENSITIVE_FS): boolean {
  const normPattern = normalizePathSegmentKey(pattern, false);
  const normName = normalizePathSegmentKey(name, false);
  const atoms = tokenizeGlobComponent(normPattern, caseInsensitive);
  let ai = 0;
  let ni = 0;
  let starAtomIdx = -1;
  let starNameIdx = -1;

  while (ni < normName.length) {
    const atom = atoms[ai];
    if (atom && atom.kind === 'star') {
      starAtomIdx = ai;
      starNameIdx = ni;
      ai += 1;
      continue;
    }
    if (atom && matchGlobAtom(atom, normName[ni]!, caseInsensitive)) {
      ai += 1;
      ni += 1;
      continue;
    }
    if (starAtomIdx >= 0) {
      if (normName[starNameIdx] === '/') return false;
      starNameIdx += 1;
      ni = starNameIdx;
      ai = starAtomIdx + 1;
      continue;
    }
    return false;
  }
  while (ai < atoms.length && atoms[ai]!.kind === 'star') ai += 1;
  return ai === atoms.length;
}
