/** Fetching the images of a received message, before it is submitted. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { botUploadsDir } from '../../config.js';
import { setFeishuWarning, updateFeishuMessage, type FeishuMessageRecord, type FeishuSavedImage } from '../../db/feishu.js';
import { moveUploadsToTrash, type UploadForTrash } from '../../domain/uploads-trash.js';
import { createLogger } from '../../log.js';
import { detectExtendedImageMimeType } from '../../media/image-process.js';
import { MAX_ATTACHMENTS, MAX_IMAGE_INPUT_BYTES, storeAttachments } from '../../media/inbound-attachments.js';
import { errorMessage } from '../errors.js';
import type { FeishuHookContext } from './hooks.js';
import { isStoredImage } from './images.js';
import { within } from './retry.js';
import { FeishuScopeMissing, type FeishuTransport } from './transport.js';

const log = createLogger('feishu');

/** The image is larger than the caller allowed. Trying again would not help. */
export class FeishuImageTooLarge extends Error {
  constructor() {
    super('feishu image is larger than allowed');
    this.name = 'FeishuImageTooLarge';
  }
}

/**
 * Per message: every image is tried at most `imageTries` times, and all of them together get `imageTotalMs`.
 * `ctx.limits` may carry the same keys (tests shorten them).
 */
export const FEISHU_IMAGE_LIMITS = {
  imageTries: 3,
  imageTotalMs: 30_000,
  /** Pause before the second and the third try. */
  imageRetryMs: [500, 1_500] as readonly number[],
};
type ImageLimits = typeof FEISHU_IMAGE_LIMITS;

/** Shown on the settings page while the app may not read the images of a message. */
export const FEISHU_IMAGE_SCOPE_WARNING =
  '群里的图片读不到：飞书应用缺少「获取单聊、群组消息」权限（im:message:readonly）。请在飞书开放平台为应用开通后再发图。';

const limitsOf = (ctx: FeishuHookContext): ImageLimits => {
  const over = ctx.limits as Partial<ImageLimits>;
  return {
    imageTries: over.imageTries ?? FEISHU_IMAGE_LIMITS.imageTries,
    imageTotalMs: over.imageTotalMs ?? FEISHU_IMAGE_LIMITS.imageTotalMs,
    imageRetryMs: over.imageRetryMs ?? FEISHU_IMAGE_LIMITS.imageRetryMs,
  };
};

const ascii = (head: Uint8Array, from: number, text: string) =>
  head.length >= from + text.length && [...text].every((ch, i) => head[from + i] === ch.charCodeAt(0));

/** The type by content. Feishu names no type for an image, and a name would not be trusted anyway. */
export function sniffFeishuImage(data: Uint8Array): { mime: string; ext: string } | undefined {
  if (data.length >= 8 && data[0] === 0x89 && ascii(data, 1, 'PNG\r\n') && data[6] === 0x1a && data[7] === 0x0a) return { mime: 'image/png', ext: '.png' };
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { mime: 'image/jpeg', ext: '.jpg' };
  if (ascii(data, 0, 'GIF87a') || ascii(data, 0, 'GIF89a')) return { mime: 'image/gif', ext: '.gif' };
  if (ascii(data, 0, 'RIFF') && ascii(data, 8, 'WEBP')) return { mime: 'image/webp', ext: '.webp' };
  if (ascii(data, 0, 'BM') && data.length >= 26) return { mime: 'image/bmp', ext: '.bmp' };
  const extended = detectExtendedImageMimeType(data.subarray(0, 16));
  return extended ? { mime: extended, ext: `.${extended.slice('image/'.length)}` } : undefined;
}

/** The same message and key always give the same file name, so a second attempt can find what a crash left. */
const stemOf = (row: FeishuMessageRecord, key: string) =>
  `feishu-${createHash('sha256').update(`${row.botId}:${row.messageId}:${key}`).digest('hex').slice(0, 20)}`;

/** Uploads of our own that nobody refers to go to the uploads trash, like every other automatic upload cleanup. */
function trashUploads(botId: string, names: readonly string[]): void {
  const dir = botUploadsDir(botId);
  const batch: UploadForTrash[] = [];
  for (const name of names) {
    try {
      batch.push({ botId, storedName: name, path: path.join(dir, name), bytes: fs.statSync(path.join(dir, name)).size });
    } catch {
      // already gone: nothing to move
    }
  }
  if (batch.length > 0) moveUploadsToTrash(batch);
}

/** A file written right before a crash, whose row never learned of it. */
function removeLeftovers(botId: string, stem: string): void {
  const dir = botUploadsDir(botId);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  trashUploads(
    botId,
    names.filter((name) => name.startsWith(stem) && /^(-\d+)?\.[a-z0-9]+$/.test(name.slice(stem.length))),
  );
}

const removeStored = (botId: string, storedName: string) => trashUploads(botId, [path.basename(storedName)]);

type Downloaded = { kind: 'data'; data: Buffer } | { kind: 'scope' } | { kind: 'failed' } | { kind: 'stopped' };

