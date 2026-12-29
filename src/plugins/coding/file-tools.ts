import path from 'node:path';
import { defineTool } from '@earendil-works/pi-durable';
import { createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { arr, num, obj, opt, str } from '@earendil-works/pi-schema';
import { CASE_VARIANT_PROBE_FS } from '../../domain/path-normalize.js';
import { renderPrompt } from '../../prompts/render.js';
import { getExtendedImageMime, readExtendedImage, sharpImageProcessor } from './image-read.js';
import { createSecretsGuard } from './secrets-guard.js';
import { executeEditWithLegacyText, executeReadWithLegacyText } from './legacy-text.js';
import { resolveExactToolPath, withExactToolPathApi } from './tool-path-resolve.js';
import { withToolDiagnostic } from './tool-park.js';

/**
 * File tools. Path containment is *not* checked here: every call goes through the `security`
 * plugin's `beforeTool` hook, which knows the bot, the policy and the real workspace root.
 *
 * 上游那三个（`read` / `write` / `edit`，来自 `@earendil-works/pi-durable/tools`）在本仓库只换**文字**：
 * description 与每个参数的 `description` 改成中文短句（T-f 段 2，D215）。校验相关的关键字逐字保留 —— 包括
 * `open: true`（允许额外参数）—— 改注解不改接受什么；`defineTool()` 是恒等函数，包装后仍走上游的 `execute`。
 * 不改 `node_modules`：那样 `npm ci` 一次就没了（规格 §2.2 把这三个点名为「仓库里没有文本」的那一档）。
 */
const upstreamRead = createReadTool({ images: sharpImageProcessor });

export const readTool: typeof upstreamRead = {
  ...upstreamRead,
  // 说清干什么 + 什么时候不用；截断口径（2000 行 / 50KB）与续读方式见参数。
  description: renderPrompt('tools/read'),
  parameters: obj(
    {
      path: str({ description: '文件路径，相对工作目录或绝对路径。' }),
      offset: opt(num({ description: '从第几行开始读，从 1 数。' })),
      limit: opt(num({ description: '最多读几行；省略读到 2000 行或 50KB 为止。' })),
    },
    { open: true },
  ),
  execute: async (args, api, ctx) => {
    const extMime = getExtendedImageMime(args.path);
    if (extMime && args.offset === undefined && args.limit === undefined && api.env) {
      return readExtendedImage(args.path, extMime, api, ctx);
    }
    if (!api.env) return upstreamRead.execute(args, api, ctx);
    // Non-UTF-8 text (GBK/Big5/…): hand the upstream tool a UTF-8 view of the file, so offset/limit and truncation keep
    // the exact semantics they always had. Ordinary UTF-8 files skip this and run the upstream tool with exact path.
    const abs = await resolveExactToolPath(api.env, args.path, ctx);
    const legacy = await executeReadWithLegacyText(upstreamRead, args, api, ctx, { resolvedAbs: abs });
    if (legacy !== undefined) return legacy as Awaited<ReturnType<typeof upstreamRead.execute>>;
    return upstreamRead.execute(args, withExactToolPathApi(api, abs, args.path), ctx);
  },
};

const upstreamWrite = createWriteTool();

/**
 * P3: on Windows, `write A.txt` overwrites an existing `a.txt` and the model never learns it.
 * The write still happens (NTFS supports per-directory case sensitivity, so refusing would be wrong sometimes); the
 * result carries a `warn` diagnostic naming the file that was actually written. Only `write` gets this: `edit`,
 * redirects and `mv` are out of scope, as the review notes.
 *
 * Windows only: the check costs one `readdir` per write, which is not worth paying on macOS/Linux (measured ~520 ms
 * on a large directory). See `CASE_VARIANT_PROBE_FS`.
 */
async function caseVariantWarning(
  env: ExecutionEnv | undefined,
  absPath: string,
  ctx: Parameters<typeof upstreamWrite.execute>[2],
): Promise<string | undefined> {
  if (!env || !CASE_VARIANT_PROBE_FS) return undefined;
  const parent = path.dirname(absPath);
  const base = path.basename(absPath);
  // `exists()` cannot tell the two apart on a case-insensitive filesystem (it answers true for both spellings), so the
  // directory listing is the only source of the real name on disk.
  const listing = await env.listDir(parent, ctx);
  if (listing.ok === false) return undefined;
  if (listing.value.some((entry) => entry.name === base)) return undefined;
  const variant = listing.value.find((entry) => entry.name.toLowerCase() === base.toLowerCase());
  if (!variant) return undefined;
  return `「${base}」在本机文件系统上就是「${variant.name}」（大小写不敏感，同一文件）：内容写入的是已有文件，不是新文件。`;
}

export const writeTool: typeof upstreamWrite = {
  ...upstreamWrite,
  description: renderPrompt('tools/write'),
  parameters: obj(
    {
      path: str({ description: '文件路径，相对工作目录或绝对路径。' }),
      content: str({ description: '要写进去的整篇内容。' }),
    },
    { open: true },
  ),
  execute: async (args, api, ctx) => {
    if (!api.env) return upstreamWrite.execute(args, api, ctx);
    const abs = await resolveExactToolPath(api.env, args.path, ctx);
    const warning = await caseVariantWarning(api.env, abs, ctx);
    const result = await upstreamWrite.execute(args, withExactToolPathApi(api, abs, args.path), ctx);
    if (!warning) return result;
    return withToolDiagnostic(result, {
      severity: 'warn',
      code: 'case_variant',
      message: `${warning}（要用新文件请换一个名字，或先删掉旧文件。）`,
    });
  },
};

const upstreamEdit = createEditTool();

const EDIT_FUZZY_MAX_FILE_BYTES = 512 * 1024;
const EDIT_FUZZY_MIN_SCORE = 0.35;
const EDIT_FUZZY_MAX_LINES = 25;
const EDIT_FUZZY_MAX_BYTES = 2048;
const EDIT_NOT_FOUND_PATTERN = /^Could not find (?:the exact text|edits\[\d+\]) in /;

function normalizeFuzzyLine(line: string): string {
  return line.trim().replace(/\s+/g, ' ');
}

function lineTokens(norm: string): string[] {
  const matches = norm.toLowerCase().match(/[a-z0-9_]+|[\u4e00-\u9fff]/g);
  return matches ?? (norm ? Array.from(norm) : []);
}

interface TokenBag {
  counts: Map<string, number>;
  size: number;
}

/**
 * Precomputed per-line features. `lineSimilarity` runs once for every (query line x file line x drift) triple, which
 * on a 500KB file with a 20-line `oldText` is ~700k comparisons, so nothing below may be derived inside it.
 */
interface FuzzyLine {
  norm: string;
  weight: number;
  tokens: TokenBag;
  /** `packedBigrams(norm)`, sorted: the multiset comparison is a two-pointer merge. */
  bigrams: readonly number[];
}

/** `cp1 * 0x110000 + cp2` is injective — a code point is below 0x110000, so a pair stays an exact integer below 2^53. */
const CODE_POINT_SPACE = 0x110000;
/** A one-character line keeps the single-item bag it always had, in a numeric range no character pair can reach. */
const SINGLE_CHAR_BASE = CODE_POINT_SPACE * CODE_POINT_SPACE;

function packedBigrams(text: string): number[] {
  const chars = Array.from(text.toLowerCase());
  if (chars.length < 2) return chars.map((char) => SINGLE_CHAR_BASE + char.codePointAt(0)!);
  const out: number[] = [];
  for (let i = 0; i < chars.length - 1; i += 1) {
    out.push(chars[i]!.codePointAt(0)! * CODE_POINT_SPACE + chars[i + 1]!.codePointAt(0)!);
  }
  return out.sort((left, right) => left - right);
}

function tokenBag(norm: string): TokenBag {
  const tokens = lineTokens(norm);
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return { counts, size: tokens.length };
}

function bagDice(a: TokenBag, b: TokenBag): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.counts.size <= b.counts.size ? [a, b] : [b, a];
  let overlap = 0;
  for (const [token, count] of small.counts) {
    const other = large.counts.get(token);
    if (other !== undefined) overlap += Math.min(count, other);
  }
  return (2 * overlap) / (a.size + b.size);
}

