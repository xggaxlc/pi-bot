import path from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import { defineTool } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { renderPrompt } from '../../prompts/render.js';
import {
  buildRgSkipGlobs,
  compileGlobMatcher,
  createChildExecContext,
  DEFAULT_SKIP_DIRS,
  escapeRegExp,
  MAX_WALK_ENTRIES,
  normalizeArgPath,
  normalizeGlobPattern,
  toPosixRelPath,
  truncateHeadByBytes,
  walkFilesWithListDir,
} from './glob-tool.js';
import { createSecretsGuard, type SecretsGuard } from './secrets-guard.js';
import { decodeTextBytes, hasNonAscii, legacyEncoding } from '../../domain/text-encoding.js';

const DEFAULT_GREP_LIMIT = 100;
const MAX_GREP_LIMIT = 500;
const MAX_GREP_CONTEXT = 20;
const GREP_MAX_LINE_LENGTH = 500;

interface GrepArgs {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
}

function truncateLineText(line: string): { text: string; truncated: boolean } {
  const clean = line.replace(/\r$/, '');
  if (clean.length <= GREP_MAX_LINE_LENGTH) return { text: clean, truncated: false };
  return { text: `${clean.slice(0, GREP_MAX_LINE_LENGTH)}...`, truncated: true };
}

function buildSearchRegExp(pattern: string, options: { literal?: boolean; ignoreCase?: boolean }): RegExp {
  const source = options.literal ? escapeRegExp(pattern) : pattern;
  const flags = options.ignoreCase ? 'i' : '';
  return new RegExp(source, flags);
}

async function listCandidateFiles(
  env: ExecutionEnv,
  target: string,
  absTarget: string,
  secretsGuard: SecretsGuard,
  matcher: (relPosixPath: string) => boolean,
  maxMatches: number,
  ctx: Context,
): Promise<string[]> {
  const matches: string[] = [];

  if (typeof env.listFiles === 'function') {
    const listed = await env.listFiles(
      target,
      {
        hidden: true,
        gitignore: true,
        exclude: [...DEFAULT_SKIP_DIRS],
        maxEntries: MAX_WALK_ENTRIES,
      },
      ctx,
    );
    if (listed.ok) {
      for (const entry of listed.value.entries) {
        if (entry.kind !== 'file') continue;
        const rel = toPosixRelPath(entry.path);
        if (!rel || secretsGuard.isHiddenRel(absTarget, rel)) continue;
        if (!matcher(rel)) continue;
        matches.push(rel);
        if (matches.length >= maxMatches) break;
      }
      return matches;
    }
    if (listed.error.code === 'aborted') throw listed.error;
  }

  await walkFilesWithListDir(env, target, absTarget, secretsGuard, ctx, (relPosix) => {
    if (matcher(relPosix)) {
      matches.push(relPosix);
      if (matches.length >= maxMatches) return false;
    }
    return true;
  });
  return matches;
}

async function isBinaryFileViaEnv(env: ExecutionEnv, fileTarget: string, ctx: Context): Promise<boolean> {
  if (typeof env.openBinaryReader !== 'function') return false;
  const opened = await env.openBinaryReader(fileTarget, undefined, ctx);
  if (!opened.ok) return false;
  try {
    const sample = await opened.value.read(0, 4096, ctx);
    if (!sample.ok) return false;
    return sample.value.includes(0);
  } finally {
    await opened.value.close(ctx);
  }
}

/**
 * Lines of a non-UTF-8 text file (GBK/Big5/…), decoded through `domain/text-encoding.ts` — the same module `read` and
 * `edit` use. `undefined` when the file is ordinary UTF-8 or binary, so the streaming path below keeps handling it.
 *
 * Reads the whole file, which is why the caller gates it: see `legacyProbeWorthwhile`.
 */
async function legacyTextLines(
  env: ExecutionEnv,
  fileTarget: string,
  ctx: Context,
): Promise<string[] | undefined> {
  if (typeof env.readBinaryFile !== 'function') return undefined;
  const info = await env.fileInfo(fileTarget, ctx);
  if (info.ok === false || info.value.kind !== 'file') return undefined;
  if (info.value.size === 0 || info.value.size > 8 * 1024 * 1024) return undefined;
  const bytes = await env.readBinaryFile(fileTarget, ctx);
  if (bytes.ok === false) return undefined;
  const decoded = decodeTextBytes(bytes.value, { legacy: legacyEncoding() ?? null });
  if (!decoded || decoded.pureUtf8 || decoded.lossy) return undefined;
  return decoded.text.split('\n');
}

