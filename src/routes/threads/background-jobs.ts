import type { Hono } from 'hono';
import type { BackgroundJobStatus } from '../../contracts/background-jobs.js';
import { toBackgroundJobView, type BackgroundJobService } from '../../runtime/background-jobs.js';

export interface ThreadBackgroundJobsRouteDeps {
  readonly backgroundJobs: Pick<
    BackgroundJobService,
    'listJobs' | 'listVisibleJobsForConversation' | 'readLogs' | 'stopJob'
  >;
}

function isValidConversationId(conversationId: string): boolean {
  return /^[1-9]\d*$/.test(conversationId) && Number.isSafeInteger(Number(conversationId));
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
}

export function registerThreadBackgroundJobs(app: Hono, platform: ThreadBackgroundJobsRouteDeps): void {
  app.get('/api/threads/:conversationId/bg-jobs', (c) => {
    const conversationId = c.req.param('conversationId');
    if (!isValidConversationId(conversationId)) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const rawStatus = c.req.query('status');
    let status: BackgroundJobStatus | 'active' | 'all' = 'all';
    if (rawStatus !== undefined && rawStatus !== '') {
      if (
        rawStatus === 'running' ||
        rawStatus === 'completed' ||
        rawStatus === 'failed' ||
        rawStatus === 'timeout' ||
        rawStatus === 'cancelled' ||
        rawStatus === 'interrupted' ||
        rawStatus === 'active' ||
        rawStatus === 'all'
      ) {
        status = rawStatus;
      } else {
        return c.json({ error: `无效的后台命令状态：${rawStatus}`, code: 'invalid_status' }, 400);
      }
    }
    const jobs =
      status === 'all'
        ? platform.backgroundJobs.listVisibleJobsForConversation(conversationId)
        : platform.backgroundJobs.listJobs({ conversationId, status, limit: 50 }).map(toBackgroundJobView);
    return c.json({ jobs });
  });

  app.get('/api/threads/:conversationId/bg-jobs/:jobId/logs', (c) => {
    const conversationId = c.req.param('conversationId');
    if (!isValidConversationId(conversationId)) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const jobId = c.req.param('jobId');
    const offsetBytes = parseOptionalInt(c.req.query('offsetBytes'));
    const maxBytes = parseOptionalInt(c.req.query('maxBytes'));
    const tailLines = parseOptionalInt(c.req.query('tailLines'));
    const tailParam = c.req.query('tail');
    const tail = tailParam === '1' || tailParam === 'true' ? true : tailParam === '0' || tailParam === 'false' ? false : undefined;

    const result = platform.backgroundJobs.readLogs({
      id: jobId,
      conversationId,
      offsetBytes,
      maxBytes,
      tail,
      tailLines,
    });
    if (result.ok === false) {
      return c.json({ error: result.message, code: result.code }, 404);
    }
    return c.json(result.logs);
  });

  app.post('/api/threads/:conversationId/bg-jobs/:jobId/stop', async (c) => {
    const conversationId = c.req.param('conversationId');
    if (!isValidConversationId(conversationId)) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const jobId = c.req.param('jobId');
    const result = await platform.backgroundJobs.stopJob({
      id: jobId,
      conversationId,
      reason: '用户在界面手动终止',
    });
    if (result.ok === false) {
      const status = result.code === 'not_found' ? 404 : result.code === 'not_running' ? 409 : 400;
      return c.json({ error: result.message, code: result.code }, status);
    }
    const jobs = platform.backgroundJobs.listVisibleJobsForConversation(conversationId);
    return c.json({ ok: true, job: toBackgroundJobView(result.job), jobs });
  });
}
