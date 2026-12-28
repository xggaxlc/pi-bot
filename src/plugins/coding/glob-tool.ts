import path from 'node:path';
import { BACKGROUND_CONTEXT, type Context, withAbortSignal, withoutAbortSignal } from '@earendil-works/chord/context';
import { defineTool } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { renderPrompt } from '../../prompts/render.js';
import { createSecretsGuard, type SecretsGuard } from './secrets-guard.js';

export const DEFAULT_SKIP_DIRS = new Set(['node_modules', '.git', '.cache', '.next', 'target', '.pi']);
export const DEFAULT_GLOB_LIMIT = 200;
export const MAX_GLOB_LIMIT = 2000;
export const MAX_OUTPUT_BYTES = 50 * 1024;
export const MAX_WALK_ENTRIES = 50_000;

export function truncateHeadByBytes(
  lines: readonly string[],
  maxBytes = MAX_OUTPUT_BYTES,
): { content: string; truncated: boolean } {
  const kept: string[] = [];
  let bytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (i > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      return { content: kept.join('\n'), truncated: true };
    }
    kept.push(line);
    bytes += lineBytes;
  }
  return { content: kept.join('\n'), truncated: false };
}

export function normalizeArgPath(rawPath?: string): string {
  if (!rawPath) return '.';
  const stripped = rawPath.startsWith('@') ? rawPath.slice(1) : rawPath;
  return stripped || '.';
}

export function toPosixRelPath(raw: string): string {
  let normalized = raw.replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  return normalized;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeGlobPattern(rawPattern: string): string {
  let p = rawPattern.trim().replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  while (p.startsWith('/')) p = p.slice(1);
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

function hasMatchingCloseBrace(src: string, openIndex: number): boolean {
  let depth = 0;
  for (let i = openIndex; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return true;
    }
  }
  return false;
}

export function globToRegExpSource(glob: string): string {
  let out = '';
  let i = 0;
  const braceDepth: boolean[] = [];

  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === '\\' && i + 1 < glob.length) {
      out += escapeRegExp(glob[i + 1]!);
      i += 2;
      continue;
    }
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        const prevIsBoundary = i === 0 || glob[i - 1] === '/';
        const nextIsSlash = glob[i + 2] === '/';
        if (prevIsBoundary && nextIsSlash) {
          out += '(?:.+/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      const close = glob.indexOf(']', i + 1);
      if (close > i + 1) {
        let body = glob.slice(i + 1, close);
        if (body.startsWith('!')) body = `^${body.slice(1)}`;
        out += `[${body}]`;
        i = close + 1;
        continue;
      }
      out += '\\[';
      i += 1;
      continue;
    }
    if (ch === '{' && hasMatchingCloseBrace(glob, i)) {
      out += '(?:';
      braceDepth.push(true);
      i += 1;
      continue;
    }
    if (ch === ',' && braceDepth.length > 0) {
      out += '|';
      i += 1;
      continue;
    }
    if (ch === '}' && braceDepth.length > 0) {
      braceDepth.pop();
      out += ')';
      i += 1;
      continue;
    }
    out += escapeRegExp(ch);
    i += 1;
  }

  while (braceDepth.length > 0) {
    braceDepth.pop();
    out += ')';
  }
  return out;
}

export function compileGlobMatcher(rawPattern: string): (relPosixPath: string) => boolean {
  const pattern = normalizeGlobPattern(rawPattern);
  if (!pattern || pattern === '**' || pattern === '**/*') return () => true;
  const hasSlash = pattern.includes('/');
  let re: RegExp;
  try {
    re = new RegExp(`^${globToRegExpSource(pattern)}$`);
  } catch {
    re = new RegExp(`^${escapeRegExp(pattern)}$`);
  }
  if (hasSlash) {
    return (relPosixPath: string) => re.test(toPosixRelPath(relPosixPath));
  }
  return (relPosixPath: string) => re.test(path.posix.basename(toPosixRelPath(relPosixPath)));
}

/**
 * Derive a child execution Context whose abortSignal cancels on either parent abort or explicit cancel().
 * Uses chord's immutable Context derivation rather than object cloning because BaseContext exposes abortSignal
 * as a getter-only accessor on the prototype.
 */
export function createChildExecContext(ctx: Context): {
  execCtx: Context;
  cancel: () => void;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const parent = ctx?.abortSignal;
  const onParentAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener('abort', onParentAbort, { once: true });
  }
  const baseCtx = typeof ctx?.value === 'function' ? withoutAbortSignal(ctx) : BACKGROUND_CONTEXT;
  const execCtx = withAbortSignal(controller.signal, baseCtx);
  return {
    execCtx,
    cancel: () => controller.abort(),
    cleanup: () => parent?.removeEventListener('abort', onParentAbort),
  };
}

