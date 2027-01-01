import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { EntryRecord } from '@earendil-works/pi-durable';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-queue-hidden-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';

const { createLiveView, isHiddenInternalEntry } = await import('../src/runtime/live-view.js');
const { formatThreadEntry } = await import('../src/runtime/live-view/entries.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const view = createLiveView({
  store: { getBot: () => undefined },
  models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
  threads: { botIdOf: () => undefined },
  memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
  decisionOf: () => undefined,
} as unknown as Parameters<typeof createLiveView>[0]);

const formatDeps = {
  attachmentsFor: () => undefined,
  markAttachmentHidden: () => {},
  decisionOf: () => undefined,
  dispatchToolName: 'assign_task',
};

const conversationView = (items: unknown[]): Parameters<typeof view.liveFrom>[0] =>
  ({
    conversation: { id: 1 },
    entries: [],
    docs: {
      'pi.inbox': { items },
    },
  }) as unknown as Parameters<typeof view.liveFrom>[0];

test('isHiddenInternalEntry matches internal resume and scheduled wake entries only', () => {
  assert.equal(isHiddenInternalEntry({ kind: 'app.approval-resume' }), true);
  assert.equal(isHiddenInternalEntry({ kind: 'app.work-answer' }), true);
  assert.equal(isHiddenInternalEntry({ kind: 'app.secret-answer' }), true);
  assert.equal(isHiddenInternalEntry({ kind: 'app.ext-action-reply' }), true);
  assert.equal(isHiddenInternalEntry({ kind: 'app.scheduled-report', data: { wake: true } }), true);

  assert.equal(isHiddenInternalEntry(undefined), false);
  assert.equal(isHiddenInternalEntry({ kind: 'app.chat' }), false);
  assert.equal(isHiddenInternalEntry({ kind: 'app.bot-message' }), false);
  assert.equal(isHiddenInternalEntry({ kind: 'app.followup-wake' }), false);
  assert.equal(isHiddenInternalEntry({ kind: 'app.webhooks-message' }), false);
  assert.equal(isHiddenInternalEntry({ kind: 'app.scheduled-report', data: { wake: false } }), false);
  assert.equal(isHiddenInternalEntry({ kind: 'app.scheduled-report', data: {} }), false);
});

test('liveFrom filters hidden internal entries out of live.queue while preserving visible queued items', () => {
  const items = [
    {
      id: 1,
      mode: 'steer',
      content: '用户已批准工具调用审批（编号：ap1，工具：bash，能力：shell）。请立即重新调用。',
      entry: { kind: 'app.approval-resume', data: { approvalIds: ['ap1'] } },
    },
    {
      id: 2,
      mode: 'followUp',
      content: '用户已选择「方案 A」。按这个继续，不要再问一遍。',
      entry: { kind: 'app.work-answer', data: { progressId: 'p1', workId: 'dm:1' } },
    },
    {
      id: 3,
      mode: 'followUp',
      content: '用户已安全提供凭据 API_KEY。',
      entry: { kind: 'app.secret-answer', data: { requestId: 'sr1' } },
    },
    {
      id: 4,
      mode: 'followUp',
      content: '扩展动作回执',
      entry: { kind: 'app.ext-action-reply', data: { extId: 'ext-1' } },
    },
    {
      id: 5,
      mode: 'followUp',
      content: '定时任务执行完毕，请查看。',
      entry: { kind: 'app.scheduled-report', data: { wake: true, scheduleId: 's1', runId: 'r1' } },
    },
    {
      id: 6,
      mode: 'followUp',
      content: '用户发的消息',
      entry: { kind: 'app.chat', data: { text: '帮我看下日志', clientSubmissionId: 'cid-6' } },
    },
    {
      id: 7,
      mode: 'followUp',
      content: '[分身 #sa1 完成] 检查完了',
      entry: {
        kind: 'app.bot-message',
        data: { from: 'bot-a', to: 'bot-a', notice: 'subagent-done', text: '[分身 #sa1 完成] 检查完了' },
      },
    },
    {
      id: 8,
      mode: 'followUp',
      content: '跟进提醒触发',
      entry: { kind: 'app.followup-wake', data: { reason: '复查状态' } },
    },
    {
      id: 9,
      mode: 'followUp',
      content: 'Webhook 事件内容',
      entry: { kind: 'app.webhooks-message', data: { summary: '收到 Webhook 事件' } },
    },
    {
      id: 10,
      mode: 'followUp',
      content: '定时报告正文',
      entry: { kind: 'app.scheduled-report', data: { scheduleId: 's2', runId: 'r2', text: '日报' } },
    },
    {
      id: 11,
      mode: 'followUp',
      content: '无 entry 的排队项',
    },
  ];

  const live = view.liveFrom(conversationView(items));
  assert.deepEqual(
    live.queue?.map((q) => ({ id: q.id, clientSubmissionId: q.clientSubmissionId, origin: q.origin, notice: q.notice })),
    [
      { id: '6', clientSubmissionId: 'cid-6', origin: 'user', notice: undefined },
      { id: '7', clientSubmissionId: undefined, origin: 'bot', notice: 'subagent-done' },
      { id: '8', clientSubmissionId: undefined, origin: 'system', notice: undefined },
      { id: '9', clientSubmissionId: undefined, origin: 'system', notice: undefined },
      { id: '10', clientSubmissionId: undefined, origin: 'system', notice: undefined },
      { id: '11', clientSubmissionId: undefined, origin: 'system', notice: undefined },
    ],
  );
});

test('formatThreadEntry hides all 5 hidden internal entry kinds from the transcript', () => {
  const hiddenRecords: Array<Partial<EntryRecord>> = [
    { id: 1 as never, conversationId: 1 as never, kind: 'app.approval-resume', data: { approvalIds: ['ap1'] } },
    { id: 2 as never, conversationId: 1 as never, kind: 'app.work-answer', data: { progressId: 'p1' } },
    { id: 3 as never, conversationId: 1 as never, kind: 'app.secret-answer', data: { requestId: 'sr1' } },
    { id: 4 as never, conversationId: 1 as never, kind: 'app.ext-action-reply', data: { extId: 'ext-1' } },
    {
      id: 5 as never,
      conversationId: 1 as never,
      kind: 'app.scheduled-report',
      data: { wake: true, scheduleId: 's1', runId: 'r1' },
    },
  ];

  for (const record of hiddenRecords) {
    assert.equal(formatThreadEntry(record as EntryRecord, formatDeps), undefined, `${record.kind} must not render`);
  }
});