async function readFileLinesStreaming(
  env: ExecutionEnv,
  fileTarget: string,
  ctx: Context,
  onLine: (lineNumber: number, text: string) => boolean,
  // An ASCII pattern matches the same bytes in every encoding, and the probe reads the whole file: skip it.
  options: { legacyProbe?: boolean } = {},): Promise<void> {
  const legacyLines = options.legacyProbe === false ? undefined : await legacyTextLines(env, fileTarget, ctx);
  if (legacyLines) {
    if (legacyLines.length > 0 && legacyLines[legacyLines.length - 1] === '') legacyLines.pop();
    for (let index = 0; index < legacyLines.length; index += 1) {
      if (!onLine(index + 1, legacyLines[index]!)) break;
    }
    return;
  }
  if (typeof env.openTextLineReader === 'function') {
    const opened = await env.openTextLineReader(fileTarget, ctx);
    if (opened.ok) {
      try {
        let lineNumber = 0;
        while (!ctx.abortSignal?.aborted) {
          const lineRes = await opened.value.readLine(ctx);
          if (!lineRes.ok || lineRes.value === undefined) break;
          if (lineRes.value.text.includes('\0')) break;
          lineNumber += 1;
          if (!onLine(lineNumber, lineRes.value.text)) break;
        }
        return;
      } finally {
        await opened.value.close(ctx);
      }
    }
    if (opened.error.code !== 'not_supported') return;
  }

  const textRes = await env.readTextFile(fileTarget, ctx);
  if (!textRes.ok || textRes.value.includes('\0')) return;
  const lines = textRes.value.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  for (let i = 0; i < lines.length; i += 1) {
    if (!onLine(i + 1, lines[i]!)) break;
  }
}

/**
 * Whether the whole-file legacy probe can pay off for `pattern`.
 *
 * Two conditions, and both matter: an ASCII pattern matches the same bytes in any encoding (nothing to gain), and
 * without a legacy code page the probe can only ever return `undefined` — `legacyTextLines` decodes with
 * `legacyEncoding()` and bails on `lossy` — so on Linux/macOS it would read **every** candidate file whole and throw
 * the result away. The JS fallback is the path with no `rg`, where the walk can be large (review §2-2).
 */
function legacyProbeWorthwhile(pattern: string): boolean {
  return hasNonAscii(pattern) && legacyEncoding() !== undefined;
}

interface GrepCollector {
  outputLines: string[];
  effectiveContext: number;
  linesTruncated: boolean;
  emit: (displayPath: string, lineNumber: number, rawText: string, isMatch: boolean) => void;
}

function createGrepCollector(effectiveContext: number): GrepCollector {
  const outputLines: string[] = [];
  let lastFile = '';
  let lastLine = -1;
  const collector: GrepCollector = {
    outputLines,
    effectiveContext,
    linesTruncated: false,
    emit: (displayPath, lineNumber, rawText, isMatch) => {
      if (
        effectiveContext > 0 &&
        outputLines.length > 0 &&
        (displayPath !== lastFile || (lastLine > 0 && lineNumber > lastLine + 1))
      ) {
        outputLines.push('--');
      }
      const { text: lineOut, truncated } = truncateLineText(rawText);
      if (truncated) collector.linesTruncated = true;
      outputLines.push(
        isMatch ? `${displayPath}:${lineNumber}: ${lineOut}` : `${displayPath}-${lineNumber}- ${lineOut}`,
      );
      lastFile = displayPath;
      lastLine = lineNumber;
    },
  };
  return collector;
}

interface GrepState {
  matchCount: number;
  matchLimitReached: boolean;
}