export function buildRgSkipGlobs(envId: string, hideSecrets: boolean): string[] {
  const args: string[] = [];
  for (const dir of DEFAULT_SKIP_DIRS) {
    args.push('--glob', `!${dir}`, '--glob', `!${dir}/**`);
  }
  if (hideSecrets && envId === 'node:local') {
    args.push('--glob', '!secrets', '--glob', '!secrets/**', '--glob', '!auth.password');
  }
  return args;
}

// 降级兜底路径：未安装 ripgrep (rg) 时退化为纯 JS 文件遍历。
// 注意此模式不解析 .gitignore，仅跳过 DEFAULT_SKIP_DIRS 与隐藏敏感文件，结果集比 rg 更大，仅作保底运行。
export async function walkFilesWithListDir(
  env: ExecutionEnv,
  target: string,
  absRoot: string,
  secretsGuard: SecretsGuard,
  ctx: Context,
  onFile: (relPosixPath: string, readTarget: string) => Promise<boolean> | boolean,
): Promise<void> {
  let visited = 0;
  const queue: Array<{ dir: string; relPrefix: string }> = [{ dir: target, relPrefix: '' }];

  while (queue.length > 0 && visited < MAX_WALK_ENTRIES) {
    if (ctx.abortSignal?.aborted) return;
    const current = queue.shift()!;
    const listing = await env.listDir(current.dir, ctx);
    if (!listing.ok) continue;

    const absRes = await env.absolutePath(current.dir, ctx);
    const absDir = absRes.ok ? absRes.value : absRoot;
    const sorted = [...listing.value].sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of sorted) {
      visited += 1;
      if (visited > MAX_WALK_ENTRIES || ctx.abortSignal?.aborted) return;
      if (DEFAULT_SKIP_DIRS.has(entry.name) || secretsGuard.isHiddenEntry(absDir, entry.name)) {
        continue;
      }
      const relPosix = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
      const entryTarget = current.dir === '.' ? entry.name : path.posix.join(current.dir, entry.name);
      if (entry.kind === 'directory') {
        queue.push({ dir: entryTarget, relPrefix: relPosix });
      } else if (entry.kind === 'file') {
        const keepGoing = await onFile(relPosix, entryTarget);
        if (!keepGoing) return;
      }
    }
  }
}

async function runRgFiles(
  env: ExecutionEnv,
  absTarget: string,
  normalizedGlob: string,
  matcher: (relPosixPath: string) => boolean,
  secretsGuard: SecretsGuard,
  effectiveLimit: number,
  ctx: Context,
  extraRgSkipGlobs?: readonly string[],
): Promise<{ ok: true; matches: string[] | undefined } | { ok: false; error: 'aborted' }> {
  if (typeof env.exec !== 'function') return { ok: true, matches: undefined };

  const rgMatches: string[] = [];
  let stdoutBuf = '';
  let stoppedEarly = false;
  const { execCtx, cancel, cleanup } = createChildExecContext(ctx);
  const rgArgs = ['rg', '--files', '--no-config', '--hidden', '--color=never'];
  if (normalizedGlob && !normalizedGlob.startsWith('!')) {
    rgArgs.push('--glob', normalizedGlob);
  }
  rgArgs.push(...buildRgSkipGlobs(env.id, true), ...(extraRgSkipGlobs ?? []));

  const pushLine = (rawLine: string) => {
    const rel = toPosixRelPath(rawLine.trim());
    if (!rel || secretsGuard.isHiddenRel(absTarget, rel)) return;
    if (!matcher(rel)) return;
    rgMatches.push(rel);
    if (rgMatches.length > effectiveLimit) {
      stoppedEarly = true;
      cancel();
    }
  };

  try {
    const execRes = await env.exec(
      rgArgs,
      {
        cwd: absTarget,
        timeout: 30,
        onOutput: (text, _ctx, outInfo) => {
          if (outInfo.stream !== 'stdout' || stoppedEarly) return;
          stdoutBuf += text;
          let nl = stdoutBuf.indexOf('\n');
          while (nl !== -1) {
            const line = stdoutBuf.slice(0, nl);
            stdoutBuf = stdoutBuf.slice(nl + 1);
            pushLine(line);
            if (stoppedEarly) break;
            nl = stdoutBuf.indexOf('\n');
          }
        },
      },
      execCtx,
    );
    if (!stoppedEarly && stdoutBuf.trim()) {
      pushLine(stdoutBuf);
    }
    if (stoppedEarly) {
      return { ok: true, matches: rgMatches };
    }
    if (execRes.ok) {
      if (execRes.value.exitCode === 0 || execRes.value.exitCode === 1) {
        return { ok: true, matches: rgMatches };
      }
      // exitCode 2 or 127 falls back to JS directory walk
      return { ok: true, matches: undefined };
    }
    if (execRes.error.code === 'aborted' && ctx.abortSignal?.aborted) {
      return { ok: false, error: 'aborted' };
    }
    return { ok: true, matches: undefined };
  } finally {
    cleanup();
  }
}