function bigramDice(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let i = 0;
  let j = 0;
  let overlap = 0;
  while (i < a.length && j < b.length) {
    const left = a[i]!;
    const right = b[j]!;
    if (left === right) {
      overlap += 1;
      i += 1;
      j += 1;
    } else if (left < right) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return (2 * overlap) / (a.length + b.length);
}

function lineWeight(norm: string): number {
  if (!norm) return 0;
  return /[a-z0-9_\u4e00-\u9fff]/i.test(norm) ? 1 : 0.25;
}

function prepareFuzzyLine(line: string): FuzzyLine {
  const norm = normalizeFuzzyLine(line);
  return { norm, weight: lineWeight(norm), tokens: tokenBag(norm), bigrams: packedBigrams(norm) };
}

function lineSimilarity(a: FuzzyLine, b: FuzzyLine): number {
  if (a.norm === '' && b.norm === '') return 1;
  if (a.norm === '' || b.norm === '') return 0;
  if (a.norm === b.norm) return 1;
  const tokenScore = bagDice(a.tokens, b.tokens);
  const bigramScore = bigramDice(a.bigrams, b.bigrams);
  return 0.55 * tokenScore + 0.45 * bigramScore;
}

export interface ClosestSnippetMatch {
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
}

/**
 * Find the closest line window in `fileContent` for a mismatched `oldText` so the model can see actual indentation
 * and surrounding context without spending an extra `read` turn.
 */
export function findClosestSnippet(
  fileContent: string,
  oldText: string,
  contextLines = 3,
): ClosestSnippetMatch | undefined {
  const fileLines = fileContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const rawQuery = oldText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  while (rawQuery.length > 0 && rawQuery[0]?.trim() === '') rawQuery.shift();
  while (rawQuery.length > 0 && rawQuery.at(-1)?.trim() === '') rawQuery.pop();
  if (fileLines.length === 0 || rawQuery.length === 0) return undefined;

  // 每行的特征只算一次：下面按「每个起始行 × 每行 query × drift」扫描，逐次重算是 500KB 文件卡住 3s 的原因。
  const query = rawQuery.map(prepareFuzzyLine);
  const totalWeight = query.reduce((sum, item) => sum + item.weight, 0);
  if (totalWeight === 0) return undefined;

  const preparedFile = fileLines.map(prepareFuzzyLine);

  let bestScore = 0;
  let bestStart = 0;
  let bestEnd = 0;
  const maxDrift = query.length >= 3 ? 1 : 0;

  for (let start = 0; start < fileLines.length; start += 1) {
    let weightedSum = 0;
    let matchedStart = fileLines.length - 1;
    let matchedEnd = 0;
    for (let j = 0; j < query.length; j += 1) {
      const q = query[j]!;
      if (q.weight === 0) continue;
      const from = Math.max(0, start + j - maxDrift);
      const to = Math.min(fileLines.length - 1, start + j + maxDrift);
      let bestLineSim = 0;
      let bestK = Math.min(fileLines.length - 1, start + j);
      for (let k = from; k <= to; k += 1) {
        const f = preparedFile[k]!;
        const sim = lineSimilarity(q, f);
        if (sim > bestLineSim) {
          bestLineSim = sim;
          bestK = k;
        }
      }
      weightedSum += q.weight * bestLineSim;
      if (bestK < matchedStart) matchedStart = bestK;
      if (bestK > matchedEnd) matchedEnd = bestK;
    }
    const score = weightedSum / totalWeight;
    if (score > bestScore) {
      bestScore = score;
      bestStart = matchedStart;
      bestEnd = matchedEnd;
    }
  }

  if (bestScore < EDIT_FUZZY_MIN_SCORE) return undefined;

  let ctxStart = Math.max(0, bestStart - contextLines);
  let ctxEnd = Math.min(fileLines.length - 1, bestEnd + contextLines);
  if (ctxEnd - ctxStart + 1 > EDIT_FUZZY_MAX_LINES) {
    const center = Math.floor((bestStart + bestEnd) / 2);
    ctxStart = Math.max(0, center - Math.floor(EDIT_FUZZY_MAX_LINES / 2));
    ctxEnd = Math.min(fileLines.length - 1, ctxStart + EDIT_FUZZY_MAX_LINES - 1);
  }

  const width = String(ctxEnd + 1).length;
  const snippetLines: string[] = [];
  let bytes = 0;
  let actualEnd = ctxStart;
  for (let idx = ctxStart; idx <= ctxEnd; idx += 1) {
    const line = `${String(idx + 1).padStart(width, ' ')} | ${fileLines[idx] ?? ''}`;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (snippetLines.length > 0 ? 1 : 0);
    if (snippetLines.length > 0 && bytes + lineBytes > EDIT_FUZZY_MAX_BYTES) break;
    snippetLines.push(line);
    bytes += lineBytes;
    actualEnd = idx;
  }

  return {
    startLine: ctxStart + 1,
    endLine: actualEnd + 1,
    score: bestScore,
    snippet: snippetLines.join('\n'),
  };
}

function extractFailedOldText(args: unknown, errorMessage: string): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const record = args as { edits?: unknown; oldText?: unknown };
  const multiMatch = /^Could not find edits\[(\d+)\] in /.exec(errorMessage);
  if (multiMatch && Array.isArray(record.edits)) {
    const item = record.edits[Number(multiMatch[1])];
    if (item && typeof item === 'object' && typeof (item as { oldText?: unknown }).oldText === 'string') {
      return (item as { oldText: string }).oldText;
    }
  }
  if (errorMessage.startsWith('Could not find the exact text in ')) {
    if (Array.isArray(record.edits) && record.edits[0] && typeof record.edits[0] === 'object') {
      const first = (record.edits[0] as { oldText?: unknown }).oldText;
      if (typeof first === 'string') return first;
    }
    if (typeof record.oldText === 'string') return record.oldText;
  }
  return undefined;
}

