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
    // Non-UTF-8 text (GBK/Big5/…): hand the upstream tool a UTF-8 view of the file, so offset/limit and truncation keep
    // the exact semantics they always had. Ordinary UTF-8 files skip this and run the untouched upstream tool.
    const legacy = await executeReadWithLegacyText(upstreamRead, args, api, ctx);
    if (legacy !== undefined) return legacy as Awaited<ReturnType<typeof upstreamRead.execute>>;
    return upstreamRead.execute(args, api, ctx);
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
  rawPath: string,
  ctx: Parameters<typeof upstreamWrite.execute>[2],
): Promise<string | undefined> {
  if (!env || !CASE_VARIANT_PROBE_FS) return undefined;
  const abs = await env.absolutePath(rawPath, ctx);
  if (abs.ok === false) return undefined;
  const parent = path.dirname(abs.value);
  const base = path.basename(abs.value);
  // `exists()` cannot tell the two apart on a case-insensitive filesystem (it answers true for both spellings), so the
  // directory listing is the only source of the real name on disk.
  const listing = await env.listDir(parent, ctx);
  if (listing.ok === false) return undefined;
  if (listing.value.some((entry) => entry.name === base)) return undefined;
  const variant = listing.value.find((entry) => entry.name.toLowerCase() === base.toLowerCase());
  if (!variant) return undefined;
  return `「${base}」在本机文件系统上就是「${variant.name}」（大小写不敏感，同一文件）：内容写入的是已有文件，不是新文件。`;
}

/** Add a diagnostic to a tool result; `write` reports them through the same field `read` uses. */
function withDiagnostic<T>(result: T, diagnostic: { severity: 'info' | 'warn'; code?: string; message: string }): T {
  if (!result || typeof result !== 'object') return result;
  const current = (result as { diagnostics?: unknown }).diagnostics;
  return {
    ...(result as object),
    diagnostics: Array.isArray(current) ? [...current, diagnostic] : [diagnostic],
  } as T;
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
    const warning = await caseVariantWarning(api.env, args.path, ctx);
    const result = await upstreamWrite.execute(args, api, ctx);
    if (!warning) return result;
    return withDiagnostic(result, {
      severity: 'warn',
      code: 'case_variant',
      message: `${warning}（要用新文件请换一个名字，或先删掉旧文件。）`,
    });
  },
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
  execute: async (args, api, ctx) => {
    // Non-UTF-8 text: edit the decoded text and write it back in its own encoding, or refuse explicitly. The pre-fix
    // path read the file as lossy UTF-8 and rewrote every Chinese character as U+FFFD as soon as oldText matched.
    const legacy = await executeEditWithLegacyText(upstreamEdit, args, api, ctx);
    if (legacy !== undefined) return legacy as Awaited<ReturnType<typeof upstreamEdit.execute>>;
    return upstreamEdit.execute(args, api, ctx);
  },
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