/** At most `imageTries` calls, none of them past `deadline`. A missing permission and an oversized image are final. */
async function download(
  ctx: FeishuHookContext,
  transport: FeishuTransport,
  input: { appId: string; messageId: string; fileKey: string },
  deadline: number,
  limits: ImageLimits,
  live: () => boolean,
): Promise<Downloaded> {
  for (let attempt = 1; attempt <= limits.imageTries; attempt += 1) {
    if (ctx.stopping()) return { kind: 'stopped' };
    const left = deadline - Date.now();
    // Unbound or rebound during the pause: nothing more is asked of Feishu under the old app.
    if (left <= 0 || !live()) return { kind: 'failed' };
    try {
      const data = await within(transport.downloadImage({ ...input, maxBytes: MAX_IMAGE_INPUT_BYTES }), left);
      return { kind: 'data', data };
    } catch (error) {
      if (error instanceof FeishuScopeMissing) return { kind: 'scope' };
      if (error instanceof FeishuImageTooLarge) return { kind: 'failed' };
      log.warn(`feishu image download failed (try ${attempt} of ${limits.imageTries})`, errorMessage(error));
    }
    if (attempt === limits.imageTries) break;
    const pause = Math.min(limits.imageRetryMs[Math.min(attempt, limits.imageRetryMs.length) - 1] ?? 0, deadline - Date.now());
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
  }
  return ctx.stopping() ? { kind: 'stopped' } : { kind: 'failed' };
}

/** Into the bot's upload directory, by the platform's own rules for images. `undefined` = not an image we keep. */
async function store(row: FeishuMessageRecord, key: string, index: number, data: Buffer): Promise<FeishuSavedImage | undefined> {
  const type = data.length > 0 && data.length <= MAX_IMAGE_INPUT_BYTES ? sniffFeishuImage(data) : undefined;
  if (!type) return undefined;
  const stem = stemOf(row, key);
  try {
    removeLeftovers(row.botId, stem);
    const [saved] = await storeAttachments(row.botId, [{ name: `${stem}${type.ext}`, mime: type.mime, bytes: data }]);
    if (!saved) return undefined;
    // The stored image may have been converted, so the name shown follows the stored file.
    return { key, storedName: saved.storedName, name: `图片${index + 1}${path.extname(saved.storedName)}`, mime: saved.mime, bytes: saved.bytes };
  } catch (error) {
    log.warn('feishu image could not be stored', errorMessage(error));
    return undefined;
  }
}

/**
 * Fetches the images of a stored message and records them in `savedImages`, before the message is submitted. Runs in
 * the intake lane while the row is still `received`; the submission reads the row again afterwards.
 *
 * Every image is recorded as soon as it is decided, so a retry or a restart goes on with the rest and never fetches
 * or stores one twice. `later`: try the whole message again after a pause (nothing can be downloaded yet, or the
 * platform is stopping). Images that are given up are recorded without a `storedName`, so that the bot is told how
 * many are missing; the text runs all the same.
 */
export async function prepareImages(ctx: FeishuHookContext, row: FeishuMessageRecord): Promise<'done' | 'later'> {
  const keys = [...new Set(row.imageKeys)];
  if (keys.length === 0) return 'done';
  let saved = row.savedImages.filter((image) => keys.includes(image.key));
  const pending = keys.filter((key) => !saved.some((image) => image.key === key));
  if (pending.length === 0) return 'done';
  if (ctx.stopping()) return 'later';
  if (!ctx.bindingFor(row)) return 'done';

  const limits = limitsOf(ctx);
  const deadline = Date.now() + limits.imageTotalMs;
  let scopeMissing = false;
  for (const key of pending) {
    const index = keys.indexOf(key);
    let image: FeishuSavedImage = { key };
    // Beyond the platform's limit per message, without the permission or out of time: given up without a call.
    if (index < MAX_ATTACHMENTS && !scopeMissing && Date.now() < deadline) {
      const transport = ctx.transport();
      const binding = ctx.bindingFor(row);
      if (!binding) return 'done';
      if (!transport) return 'later';
      const input = { appId: binding.appId, messageId: row.messageId, fileKey: key };
      const got = await download(ctx, transport, input, deadline, limits, () => ctx.bindingFor(row) !== undefined);
      if (got.kind === 'stopped') return 'later';
      const still = ctx.bindingFor(row);
      if (!still) return 'done';
      if (got.kind === 'scope') {
        scopeMissing = true;
        setFeishuWarning(ctx.db, still, 'images', FEISHU_IMAGE_SCOPE_WARNING);
      } else if (got.kind === 'data') {
        if (still.warnings.images) setFeishuWarning(ctx.db, still, 'images', '');
        image = (await store(row, key, index, got.data)) ?? image;
        if (!ctx.bindingFor(row)) {
          if (isStoredImage(image)) removeStored(row.botId, image.storedName);
          return 'done';
        }
      }
    }
    saved = [...saved, image];
    // Dropped, withdrawn or submitted by somebody else meanwhile: the row is not ours to write any more.
    if (!updateFeishuMessage(ctx.db, row, { status: 'received', gen: row.gen }, { savedImages: saved })) {
      if (isStoredImage(image)) removeStored(row.botId, image.storedName);
      return 'done';
    }
  }
  return 'done';
}