async function buildEditMismatchMatch(
  env: ExecutionEnv,
  absPath: string,
  oldText: string,
  ctx: Parameters<typeof upstreamEdit.execute>[2],
): Promise<ClosestSnippetMatch | undefined> {
  try {
    const info = await env.fileInfo(absPath, ctx);
    if (!info.ok || (info.value.kind !== 'file' && info.value.kind !== 'symlink')) return undefined;
    if (info.value.size > EDIT_FUZZY_MAX_FILE_BYTES) return undefined;
    const readRes = await env.readTextFile(absPath, ctx);
    if (!readRes.ok) return undefined;
    return findClosestSnippet(readRes.value, oldText);
  } catch {
    return undefined;
  }
}

export interface EditExecuteOptions {
  formatMismatchError?: (baseMessage: string, match: ClosestSnippetMatch) => string;
}

export async function executeEditWithOptions(
  args: Parameters<typeof upstreamEdit.execute>[0],
  api: Parameters<typeof upstreamEdit.execute>[1],
  ctx: Parameters<typeof upstreamEdit.execute>[2],
  options?: EditExecuteOptions,
) {
  let resolvedAbs: string | undefined;
  try {
    if (!api.env) return await upstreamEdit.execute(args, api, ctx);
    resolvedAbs = await resolveExactToolPath(api.env, args.path, ctx);
    // Non-UTF-8 text: edit the decoded text and write it back in its own encoding, or refuse explicitly. The pre-fix
    // path read the file as lossy UTF-8 and rewrote every Chinese character as U+FFFD as soon as oldText matched.
    const legacy = await executeEditWithLegacyText(upstreamEdit, args, api, ctx, { resolvedAbs });
    if (legacy !== undefined) return legacy as Awaited<ReturnType<typeof upstreamEdit.execute>>;
    return await upstreamEdit.execute(args, withExactToolPathApi(api, resolvedAbs, args.path), ctx);
  } catch (error) {
    if (error instanceof Error && api.env && EDIT_NOT_FOUND_PATTERN.test(error.message)) {
      const failedOldText = extractFailedOldText(args, error.message);
      if (failedOldText) {
        const targetAbs = resolvedAbs ?? (await resolveExactToolPath(api.env, args.path, ctx));
        const match = await buildEditMismatchMatch(api.env, targetAbs, failedOldText, ctx);
        if (match) {
          const formatted = options?.formatMismatchError
            ? options.formatMismatchError(error.message, match)
            : `${error.message}\n\n最接近的位置（第 ${match.startLine}–${match.endLine} 行，请核对缩进与上下文后重试）：\n${match.snippet}`;
          throw new Error(formatted, { cause: error });
        }
      }
    }
    throw error;
  }
}

