import sharp, { type Metadata, type Sharp } from 'sharp';
import {
  DEFAULT_IMAGE_LIMITS,
  type ImageLimits,
  type PreparedImage,
} from '@earendil-works/pi-durable/tools';

export { DEFAULT_IMAGE_LIMITS, type ImageLimits, type PreparedImage };

function base64Length(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

export const MAX_IMAGE_EDGE = 1568;
export const MAX_IMAGE_BASE64_CHARS = DEFAULT_IMAGE_LIMITS.maxBytes;
export const MAX_IMAGE_BYTES = Math.floor(MAX_IMAGE_BASE64_CHARS / 4) * 3;
export const INBOUND_IMAGE_LIMITS: ImageLimits = {
  maxWidth: MAX_IMAGE_EDGE,
  maxHeight: MAX_IMAGE_EDGE,
  maxBytes: MAX_IMAGE_BASE64_CHARS,
};

export const INLINE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

const QUALITIES = [85, 75, 60, 45] as const;
const MAX_BMP_PIXELS = 100_000_000;

export type ImageProcessErrorCode = 'invalid' | 'gif_too_large' | 'too_large' | 'failed';

/** Error raised by `processImageBytes` so callers can map codes to user messages or `undefined`. */
export class ImageProcessError extends Error {
  readonly code: ImageProcessErrorCode;

  constructor(code: ImageProcessErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ProcessedImageResult {
  bytes: Buffer;
  mimeType: string;
  width: number;
  height: number;
  resized?: {
    from: { width: number; height: number };
    to: { width: number; height: number };
  };
  convertedFrom?: string;
}

/**
 * Detect TIFF / HEIC / HEIF / AVIF headers that `@earendil-works/pi-durable`'s built-in sniffer omits.
 */
export function detectExtendedImageMimeType(header: Uint8Array): string | undefined {
  if (header.length >= 4) {
    // Little-endian TIFF (II*\0) or big-endian TIFF (MM\0*)
    if (
      (header[0] === 0x49 && header[1] === 0x49 && header[2] === 0x2a && header[3] === 0x00) ||
      (header[0] === 0x4d && header[1] === 0x4d && header[2] === 0x00 && header[3] === 0x2a)
    ) {
      return 'image/tiff';
    }
  }
  if (header.length >= 12) {
    const boxType = asciiAt(header, 4, 4);
    if (boxType === 'ftyp') {
      const brand = asciiAt(header, 8, 4);
      if (brand === 'avif' || brand === 'avis') return 'image/avif';
      if (
        brand === 'heic' ||
        brand === 'heix' ||
        brand === 'hevc' ||
        brand === 'hevx' ||
        brand === 'heim' ||
        brand === 'heis' ||
        brand === 'hevm' ||
        brand === 'hevs'
      ) {
        return 'image/heic';
      }
      if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
    }
  }
  return undefined;
}

/**
 * Validate, orient, resize, and transcode an image so it fits within `limits` (dimensions & base64 bytes).
 * Preserves D10 rule for GIFs (no silent frame dropping) and inline fallback when size is already optimal.
 */
export async function processImageBytes(
  bytes: Uint8Array,
  mimeType: string,
  limits: ImageLimits = DEFAULT_IMAGE_LIMITS,
): Promise<ProcessedImageResult> {
  const mime = normalizeImageMime(mimeType);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (mime === 'image/gif') {
    return processGif(buf, limits);
  }

  let effectiveWidth: number;
  let effectiveHeight: number;
  let orientation = 1;
  let hasAlpha = false;
  let makePipeline: () => Sharp;

  if (mime === 'image/bmp') {
    const decoded = decodeBmp(buf);
    effectiveWidth = decoded.width;
    effectiveHeight = decoded.height;
    hasAlpha = decoded.hasAlpha;
    makePipeline = () =>
      sharp(decoded.raw, {
        raw: { width: decoded.width, height: decoded.height, channels: decoded.channels },
      });
  } else {
    let metadata: Metadata;
    try {
      metadata = await sharp(buf).metadata();
    } catch {
      throw new ImageProcessError('invalid', 'Input is not a valid image');
    }
    const width = metadata.width;
    const height = metadata.height;
    if (!width || !height) {
      throw new ImageProcessError('invalid', 'Image has missing dimensions');
    }
    orientation = metadata.orientation ?? 1;
    const isRotated90 = orientation >= 5 && orientation <= 8;
    effectiveWidth = isRotated90 ? height : width;
    effectiveHeight = isRotated90 ? width : height;
    hasAlpha = Boolean(metadata.hasAlpha);
    makePipeline = () => sharp(buf).rotate();
  }

  const needsResize = effectiveWidth > limits.maxWidth || effectiveHeight > limits.maxHeight;
  const initialTarget = fitInsideBox(effectiveWidth, effectiveHeight, limits.maxWidth, limits.maxHeight);
  const isInline = INLINE_IMAGE_MIME_TYPES.has(mime);

  try {
    if (isInline) {
      const firstPass = await encodeSingleFormat(makePipeline(), mime, initialTarget, needsResize);
      // D10 rule: when upright, already inside the box, and re-encoding didn't shrink it, keep original bytes.
      if (
        !needsResize &&
        orientation === 1 &&
        firstPass.length >= buf.length &&
        base64Length(buf.length) <= limits.maxBytes
      ) {
        return { bytes: buf, mimeType: mime, width: effectiveWidth, height: effectiveHeight };
      }

      if (base64Length(firstPass.length) <= limits.maxBytes) {
        return await buildResult(firstPass, mime, mime, effectiveWidth, effectiveHeight, needsResize);
      }
    }

    // Non-inline formats (BMP/TIFF/HEIC/HEIF/AVIF) or oversized inline images transcode to WebP (alpha) or JPEG.
    const targetMime =
      isInline && mime !== 'image/png' ? mime : hasAlpha ? 'image/webp' : 'image/jpeg';

    return await fitWithinByteLimit({
      makePipeline,
      sourceMime: mime,
      targetMime,
      origWidth: effectiveWidth,
      origHeight: effectiveHeight,
      initialTarget,
      maxBytes: limits.maxBytes,
    });
  } catch (err) {
    if (err instanceof ImageProcessError) throw err;
    throw new ImageProcessError('failed', err instanceof Error ? err.message : String(err));
  }
}

/**
 * `ImageProcessor`-compatible wrapper returning `PreparedImage | undefined` for the `read` tool.
 */
export async function prepareImageForModel(
  bytes: Uint8Array,
  mimeType: string,
  limits: ImageLimits,
): Promise<PreparedImage | undefined> {
  try {
    const result = await processImageBytes(bytes, mimeType, limits);
    return {
      data: result.bytes.toString('base64'),
      mimeType: result.mimeType,
      ...(result.resized ? { resized: result.resized } : {}),
      ...(result.convertedFrom ? { convertedFrom: result.convertedFrom } : {}),
    };
  } catch {
    return undefined;
  }
}

function normalizeImageMime(mimeType: string): string {
  const lower = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  if (lower === 'image/jpg') return 'image/jpeg';
  if (lower === 'image/x-ms-bmp' || lower === 'image/x-bmp') return 'image/bmp';
  return lower;
}

async function processGif(buf: Buffer, limits: ImageLimits): Promise<ProcessedImageResult> {
  if (buf.length < 10 || (buf.toString('ascii', 0, 6) !== 'GIF87a' && buf.toString('ascii', 0, 6) !== 'GIF89a')) {
    throw new ImageProcessError('invalid', 'Input is not a valid GIF image');
  }
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height) {
    throw new ImageProcessError('invalid', 'GIF has invalid dimensions');
  }

  let meta: Metadata;
  try {
    meta = await sharp(buf).metadata();
  } catch {
    throw new ImageProcessError('invalid', 'Input is not a valid GIF image');
  }
  if (meta.format !== 'gif') {
    throw new ImageProcessError('invalid', 'Input is not a valid GIF image');
  }

  // D10: reject oversized GIFs rather than silently dropping frames.
  if (width > limits.maxWidth || height > limits.maxHeight) {
    throw new ImageProcessError('gif_too_large', `GIF dimensions ${width}x${height} exceed ${limits.maxWidth}x${limits.maxHeight}`);
  }
  if (base64Length(buf.length) > limits.maxBytes) {
    throw new ImageProcessError('too_large', 'GIF exceeds base64 byte limit');
  }
  return { bytes: buf, mimeType: 'image/gif', width, height };
}

function fitInsideBox(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  if (width <= maxWidth && height <= maxHeight) return { width, height };
  const scale = Math.min(maxWidth / width, maxHeight / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function applyResize(pipeline: Sharp, target: { width: number; height: number }, resize: boolean): Sharp {
  if (!resize) return pipeline;
  return pipeline.resize({
    width: target.width,
    height: target.height,
    fit: 'inside',
    withoutEnlargement: true,
  });
}

async function encodeSingleFormat(
  pipeline: Sharp,
  mime: string,
  target: { width: number; height: number },
  resize: boolean,
  quality = 85,
): Promise<Buffer> {
  const sized = applyResize(pipeline, target, resize);
  if (mime === 'image/jpeg') return sized.jpeg({ quality }).toBuffer();
  if (mime === 'image/png') return sized.png({ compressionLevel: 8 }).toBuffer();
  if (mime === 'image/webp') return sized.webp({ quality }).toBuffer();
  return sized.toBuffer();
}

async function fitWithinByteLimit(params: {
  makePipeline: () => Sharp;
  sourceMime: string;
  targetMime: string;
  origWidth: number;
  origHeight: number;
  initialTarget: { width: number; height: number };
  maxBytes: number;
}): Promise<ProcessedImageResult> {
  let target = params.initialTarget;

  for (;;) {
    const resize = target.width !== params.origWidth || target.height !== params.origHeight;
    for (const quality of QUALITIES) {
      const encoded = await encodeSingleFormat(params.makePipeline(), params.targetMime, target, resize, quality);
      if (base64Length(encoded.length) <= params.maxBytes) {
        return buildResult(
          encoded,
          params.sourceMime,
          params.targetMime,
          params.origWidth,
          params.origHeight,
          resize,
        );
      }
    }

    if (target.width <= 1 && target.height <= 1) {
      throw new ImageProcessError('too_large', 'Image exceeds maximum byte limit after compression');
    }
    target = {
      width: Math.max(1, Math.floor(target.width * 0.75)),
      height: Math.max(1, Math.floor(target.height * 0.75)),
    };
  }
}

async function buildResult(
  bytes: Buffer,
  sourceMime: string,
  outMime: string,
  origWidth: number,
  origHeight: number,
  wasResized: boolean,
): Promise<ProcessedImageResult> {
  let outWidth = origWidth;
  let outHeight = origHeight;
  if (wasResized) {
    const meta = await sharp(bytes).metadata();
    outWidth = meta.width ?? origWidth;
    outHeight = meta.height ?? origHeight;
  }
  const actuallyResized = outWidth !== origWidth || outHeight !== origHeight;
  return {
    bytes,
    mimeType: outMime,
    width: outWidth,
    height: outHeight,
    ...(actuallyResized
      ? { resized: { from: { width: origWidth, height: origHeight }, to: { width: outWidth, height: outHeight } } }
      : {}),
    ...(outMime !== sourceMime ? { convertedFrom: sourceMime } : {}),
  };
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i] ?? 0);
  }
  return out;
}

interface DecodedBmp {
  raw: Buffer;
  width: number;
  height: number;
  channels: 3 | 4;
  hasAlpha: boolean;
}

/**
 * Decode uncompressed (BI_RGB / BI_BITFIELDS) BMP buffers into raw RGB/RGBA pixels for sharp.
 */
function decodeBmp(buf: Buffer): DecodedBmp {
  if (buf.length < 26 || buf[0] !== 0x42 || buf[1] !== 0x4d) {
    throw new ImageProcessError('invalid', 'Invalid BMP signature');
  }
  const pixelOffset = buf.readUInt32LE(10);
  const dibSize = buf.readUInt32LE(14);

  let width: number;
  let rawHeight: number;
  let planes: number;
  let bpp: number;
  let compression = 0;
  let colorsUsed = 0;
  let paletteEntrySize = 4;

  if (dibSize === 12) {
    width = buf.readUInt16LE(18);
    rawHeight = buf.readUInt16LE(20);
    planes = buf.readUInt16LE(22);
    bpp = buf.readUInt16LE(24);
    paletteEntrySize = 3;
  } else if (dibSize >= 40 && buf.length >= 14 + dibSize) {
    width = buf.readInt32LE(18);
    rawHeight = buf.readInt32LE(22);
    planes = buf.readUInt16LE(26);
    bpp = buf.readUInt16LE(28);
    compression = buf.readUInt32LE(30);
    colorsUsed = buf.readUInt32LE(46);
  } else {
    throw new ImageProcessError('invalid', 'Unsupported BMP DIB header');
  }

  const height = Math.abs(rawHeight);
  const topDown = rawHeight < 0;
  if (planes !== 1 || width <= 0 || height <= 0 || width * height > MAX_BMP_PIXELS) {
    throw new ImageProcessError('invalid', 'Invalid BMP geometry');
  }
  if (![1, 4, 8, 16, 24, 32].includes(bpp)) {
    throw new ImageProcessError('invalid', `Unsupported BMP bit depth: ${bpp}`);
  }
  if (compression !== 0 && compression !== 3 && compression !== 6) {
    throw new ImageProcessError('invalid', `Unsupported BMP compression: ${compression}`);
  }

  const rowStride = Math.floor((bpp * width + 31) / 32) * 4;
  const minRowBytes = Math.ceil((bpp * width) / 8);
  const needed = pixelOffset + rowStride * (height - 1) + minRowBytes;
  if (pixelOffset < 14 + dibSize || needed > buf.length) {
    throw new ImageProcessError('invalid', 'Truncated BMP pixel data');
  }

  let paletteOffset = 14 + dibSize;
  let rMask = bpp === 16 ? 0x7c00 : 0x00ff0000;
  let gMask = bpp === 16 ? 0x03e0 : 0x0000ff00;
  let bMask = bpp === 16 ? 0x001f : 0x000000ff;
  let aMask = bpp === 32 ? 0xff000000 : 0;

  if (compression === 3 || compression === 6) {
    const maskOffset = 14 + 40;
    const maskCount = compression === 6 || dibSize >= 56 ? 4 : 3;
    if (buf.length < maskOffset + maskCount * 4) {
      throw new ImageProcessError('invalid', 'Truncated BMP bitfields');
    }
    rMask = buf.readUInt32LE(maskOffset);
    gMask = buf.readUInt32LE(maskOffset + 4);
    bMask = buf.readUInt32LE(maskOffset + 8);
    aMask = maskCount === 4 ? buf.readUInt32LE(maskOffset + 12) : 0;
    if (dibSize === 40) paletteOffset += maskCount * 4;
  }

  const palette = bpp <= 8 ? readBmpPalette(buf, paletteOffset, paletteEntrySize, colorsUsed, bpp) : undefined;
  const rgba = Buffer.allocUnsafe(width * height * 4);
  let anyNonZeroAlpha = false;
  let anyNon255Alpha = false;

  for (let y = 0; y < height; y++) {
    const srcRow = pixelOffset + (topDown ? y : height - 1 - y) * rowStride;
    const dstRow = y * width * 4;

    for (let x = 0; x < width; x++) {
      const dst = dstRow + x * 4;
      if (bpp === 24) {
        const src = srcRow + x * 3;
        rgba[dst] = buf[src + 2]!;
        rgba[dst + 1] = buf[src + 1]!;
        rgba[dst + 2] = buf[src]!;
        rgba[dst + 3] = 255;
      } else if (bpp === 32) {
        const pixel = buf.readUInt32LE(srcRow + x * 4);
        const r = extractMaskedChannel(pixel, rMask);
        const g = extractMaskedChannel(pixel, gMask);
        const b = extractMaskedChannel(pixel, bMask);
        const a = aMask !== 0 ? extractMaskedChannel(pixel, aMask) : 255;
        if (a !== 0) anyNonZeroAlpha = true;
        if (a !== 255) anyNon255Alpha = true;
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = b;
        rgba[dst + 3] = a;
      } else if (bpp === 16) {
        const pixel = buf.readUInt16LE(srcRow + x * 2);
        rgba[dst] = extractMaskedChannel(pixel, rMask);
        rgba[dst + 1] = extractMaskedChannel(pixel, gMask);
        rgba[dst + 2] = extractMaskedChannel(pixel, bMask);
        rgba[dst + 3] = 255;
      } else {
        const idx = readIndexedPixel(buf, srcRow, x, bpp);
        const base = idx * 3;
        rgba[dst] = palette![base]!;
        rgba[dst + 1] = palette![base + 1]!;
        rgba[dst + 2] = palette![base + 2]!;
        rgba[dst + 3] = 255;
      }
    }
  }

  // Opaque 32-bit BI_RGB BMPs often leave alpha bytes as 0; treat uniform-0 alpha as opaque RGB.
  const hasRealAlpha = bpp === 32 && anyNonZeroAlpha && anyNon255Alpha;
  if (hasRealAlpha) {
    return { raw: rgba, width, height, channels: 4, hasAlpha: true };
  }

  const rgb = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i]!;
    rgb[j + 1] = rgba[i + 1]!;
    rgb[j + 2] = rgba[i + 2]!;
  }
  return { raw: rgb, width, height, channels: 3, hasAlpha: false };
}

