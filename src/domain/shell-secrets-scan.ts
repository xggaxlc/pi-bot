/**
 * 从一条 shell 命令行里挑出「可能是文件路径」的 token，供调用方用 `isProtectedSecretsTarget` 判归属。
 *
 * 为什么需要它：文件工具（`read` / `write` / `send_file`）有 `path` 参数，`evaluateCall` 里那条「凭据目录
 * 永不可访问」的硬规则直接看参数就够了。`bash` 没有 `path`，命令是一整条字符串 —— 不扫命令行，
 * `bash: command="cat ~/.pi-bot/secrets/xxx"` 就只按普通 `shell` 能力走策略，策略 allow 时明文凭据直接出来。
 *
 * 这个模块**只做分词、变量/花括号展开与 glob 计算，不做归属判定**。这是刻意的分工：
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
 * - `$'...'` ANSI-C 引号、`"` 以外的 shell 转义细节、以及“先写到临时文件再读”的两步操作。
 *
 * 反过来，这里**宁可误杀**：命令里把凭据路径当普通文本提到（`echo "<data>/secrets 是凭据目录"`）也会被拒，
 * 因为“这个 token 会落到凭据目录”与“这句话只是描述”在分词层面无法区分。模型换一种说法即可。
 *
 * 花括号（`{a,b}`）与 glob（`*` / `?` / `[...]`）以前是可绕过的：`<data>/secr*` + `/x` 词法上不在凭据目录里，
 * 展开后却是。现在由 `expandShellBraces` 展开分支、由 `matchGlobComponent` 判“这条 glob 有没有可能落到凭据路径上”。
 */

import { CASE_INSENSITIVE_FS } from './path-normalize.js';

/**
 * 命令行里会切开 token 的字符（空白 + shell 元字符 + 赋值号）。刻意把 `=` 切开：`P=/x/y` 的右半边是路径。
 *
 * 引号**不再**是分隔符：`"$HOME"/.pi-bot/secrets/x` 以前会被切成 `$HOME` 与 `/.pi-bot/secrets/x` 两段，
 * 两段都不在凭据目录里，整条命令直接绕过硬规则；现在引号只在 token 内部被去掉。
 */
/** 与原 `TOKEN_SPLIT`（`[\s|;&()<>=]+`）互补：流式取非分隔符片段，避免超长命令一次性 `split` 分配大数组。 */
const NON_DELIM_SOURCE = /[^\s|;&()<>=]+/.source;

/**
 * `$NAME` / `${NAME}` / `${NAME:?}` / `${NAME:-x}` / `${NAME%/*}` 等参数展开。
 * 命中变量表即用变量值替代（`${HOME%/*}` 用 HOME 替代只会偏保守，不会放过）；未知变量原样保留。
 */
const DOLLAR_VAR = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:[^}]*)?\}|([A-Za-z_][A-Za-z0-9_]*))/g;

/** Windows 的 `%NAME%`。POSIX 上 `%` 只是普通字符，展开不到东西就原样留下。 */
const PERCENT_VAR = /%([A-Za-z_][A-Za-z0-9_]*)%/g;

/** 单条命令常规去重 token 上限（超出后不静默丢弃，转入保守兜底扫描并置 `truncated: true`）。 */
const DEFAULT_MAX_TOKENS = 512;
/** 单条命令常规扫描字符预算（超出后转入保守兜底扫描并置 `truncated: true`）。 */
const DEFAULT_MAX_CHARS = 32_768;
/** 单条命令常规扫描时间预算（毫秒；超出后转入保守兜底扫描并置 `truncated: true`）。 */
const DEFAULT_MAX_MS = 25;
/** 兜底扫描最多额外保留的高危 / 低优先级候选数；高危溢出且含凭据形态时注入规范化凭据哨兵。 */
const DEFAULT_MAX_FALLBACK_CANDIDATES = 256;
const DEFAULT_MAX_LOW_PRIORITY_FALLBACK = 64;
/** 兜底扫描的时间上限（毫秒），防止极端超大输入阻塞事件循环。 */
const FALLBACK_MAX_MS = 200;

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
  /** 是否触发了 token / 字符 / 时间预算截断（触发时已对剩余命令文本做了保守兜底扫描）。 */
  truncated: boolean;
}

/** 展开 `$NAME` / `${NAME}` / `%NAME%`；变量表里没有的名字原样保留。 */
export function expandShellVariables(text: string, env: Record<string, string | undefined> = {}): string {
  const dollars = text.replace(DOLLAR_VAR, (match, braced: string | undefined, bare: string | undefined) => {
    const value = env[braced ?? bare ?? ''];
    return value === undefined ? match : value;
  });
  return dollars.replace(PERCENT_VAR, (match, name: string) => {
    const value = env[name];
    return value === undefined ? match : value;
  });
}

