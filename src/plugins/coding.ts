import fs from 'node:fs';
import path from 'node:path';
import {
  createEditTool,
  createReadTool,
  createWriteTool,
  DEFAULT_IMAGE_LIMITS,
  type ImageLimits,
  type ImageProcessor,
} from '@earendil-works/pi-durable/tools';
import type { Context } from '@earendil-works/chord';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { detectExtendedImageMimeType, prepareImageForModel } from '../image-process.js';
import { renderPrompt } from '../prompts/render.js';

const sharpImageProcessor: ImageProcessor = {
  prepare: prepareImageForModel,
};

const EXTENDED_IMAGE_EXT = new Map<string, string>([
  ['.tif', 'image/tiff'],
  ['.tiff', 'image/tiff'],
  ['.heic', 'image/heic'],
  ['.heif', 'image/heif'],
  ['.avif', 'image/avif'],
]);

function unwrapEnv<T>(result: { ok: true; value: T } | { ok: false; error: Error }): T {
  if (!result.ok) throw result.error;
  return result.value;
}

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

type ReadExecute = typeof upstreamRead.execute;

async function readExtendedImage(
  rawPath: string,
  extMime: string,
  api: Parameters<ReadExecute>[1],
  ctx: Parameters<ReadExecute>[2],
): Promise<ReturnType<ReadExecute>> {
  const env = api.env!;
  const normalized = rawPath.startsWith('@') ? rawPath.slice(1) : rawPath;
  const absolutePath = unwrapEnv(await env.absolutePath(normalized, ctx));
  const reader = unwrapEnv(await env.openBinaryReader(absolutePath, undefined, ctx));
  try {
    const info = unwrapEnv(await reader.info(ctx));
    const bytes = unwrapEnv(await reader.read(0, info.size, ctx));
    const mimeType = detectExtendedImageMimeType(bytes) ?? extMime;

    const ref = typeof api.agent === 'function' ? (await api.agent(ctx)).model : undefined;
    const model = ref === undefined || !api.models ? undefined : api.models.getModel(ref.provider, ref.modelId);
    const resize = model?.inputLimits?.images?.resize;
    const limits: ImageLimits = {
      maxWidth: resize?.maxWidth ?? DEFAULT_IMAGE_LIMITS.maxWidth,
      maxHeight: resize?.maxHeight ?? DEFAULT_IMAGE_LIMITS.maxHeight,
      maxBytes: resize?.maxBytes ?? DEFAULT_IMAGE_LIMITS.maxBytes,
    };
    const vision = model?.input.includes('image') ?? true;

    const prepared = await sharpImageProcessor.prepare(bytes, mimeType, limits);
    if (prepared === undefined) {
      return {
        output: [],
        isError: true,
        diagnostics: [
          {
            severity: 'error',
            code: 'unsupported_image',
            message: `${rawPath} is an image (${mimeType}) that cannot be prepared for the model`,
          },
        ],
      };
    }

    const notes: string[] = [];
    if (prepared.convertedFrom !== undefined) {
      notes.push(`Converted from ${prepared.convertedFrom} to ${prepared.mimeType}.`);
    }
    if (prepared.resized !== undefined) {
      const { from, to } = prepared.resized;
      const scale = (from.width / to.width).toFixed(2);
      notes.push(
        `Resized from ${from.width}x${from.height} to ${to.width}x${to.height}. Multiply coordinates by ${scale} to map them to the original.`,
      );
    }
    if (!vision) {
      notes.push('The current model does not support images; it sees a placeholder instead.');
    }

    const block = { type: 'image' as const, data: prepared.data, mimeType: prepared.mimeType };
    return {
      output: [block],
      structuredOutput: block,
      diagnostics: [
        {
          severity: 'info',
          code: 'image',
          message: [`Read image file [${prepared.mimeType}].`, ...notes].join(' '),
        },
      ],
    };
  } finally {
    await reader.close(ctx);
  }
}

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
    const extMime = EXTENDED_IMAGE_EXT.get(path.extname(args.path).toLowerCase());
    if (extMime && args.offset === undefined && args.limit === undefined && api.env) {
      return readExtendedImage(args.path, extMime, api, ctx);
    }
    return upstreamRead.execute(args, api, ctx);
  },
};

const upstreamWrite = createWriteTool();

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
};

const upstreamEdit = createEditTool();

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
};

const DEFAULT_SKIP_DIRS = new Set(['node_modules', '.git', '.cache', '.next', 'target', '.pi']);
const DEFAULT_GLOB_LIMIT = 200;
const MAX_GLOB_LIMIT = 2000;
const DEFAULT_GREP_LIMIT = 100;
const MAX_GREP_LIMIT = 500;
const MAX_GREP_CONTEXT = 20;
const GREP_MAX_LINE_LENGTH = 500;
const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_WALK_ENTRIES = 50_000;

