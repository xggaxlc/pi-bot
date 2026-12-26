/** Fetching the images of a received message via `ctx.uploads`, before it is submitted. */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { setFeishuWarning, updateFeishuMessage, type FeishuMessageRecord, type FeishuSavedImage } from './db.js';
import type { FeishuHookContext } from './hooks.js';
import { isStoredImage } from './images.js';
import { within } from './retry.js';
import { FeishuScopeMissing, type FeishuTransport } from './transport.js';
import { errorMessage } from './types.js';

/** Matches core `src/media/inbound-attachments/constants.ts`. */
export const MAX_ATTACHMENTS = 8;
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;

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

/** The same message and key always give the same file name, so a second attempt can find what a crash left. */
const stemOf = (row: FeishuMessageRecord, key: string) =>
  `feishu-${createHash('sha256').update(`${row.botId}:${row.messageId}:${key}`).digest('hex').slice(0, 20)}`;

/** A file written right before a crash, whose row never learned of it. */
function removeLeftovers(ctx: FeishuHookContext, botId: string, stem: string): void {
  const entries = ctx.uploads.listBotUploads(botId);
  const matching = entries
    .map((entry) => entry.storedName)
    .filter((name) => name.startsWith(stem) && /^(-\d+)?\.[a-z0-9]+$/.test(name.slice(stem.length)));
  if (matching.length > 0) ctx.uploads.trashBotUploads(botId, matching);
}

const removeStored = (ctx: FeishuHookContext, botId: string, storedName: string) => {
  ctx.uploads.trashBotUploads(botId, [path.basename(storedName)]);
};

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
      ctx.log.warn(`feishu image download failed (try ${attempt} of ${limits.imageTries})`, errorMessage(error));
    }
    if (attempt === limits.imageTries) break;
    const pause = Math.min(limits.imageRetryMs[Math.min(attempt, limits.imageRetryMs.length) - 1] ?? 0, deadline - Date.now());
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
  }
  return ctx.stopping() ? { kind: 'stopped' } : { kind: 'failed' };
}

/** Into the bot's upload directory via `ctx.uploads`. `undefined` = not an image we keep. */
async function store(
  ctx: FeishuHookContext,
  row: FeishuMessageRecord,
  key: string,
  index: number,
  data: Buffer,
): Promise<FeishuSavedImage | undefined> {
  const type = data.length > 0 && data.length <= MAX_IMAGE_INPUT_BYTES ? ctx.uploads.detectImageMime(data) : undefined;
  if (!type) return undefined;
  const stem = stemOf(row, key);
  try {
    removeLeftovers(ctx, row.botId, stem);
    const [saved] = await ctx.uploads.storeInboundAttachments(row.botId, [{ name: `${stem}${type.ext}`, mime: type.mime, bytes: data }]);
    if (!saved) return undefined;
    // The stored image may have been converted, so the name shown follows the stored file.
    return { key, storedName: saved.storedName, name: `图片${index + 1}${path.extname(saved.storedName)}`, mime: saved.mime, bytes: saved.bytes };
  } catch (error) {
    ctx.log.warn('feishu image could not be stored', errorMessage(error));
    return undefined;
  }
}

/**
 * Fetches the images of a stored message and records them in `savedImages`, before the message is submitted.
 * Every image is recorded as soon as it is decided, so a retry or a restart goes on with the rest without duplicating work.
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
        image = (await store(ctx, row, key, index, got.data)) ?? image;
        if (!ctx.bindingFor(row)) {
          if (isStoredImage(image)) removeStored(ctx, row.botId, image.storedName);
          return 'done';
        }
      }
    }
    saved = [...saved, image];
    if (!updateFeishuMessage(ctx.db, row, { status: 'received', gen: row.gen }, { savedImages: saved })) {
      if (isStoredImage(image)) removeStored(ctx, row.botId, image.storedName);
      return 'done';
    }
  }
  return 'done';
}
