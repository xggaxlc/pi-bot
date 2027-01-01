import sharp, { type Sharp } from 'sharp';

export interface KernelMediaRawEncodeOptions {
  width: number;
  height: number;
  channels: 3 | 4;
  format: 'webp' | 'png' | 'jpeg';
  quality?: number;
  removeAlpha?: boolean;
}

export interface KernelMediaTranscodeOptions {
  format: 'webp' | 'png' | 'jpeg';
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  fit?: 'inside' | 'cover' | 'contain';
}

export interface KernelMediaTranscodeResult {
  data: Buffer;
  width: number;
  height: number;
  mimeType: string;
}

export interface KernelMediaMetadata {
  width?: number;
  height?: number;
  format?: string;
  channels?: number;
}

/** Pixel budget cap (100 MP, covers high-res phone photos like 48 MP) prevents decompression bombs from exhausting memory. */
export const MAX_MEDIA_INPUT_PIXELS = 100_000_000;
/** Max raw input bytes (256 MiB) accepted by transcode/metadata before decoding. */
export const MAX_MEDIA_INPUT_BYTES = 256 * 1024 * 1024;

const ALLOWED_FORMATS = new Set(['webp', 'png', 'jpeg']);
const ALLOWED_FITS = new Set(['inside', 'cover', 'contain']);

function assertQuality(quality: number | undefined): void {
  if (quality === undefined) return;
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) {
    throw new Error(`Invalid media quality: ${String(quality)} (must be an integer 1-100)`);
  }
}

function assertPositiveInt(value: number | undefined, label: string): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value <= 0 || value > 32_768) {
    throw new Error(`Invalid media ${label}: ${String(value)}`);
  }
}

function assertInputBuffer(input: Buffer | Uint8Array): void {
  if (!(input instanceof Uint8Array)) {
    throw new Error('Media input must be a Buffer or Uint8Array');
  }
  if (input.byteLength > MAX_MEDIA_INPUT_BYTES) {
    throw new Error(`Media input exceeds size limit (${input.byteLength} > ${MAX_MEDIA_INPUT_BYTES} bytes)`);
  }
}

const MIME_BY_FORMAT: Readonly<Record<'webp' | 'png' | 'jpeg', string>> = {
  webp: 'image/webp',
  png: 'image/png',
  jpeg: 'image/jpeg',
};

function toBuffer(input: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

function applyFormat(
  pipeline: Sharp,
  format: 'webp' | 'png' | 'jpeg',
  quality?: number,
): Sharp {
  if (!ALLOWED_FORMATS.has(format)) {
    throw new Error(`Unsupported media format: '${String(format)}' (expected webp, png, or jpeg)`);
  }
  assertQuality(quality);
  if (format === 'webp') {
    return pipeline.webp(quality !== undefined ? { quality } : undefined);
  }
  if (format === 'jpeg') {
    return pipeline.jpeg(quality !== undefined ? { quality } : undefined);
  }
  return pipeline.png();
}

/**
 * Host-provided image encoding and transcoding service (`ctx.media`) backed by the
 * platform's native `sharp` instance so built-in and external plugins never need to
 * bundle their own native image binaries.
 */
export class KernelMediaService {
  async encodeRaw(raw: Buffer | Uint8Array, options: KernelMediaRawEncodeOptions): Promise<Buffer> {
    assertInputBuffer(raw);
    if (
      !Number.isInteger(options.width) ||
      !Number.isInteger(options.height) ||
      options.width <= 0 ||
      options.height <= 0
    ) {
      throw new Error(`Invalid raw image dimensions: ${options.width}x${options.height}`);
    }
    if (options.channels !== 3 && options.channels !== 4) {
      throw new Error(`Invalid raw image channels: ${String(options.channels)} (expected 3 or 4)`);
    }
    if (options.width * options.height > MAX_MEDIA_INPUT_PIXELS) {
      throw new Error(
        `Raw image exceeds pixel limit (${options.width * options.height} > ${MAX_MEDIA_INPUT_PIXELS})`,
      );
    }
    const expectedBytes = options.width * options.height * options.channels;
    if (raw.byteLength < expectedBytes) {
      throw new Error(`Raw input buffer too small for ${options.width}x${options.height}x${options.channels}: ${raw.byteLength} < ${expectedBytes}`);
    }
    let pipeline = sharp(toBuffer(raw), {
      raw: {
        width: options.width,
        height: options.height,
        channels: options.channels,
      },
      limitInputPixels: MAX_MEDIA_INPUT_PIXELS,
    });
    if (options.removeAlpha) {
      pipeline = pipeline.removeAlpha();
    }
    pipeline = applyFormat(pipeline, options.format, options.quality);
    return await pipeline.toBuffer();
  }

  async transcode(
    input: Buffer | Uint8Array,
    options: KernelMediaTranscodeOptions,
  ): Promise<KernelMediaTranscodeResult> {
    assertInputBuffer(input);
    assertPositiveInt(options.maxWidth, 'maxWidth');
    assertPositiveInt(options.maxHeight, 'maxHeight');
    if (options.fit !== undefined && !ALLOWED_FITS.has(options.fit)) {
      throw new Error(`Invalid media fit: '${String(options.fit)}'`);
    }
    let pipeline = sharp(toBuffer(input), { limitInputPixels: MAX_MEDIA_INPUT_PIXELS });
    if (options.maxWidth !== undefined || options.maxHeight !== undefined) {
      pipeline = pipeline.resize({
        width: options.maxWidth,
        height: options.maxHeight,
        fit: options.fit ?? 'inside',
        withoutEnlargement: true,
      });
    }
    pipeline = applyFormat(pipeline, options.format, options.quality);
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    return {
      data,
      width: info.width,
      height: info.height,
      mimeType: MIME_BY_FORMAT[options.format],
    };
  }

  async metadata(input: Buffer | Uint8Array): Promise<KernelMediaMetadata> {
    assertInputBuffer(input);
    const meta = await sharp(toBuffer(input)).metadata(); // reads header only; no pixel decode
    return {
      ...(meta.width !== undefined ? { width: meta.width } : {}),
      ...(meta.height !== undefined ? { height: meta.height } : {}),
      ...(meta.format !== undefined ? { format: meta.format } : {}),
      ...(meta.channels !== undefined ? { channels: meta.channels } : {}),
    };
  }
}