async function runRgGrep(params: {
  env: ExecutionEnv;
  args: GrepArgs;
  target: string;
  absTarget: string;
  isDirectory: boolean;
  singleFileDisplay: string;
  effectiveContext: number;
  effectiveLimit: number;
  secretsGuard: SecretsGuard;
  globMatcher: (relPosixPath: string) => boolean;
  collector: GrepCollector;
  state: GrepState;
  ctx: Context;
  extraRgSkipGlobs?: readonly string[];
  formatRgError?: (stderr: string, exitCode: number) => string | undefined;
}): Promise<{ usedRg: boolean; errorText?: string }> {
  const {
    env,
    args,
    target,
    absTarget,
    isDirectory,
    singleFileDisplay,
    effectiveContext,
    effectiveLimit,
    secretsGuard,
    globMatcher,
    collector,
    state,
    ctx,
    extraRgSkipGlobs,
    formatRgError,
  } = params;

  if (typeof env.exec !== 'function') return { usedRg: false };

  const rgArgs = ['rg', '--no-config', '--json', '--line-number', '--color=never', '--hidden'];
  if (args.ignoreCase) rgArgs.push('--ignore-case');
  if (args.literal) rgArgs.push('--fixed-strings');
  if (effectiveContext > 0) rgArgs.push('--context', String(effectiveContext));
  if (isDirectory) {
    if (args.glob) {
      const normalizedGlob = normalizeGlobPattern(args.glob);
      if (normalizedGlob && !normalizedGlob.startsWith('!')) {
        rgArgs.push('--glob', normalizedGlob);
      }
    }
    rgArgs.push(...buildRgSkipGlobs(env.id, true), ...(extraRgSkipGlobs ?? []));
  }
  rgArgs.push('--', args.pattern, isDirectory ? '.' : target);

  let stdoutBuf = '';
  let stderrBuf = '';
  let stoppedEarly = false;
  let lastMatchFile = '';
  let lastMatchLine = -1;
  const { execCtx, cancel, cleanup } = createChildExecContext(ctx);

  const handleJsonLine = (rawLine: string) => {
    if (!rawLine.trim() || stoppedEarly) return;
    let event: {
      type?: string;
      data?: {
        path?: { text?: string };
        line_number?: number;
        lines?: { text?: string; bytes?: string };
      };
    };
    try {
      event = JSON.parse(rawLine);
    } catch {
      return;
    }
    if (event.type !== 'match' && event.type !== 'context') return;
    const rawEventPath = event.data?.path?.text;
    const lineNumber = event.data?.line_number;
    if (!rawEventPath || typeof lineNumber !== 'number') return;

    const displayPath = isDirectory ? toPosixRelPath(rawEventPath) : singleFileDisplay;
    if (isDirectory) {
      if (secretsGuard.isHiddenRel(absTarget, displayPath)) return;
      if (!globMatcher(displayPath)) return;
    }

    const rawText =
      event.data?.lines?.text ??
      (event.data?.lines?.bytes ? Buffer.from(event.data.lines.bytes, 'base64').toString('utf8') : '');
    const cleanText = rawText.replace(/\r?\n$/, '');

    if (event.type === 'match') {
      if (state.matchCount >= effectiveLimit) {
        state.matchLimitReached = true;
        stoppedEarly = true;
        cancel();
        return;
      }
      state.matchCount += 1;
      lastMatchFile = displayPath;
      lastMatchLine = lineNumber;
    } else if (
      // Do not emit context lines belonging only to a post-limit match
      state.matchCount >= effectiveLimit &&
      (displayPath !== lastMatchFile || lineNumber > lastMatchLine + effectiveContext)
    ) {
      return;
    }

    collector.emit(displayPath, lineNumber, cleanText, event.type === 'match');
  };

  try {
    const execRes = await env.exec(
      rgArgs,
      {
        cwd: isDirectory ? absTarget : undefined,
        timeout: 30,
        onOutput: (text, _ctx, outInfo) => {
          if (outInfo.stream === 'stderr') {
            stderrBuf += text;
            return;
          }
          if (outInfo.stream !== 'stdout' || stoppedEarly) return;
          stdoutBuf += text;
          let nl = stdoutBuf.indexOf('\n');
          while (nl !== -1) {
            const line = stdoutBuf.slice(0, nl);
            stdoutBuf = stdoutBuf.slice(nl + 1);
            handleJsonLine(line);
            if (stoppedEarly) break;
            nl = stdoutBuf.indexOf('\n');
          }
        },
      },
      execCtx,
    );
    if (!stoppedEarly && stdoutBuf.trim()) {
      handleJsonLine(stdoutBuf);
    }

    if (stoppedEarly) return { usedRg: true };
    if (execRes.ok) {
      if (execRes.value.exitCode === 0 || execRes.value.exitCode === 1) {
        return { usedRg: true };
      }
      if (execRes.value.exitCode !== 127) {
        if (state.matchCount > 0) return { usedRg: true };
        if (formatRgError) {
          const formatted = formatRgError(stderrBuf, execRes.value.exitCode);
          return formatted === undefined ? { usedRg: true } : { usedRg: true, errorText: formatted };
        }
        return {
          usedRg: true,
          errorText: `Error: ${stderrBuf.trim() || `rg exited with code ${execRes.value.exitCode}`}`,
        };
      }
    } else if (execRes.error.code === 'aborted' && ctx.abortSignal?.aborted) {
      return { usedRg: true, errorText: 'Error: aborted' };
    }
    return { usedRg: false };
  } finally {
    cleanup();
  }
}

