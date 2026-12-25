/** Messages the bot sends to its bound group on its own (`feishu_send`), as opposed to replies (`delivery.ts`). */
import fs from 'node:fs';
import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import sharp, { type Metadata } from 'sharp';
import { botHome } from '../../config.js';
import { getFeishuBinding, setFeishuWarning, type FeishuBindingRecord } from '../../db/feishu.js';
import { feishuSendRelease } from '../../domain/feishu-send.js';
import {
  claimFeishuOutbox,
  countRecentFeishuOutbox,
  getFeishuOutbox,
  updateFeishuOutbox,
  type FeishuOutboxRecord,
} from '../../db/feishu-outbox.js';
import { createLogger } from '../../log.js';
import {
  OutboundFileError,
  classifyOutboundExt,
  readRemoteOutboundSource,
  resolveOutboundSource,
  validateOutboundContent,
} from '../../media/outbound-files/index.js';
import { resolveRemoteOutboundTarget } from '../../media/outbound-files/resolve.js';
import { errorMessage } from '../errors.js';
import type { FeishuHookContext } from './hooks.js';
import { rememberSent } from './quote.js';
import { feishuUuid, renderFeishuMarkdown, type FeishuSplitResult } from './reply.js';
import { within } from './retry.js';
import { FeishuScopeMissing, FeishuSendRejected, type FeishuContent, type FeishuTransport } from './transport.js';

const log = createLogger('feishu');

export const FEISHU_OUTBOX_RATE_WINDOW_MS = 10 * 60_000;
export const FEISHU_OUTBOX_RATE_LIMIT = 20;
export const FEISHU_OUTBOX_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const FEISHU_OUTBOX_GIF_MAX_DIM = 2_000;
export const FEISHU_OUTBOX_IMAGE_MAX_DIM = 12_000;
const REMOTE_READ_CHUNK_BYTES = 1024 * 1024;

export interface FeishuGroupSendInput {
  botId: string;
  conversationId: string;
  /** Where the tool was called. Only the main conversation and routines may send. */
  session: 'dm' | 'routine' | 'other';
  /** One tool call is one message: the native call id, which survives a restart, or a fresh id per ACP call. */
  requestId: string;
  text?: string;
  /** Path of one image, checked like `send_file` checks its path. */
  image?: string;
  /** What a relative `image` starts from when it is not the bot's workspace (ACP working directory). */
  root?: string;
  /** Set when the conversation runs on another machine: `image` is read there, never from this one. */
  remote?: { env: ExecutionEnv; root: string; context: Context };
}

/** `message` is shown to the bot as is: sent, not sent and why, or unknown whether it arrived. */
export interface FeishuGroupSendResult {
  ok: boolean;
  message: string;
}

export const FEISHU_SEND_TEXT = {
  session: '只有主对话和定时任务能往飞书群发消息，这次没有发送。',
  notBound: '这个 Bot 没有绑定飞书群，这次没有发送。',
  suspended: '飞书群的绑定已停用，这次没有发送。请让用户到 Bot 设置的飞书页处理。',
  waiting: '飞书还在等待绑定群，这次没有发送。',
  empty: 'text 和 image 至少要填一项，这次没有发送。',
  notOpen: '主动往飞书群发消息还没有开放，这次没有发送。',
  rateLimited: '往飞书群发消息太频繁（每 10 分钟最多 20 次），这次没有发送。',
  notConnected: '飞书连接还没有准备好，这次没有发送。',
  bindingChanged: '飞书群绑定已变化，这次没有发送。',
  stopping: '平台正在停止或重启，这次没有发送。',
  notImage: 'feishu_send 只支持发送图片（PNG/JPEG/GIF/WebP），这次没有发送。',
  badImage: '图片文件已损坏或无法读取尺寸，这次没有发送。',
  gifTooLarge: 'GIF 图片分辨率超过 2000×2000，这次没有发送。',
  imageTooLargeDim: '图片分辨率超过 12000×12000，这次没有发送。',
  uploadScopeMissing: '上传图片失败：飞书应用缺少 im:resource:upload 权限。请在飞书开放平台开通并重新发布应用。',
  duplicateSent: '这条消息之前已经发送成功，没有重复发送。',
  duplicateSending: '这条消息正在发送中，没有重复发送，请不要自动重发。',
  duplicateUnknown: '这条消息之前的发送结果不确定（不确定是否送达），没有重复发送。请不要自动重发，如需确认请用户查看群消息。',
  duplicateFailed: '这条消息之前发送失败，没有重复发送。',
  unknownOutcome: '发送结果不确定（不确定是否送达）。请不要自动重发，如需确认请用户查看群消息。',
};

