import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { AttachmentError } from '../../media/inbound-attachments.js';
import { InvalidMessageReplyError, type ConversationService } from '../../runtime/conversation-service.js';
import { NoModelConfiguredError, SubscriptionUnavailableError } from '../../runtime/models.js';
import type { UploadsService } from '../../runtime/uploads-service.js';
import { parseJsonBody } from '../http.js';
import { editQueueItemSchema, reinsertQueueItemSchema } from './schemas.js';

export interface ThreadQueueRouteDeps {
  abortThread(conversationId: string): Promise<void>;
  beginEditQueueItem: ConversationService['beginEditQueueItem'];
  cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean>;
  clearQueueEditDraft(conversationId: string): Promise<boolean>;
  deleteAttachment: UploadsService['deleteAttachment'];
  editQueueItem: ConversationService['editQueueItem'];
  interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean>;
  reinsertQueueItem: ConversationService['reinsertQueueItem'];
  steerQueueItem(conversationId: string, submissionId: string): Promise<boolean>;
}

export function registerThreadQueue(app: Hono, platform: ThreadQueueRouteDeps): void {
  app.post('/api/threads/:conversationId/abort', async (c) => {
    await platform.abortThread(c.req.param('conversationId'));
    return c.json({ ok: true });
  });

  app.post('/api/threads/:conversationId/queue/:submissionId/steer', async (c) => {
    const conversationId = c.req.param('conversationId');
    const submissionId = c.req.param('submissionId');
    const success = await platform.steerQueueItem(conversationId, submissionId);
    return c.json({ ok: success });
  });

  app.post('/api/threads/:conversationId/queue/:submissionId/interrupt', async (c) => {
    const conversationId = c.req.param('conversationId');
    const submissionId = c.req.param('submissionId');
    const success = await platform.interruptQueueItem(conversationId, submissionId);
    return c.json({ ok: success });
  });

  app.post('/api/threads/:conversationId/queue/:submissionId/begin-edit', async (c) => {
    const conversationId = c.req.param('conversationId');
    const submissionId = c.req.param('submissionId');
    const result = await platform.beginEditQueueItem(conversationId, submissionId);
    return c.json(result);
  });

  app.post('/api/threads/:conversationId/queue/reinsert', async (c) => {
    const conversationId = c.req.param('conversationId');
    try {
      const body = await parseJsonBody(c, reinsertQueueItemSchema);
      const text = body.text ?? '';
      const existingAttachments = body.existingAttachments ?? [];
      const stagedUploads = body.stagedUploads ?? [];
      if (!text.trim() && existingAttachments.length === 0 && stagedUploads.length === 0) {
        return c.json({ error: '请输入文字或添加文件' }, 400);
      }
      const result = await platform.reinsertQueueItem({
        conversationId,
        text,
        mode: body.mode,
        existingAttachments,
        stagedUploads,
        replyToEntryId: body.replyToEntryId,
        anchor: body.anchor,
        onlyIfBusy: body.onlyIfBusy,
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof InvalidMessageReplyError) return c.json({ error: message, code: 'invalid_reply' }, 400);
      if (error instanceof NoModelConfiguredError) return c.json({ error: message, code: error.code }, 400);
      if (error instanceof SubscriptionUnavailableError) return c.json({ error: message, code: error.code }, 409);
      return c.json({ error: message }, error instanceof AttachmentError ? 400 : 500);
    }
  });

  app.patch('/api/threads/:conversationId/queue/:submissionId', async (c) => {
    const body = await parseJsonBody(c, editQueueItemSchema);
    if (!body.text?.trim()) return c.json({ error: 'text 不能为空' }, 400);
    const success = await platform.editQueueItem(
      c.req.param('conversationId'),
      c.req.param('submissionId'),
      body.text,
      {
        removeImageNames: body.removeImageNames,
        removeImageUrls: body.removeImageUrls,
        keepImageUrls: body.keepImageUrls,
      },
    );
    return c.json({ ok: success });
  });

  /**
   * 清掉「编辑中的排队消息」服务端留底（N1）：用户选了「保留在输入框」或「放弃」之后，这条消息不再属于
   * 队列，下一次打开会话不该再被恢复一次。放在 `:submissionId` 之前：`edit-draft` 是固定路径段。
   */
  app.delete('/api/threads/:conversationId/queue/edit-draft', async (c) => {
    const cleared = await platform.clearQueueEditDraft(c.req.param('conversationId'));
    return c.json({ ok: true, cleared });
  });

  app.delete('/api/threads/:conversationId/queue/:submissionId', async (c) => {
    const conversationId = c.req.param('conversationId');
    const submissionId = c.req.param('submissionId');
    const success = await platform.cancelQueueItem(conversationId, submissionId);
    return c.json({ ok: success });
  });

  /**
   * Delete one attachment of one `send_file` delivery (D115).
   *
   * A sub-resource of an entry rather than a field on the message endpoint: the thing being named is exactly one
   * attachment of one immutable entry, and `DELETE` on that path says so without a body. The index is the position
   * in the entry's **own** `data.attachments` (stable — entries never renumber), so a client never has to send the
   * stored name, and a stale index can only ever be refused (400), never hit a different file.
   */
  app.delete('/api/threads/:conversationId/entries/:entryId/attachments/:index', async (c) => {
    const conversationId = c.req.param('conversationId');
    const entryId = c.req.param('entryId');
    const rawIndex = c.req.param('index');
    const index = Number(rawIndex);
    if (!Number.isSafeInteger(Number(conversationId)) || Number(conversationId) <= 0) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    if (!Number.isSafeInteger(Number(entryId)) || Number(entryId) <= 0) {
      return c.json({ error: `条目 id 必须是正整数：${entryId}`, code: 'invalid_entry' }, 400);
    }
    if (!Number.isSafeInteger(index) || index < 0) {
      return c.json({ error: `附件序号必须是非负整数：${rawIndex}`, code: 'invalid_index' }, 400);
    }
    const result = await platform.deleteAttachment({ conversationId, entryId, index });
    if (result.ok) return c.json(result);
    // 4xx for anything the caller can fix, 5xx only when the transcript write itself failed.
    const status =
      result.code === 'conversation_not_found' || result.code === 'entry_not_found'
        ? 404
        : result.code === 'foreign_attachment'
          ? 403
          : result.code === 'write_failed'
            ? 500
            : 400;
    return c.json({ error: result.message, code: result.code }, status);
  });

}