interface GlobArgs {
  pattern: string;
  path?: string;
  limit?: number;
}

export interface GlobExecuteOptions {
  secretsGuard?: SecretsGuard;
  extraRgSkipGlobs?: readonly string[];
}

export async function executeGlobWithOptions(
  rawArgs: unknown,
  api: { env?: ExecutionEnv },
  ctx: Context,
  options?: GlobExecuteOptions,
) {
    const args = rawArgs as GlobArgs;
    const env = api.env;
    if (!env) return { output: [{ type: 'text' as const, text: 'Error: no execution environment' }], isError: true };
    if (!args.pattern || !args.pattern.trim()) {
      return { output: [{ type: 'text' as const, text: 'Error: pattern cannot be empty' }], isError: true };
    }

    const target = normalizeArgPath(args.path);
    const effectiveLimit =
      typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.min(Math.max(Math.floor(args.limit), 1), MAX_GLOB_LIMIT)
        : DEFAULT_GLOB_LIMIT;

    const info = await env.fileInfo(target, ctx);
    if (!info.ok) {
      return { output: [{ type: 'text' as const, text: `Error: ${target}: ${info.error.code}` }], isError: true };
    }
    if (info.value.kind !== 'directory') {
      return { output: [{ type: 'text' as const, text: `Error: ${target} is not a directory` }], isError: true };
    }

    const absRes = await env.absolutePath(target, ctx);
    const absTarget = absRes.ok ? absRes.value : target;
    const secretsGuard = options?.secretsGuard ?? (await createSecretsGuard(env.id));
    if (secretsGuard.isHiddenAbs(absTarget)) {
      return { output: [{ type: 'text' as const, text: 'Error: permission_denied' }], isError: true };
    }

    const matcher = compileGlobMatcher(args.pattern);
    const normalizedGlob = normalizeGlobPattern(args.pattern);
    let results: string[] | undefined;

    // 1. Native listFiles (RemoteExecutionEnv / LocalExecutionEnv)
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
        results = [];
        for (const entry of listed.value.entries) {
          if (entry.kind !== 'file') continue;
          const rel = toPosixRelPath(entry.path);
          if (!rel || secretsGuard.isHiddenRel(absTarget, rel)) continue;
          if (!matcher(rel)) continue;
          results.push(rel);
          if (results.length > effectiveLimit) break;
        }
      } else if (listed.error.code === 'aborted') {
        return { output: [{ type: 'text' as const, text: 'Error: aborted' }], isError: true };
      }
    }

    // 2. Fast path via ripgrep (--files)
    if (results === undefined) {
      const rgRes = await runRgFiles(env, absTarget, normalizedGlob, matcher, secretsGuard, effectiveLimit, ctx, options?.extraRgSkipGlobs);
      if (!rgRes.ok) {
        return { output: [{ type: 'text' as const, text: 'Error: aborted' }], isError: true };
      }
      results = rgRes.matches;
    }

    // 3. 降级兜底：纯 ExecutionEnv.listDir 遍历（未装 rg 时不解析 .gitignore，结果集更大）
    if (results === undefined) {
      results = [];
      await walkFilesWithListDir(env, target, absTarget, secretsGuard, ctx, (relPosix) => {
        if (matcher(relPosix)) {
          results!.push(relPosix);
          if (results!.length > effectiveLimit) return false;
        }
        return true;
      });
    }

    if (results.length === 0) {
      return {
        output: [{ type: 'text' as const, text: 'No files found matching pattern' }],
        details: { count: 0 },
      };
    }

    const resultLimitReached = results.length > effectiveLimit;
    const limited = results.slice(0, effectiveLimit).sort((a, b) => a.localeCompare(b));
    const truncation = truncateHeadByBytes(limited);
    let text = truncation.content;
    const notices: string[] = [];
    if (resultLimitReached) {
      notices.push(`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    }
    if (truncation.truncated) {
      notices.push('50KB limit reached');
    }
    if (notices.length > 0) {
      text += `\n\n[${notices.join('. ')}]`;
    }

    return {
      output: [{ type: 'text' as const, text }],
      details: {
        count: limited.length,
        ...(resultLimitReached ? { resultLimitReached: effectiveLimit } : {}),
        ...(truncation.truncated ? { truncated: true } : {}),
      },
    };
}

export const globTool = defineTool({
  name: 'glob',
  description: renderPrompt('tools/glob'),
  parameters: obj({
    pattern: str({ description: '文件名或路径通配模式，如 "*.ts"、"src/**/*.test.ts"、"*.{json,yaml}"。' }),
    path: opt(str({ description: '要搜索的目录路径，默认当前工作目录。' })),
    limit: opt(num({ description: '最多返回的结果条数，默认 200（上限 2000）。' })),
  }),
  execute: async (rawArgs, api, ctx) => executeGlobWithOptions(rawArgs, api, ctx),
});