function truncateHeadByBytes(lines: readonly string[], maxBytes = MAX_OUTPUT_BYTES): { content: string; truncated: boolean } {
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

interface SecretsGuard {
  isHiddenAbs: (absPath: string) => boolean;
  isHiddenEntry: (absDir: string, entryName: string) => boolean;
  isHiddenRel: (absRoot: string, relPath: string) => boolean;
}

function tryRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

async function createSecretsGuard(envId: string): Promise<SecretsGuard> {
  if (envId !== 'node:local') {
    return {
      isHiddenAbs: () => false,
      isHiddenEntry: () => false,
      isHiddenRel: () => false,
    };
  }
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  const normCmp = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const { PATHS } = await import('../config.js');
  const secretsPath = path.resolve(PATHS.secrets);
  const secretsRealPath = tryRealpath(secretsPath);
  const authPasswordPath = path.resolve(PATHS.data, 'auth.password');
  const authPasswordRealPath = tryRealpath(authPasswordPath);

  const isEqualOrChild = (candidate: string, root: string): boolean => {
    const a = normCmp(candidate);
    const b = normCmp(root);
    const withSep = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
    return a === b || a.startsWith(withSep);
  };

  const isHiddenAbs = (absPath: string): boolean => {
    const resolved = path.resolve(absPath);
    if (
      isEqualOrChild(resolved, secretsPath) ||
      isEqualOrChild(resolved, secretsRealPath) ||
      normCmp(resolved) === normCmp(authPasswordPath) ||
      normCmp(resolved) === normCmp(authPasswordRealPath)
    ) {
      return true;
    }
    const real = tryRealpath(resolved);
    return (
      isEqualOrChild(real, secretsPath) ||
      isEqualOrChild(real, secretsRealPath) ||
      normCmp(real) === normCmp(authPasswordPath) ||
      normCmp(real) === normCmp(authPasswordRealPath)
    );
  };

  return {
    isHiddenAbs,
    isHiddenEntry: (absDir: string, entryName: string) => isHiddenAbs(path.resolve(absDir, entryName)),
    isHiddenRel: (absRoot: string, relPath: string) => isHiddenAbs(path.resolve(absRoot, relPath)),
  };
}

function normalizeArgPath(rawPath?: string): string {
  if (!rawPath) return '.';
  const stripped = rawPath.startsWith('@') ? rawPath.slice(1) : rawPath;
  return stripped || '.';
}

function toPosixRelPath(raw: string): string {
  let normalized = raw.replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  return normalized;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeGlobPattern(rawPattern: string): string {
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

function globToRegExpSource(glob: string): string {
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

function compileGlobMatcher(rawPattern: string): (relPosixPath: string) => boolean {
  const pattern = normalizeGlobPattern(rawPattern);
  if (!pattern || pattern === '**' || pattern === '**/*') return () => true;
  const hasSlash = pattern.includes('/');
  let re: RegExp;
  try {
    re = new RegExp(`^${globToRegExpSource(pattern)}$`);
  } catch {
    const fallback = new RegExp(`^${escapeRegExp(pattern)}$`);
    re = fallback;
  }
  if (hasSlash) {
    return (relPosixPath: string) => re.test(toPosixRelPath(relPosixPath));
  }
  return (relPosixPath: string) => re.test(path.posix.basename(toPosixRelPath(relPosixPath)));
}

function createChildExecContext(ctx: Context): { execCtx: Context; cancel: () => void; cleanup: () => void } {
  const controller = new AbortController();
  const parent = ctx?.abortSignal;
  const onParentAbort = () => controller.abort();
  if (parent) {
    if (parent.aborted) controller.abort();
    else parent.addEventListener('abort', onParentAbort, { once: true });
  }
  const proto = ctx ? Object.getPrototypeOf(ctx) : Object.prototype;
  const execCtx = Object.assign(Object.create(proto ?? Object.prototype), ctx, {
    abortSignal: controller.signal,
  }) as Context;
  return {
    execCtx,
    cancel: () => controller.abort(),
    cleanup: () => parent?.removeEventListener('abort', onParentAbort),
  };
}

function buildRgSkipGlobs(envId: string, hideSecrets: boolean): string[] {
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
async function walkFilesWithListDir(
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

function truncateLineText(line: string): { text: string; truncated: boolean } {
  const clean = line.replace(/\r$/, '');
  if (clean.length <= GREP_MAX_LINE_LENGTH) return { text: clean, truncated: false };
  return { text: `${clean.slice(0, GREP_MAX_LINE_LENGTH)}...`, truncated: true };
}

interface ListArgs {
  path?: string;
  depth?: string;
}

const listDir = defineTool({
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

interface GlobArgs {
  pattern: string;
  path?: string;
  limit?: number;
}

export const globTool = defineTool({
  name: 'glob',
  description: renderPrompt('tools/glob'),
  parameters: obj({
    pattern: str({ description: '文件名或路径通配模式，如 "*.ts"、"src/**/*.test.ts"、"*.{json,yaml}"。' }),
    path: opt(str({ description: '要搜索的目录路径，默认当前工作目录。' })),
    limit: opt(num({ description: '最多返回的结果条数，默认 200（上限 2000）。' })),
  }),
  execute: async (rawArgs, api, ctx) => {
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
    const secretsGuard = await createSecretsGuard(env.id);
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
    if (results === undefined && typeof env.exec === 'function') {
      const rgMatches: string[] = [];
      let stdoutBuf = '';
      let stoppedEarly = false;
      const { execCtx, cancel, cleanup } = createChildExecContext(ctx);
      const rgArgs = ['rg', '--files', '--no-config', '--hidden', '--color=never'];
      if (normalizedGlob && !normalizedGlob.startsWith('!')) {
        rgArgs.push('--glob', normalizedGlob);
      }
      rgArgs.push(...buildRgSkipGlobs(env.id, true));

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
          results = rgMatches;
        } else if (execRes.ok) {
          if (execRes.value.exitCode === 0 || execRes.value.exitCode === 1) {
            results = rgMatches;
          }
          // exitCode 2 or 127 falls back to JS directory walk
        } else if (execRes.error.code === 'aborted' && ctx.abortSignal?.aborted) {
          return { output: [{ type: 'text' as const, text: 'Error: aborted' }], isError: true };
        }
      } finally {
        cleanup();
      }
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
  },
});

interface GrepArgs {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
}

function buildSearchRegExp(pattern: string, options: { literal?: boolean; ignoreCase?: boolean }): RegExp {
  const source = options.literal ? escapeRegExp(pattern) : pattern;
  const flags = options.ignoreCase ? 'i' : '';
  return new RegExp(source, flags);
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

async function readFileLinesStreaming(
  env: ExecutionEnv,
  fileTarget: string,
  ctx: Context,
  onLine: (lineNumber: number, text: string) => boolean,
): Promise<void> {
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
  execute: async (rawArgs, api, ctx) => {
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
    const secretsGuard = await createSecretsGuard(env.id);
    if (secretsGuard.isHiddenAbs(absTarget)) {
      return { output: [{ type: 'text' as const, text: 'Error: permission_denied' }], isError: true };
    }

    const globMatcher = args.glob ? compileGlobMatcher(args.glob) : () => true;
    const singleFileDisplay = path.posix.basename(target.replace(/\\/g, '/')) || target;

    const outputLines: string[] = [];
    let matchCount = 0;
    let matchLimitReached = false;
    let linesTruncated = false;
    let usedRg = false;

    // 1. Fast path via ripgrep (--json)
    if (typeof env.exec === 'function') {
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
        rgArgs.push(...buildRgSkipGlobs(env.id, true));
      }
      rgArgs.push('--', args.pattern, isDirectory ? '.' : target);

      let stdoutBuf = '';
      let stderrBuf = '';
      let stoppedEarly = false;
      let lastFile = '';
      let lastLine = -1;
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
          if (matchCount >= effectiveLimit) {
            matchLimitReached = true;
            stoppedEarly = true;
            cancel();
            return;
          }
          matchCount += 1;
          lastMatchFile = displayPath;
          lastMatchLine = lineNumber;
        } else {
          // Do not emit context lines belonging only to a post-limit match
          if (
            matchCount >= effectiveLimit &&
            (displayPath !== lastMatchFile || lineNumber > lastMatchLine + effectiveContext)
          ) {
            return;
          }
        }

        if (
          effectiveContext > 0 &&
          outputLines.length > 0 &&
          (displayPath !== lastFile || (lastLine > 0 && lineNumber > lastLine + 1))
        ) {
          outputLines.push('--');
        }
        const { text: lineOut, truncated } = truncateLineText(cleanText);
        if (truncated) linesTruncated = true;
        outputLines.push(
          event.type === 'match'
            ? `${displayPath}:${lineNumber}: ${lineOut}`
            : `${displayPath}-${lineNumber}- ${lineOut}`,
        );
        lastFile = displayPath;
        lastLine = lineNumber;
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

        if (stoppedEarly) {
          usedRg = true;
        } else if (execRes.ok) {
          if (execRes.value.exitCode === 0 || execRes.value.exitCode === 1) {
            usedRg = true;
          } else if (execRes.value.exitCode !== 127) {
            if (matchCount > 0) {
              usedRg = true;
            } else {
              return {
                output: [{ type: 'text' as const, text: `Error: ${stderrBuf.trim() || `rg exited with code ${execRes.value.exitCode}`}` }],
                isError: true,
              };
            }
          }
        } else if (execRes.error.code === 'aborted' && ctx.abortSignal?.aborted) {
          return { output: [{ type: 'text' as const, text: 'Error: aborted' }], isError: true };
        }
      } finally {
        cleanup();
      }
    }

    // 2. 降级兜底：纯 ExecutionEnv JS 逐行检索（未装 rg 时不解析 .gitignore，结果集更大）
    if (!usedRg) {
      let regex: RegExp;
      try {
        regex = buildSearchRegExp(args.pattern, { literal: args.literal, ignoreCase: args.ignoreCase });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { output: [{ type: 'text' as const, text: `Error: invalid regex: ${msg}` }], isError: true };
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

      let lastEmittedFile = '';
      let lastEmittedLine = -1;

      for (const file of filesToSearch) {
        if (ctx.abortSignal?.aborted) {
          return { output: [{ type: 'text' as const, text: 'Error: aborted' }], isError: true };
        }
        if (matchLimitReached) break;
        if (await isBinaryFileViaEnv(env, file.readTarget, ctx)) continue;

        const beforeBuffer: Array<{ lineNumber: number; text: string }> = [];
        const emittedInFile = new Set<number>();
        let afterRemaining = 0;

        const emitEntry = (lineNumber: number, rawText: string, isMatch: boolean) => {
          if (emittedInFile.has(lineNumber)) return;
          emittedInFile.add(lineNumber);
          if (
            effectiveContext > 0 &&
            outputLines.length > 0 &&
            (file.displayPath !== lastEmittedFile || (lastEmittedLine > 0 && lineNumber > lastEmittedLine + 1))
          ) {
            outputLines.push('--');
          }
          const { text: lineOut, truncated } = truncateLineText(rawText);
          if (truncated) linesTruncated = true;
          outputLines.push(
            isMatch
              ? `${file.displayPath}:${lineNumber}: ${lineOut}`
              : `${file.displayPath}-${lineNumber}- ${lineOut}`,
          );
          lastEmittedFile = file.displayPath;
          lastEmittedLine = lineNumber;
        };

        await readFileLinesStreaming(env, file.readTarget, ctx, (lineNumber, lineText) => {
          const clean = lineText.replace(/\r$/, '');
          if (regex.test(clean)) {
            if (matchCount >= effectiveLimit) {
              matchLimitReached = true;
              return false;
            }
            matchCount += 1;
            for (const prev of beforeBuffer) {
              emitEntry(prev.lineNumber, prev.text, false);
            }
            beforeBuffer.length = 0;
            emitEntry(lineNumber, clean, true);
            afterRemaining = effectiveContext;
            return true;
          }
          if (afterRemaining > 0) {
            emitEntry(lineNumber, clean, false);
            afterRemaining -= 1;
            return true;
          }
          if (effectiveContext > 0) {
            beforeBuffer.push({ lineNumber, text: clean });
            if (beforeBuffer.length > effectiveContext) beforeBuffer.shift();
          }
          return true;
        });
      }
    }

    if (matchCount === 0) {
      return {
        output: [{ type: 'text' as const, text: 'No matches found' }],
        details: { count: 0 },
      };
    }

    const truncation = truncateHeadByBytes(outputLines);
    let text = truncation.content;
    const notices: string[] = [];
    if (matchLimitReached) {
      notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    }
    if (truncation.truncated) {
      notices.push('50KB limit reached');
    }
    if (linesTruncated) {
      notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
    }
    if (notices.length > 0) {
      text += `\n\n[${notices.join('. ')}]`;
    }

    return {
      output: [{ type: 'text' as const, text }],
      details: {
        count: matchCount,
        ...(matchLimitReached ? { matchLimitReached: effectiveLimit } : {}),
        ...(truncation.truncated ? { truncated: true } : {}),
        ...(linesTruncated ? { linesTruncated: true } : {}),
      },
    };
  },
});

export function createCodingPlugin() {
  return defineExtension({
    name: 'coding',
    tools: [readTool, writeTool, editTool, listDir, grepTool, globTool],
  });
}

export const codingTools = { readTool, writeTool, editTool, listDir, grepTool, globTool };