const refused = (message: string): FeishuGroupSendResult => ({ ok: false, message });

function describeDuplicate(row: FeishuOutboxRecord): FeishuGroupSendResult {
  if (row.status === 'sent') return { ok: true, message: FEISHU_SEND_TEXT.duplicateSent };
  if (row.status === 'sending') return refused(FEISHU_SEND_TEXT.duplicateSending);
  if (row.status === 'unknown') return refused(FEISHU_SEND_TEXT.duplicateUnknown);
  if (row.partsSent > 0) {
    return refused(`这条消息之前已发出 ${row.partsSent} 段后失败，没有重复发送。`);
  }
  return refused(FEISHU_SEND_TEXT.duplicateFailed);
}

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function sameActiveBinding(ctx: FeishuHookContext, initial: FeishuBindingRecord): FeishuBindingRecord | undefined {
  const current = getFeishuBinding(ctx.db, initial.botId);
  if (
    !current ||
    current.status !== 'active' ||
    current.appId !== initial.appId ||
    current.epoch !== initial.epoch ||
    current.chatId !== initial.chatId
  ) {
    return undefined;
  }
  return current;
}

async function readLocalImage(root: string, rawPath: string): Promise<{ name: string; bytes: Buffer; mime: string }> {
  const source = resolveOutboundSource(root, rawPath);
  const spec = classifyOutboundExt(source.ext, source.name, FEISHU_OUTBOX_IMAGE_MAX_BYTES);
  if (spec.kind !== 'image') throw new OutboundFileError('type_not_allowed', FEISHU_SEND_TEXT.notImage);
  if (source.size > FEISHU_OUTBOX_IMAGE_MAX_BYTES) {
    throw new OutboundFileError('too_large', `「${source.name}」超过飞书图片 10 MB 上限，这次没有发送。`);
  }
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(source.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') throw new OutboundFileError('symlink', `「${source.name}」是符号链接，不能发送。`);
    if (code === 'ENOENT') throw new OutboundFileError('not_found', `图片不存在：${source.name}`);
    throw new OutboundFileError('not_regular', `打不开图片「${source.name}」，这次没有发送。`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new OutboundFileError('not_regular', `「${source.name}」不是普通文件，这次没有发送。`);
    if (stat.size === 0) throw new OutboundFileError('empty_file', `「${source.name}」是空文件，这次没有发送。`);
    if (stat.size > FEISHU_OUTBOX_IMAGE_MAX_BYTES) {
      throw new OutboundFileError('too_large', `「${source.name}」超过飞书图片 10 MB 上限，这次没有发送。`);
    }
    const buf = Buffer.allocUnsafe(FEISHU_OUTBOX_IMAGE_MAX_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > FEISHU_OUTBOX_IMAGE_MAX_BYTES) {
        throw new OutboundFileError('too_large', `「${source.name}」超过飞书图片 10 MB 上限，这次没有发送。`);
      }
    }
    if (offset === 0) throw new OutboundFileError('empty_file', `「${source.name}」是空文件，这次没有发送。`);
    const bytes = buf.subarray(0, offset);
    validateOutboundContent(spec, bytes, source.name);
    return { name: source.name, bytes, mime: spec.mime };
  } finally {
    await handle.close();
  }
}

