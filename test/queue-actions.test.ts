import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
const { LiveDoc, InboxDoc } = await import('@earendil-works/pi-durable');

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-queue-actions-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { queuedAttachments } = await import('../src/runtime/live-view.js');

const bot = platform.store.createBot({ name: 'TestBot' });
platform.store.saveBot({ ...bot, model: { provider: 'nope', modelId: 'nope' } });

const dm = await platform.ensureDmThread(bot.id);
const conversationId = Number(dm.id);
const dmKey = String(dm.id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** Pretend a run is in flight so subsequent inputs queue in InboxDoc. */
const fakeRunning = async (): Promise<void> => {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, conversationId);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, BACKGROUND_CONTEXT);
  assert.equal((await platform.liveState(dmKey)).running, true, 'dm is busy');
};

const clearRunning = async (): Promise<void> => {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, conversationId);
    delete (live as never as { run?: unknown }).run;
  }, BACKGROUND_CONTEXT);
};

const getInboxItems = async (): Promise<any[]> => {
  const inbox = await platform.harnessInstance.snapshot(InboxDoc, conversationId, BACKGROUND_CONTEXT);
  return JSON.parse(JSON.stringify(inbox?.items ?? []));
};

/** Drain all queued items from the conversation. */
async function drainQueue(): Promise<void> {
  const inspection = await platform.harnessInstance.inspect(BACKGROUND_CONTEXT);
  for (const submission of inspection.submissions) {
    if (submission.conversationId !== conversationId || submission.status !== 'queued') continue;
    await platform.harnessInstance.abortSubmission(submission.id, BACKGROUND_CONTEXT, conversationId);
  }
}

beforeEach(async () => {
  await drainQueue();
  await clearRunning();
});

// 1x1 transparent PNG buffer
const dummyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test('editQueueItem removes specified image and updates text and attachments', async () => {
  await fakeRunning();

  // Send a message with 2 images
  const queued = await platform.sendUserMessage({
    botId: bot.id,
    text: '原始文本：看看这两张图',
    files: [
      { name: 'photo1.png', mime: 'image/png', bytes: dummyPng },
      { name: 'photo2.png', mime: 'image/png', bytes: dummyPng },
    ],
  });

  const submissionId = queued.submissionId;
  const itemsBefore = await getInboxItems();
  const itemBefore = itemsBefore.find((i: any) => String(i.id) === submissionId);
  assert.ok(itemBefore, 'queued item should exist in inbox');

  // Verify before edit: has 2 image attachments
  const attsBefore = queuedAttachments(bot.id, itemBefore);
  assert.equal(attsBefore?.length, 2);
  assert.equal(attsBefore[0]?.name, 'photo1.png');
  assert.equal(attsBefore[1]?.name, 'photo2.png');

  // Call editQueueItem removing photo1.png by keepImageUrls (keeping only photo2.png)
  const photo2Url = attsBefore[1]!.url;
  const success = await platform.editQueueItem(dmKey, submissionId, '修改后的文本：只看第二张', {
    keepImageUrls: [photo2Url],
  });
  assert.equal(success, true, 'editQueueItem should succeed');

  const itemsAfter = await getInboxItems();
  const itemAfter = itemsAfter.find((i: any) => String(i.id) === submissionId);
  assert.ok(itemAfter);

  // Check content: only 1 image part remains
  assert.ok(Array.isArray(itemAfter.content));
  const imageParts = (itemAfter.content as any[]).filter((p) => p.type === 'image');
  assert.equal(imageParts.length, 1, 'only one image part should remain in content');

  // Check queuedAttachments: only photo2.png
  const attsAfter = queuedAttachments(bot.id, itemAfter);
  assert.equal(attsAfter?.length, 1);
  assert.equal(attsAfter[0]?.name, 'photo2.png');

  // Check entry data
  assert.equal(itemAfter.entry.data.attachments.length, 1);
  assert.equal(itemAfter.entry.data.attachments[0].name, 'photo2.png');
  assert.match(itemAfter.entry.data.text, /修改后的文本：只看第二张/);
  assert.equal(itemAfter.entry.data.text.includes('图片：'), false);
  assert.equal(itemAfter.entry.data.text.includes('photo1.png'), false);

  await drainQueue();
  await clearRunning();
});