async function runJsGrepFallback(params: {
  env: ExecutionEnv;
  args: GrepArgs;
  target: string;
  absTarget: string;
  isDirectory: boolean;
  singleFileDisplay: string;
  effectiveContext: number;
  effectiveLimit: number;
  secretsGuard: SecretsGuard;
  globMatcher: (relPosixPath: string) => boolean;
  collector: GrepCollector;
  state: GrepState;
  ctx: Context;
}): Promise<string | undefined> {
  const {
    env,
    args,
    target,
    absTarget,
    isDirectory,
    singleFileDisplay,
    effectiveContext,
    effectiveLimit,
    secretsGuard,
    globMatcher,
    collector,
    state,
    ctx,
  } = params;

  let regex: RegExp;
  try {
    regex = buildSearchRegExp(args.pattern, { literal: args.literal, ignoreCase: args.ignoreCase });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error: invalid regex: ${msg}`;
  }

  const filesToSearch: Array<{ displayPath: string; readTarget: string }> = [];
  if (!isDirectory) {
    filesToSearch.push({ displayPath: singleFileDisplay, readTarget: target });
  } else {
    const relFiles = await listCandidateFiles(
      env,
      target,
      absTarget,
      secretsGuard,
      globMatcher,
      MAX_WALK_ENTRIES,
      ctx,
    );
    relFiles.sort((a, b) => a.localeCompare(b));
    for (const rel of relFiles) {
      const readTarget = target === '.' ? rel : path.posix.join(target, rel);
      filesToSearch.push({ displayPath: rel, readTarget });
    }
  }

  for (const file of filesToSearch) {
    if (ctx.abortSignal?.aborted) return 'Error: aborted';
    if (state.matchLimitReached) break;
    if (await isBinaryFileViaEnv(env, file.readTarget, ctx)) continue;

    const beforeBuffer: Array<{ lineNumber: number; text: string }> = [];
    const emittedInFile = new Set<number>();
    let afterRemaining = 0;

    const emitUnique = (lineNumber: number, rawText: string, isMatch: boolean) => {
      if (emittedInFile.has(lineNumber)) return;
      emittedInFile.add(lineNumber);
      collector.emit(file.displayPath, lineNumber, rawText, isMatch);
    };

    await readFileLinesStreaming(env, file.readTarget, ctx, (lineNumber, lineText) => {
      const clean = lineText.replace(/\r$/, '');
      if (regex.test(clean)) {
        if (state.matchCount >= effectiveLimit) {
          state.matchLimitReached = true;
          return false;
        }
        state.matchCount += 1;
        for (const prev of beforeBuffer) {
          emitUnique(prev.lineNumber, prev.text, false);
        }
        beforeBuffer.length = 0;
        emitUnique(lineNumber, clean, true);
        afterRemaining = effectiveContext;
        return true;
      }
      if (afterRemaining > 0) {
        emitUnique(lineNumber, clean, false);
        afterRemaining -= 1;
        return true;
      }
      if (effectiveContext > 0) {
        beforeBuffer.push({ lineNumber, text: clean });
        if (beforeBuffer.length > effectiveContext) beforeBuffer.shift();
      }
      return true;
    }, { legacyProbe: legacyProbeWorthwhile(args.pattern) });
  }
  return undefined;
}

export interface GrepExecuteOptions {
  secretsGuard?: SecretsGuard;
  extraRgSkipGlobs?: readonly string[];
  formatRgError?: (stderr: string, exitCode: number) => string | undefined;
}

export async function executeGrepWithOptions(
  rawArgs: unknown,
  api: { env?: ExecutionEnv },
  ctx: Context,
  options?: GrepExecuteOptions,
) {
    const args = rawArgs as GrepArgs;
    const env = api.env;
    if (!env) return { output: [{ type: 'text' as const, text: 'Error: no execution environment' }], isError: true };
    if (!args.pattern) {
      return { output: [{ type: 'text' as const, text: 'Error: pattern cannot be empty' }], isError: true };
    }

    const target = normalizeArgPath(args.path);
    const effectiveLimit =
      typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.min(Math.max(Math.floor(args.limit), 1), MAX_GREP_LIMIT)
        : DEFAULT_GREP_LIMIT;
    const effectiveContext =
      typeof args.context === 'number' && Number.isFinite(args.context)
        ? Math.min(Math.max(Math.floor(args.context), 0), MAX_GREP_CONTEXT)
        : 0;

    const info = await env.fileInfo(target, ctx);
    if (!info.ok) {
      return { output: [{ type: 'text' as const, text: `Error: ${target}: ${info.error.code}` }], isError: true };
    }

    let isDirectory = info.value.kind === 'directory';
    if (info.value.kind === 'symlink') {
      const dirProbe = await env.listDir(target, ctx);
      if (dirProbe.ok) isDirectory = true;
    }

    const absRes = await env.absolutePath(target, ctx);
    const absTarget = absRes.ok ? absRes.value : target;
    const secretsGuard = options?.secretsGuard ?? (await createSecretsGuard(env.id));
    if (secretsGuard.isHiddenAbs(absTarget)) {
      return { output: [{ type: 'text' as const, text: 'Error: permission_denied' }], isError: true };
    }

    const globMatcher = args.glob ? compileGlobMatcher(args.glob) : () => true;
    const singleFileDisplay = path.posix.basename(target.replace(/\\/g, '/')) || target;
    const collector = createGrepCollector(effectiveContext);
    const state: GrepState = { matchCount: 0, matchLimitReached: false };

    const common = {
      env,
      args,
      target,
      absTarget,
      isDirectory,
      singleFileDisplay,
      effectiveContext,
      effectiveLimit,
      secretsGuard,
      globMatcher,
      collector,
      state,
      ctx,
      extraRgSkipGlobs: options?.extraRgSkipGlobs,
      formatRgError: options?.formatRgError,
    };

    // 1. Fast path via ripgrep (--json)
    const rgOutcome = await runRgGrep(common);
    if (rgOutcome.errorText) {
      return { output: [{ type: 'text' as const, text: rgOutcome.errorText }], isError: true };
    }

    // 2. 降级兜底：纯 ExecutionEnv JS 逐行检索（未装 rg 时不解析 .gitignore，结果集更大）
    if (!rgOutcome.usedRg) {
      const jsError = await runJsGrepFallback(common);
      if (jsError) {
        return { output: [{ type: 'text' as const, text: jsError }], isError: true };
      }
    }

    if (state.matchCount === 0) {
      return {
        output: [{ type: 'text' as const, text: 'No matches found' }],
        details: { count: 0 },
      };
    }

    const truncation = truncateHeadByBytes(collector.outputLines);
    let text = truncation.content;
    const notices: string[] = [];
    if (state.matchLimitReached) {
      notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    }
    if (truncation.truncated) {
      notices.push('50KB limit reached');
    }
    if (collector.linesTruncated) {
      notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
    }
    // Explicit, not silent: ripgrep searches bytes/UTF-8, so a non-ASCII pattern cannot match a GBK/Big5 file. `read`
    // transcodes such files (see `domain/text-encoding.ts`); `grep`'s fast path does not, and says so.
    if (rgOutcome.usedRg && legacyEncoding() !== undefined && hasNonAscii(args.pattern)) {
      notices.push('非 UTF-8 文件（GBK 等）里的非 ASCII 内容不会被检索到：用 read 打开，或先转成 UTF-8');
    }
    if (notices.length > 0) {
      text += `\n\n[${notices.join('. ')}]`;
    }

    return {
      output: [{ type: 'text' as const, text }],
      details: {
        count: state.matchCount,
        ...(state.matchLimitReached ? { matchLimitReached: effectiveLimit } : {}),
        ...(truncation.truncated ? { truncated: true } : {}),
        ...(collector.linesTruncated ? { linesTruncated: true } : {}),
      },
    };
}

export const grepTool = defineTool({
  name: 'grep',
  description: renderPrompt('tools/grep'),
  parameters: obj({
    pattern: str({ description: '要搜索的正则表达式或纯文本。' }),
    path: opt(str({ description: '要搜索的目录或文件路径，默认当前工作目录。' })),
    glob: opt(str({ description: '按通配模式过滤文件，如 "*.ts" 或 "src/**/*.spec.ts"。' })),
    ignoreCase: opt(bool({ description: '是否忽略大小写，默认 false。' })),
    literal: opt(bool({ description: '是否将 pattern 视为纯文本字面量，默认 false。' })),
    context: opt(num({ description: '每个命中行前后额外显示的上下文行数，默认 0（上限 20）。' })),
    limit: opt(num({ description: '最多返回的命中条数，默认 100（上限 500）。' })),
  }),
  execute: async (rawArgs, api, ctx) => executeGrepWithOptions(rawArgs, api, ctx),
});
