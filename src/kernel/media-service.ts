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
    let pipeline = sharp(toBuffer(raw), {
      raw: {
        width: options.width,
        height: options.height,
        channels: options.channels,
      },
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
    let pipeline = sharp(toBuffer(input));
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
    const meta = await sharp(toBuffer(input)).metadata();
    return {
      ...(meta.width !== undefined ? { width: meta.width } : {}),
      ...(meta.height !== undefined ? { height: meta.height } : {}),
      ...(meta.format !== undefined ? { format: meta.format } : {}),
      ...(meta.channels !== undefined ? { channels: meta.channels } : {}),
    };
  }
}
