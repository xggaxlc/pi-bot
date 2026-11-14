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
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { arr, num, obj, opt, str } from '@earendil-works/pi-schema';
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
    const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
    const { PATHS } = await import('../config.js');
    const secretsPath = path.resolve(PATHS.secrets);
    let secretsRealPath = secretsPath;
    try {
      secretsRealPath = fs.realpathSync(secretsPath);
    } catch {
      // directory may not exist yet
    }
    const isHiddenSecretsEntry = (absDir: string, entryName: string): boolean => {
      if (env.id !== 'node:local') return false;
      const joined = path.resolve(absDir, entryName);
      const cmp = (a: string, b: string) => (caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b);
      if (cmp(joined, secretsPath) || cmp(joined, secretsRealPath)) return true;
      try {
        return cmp(fs.realpathSync(joined), secretsRealPath);
      } catch {
        return false;
      }
    };
    const lines: string[] = [];
    const walk = async (dir: string, prefix: string, level: number): Promise<void> => {
      const listing = await env.listDir(dir, ctx);
      if (listing.ok === false) return;
      const absRes = await env.absolutePath(dir, ctx);
      const absDir = absRes.ok ? absRes.value : dir;
      const entries = [...listing.value]
        .filter((entry) => !skip.has(entry.name) && !isHiddenSecretsEntry(absDir, entry.name))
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

export function createCodingPlugin() {
  return defineExtension({
    name: 'coding',
    tools: [readTool, writeTool, editTool, listDir],
  });
}

export const codingTools = { readTool, writeTool, editTool, listDir };