test('editQueueItem removing all images collapses content to plain string', async () => {
  await fakeRunning();

  const queued = await platform.sendUserMessage({
    botId: bot.id,
    text: '带有单张图片的消息',
    files: [{ name: 'single.png', mime: 'image/png', bytes: dummyPng }],
  });

  const submissionId = queued.submissionId;

  // Remove single.png via removeImageNames
  const res = await app.request(`/api/threads/${encodeURIComponent(dmKey)}/queue/${encodeURIComponent(submissionId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: '已删除全部图片',
      removeImageNames: ['single.png'],
    }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean };
  assert.equal(body.ok, true);

  const items = await getInboxItems();
  const item = items.find((i: any) => String(i.id) === submissionId);
  assert.ok(item);
  assert.equal(typeof item.content, 'string', 'content should collapse to string');
  assert.equal(item.content, '已删除全部图片');
  assert.equal(item.entry.data.attachments, undefined);
  assert.equal(queuedAttachments(bot.id, item), undefined);

  await drainQueue();
  await clearRunning();
});

test('editQueueItem removes specified image via removeImageUrls option', async () => {
  await fakeRunning();

  const queued = await platform.sendUserMessage({
    botId: bot.id,
    text: '测试 removeImageUrls',
    files: [
      { name: 'pic_a.png', mime: 'image/png', bytes: dummyPng },
      { name: 'pic_b.png', mime: 'image/png', bytes: dummyPng },
    ],
  });

  const submissionId = queued.submissionId;
  const itemsBefore = await getInboxItems();
  const itemBefore = itemsBefore.find((i: any) => String(i.id) === submissionId);
  const attsBefore = queuedAttachments(bot.id, itemBefore);
  assert.equal(attsBefore?.length, 2);

  const picAUrl = attsBefore[0]!.url;
  const res = await app.request(`/api/threads/${encodeURIComponent(dmKey)}/queue/${encodeURIComponent(submissionId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: '已移除 pic_a',
      removeImageUrls: [picAUrl],
    }),
  });
  assert.equal(res.status, 200);

  const itemsAfter = await getInboxItems();
  const itemAfter = itemsAfter.find((i: any) => String(i.id) === submissionId);
  const attsAfter = queuedAttachments(bot.id, itemAfter);
  assert.equal(attsAfter?.length, 1);
  assert.equal(attsAfter[0]?.name, 'pic_b.png');
  assert.equal(itemAfter.entry.data.text, '已移除 pic_a');
  assert.equal(itemAfter.entry.data.text.includes('pic_a.png'), false);
  assert.equal(itemAfter.entry.data.text.includes('pic_b.png'), false);

  await drainQueue();
  await clearRunning();
});

test('interruptQueueItem halts in-flight run and prioritizes target queued item', async () => {
  await fakeRunning();

  // Queue item 1
  const q1 = await platform.sendUserMessage({ botId: bot.id, text: '第一条排队消息' });
  // Queue item 2
  const q2 = await platform.sendUserMessage({ botId: bot.id, text: '第二条排队消息（将被打断并提至最前）' });
  // Queue item 3
  const q3 = await platform.sendUserMessage({ botId: bot.id, text: '第三条排队消息' });

  const itemsBefore = await getInboxItems();
  assert.equal(itemsBefore.length, 3);
  assert.equal(String(itemsBefore[0].id), q1.submissionId);
  assert.equal(String(itemsBefore[1].id), q2.submissionId);
  assert.equal(String(itemsBefore[2].id), q3.submissionId);

  // Call interrupt on item 2 via HTTP endpoint
  const res = await app.request(
    `/api/threads/${encodeURIComponent(dmKey)}/queue/${encodeURIComponent(q2.submissionId)}/interrupt`,
    { method: 'POST' },
  );
  assert.equal(res.status, 200);
  const resBody = (await res.json()) as { ok: boolean };
  assert.equal(resBody.ok, true);

  // In-flight run was aborted by interruptQueueItem; since fakeRunning's phantom run was aborted,
  // the target item (q2) was submitted with followUp, and q1 and q3 re-submitted behind it.
  const itemsAfter = await getInboxItems();
  // Items in inbox are now [q2_replayed, q1_replayed, q3_replayed] (or q2 placed if started)
  // Let's verify the order of text in the inbox items:
  const texts = itemsAfter.map((i: any) => i.entry?.data?.text || i.content?.[0]?.text || i.content);
  assert.match(texts[0], /第二条排队消息/);
  assert.match(texts[1], /第一条排队消息/);
  assert.match(texts[2], /第三条排队消息/);

  await drainQueue();
  await clearRunning();
});

test('interruptQueueItem returns false for non-existent submissionId', async () => {
  await fakeRunning();
  const success = await platform.interruptQueueItem(dmKey, 'non-existent-id-999');
  assert.equal(success, false);
  await clearRunning();
});

test('POST /api/bots/:id/messages persists clientSubmissionId and projects it on liveState.queue', async () => {
  await fakeRunning();

  const firstRes = await app.request(`/api/bots/${encodeURIComponent(bot.id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: '检查日志',
      mode: 'followUp',
      threadId: dmKey,
      clientSubmissionId: 'cid-log-1',
    }),
  });
  assert.equal(firstRes.status, 200);

  const secondRes = await app.request(`/api/bots/${encodeURIComponent(bot.id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: '检查日志并总结',
      mode: 'followUp',
      threadId: dmKey,
      clientSubmissionId: 'cid-log-2',
    }),
  });
  assert.equal(secondRes.status, 200);

  const live = await platform.liveState(dmKey);
  assert.deepEqual(
    live.queue?.map((q) => ({ text: q.text, clientSubmissionId: q.clientSubmissionId })),
    [
      { text: '检查日志', clientSubmissionId: 'cid-log-1' },
      { text: '检查日志并总结', clientSubmissionId: 'cid-log-2' },
    ],
  );

  await drainQueue();
  await clearRunning();
});
