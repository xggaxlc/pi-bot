/**
 * Client-side downsampling for oversized images.
 *
 * The server rejects anything wider/taller than 2000px, and anything whose base64
 * payload breaks the 4.5MB inline cap. Rather than bouncing the user with "请缩小后再发",
 * we shrink the picture in the browser before it ever reaches `attachmentError`.
 * No dependencies: decode + canvas + re-encode only.
 *
 * Deliberate rules:
 * - pictures that already fit are returned untouched, never re-encoded (no quality loss);
 * - animated GIFs are never flattened into one silent frame;
 * - "gave up" is not "refuse": only cases where the file must not be attached at all
 *   (animated GIF over the limits, an undecodable/corrupt image) set `blocked: true`;
 * - the output never grows: if the best candidate is not smaller than the source, the
 *   original file comes back untouched (`shrunk: false` + a note, *not* blocked) and the
 *   caller attaches it as-is. No scale ladder, no oversized file "just to fit the edge
 *   check" — such an original may still trip the server's 2000px check; that is accepted
 *   until the server-side sharp pass lands.
 *
 * Length: the target is `min(original size, MAX_IMAGE_BYTES)`, not just the server cap.
 * "Downsample a 595KB JPEG" must not produce a 827KB webp, so webp is no longer the only
 * candidate: an opaque source also gets a jpeg candidate (re-encoding an already
 * well-compressed photo to webp often *grows* it) and the smallest of the two wins.
 */
import { classifyFile, isServerTranscodedImage, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE } from './attachments';

/** 代码里用的是同一个常量；对外仍从这里导出，避免老调用方改路径。 */
export { MAX_IMAGE_EDGE };

/** webp first: keeps transparency and usually wins for screenshots and flat art. */
const WEBP_QUALITIES = [0.9, 0.8, 0.7];
/** jpeg joins only for opaque sources (or as the last resort, see below), starting at 0.85. */
const JPEG_QUALITIES = [0.85, 0.75];
/** Hard ceiling on encode calls: 3 webp tiers + 2 jpeg tiers + 1 non-webp-browser fallback. */
const MAX_ENCODES = 6;

type Format = 'webp' | 'jpeg';

interface Encoded {
  blob: Blob;
  mime: string;
}

export interface ShrinkResult {
  file: File;
  shrunk: boolean;
  /**
   * The file must **not** be attached at all (nothing sensible can be sent).
   * Absent/false means "attach `file` as-is": a fallback to the original is a normal
   * outcome, only `note` is informational there.
   */
  blocked?: boolean;
  note?: string;
}

const ANIMATED_NOTE = '动图无法自动压缩，请换 png/jpeg 或手动缩小后再发。';
const UNDECODABLE_NOTE = '图片无法解码，可能已损坏，请重新导出后再发。';

const MB = 1024 * 1024;

function mimeOf(file: File): string {
  return (file.type || '').toLowerCase().split(';')[0]?.trim() ?? '';
}

function extOf(file: File): string {
  return file.name.split('.').pop()?.toLowerCase() ?? '';
}

function isGif(file: File): boolean {
  return mimeOf(file) === 'image/gif' || extOf(file) === 'gif';
}

function formatBytes(bytes: number): string {
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

interface Decoded {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

/** createImageBitmap is not everywhere (older Safari); fall back to <img> + objectURL. */
async function decode(file: File): Promise<Decoded | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch {
      // Unsupported codec or a broken file — try the <img> path before giving up.
    }
  }
  let url: string | null = null;
  try {
    url = URL.createObjectURL(file);
    const objectUrl = url;
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('decode failed'));
      element.src = objectUrl;
    });
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      // Safe to revoke once loaded: the element keeps its decoded pixels.
      release: () => URL.revokeObjectURL(objectUrl),
    };
  } catch {
    if (url) URL.revokeObjectURL(url);
    return null;
  }
}

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface Canvas {
  ctx: Ctx2D;
  encode: (mime: string, quality: number) => Promise<Blob | null>;
}

function createCanvas(width: number, height: number): Canvas | null {
  if (typeof OffscreenCanvas === 'function') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    return {
      ctx,
      encode: async (mime, quality) => {
        try {
          return await canvas.convertToBlob({ type: mime, quality });
        } catch {
          // Unsupported type throws here (Firefox < 96 for webp).
          return null;
        }
      },
    };
  }
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  return {
    ctx,
    encode: (mime, quality) =>
      new Promise((resolve) => {
        try {
          canvas.toBlob((blob) => resolve(blob ?? null), mime, quality);
        } catch {
          resolve(null);
        }
      }),
  };
}

/**
 * Whether the decoded picture actually carries transparency.
 *
 * Cheap probe: draw a <=64px thumbnail and look for any alpha below 255 (downscaling
 * averages alpha, so a transparent area cannot hide). Unreadable pixels (tainted canvas,
 * no 2d context) count as "has alpha": painting white over transparency looks worse than
 * an oversized webp. A jpeg source is never asked — but the probe answers that too.
 */
function sourceHasAlpha(decoded: Decoded): boolean {
  const width = Math.max(1, Math.min(64, decoded.width));
  const height = Math.max(1, Math.min(64, decoded.height));
  const canvas = createCanvas(width, height);
  if (!canvas) return true;
  const { ctx } = canvas;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(decoded.source, 0, 0, width, height);
  try {
    const { data } = ctx.getImageData(0, 0, width, height);
    for (let i = 3; i < data.length; i += 4) {
      // <250 instead of <255 to survive rounding in the downscale.
      if (data[i] < 250) return true;
    }
    return false;
  } catch {
    return true;
  }
}

