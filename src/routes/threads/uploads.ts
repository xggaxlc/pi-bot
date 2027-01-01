import fs from 'node:fs';
import { Readable } from 'node:stream';
import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  AttachmentError,
  AttachmentQuotaError,
  buildUploadContentDisposition,
  deleteStagedUpload,
  isValidStageId,
  parseByteRange,
  resolveUpload,
  stageUploadStream,
  uploadContentType,
} from '../../media/inbound-attachments.js';
import type { DomainStore } from '../../domain/store.js';
import { NoModelConfiguredError, SubscriptionUnavailableError } from '../../runtime/models.js';
import {
  InvalidMessageReplyError,
  ThreadBotMismatchError,
  type ConversationService,
} from '../../runtime/conversation-service.js';
import { createLogger } from '../../log.js';
import { parseJsonBody } from '../http.js';
import { sendMessageSchema } from './schemas.js';

const log = createLogger('thread-uploads');

export interface ThreadUploadsRouteDeps {
  readonly store: Pick<DomainStore, 'getBot' | 'listBots'>;
  finalizeUserMessageCards(conversationId: string, submissionId: string): Promise<number>;
  sendUserMessage: ConversationService['sendUserMessage'];
}

export function registerThreadUploads(app: Hono, platform: ThreadUploadsRouteDeps): void {
  /** A saved paste or attachment. Names are basenames; the directory is the bot's uploads folder. */
  app.get('/api/bots/:id/uploads/:name', async (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    const name = c.req.param('name');
    const requestedFilename = c.req.query('filename');
    const file = resolveUpload(botId, name);
    if (!file) return c.json({ error: '文件不存在' }, 404);
    try {
      const stat = await fs.promises.stat(file);
      if (!stat.isFile()) return c.json({ error: '文件不存在' }, 404);
      const totalSize = stat.size;
      const contentType = uploadContentType(name);
      // Images stay `inline` — an <img> pointing here must render. Videos stay `inline` when played
      // directly in <video> (no `?filename=` download query), and switch to `attachment` when downloaded
      // with `?filename=`. Everything else is served as an attachment with `nosniff` and
      // `Content-Security-Policy: sandbox` as defense-in-depth so a browser can never execute scripts
      // (such as `.html` or `.svg` served as `text/plain; charset=utf-8`) in the app's own origin.
      const isImage = contentType.startsWith('image/');
      const isVideo = contentType.startsWith('video/');
      const inline = isImage || (isVideo && !requestedFilename);
      const etag = `W/"${totalSize}-${Math.trunc(stat.mtimeMs)}"`;
      const cacheControl = 'private, max-age=3600';
      const headers: Record<string, string> = {
        'Content-Type': contentType,
        'Content-Disposition': buildUploadContentDisposition(name, { inline, requestedFilename }),
        'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
        ETag: etag,
      };
      if (!isImage && !isVideo) {
        headers['Content-Security-Policy'] = 'sandbox';
      }

      const rangeHeader = c.req.header('range');
      const ifNoneMatch = c.req.header('if-none-match');
      if (
        !rangeHeader &&
        ifNoneMatch &&
        ifNoneMatch
          .split(',')
          .some((tag) => {
            const trimmed = tag.trim();
            return trimmed === '*' || trimmed === etag || (etag.startsWith('W/') && trimmed === etag.slice(2));
          })
      ) {
        return new Response(null, {
          status: 304,
          headers: {
            'Cache-Control': cacheControl,
            ETag: etag,
          },
        });
      }

      const isHead = c.req.method === 'HEAD';
      const range = parseByteRange(rangeHeader, totalSize);
      if (range.kind === 'unsatisfiable') {
        headers['Content-Range'] = `bytes */${totalSize}`;
        return new Response(null, { status: 416, headers });
      }
      if (range.kind === 'partial') {
        const length = range.end - range.start + 1;
        headers['Content-Range'] = `bytes ${range.start}-${range.end}/${totalSize}`;
        headers['Content-Length'] = String(length);
        if (isHead) return new Response(null, { status: 206, headers });
        const stream = fs.createReadStream(file, { start: range.start, end: range.end });
        return new Response(Readable.toWeb(stream) as ReadableStream, { status: 206, headers });
      }

      headers['Content-Length'] = String(totalSize);
      if (isHead || totalSize === 0) {
        return new Response(isHead ? null : new Uint8Array(0), { status: 200, headers });
      }
      const stream = fs.createReadStream(file);
      return new Response(Readable.toWeb(stream) as ReadableStream, { status: 200, headers });
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        return c.json({ error: '文件不存在' }, 404);
      }
      throw err;
    }
  });

  /** Stream one inbound attachment into `.staging/` without buffering large payloads in RAM. */
  app.post('/api/bots/:id/uploads/stage', async (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    const rawHeaderName = c.req.header('x-upload-filename');
    let name = c.req.query('filename') ?? 'file';
    if (rawHeaderName !== undefined) {
      try {
        name = decodeURIComponent(rawHeaderName);
      } catch {
        return c.json({ error: '文件名编码无效', code: 'invalid_filename' }, 400);
      }
    }
    const mime = c.req.header('x-upload-mime') ?? '';
    const rawLength = c.req.header('content-length');
    const parsedLength = rawLength !== undefined && rawLength.trim() !== '' ? Number(rawLength) : undefined;
    const contentLength = parsedLength !== undefined && Number.isFinite(parsedLength) ? parsedLength : undefined;

    try {
      const staged = await stageUploadStream({
        botId,
        name: name || 'file',
        mime,
        contentLength,
        stream: c.req.raw.body,
        botIds: () => platform.store.listBots().map((b) => b.id),
      });
      return c.json({
        stageId: staged.stageId,
        name: staged.name,
        kind: staged.kind,
        mime: staged.mime,
        bytes: staged.bytes,
      });
    } catch (error) {
      if (error instanceof AttachmentQuotaError) {
        return c.json({ error: error.message, code: error.code }, 507);
      }
      if (error instanceof AttachmentError) {
        return c.json({ error: error.message, code: 'attachment_error' }, 400);
      }
      throw error;
    }
  });

  app.delete('/api/bots/:id/uploads/stage/:stageId', async (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    const stageId = c.req.param('stageId');
    if (!isValidStageId(stageId)) {
      return c.json({ error: '无效的暂存标识', code: 'invalid_stage_id' }, 400);
    }
    if (!deleteStagedUpload(botId, stageId)) {
      return c.json({ error: '暂存文件不存在或不属于当前 Bot', code: 'staged_not_found' }, 404);
    }
    return c.json({ ok: true });
  });

  /** Submit user input. Returns immediately: the answer arrives through `/api/events`. */
  app.post('/api/bots/:id/messages', async (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    try {
      const body = await parseJsonBody(c, sendMessageSchema);
      const text = body.text ?? '';
      const stagedUploads = body.stagedUploads ?? [];
      const existingAttachments = body.existingAttachments ?? [];
      if (!text.trim() && stagedUploads.length === 0 && existingAttachments.length === 0) {
        return c.json({ error: '请输入文字或添加文件' }, 400);
      }
      const result = await platform.sendUserMessage({
        botId,
        text,
        mode: body.mode,
        threadId: body.threadId,
        stagedUploads,
        existingAttachments,
        replyToEntryId: body.replyToEntryId,
        clientSubmissionId: body.clientSubmissionId,
      });
      // D239：用户自己发了消息时关决定卡；D259：若正在等待答复，则优先处理这句新消息。
      // 系统注入 / 审批恢复 / 定时任务的输入不走这条路由，所以不会误关。失败已在里面只记 warn，不影响发送结果。
      await platform.finalizeUserMessageCards(result.conversationId, result.submissionId);
      return c.json(result);
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      const message = error instanceof Error ? error.message : String(error);
      // G-14（D152）：没配模型是一个能照做的状态，不是内部错误——400 + 错误码，前端按码引导去设置。
      if (error instanceof InvalidMessageReplyError) return c.json({ error: message, code: 'invalid_reply' }, 400);
      if (error instanceof ThreadBotMismatchError) return c.json({ error: message, code: 'thread_bot_mismatch' }, 400);
      if (error instanceof NoModelConfiguredError) return c.json({ error: message, code: error.code }, 400);
      if (error instanceof SubscriptionUnavailableError) return c.json({ error: message, code: error.code }, 409);
      if (error instanceof AttachmentError) return c.json({ error: message }, 400);
      log.error(`发送消息失败 (bot=${botId})`, error);
      return c.json({ error: '发送消息失败，请稍后重试' }, 500);
    }
  });
}
