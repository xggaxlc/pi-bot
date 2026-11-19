import path from 'node:path';
import {
  type createReadTool,
  DEFAULT_IMAGE_LIMITS,
  type ImageLimits,
  type ImageProcessor,
} from '@earendil-works/pi-durable/tools';
import { detectExtendedImageMimeType, prepareImageForModel } from '../../media/image-process.js';

export const sharpImageProcessor: ImageProcessor = {
  prepare: prepareImageForModel,
};

export const EXTENDED_IMAGE_EXT = new Map<string, string>([
  ['.tif', 'image/tiff'],
  ['.tiff', 'image/tiff'],
  ['.heic', 'image/heic'],
  ['.heif', 'image/heif'],
  ['.avif', 'image/avif'],
]);

export function unwrapEnv<T>(result: { ok: true; value: T } | { ok: false; error: Error }): T {
  if (!result.ok) throw result.error;
  return result.value;
}

type ReadExecute = ReturnType<typeof createReadTool>['execute'];

export async function readExtendedImage(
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

export function getExtendedImageMime(filePath: string): string | undefined {
  return EXTENDED_IMAGE_EXT.get(path.extname(filePath).toLowerCase());
}