async function encodeScaled(
  decoded: Decoded,
  width: number,
  height: number,
  mime: string,
  quality: number,
): Promise<Blob | null> {
  const canvas = createCanvas(width, height);
  if (!canvas) return null;
  const { ctx } = canvas;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (mime === 'image/jpeg') {
    // Transparent PNG pixels would otherwise come out black.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(decoded.source, 0, 0, width, height);
  return canvas.encode(mime, quality);
}

/**
 * Encode one candidate. Returns null when the browser cannot really write the format:
 * a silent fallback to png is detected via blob.type, which lets the caller drop webp
 * from the plan instead of shipping a png that may be bigger than the source.
 */
async function encodeAs(
  decoded: Decoded,
  width: number,
  height: number,
  format: Format,
  quality: number,
): Promise<Encoded | null> {
  const mime = format === 'webp' ? 'image/webp' : 'image/jpeg';
  const blob = await encodeScaled(decoded, width, height, mime, quality);
  if (!blob || blob.type !== mime) return null;
  return { blob, mime };
}

/** The server classifies by mime/extension, so both have to move together. */
function renameFor(fileName: string, mime: string): string {
  const dot = fileName.lastIndexOf('.');
  const base = dot > 0 ? fileName.slice(0, dot) : fileName;
  return `${base}${mime === 'image/webp' ? '.webp' : '.jpg'}`;
}

function toFile(encoded: Encoded, original: File): File {
  return new File([encoded.blob], renameFor(original.name, encoded.mime), {
    type: encoded.mime,
    lastModified: original.lastModified,
  });
}

const ORIGINAL_WINS_NOTE = '原图更小，已保留原图';

export async function shrinkImage(file: File): Promise<ShrinkResult> {
  const untouched: ShrinkResult = { file, shrunk: false };
  if (classifyFile(file) !== 'image') return untouched;

  const decoded = await decode(file);
  if (!decoded) {
    // Non-inline / transcodable formats (HEIC, HEIF, BMP, TIFF, AVIF) may lack a browser codec;
    // pass through untouched so the server's sharp pipeline can transcode them.
    if (isServerTranscodedImage(file)) return untouched;
    return { file, shrunk: false, blocked: true, note: UNDECODABLE_NOTE };
  }

  try {
    const withinEdges = decoded.width <= MAX_IMAGE_EDGE && decoded.height <= MAX_IMAGE_EDGE;
    if (withinEdges && file.size <= MAX_IMAGE_BYTES) return untouched;
    // Flattening an animation into frame 1 would silently lose content: say so instead.
    if (isGif(file)) return { file, shrunk: false, blocked: true, note: ANIMATED_NOTE };

    // Both ceilings count: never hand back more bytes than the user picked.
    const targetBytes = Math.min(file.size, MAX_IMAGE_BYTES);
    // Only ever shrink, never upscale: every candidate sits at this one size.
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));

    const opaque = !sourceHasAlpha(decoded);
    let webpUsable = true;
    let webpIndex = 0;
    let jpegIndex = 0;
    let encodes = 0;
    let smallest: Encoded | null = null;

    // Each round is one quality tier: every format runs at that tier, then the smallest
    // candidate of the tier is compared against the target. Deliberately not "stop at the
    // first candidate that fits" — jpeg usually beats webp for already-compressed photos.
    while (encodes < MAX_ENCODES) {
      const round: Array<{ format: Format; quality: number }> = [];
      if (webpUsable && webpIndex < WEBP_QUALITIES.length) {
        round.push({ format: 'webp', quality: WEBP_QUALITIES[webpIndex] });
        webpIndex += 1;
      }
      // jpeg competes with webp for opaque sources, and doubles as the white-background
      // fallback when the browser cannot write webp at all (transparency is lost there,
      // but a png fallback would blow the payload cap).
      if ((opaque || !webpUsable) && jpegIndex < JPEG_QUALITIES.length) {
        round.push({ format: 'jpeg', quality: JPEG_QUALITIES[jpegIndex] });
        jpegIndex += 1;
      }
      if (round.length === 0) break;

      let roundBest: Encoded | null = null;
      for (const candidate of round) {
        if (encodes >= MAX_ENCODES) break;
        encodes += 1;
        const encoded = await encodeAs(decoded, width, height, candidate.format, candidate.quality);
        if (!encoded) {
          if (candidate.format === 'webp') webpUsable = false;
          continue;
        }
        if (!roundBest || encoded.blob.size < roundBest.blob.size) roundBest = encoded;
      }

      if (!roundBest) {
        // webp turned out unsupported: run the next round with jpeg instead of giving up.
        if (!webpUsable) continue;
        return untouched;
      }
      if (!smallest || roundBest.blob.size < smallest.blob.size) smallest = roundBest;
      // Only a strictly smaller file counts as a win (a tie leaves the original alone).
      if (roundBest.blob.size < file.size && roundBest.blob.size <= targetBytes) {
        return { file: toFile(roundBest, file), shrunk: true };
      }
    }

    if (!smallest) return untouched;
    // Terminal check: never hand back a file that is not smaller than the one the user
    // picked. An oversized original (edge > 2000) is rejected by the server instead;
    // that is accepted until the sharp fallback lands.
    // Not blocked: the original goes out as the user intended, the note is only a hint.
    if (smallest.blob.size >= file.size) {
      return { file, shrunk: false, note: ORIGINAL_WINS_NOTE };
    }
    // Smaller than the source but still above the inline cap: a win, but not enough.
    return {
      file: toFile(smallest, file),
      shrunk: true,
      note: `自动压缩后仍有 ${formatBytes(smallest.blob.size)}，超过 ${formatBytes(MAX_IMAGE_BYTES)} 上限。`,
    };
  } catch {
    // Encoding failures must not swallow the rest of the batch: hand back the original
    // and let attachmentError decide what to tell the user.
    return untouched;
  } finally {
    decoded.release();
  }
}