async function readRemoteImage(
  remote: NonNullable<FeishuGroupSendInput['remote']>,
  rawPath: string,
): Promise<{ name: string; bytes: Buffer; mime: string }> {
  const target = await resolveRemoteOutboundTarget({
    env: remote.env,
    root: remote.root,
    rawPath,
    context: remote.context,
    maxFileBytes: FEISHU_OUTBOX_IMAGE_MAX_BYTES,
  });
  if (target.spec.kind !== 'image') throw new OutboundFileError('type_not_allowed', FEISHU_SEND_TEXT.notImage);
  if (typeof remote.env.openBinaryReader !== 'function') {
    const source = await readRemoteOutboundSource({
      env: remote.env,
      root: remote.root,
      rawPath,
      context: remote.context,
      maxFileBytes: FEISHU_OUTBOX_IMAGE_MAX_BYTES,
    });
    validateOutboundContent(target.spec, source.bytes, source.name);
    return { name: source.name, bytes: source.bytes, mime: target.spec.mime };
  }
  const opened = await remote.env.openBinaryReader(target.canonicalPath, { noFollow: true }, remote.context);
  if (opened.ok === false) {
    throw new OutboundFileError('not_found', `读不到「${target.shown}」，这次没有发送。`);
  }
  const reader = opened.value;
  try {
    const info = await reader.info(remote.context);
    if (info.ok === false) throw new OutboundFileError('not_found', `读不到「${target.shown}」，这次没有发送。`);
    if (info.value.kind !== 'file') throw new OutboundFileError('not_regular', `「${target.shown}」不是普通文件，这次没有发送。`);
    if (info.value.size === 0) throw new OutboundFileError('empty_file', `「${target.name}」是空文件，这次没有发送。`);
    if (info.value.size > FEISHU_OUTBOX_IMAGE_MAX_BYTES) {
      throw new OutboundFileError('too_large', `「${target.name}」超过飞书图片 10 MB 上限，这次没有发送。`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const read = await reader.read(total, REMOTE_READ_CHUNK_BYTES, remote.context);
      if (read.ok === false) throw new OutboundFileError('not_found', `读取「${target.shown}」失败，这次没有发送。`);
      if (read.value.byteLength === 0) break;
      const chunk = asBuffer(read.value);
      total += chunk.length;
      if (total > FEISHU_OUTBOX_IMAGE_MAX_BYTES) {
        throw new OutboundFileError('too_large', `「${target.name}」超过飞书图片 10 MB 上限，这次没有发送。`);
      }
      chunks.push(chunk);
    }
    if (total === 0) throw new OutboundFileError('empty_file', `「${target.name}」是空文件，这次没有发送。`);
    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    validateOutboundContent(target.spec, bytes, target.name);
    return { name: target.name, bytes, mime: target.spec.mime };
  } finally {
    await reader.close(remote.context);
  }
}

async function loadAndValidateImage(input: FeishuGroupSendInput): Promise<{ name: string; bytes: Buffer }> {
  const rawImage = input.image!.trim();
  const loaded = input.remote
    ? await readRemoteImage(input.remote, rawImage)
    : await readLocalImage(input.root ?? botHome(input.botId), rawImage);
  let metadata: Metadata;
  try {
    metadata = await sharp(loaded.bytes, { limitInputPixels: false }).metadata();
  } catch {
    throw new OutboundFileError('magic_mismatch', FEISHU_SEND_TEXT.badImage);
  }
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  if (width <= 0 || height <= 0) {
    throw new OutboundFileError('magic_mismatch', FEISHU_SEND_TEXT.badImage);
  }
  const isGif = loaded.mime === 'image/gif' || metadata.format === 'gif';
  const maxDim = isGif ? FEISHU_OUTBOX_GIF_MAX_DIM : FEISHU_OUTBOX_IMAGE_MAX_DIM;
  if (width > maxDim || height > maxDim) {
    throw new OutboundFileError('too_large', isGif ? FEISHU_SEND_TEXT.gifTooLarge : FEISHU_SEND_TEXT.imageTooLargeDim);
  }
  return { name: loaded.name, bytes: loaded.bytes };
}

function safeRememberText(
  ctx: FeishuHookContext,
  binding: FeishuBindingRecord,
  messageId: string,
  text: string,
): void {
  if (!messageId) return;
  try {
    rememberSent(ctx, binding, { messageId, text });
  } catch (error) {
    log.warn('feishu outbound message could not be remembered for quotes', errorMessage(error));
  }
}

const tooLongMessage = (limits: { partChars: number; maxParts: number }): string =>
  `内容太长，超过单次发送上限（最多 ${limits.maxParts} 段，每段约 ${limits.partChars} 字），这次没有发送。请缩短内容或分几次发。`;

function buildTextParts(ctx: FeishuHookContext, rawText: string): FeishuSplitResult {
  if (!rawText.trim()) return { parts: [], truncated: false };
  // Reuse reply.ts sanitization (<at neutralization) and splitting without enabling @主人 mention substitution.
  return renderFeishuMarkdown(rawText, ctx.limits);
}

async function uploadImageBeforeSend(
  ctx: FeishuHookContext,
  binding: FeishuBindingRecord,
  transport: FeishuTransport,
  bytes: Buffer,
): Promise<{ ok: true; imageKey: string } | { ok: false; error: string; message: string }> {
  try {
    const imageKey = await within(transport.uploadImage({ appId: binding.appId, data: bytes }), ctx.limits.sendMs);
    if (!imageKey) {
      return { ok: false, error: 'empty image key', message: '图片上传失败，飞书没有返回图片标识，这次没有发送。' };
    }
    if (sameActiveBinding(ctx, binding)) setFeishuWarning(ctx.db, binding, 'send', '');
    return { ok: true, imageKey };
  } catch (error) {
    if (error instanceof FeishuScopeMissing) {
      if (sameActiveBinding(ctx, binding)) setFeishuWarning(ctx.db, binding, 'send', FEISHU_SEND_TEXT.uploadScopeMissing);
      return { ok: false, error: `missing scope ${error.scope}`, message: FEISHU_SEND_TEXT.uploadScopeMissing };
    }
    const reason = errorMessage(error);
    return { ok: false, error: reason, message: `图片上传失败，这次没有发送（${reason}）。` };
  }
}

export async function sendToGroup(ctx: FeishuHookContext, input: FeishuGroupSendInput): Promise<FeishuGroupSendResult> {
  if (input.session === 'other') return refused(FEISHU_SEND_TEXT.session);
  const initialBinding = getFeishuBinding(ctx.db, input.botId);
  if (!initialBinding) return refused(FEISHU_SEND_TEXT.notBound);
  if (initialBinding.status !== 'active') {
    return refused(initialBinding.status === 'suspended' ? FEISHU_SEND_TEXT.suspended : FEISHU_SEND_TEXT.waiting);
  }
  const rawText = input.text ?? '';
  const rawImage = input.image?.trim() ?? '';
  if (!rawText.trim() && !rawImage) return refused(FEISHU_SEND_TEXT.empty);
  if (!feishuSendRelease.open) return refused(FEISHU_SEND_TEXT.notOpen);

  // De-duplication comes before file I/O and rate-limit checks so retries always return their recorded outcome.
  const existing = getFeishuOutbox(ctx.db, input.botId, input.requestId);
  if (existing) return describeDuplicate(existing);

  const builtText = buildTextParts(ctx, rawText);
  if (builtText.truncated) return refused(tooLongMessage(ctx.limits));
  const textParts = builtText.parts;

  if (countRecentFeishuOutbox(ctx.db, input.botId, ctx.now() - FEISHU_OUTBOX_RATE_WINDOW_MS) >= FEISHU_OUTBOX_RATE_LIMIT) {
    return refused(FEISHU_SEND_TEXT.rateLimited);
  }
  if (!ctx.transport()) return refused(FEISHU_SEND_TEXT.notConnected);
  if (ctx.stopping()) return refused(FEISHU_SEND_TEXT.stopping);

  let image: { name: string; bytes: Buffer } | undefined;
  if (rawImage) {
    try {
      image = await loadAndValidateImage(input);
    } catch (error) {
      if (error instanceof OutboundFileError) return refused(error.message);
      return refused(`读取图片失败，这次没有发送（${errorMessage(error)}）。`);
    }
  }

  // Re-check binding and runtime state after awaiting image I/O.
  const bindingAfterRead = sameActiveBinding(ctx, initialBinding);
  if (!bindingAfterRead) return refused(FEISHU_SEND_TEXT.bindingChanged);
  if (ctx.stopping()) return refused(FEISHU_SEND_TEXT.stopping);
  const transportBeforeClaim = ctx.transport();
  if (!transportBeforeClaim) return refused(FEISHU_SEND_TEXT.notConnected);

  const key = { botId: input.botId, requestId: input.requestId };
  const claim = claimFeishuOutbox(ctx.db, {
    ...key,
    chatId: bindingAfterRead.chatId,
    epoch: bindingAfterRead.epoch,
    text: textParts.join('\n\n'),
    imageName: image?.name ?? '',
    now: ctx.now(),
    windowMs: FEISHU_OUTBOX_RATE_WINDOW_MS,
    maxPerWindow: FEISHU_OUTBOX_RATE_LIMIT,
  });
  if (claim.kind === 'duplicate') return describeDuplicate(claim.row);
  if (claim.kind === 'rate_limited') return refused(FEISHU_SEND_TEXT.rateLimited);

  // Upload image before sending any text part so an upload error sends nothing at all.
  let imageKey: string | undefined;
  if (image) {
    const uploaded = await uploadImageBeforeSend(ctx, bindingAfterRead, transportBeforeClaim, image.bytes);
    if (!uploaded.ok) {
      updateFeishuOutbox(ctx.db, key, { status: 'failed', error: uploaded.error });
      return refused(uploaded.message);
    }
    imageKey = uploaded.imageKey;
  }

  const parts: FeishuContent[] = [
    ...textParts.map((markdown): FeishuContent => ({ kind: 'markdown', markdown })),
    ...(imageKey ? [{ kind: 'image' as const, imageKey }] : []),
  ];

  let partsSent = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const binding = sameActiveBinding(ctx, initialBinding);
    if (!binding) {
      updateFeishuOutbox(ctx.db, key, { status: 'failed', partsSent, error: 'binding changed' });
      return refused(
        partsSent > 0
          ? `已发出前 ${partsSent}/${parts.length} 段，随后飞书群绑定变化，剩余部分没有发送。`
          : FEISHU_SEND_TEXT.bindingChanged,
      );
    }
    if (ctx.stopping()) {
      updateFeishuOutbox(ctx.db, key, { status: 'failed', partsSent, error: 'stopping' });
      return refused(
        partsSent > 0
          ? `已发出前 ${partsSent}/${parts.length} 段，随后平台停止，剩余部分没有发送。`
          : FEISHU_SEND_TEXT.stopping,
      );
    }
    const transport = ctx.transport();
    if (!transport) {
      updateFeishuOutbox(ctx.db, key, { status: 'failed', partsSent, error: 'transport disconnected' });
      return refused(
        partsSent > 0
          ? `已发出前 ${partsSent}/${parts.length} 段，随后飞书连接断开，剩余部分没有发送。`
          : FEISHU_SEND_TEXT.notConnected,
      );
    }
    const part = parts[i]!;
    const uuid = feishuUuid(input.botId, `outbox:${input.requestId}`, String(i));
    try {
      const { messageId } = await within(
        transport.send({ appId: binding.appId, chatId: binding.chatId, uuid, content: part }),
        ctx.limits.sendMs,
      );
      partsSent += 1;
      updateFeishuOutbox(ctx.db, key, { partsSent });
      if (part.kind === 'markdown') {
        const still = sameActiveBinding(ctx, initialBinding);
        if (still) safeRememberText(ctx, still, messageId, part.markdown);
      }
    } catch (error) {
      const reason = errorMessage(error);
      const rejected = error instanceof FeishuSendRejected ? error : undefined;
      if (rejected) {
        updateFeishuOutbox(ctx.db, key, { status: 'failed', partsSent, error: reason });
        return refused(
          partsSent > 0
            ? `已发出前 ${partsSent}/${parts.length} 段，第 ${partsSent + 1} 段被飞书拒绝，没有发出（${reason}）。`
            : `飞书拒绝了这次发送，没有发出（${reason}）。`,
        );
      }
      updateFeishuOutbox(ctx.db, key, { status: 'unknown', partsSent, error: reason });
      return refused(
        partsSent > 0
          ? `已发出前 ${partsSent}/${parts.length} 段，第 ${partsSent + 1} 段发送结果不确定（不确定是否送达）。请不要自动重发，如需确认请用户查看群消息。`
          : FEISHU_SEND_TEXT.unknownOutcome,
      );
    }
  }

  updateFeishuOutbox(ctx.db, key, { status: 'sent', partsSent });
  if (textParts.length > 0 && imageKey) {
    return { ok: true, message: `已发送到绑定的飞书群（${textParts.length} 段文字和 1 张图片）。` };
  }
  if (imageKey) return { ok: true, message: '已发送图片到绑定的飞书群。' };
  return {
    ok: true,
    message: textParts.length > 1 ? `已发送到绑定的飞书群（共 ${textParts.length} 段）。` : '已发送到绑定的飞书群。',
  };
}