function normalizeForFallback(text: string): string {
  return text.replace(/\\+/g, '/').replace(/\/+$/, '').toLowerCase();
}

function deriveFallbackNeedles(env: Record<string, string | undefined> | undefined): {
  rawDataDir: string;
  normDataDir: string;
  dataRelHome: string;
} {
  const rawDataDir = env?.PI_BOT_DATA?.trim() ?? '';
  const normDataDirRaw = rawDataDir ? normalizeForFallback(rawDataDir) : '';
  const normDataDir = normDataDirRaw.length > 1 ? normDataDirRaw : '';
  const rawHome = env?.HOME?.trim() || env?.USERPROFILE?.trim() || '';
  const normHome = rawHome ? normalizeForFallback(rawHome) : '';
  let dataRelHome = '';
  if (normDataDir && normHome && normDataDir.startsWith(`${normHome}/`)) {
    const rel = normDataDir.slice(normHome.length + 1);
    if (rel.length > 1) dataRelHome = rel;
  }
  return { rawDataDir, normDataDir, dataRelHome };
}

function normalizeTokenFast(piece: string, env: Record<string, string | undefined> | undefined): string {
  // 引号只是引用，不是路径的一部分：`cat "$HOME/x"` 与 `cat $HOME/x` 是同一个文件。
  const unquoted = piece.includes('"') || piece.includes("'") ? piece.replace(/["']/g, '') : piece;
  const expanded = unquoted.includes('$') || unquoted.includes('%') ? expandShellVariables(unquoted, env) : unquoted;
  return expanded.trim();
}

function collectSuspiciousTailCandidates(
  command: string,
  tailStart: number,
  env: Record<string, string | undefined> | undefined,
  candidates: Set<string>,
): void {
  const { rawDataDir, normDataDir, dataRelHome } = deriveFallbackNeedles(env);
  const sentinel = rawDataDir ? `${rawDataDir.replace(/[\\/]+$/, '')}/secrets` : 'secrets';
  const priority = new Set<string>();
  const lowPriority = new Set<string>();
  const tokenRe = new RegExp(NON_DELIM_SOURCE, 'g');
  tokenRe.lastIndex = tailStart;
  const deadline = Date.now() + FALLBACK_MAX_MS;
  let inspected = 0;
  let priorityOverflow = false;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(command)) !== null) {
    inspected += 1;
    if (inspected % 128 === 0 && Date.now() >= deadline) {
      const restNorm = command.slice(match.index).replace(/["']/g, '').replace(/\\+/g, '/').toLowerCase();
      if (
        restNorm.includes('secrets') ||
        restNorm.includes('auth.password') ||
        (normDataDir !== '' && restNorm.includes(normDataDir)) ||
        (dataRelHome !== '' && restNorm.includes(dataRelHome))
      ) {
        priority.add(sentinel);
      }
      break;
    }
    const token = normalizeTokenFast(match[0], env);
    if (token === '' || candidates.has(token) || priority.has(token) || lowPriority.has(token)) continue;
    const unescaped =
      process.platform !== 'win32' && token.includes('\\') ? token.replace(/\\(.)/gs, '$1') : token;
    const norm = unescaped.replace(/\\+/g, '/').toLowerCase();
    const isHigh =
      norm.includes('secrets') ||
      norm.includes('auth.password') ||
      (normDataDir !== '' && norm.includes(normDataDir)) ||
      (dataRelHome !== '' && norm.includes(dataRelHome));
    if (isHigh) {
      if (priority.size < DEFAULT_MAX_FALLBACK_CANDIDATES) {
        priority.add(token);
      } else {
        priorityOverflow = true;
      }
      continue;
    }
    if (lowPriority.size >= DEFAULT_MAX_LOW_PRIORITY_FALLBACK) continue;
    const isGlobLike =
      hasGlobMeta(unescaped) &&
      (/[\\/~$%]/.test(unescaped) ||
        matchGlobComponent(unescaped, 'secrets') ||
        matchGlobComponent(unescaped, 'auth.password'));
    const isBracePath =
      unescaped.includes('{') && unescaped.includes(',') && /[\\/~$%]/.test(unescaped);
    if (isGlobLike || isBracePath) {
      lowPriority.add(token);
    }
  }

  for (const item of priority) candidates.add(item);
  if (priorityOverflow) candidates.add(sentinel);
  for (const item of lowPriority) candidates.add(item);
}

/**
 * 命令行 → 去重后的路径候选与截断标志。
 *
 * 超出 token / 字符 / 时间预算时不会静默丢弃尾部：置 `truncated: true`，并对剩余命令文本做一次
 * 线性 O(1) 内存的保守兜底扫描，把匹配 secrets / auth.password / 数据目录 / 路径 glob·花括号形态的
 * token（以及高危溢出时的规范化凭据哨兵）一并并入 `candidates`。
 */
export function scanShellPathCandidates(command: string, options: ShellPathCandidateOptions = {}): ShellPathScanResult {
  const maxTokens = Math.max(0, options.maxTokens ?? DEFAULT_MAX_TOKENS);
  const maxChars = Math.max(0, options.maxChars ?? DEFAULT_MAX_CHARS);
  const maxMs = Math.max(0, options.maxMs ?? DEFAULT_MAX_MS);
  const candidates = new Set<string>();
  const tokenRe = new RegExp(NON_DELIM_SOURCE, 'g');
  const deadline = Date.now() + maxMs;
  let scannedChars = 0;
  let tokenCount = 0;
  let truncated = false;
  let tailStart = command.length;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(command)) !== null) {
    const piece = match[0];
    scannedChars += piece.length;
    tokenCount += 1;
    if (
      candidates.size >= maxTokens ||
      scannedChars > maxChars ||
      (tokenCount % 32 === 0 && Date.now() >= deadline)
    ) {
      truncated = true;
      tailStart = match.index;
      break;
    }
    const token = normalizeTokenFast(piece, options.env);
    // 空 token（`$UNDEFINED` 展开成空串之后可能是它）没法判归属，也不该被当成 cwd。
    if (token === '') continue;
    candidates.add(token);
  }

  if (truncated) {
    collectSuspiciousTailCandidates(command, tailStart, options.env, candidates);
  }
  return { candidates: [...candidates], truncated };
}