function readBmpPalette(
  buf: Buffer,
  offset: number,
  entrySize: number,
  colorsUsed: number,
  bpp: number,
): Uint8Array {
  const maxColors = 1 << bpp;
  const count = colorsUsed > 0 ? Math.min(colorsUsed, maxColors) : maxColors;
  const palette = new Uint8Array(maxColors * 3);
  for (let i = 0; i < count; i++) {
    const pos = offset + i * entrySize;
    if (pos + 3 > buf.length) break;
    palette[i * 3] = buf[pos + 2]!;
    palette[i * 3 + 1] = buf[pos + 1]!;
    palette[i * 3 + 2] = buf[pos]!;
  }
  return palette;
}

function readIndexedPixel(buf: Buffer, rowOffset: number, x: number, bpp: number): number {
  if (bpp === 8) return buf[rowOffset + x] ?? 0;
  if (bpp === 4) {
    const byte = buf[rowOffset + (x >> 1)] ?? 0;
    return (x & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f;
  }
  const byte = buf[rowOffset + (x >> 3)] ?? 0;
  return (byte >> (7 - (x & 7))) & 1;
}

function extractMaskedChannel(pixel: number, mask: number): number {
  if (mask === 0) return 0;
  let shift = 0;
  let m = mask >>> 0;
  while ((m & 1) === 0) {
    m >>>= 1;
    shift += 1;
  }
  const maxVal = m;
  const raw = (pixel >>> shift) & maxVal;
  return maxVal === 255 ? raw : Math.round((raw * 255) / maxVal);
}