export const editTool: typeof upstreamEdit = {
  ...upstreamEdit,
  // 规格 §2.4 定的 46 字。
  description: renderPrompt('tools/edit'),
  parameters: obj(
    {
      path: str({ description: '要改的文件路径，相对工作目录或绝对路径。' }),
      edits: arr(
        obj(
          {
            oldText: str({ description: '要被替换掉的原文，必须在原文件里唯一。' }),
            newText: str({ description: '替换成的新文本。' }),
          },
          { open: true },
        ),
        { description: '一处或多处替换，都对着原文件匹配，不要交叠或嵌套；相邻的改动合并成一次。' },
      ),
    },
    { open: true },
  ),
  execute: async (args, api, ctx) => executeEditWithOptions(args, api, ctx),
};

interface ListArgs {
  path?: string;
  depth?: string;
}

export const listDir = defineTool({
  name: 'list_dir',
  description: renderPrompt('tools/list_dir'),
  parameters: obj({
    path: opt(str({ description: '目录路径，相对工作目录，默认当前目录。' })),
    depth: opt(str({ description: '递归层数 1–3，默认 1。' })),
  }),
  execute: async (rawArgs, api, ctx) => {
    const args = rawArgs as ListArgs;
    const env = api.env;
    if (!env) return { output: [{ type: 'text' as const, text: 'Error: no execution environment' }], isError: true };
    const target = args.path ?? '.';
    const wanted = Math.min(Math.max(Number(args.depth ?? '1') || 1, 1), 3);

    const info = await env.fileInfo(target, ctx);
    if (info.ok === false) {
      return { output: [{ type: 'text' as const, text: `Error: ${target}: ${info.error.code}` }], isError: true };
    }
    if (info.value.kind !== 'directory') {
      return { output: [{ type: 'text' as const, text: `Error: ${target} is not a directory` }], isError: true };
    }

    const skip = new Set(['node_modules', '.git', 'dist', '.cache', '.next', 'target', '.pi']);
    const secretsGuard = await createSecretsGuard(env.id);
    const lines: string[] = [];
    const walk = async (dir: string, prefix: string, level: number): Promise<void> => {
      const listing = await env.listDir(dir, ctx);
      if (listing.ok === false) return;
      const absRes = await env.absolutePath(dir, ctx);
      const absDir = absRes.ok ? absRes.value : dir;
      const entries = [...listing.value]
        .filter((entry) => !skip.has(entry.name) && !secretsGuard.isHiddenEntry(absDir, entry.name))
        .sort(
          (a, b) =>
            Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name),
        );
      for (const entry of entries.slice(0, 200)) {
        lines.push(`${prefix}${entry.name}${entry.kind === 'directory' ? '/' : ''}`);
        if (entry.kind === 'directory' && level < wanted) {
          await walk(path.posix.join(dir, entry.name), `${prefix}  `, level + 1);
        }
      }
    };
    await walk(target, '', 1);
    return {
      output: [{ type: 'text' as const, text: `Directory ${target}:\n${lines.length > 0 ? lines.join('\n') : '(empty)'}` }],
      details: { count: lines.length },
    };
  },
});