/**
 * 命令行 → 去重后的路径候选（兼容既有调用方；截断兜底见 {@link scanShellPathCandidates}）。
 *
 * 不过滤「不像路径」的 token：过滤规则越聪明，漏掉的形态越多。把每个 token 都交给归属判定，
 * 既简单又保守 —— 超出预算后会对剩余部分做保守兜底扫描，避免前缀填充绕过硬拒。
 */
export function extractShellPathCandidates(command: string, options: ShellPathCandidateOptions = {}): string[] {
  return scanShellPathCandidates(command, options).candidates;
}

/** 一个 token 里有没有 shell 的分量通配符（`*` / `?` / `[`）。 */
export function hasGlobMeta(token: string): boolean {
  return /[*?[]/.test(token);
}

/**
 * bash 的花括号展开：`{a,b}` → `a` / `b`，可以嵌套但要有限（`{a,b}{c,d}` = 4 个）。
 *
 * 没有逗号的花括号（`{x}`）在 bash 里保持字面量，这里也原样返回。分支数封顶 `maxAlternatives`，
 * 所以 `{a,b}{c,d}{e,f}...` 这种指数炸弹只会被截断，不会拖死一次工具调用。
 *
 * 返回值**包含**原 token（调用方总是要把原样写法也判一次）。
 */
export function expandShellBraces(token: string, maxAlternatives = 32): string[] {
  if (!token.includes('{')) return [token];
  let results = [token];
  for (let round = 0; round < 8; round += 1) {
    let expanded = false;
    const next: string[] = [];
    for (const current of results) {
      const groups = [...current.matchAll(/\{([^{}]*)\}/g)];
      const group = groups.find((match) => (match[1] ?? '').includes(','));
      if (!group) {
        next.push(current);
        continue;
      }
      expanded = true;
      const start = group.index ?? 0;
      const before = current.slice(0, start);
      const after = current.slice(start + group[0].length);
      for (const alternative of (group[1] ?? '').split(',')) {
        if (next.length >= maxAlternatives) break;
        next.push(`${before}${alternative}${after}`);
      }
    }
    results = next;
    if (!expanded) break;
  }
  return results.slice(0, maxAlternatives);
}

/**
 * 单个路径分量上的 shell glob 匹配（`*` 不跨 `/`，`?` 一个字符，`[abc]` 字符类）。
 *
 * 只用于判断“这条 glob **有没有可能**落到某个已知的凭据路径上”，所以匹配不上就返回 false（不抛异常）：
 * 病态的 pattern（未闭合的 `[`）当普通字符处理，不会给调用方添一个新的失败模式。
 */
export function matchGlobComponent(pattern: string, name: string, caseInsensitive = CASE_INSENSITIVE_FS): boolean {
  try {
    return new RegExp(`^${globComponentToRegExpSource(pattern)}$`, caseInsensitive ? 'i' : '').test(name);
  } catch {
    return false;
  }
}

function globComponentToRegExpSource(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '*') {
      out += '[^/]*';
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      continue;
    }
    if (ch === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close > i + 1) {
        const body = pattern.slice(i + 1, close);
        const negated = body.startsWith('!') || body.startsWith('^');
        const inner = (negated ? body.slice(1) : body).replace(/[\\^\]]/g, '\\$&');
        out += `[${negated ? '^' : ''}${inner}]`;
        i = close;
        continue;
      }
    }
    out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return out;
}
