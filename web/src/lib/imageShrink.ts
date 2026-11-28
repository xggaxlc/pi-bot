/**
 * Client-side downsampling for oversized images.
 *
 * The server resizes anything wider/taller than 1568px, and requires base64
 * payload within the 4.5MB inline cap. Rather than bouncing the user with "请缩小后再发",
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
 *   edge check" — such an original may still be resized on the server to 1568px.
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

/**
 * 解码超时上限。某些机型/编码上 `createImageBitmap` 与 `<img>` 两条路的 load/error 都可能不触发，
 * `await` 会永远挂着 —— 界面上就是「永远在处理」。超时后按「解不出来但没坏」放行原图
 * （见 `shrinkImage`：只有真正解码失败才可能是 `blocked`）。
 */
const DEFAULT_DECODE_TIMEOUT_MS = 9000;

export interface ShrinkOptions {
  /** 解码超时（毫秒），默认 {@link DEFAULT_DECODE_TIMEOUT_MS}；测试注入小值。 */
  decodeTimeoutMs?: number;
}

/** `timedOut` 必须和「真失败」分开：超时放行原图，真失败才走 `blocked` / 服务端转码分支。 */
interface DecodeOutcome {
  decoded: Decoded | null;
  timedOut: boolean;
}

/** createImageBitmap is not everywhere (older Safari); fall back to <img> + objectURL. */
async function decode(file: File, timeoutMs: number): Promise<DecodeOutcome> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await bitmapWithinTimeout(file, timeoutMs);
    if (bitmap === 'timeout') return { decoded: null, timedOut: true };
    if (bitmap) {
      return {
        decoded: {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          release: () => bitmap.close(),
        },
        timedOut: false,
      };
    }
    // Unsupported codec or a broken file — try the <img> path before giving up.
  }
  let url: string | null = null;
  try {
    url = URL.createObjectURL(file);
    const objectUrl = url;
    const image = await imageWithinTimeout(objectUrl, timeoutMs);
    if (image === 'timeout') {
      // 挂住的解码：立刻回收 Object URL（解不开时的回收在下面的 catch 里）。
      URL.revokeObjectURL(objectUrl);
      return { decoded: null, timedOut: true };
    }
    if (!image) throw new Error('decode failed');
    return {
      decoded: {
        source: image,
        width: image.naturalWidth,
        height: image.naturalHeight,
        // Safe to revoke once loaded: the element keeps its decoded pixels.
        release: () => URL.revokeObjectURL(objectUrl),
      },
      timedOut: false,
    };
  } catch {
    if (url) URL.revokeObjectURL(url);
    return { decoded: null, timedOut: false };
  }
}

/**
 * 等 `createImageBitmap`，最多 `timeoutMs`。
 * 超时后迟到的 bitmap 在回调里自己 `close()` —— 手机迟 12 秒才解码完的那张 12MP 原图不能白占内存。
 */
function bitmapWithinTimeout(file: File, timeoutMs: number): Promise<ImageBitmap | 'timeout' | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      resolve('timeout');
    }, timeoutMs);
    createImageBitmap(file).then(
      (bitmap) => {
        if (settled) {
          try {
            bitmap.close();
          } catch {
            // 关不掉也不影响：GC 会收。
          }
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(bitmap);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/** `<img>` 同理：onload/onerror 都不来时超时收场，并摘掉事件处理，元素随后可被 GC。 */
function imageWithinTimeout(objectUrl: string, timeoutMs: number): Promise<HTMLImageElement | 'timeout' | null> {
  return new Promise((resolve) => {
    const element = new Image();
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (value: HTMLImageElement | 'timeout' | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      element.onload = null;
      element.onerror = null;
      resolve(value);
    };
    timer = setTimeout(() => finish('timeout'), timeoutMs);
    element.onload = () => finish(element);
    element.onerror = () => finish(null);
    element.src = objectUrl;
  });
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
function isJpegSource(file: File): boolean {
  const mime = mimeOf(file);
  if (mime) return mime === 'image/jpeg' || mime === 'image/jpg';
  const ext = extOf(file);
  return ext === 'jpg' || ext === 'jpeg';
}

function sourceHasAlpha(decoded: Decoded, file: File): boolean {
  // jpeg 根本没有 alpha 通道：跳过 64px 探测（省一次绘制 + getImageData）。探测的结论也一样。
  if (isJpegSource(file)) return false;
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

interface ScaledCanvas {
  /** 从这一张已经缩好的画布编码一个候选：同画布、不同格式/质量，像素只画一次。 */
  encode: (format: Format, quality: number) => Promise<Encoded | null>;
}

/**
 * 把解码结果**只画一次**到目标尺寸的中间画布，之后所有候选都从这同一张画布编码。
 *
 * 老实现每个候选都新建一张 1568px 画布、把整张原图重画一遍（最多 6 次）：手机上就是几秒钟的卡顿。
 * 行为不变：候选还是 webp/jpeg 竞速取最小、编码失败（浏览器不支持该格式，`blob.type` 会退成 png）
 * 仍然返回 null 让调用方把该格式从计划里去掉。
 */
function createScaledCanvas(decoded: Decoded, width: number, height: number): ScaledCanvas | null {
  const canvas = createCanvas(width, height);
  if (!canvas) return null;
  const { ctx } = canvas;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(decoded.source, 0, 0, width, height);

  let opaqueBackground = false;
  return {
    async encode(format, quality) {
      const mime = format === 'webp' ? 'image/webp' : 'image/jpeg';
      if (format === 'jpeg' && !opaqueBackground) {
        // Transparent pixels would otherwise come out black. 画在**下面**（destination-over），
        // 已经画好的像素不动，后面的候选继续复用同一张画布。
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.globalCompositeOperation = 'source-over';
        opaqueBackground = true;
      }
      const blob = await canvas.encode(mime, quality);
      // A silent fallback to png is detected via blob.type, which lets the caller drop the
      // format instead of shipping a png that may be bigger than the source.
      if (!blob || blob.type !== mime) return null;
      return { blob, mime };
    },
  };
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

export async function shrinkImage(file: File, options: ShrinkOptions = {}): Promise<ShrinkResult> {
  const untouched: ShrinkResult = { file, shrunk: false };
  if (classifyFile(file) !== 'image') return untouched;

  const outcome = await decode(file, options.decodeTimeoutMs ?? DEFAULT_DECODE_TIMEOUT_MS);
  const decoded = outcome.decoded;
  if (!decoded) {
    // 超时 ≠ 坏图：手机解码慢不该变成「拒收」。原样放行，让服务端（sharp）去缩放/转码。
    if (outcome.timedOut) return untouched;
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

    const opaque = !sourceHasAlpha(decoded, file);
    // 中间画布只画一次；下面每个候选只做一次编码，不再重画原图。
    const scaled = createScaledCanvas(decoded, width, height);
    if (!scaled) return untouched;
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
        const encoded = await scaled.encode(candidate.format, candidate.quality);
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
