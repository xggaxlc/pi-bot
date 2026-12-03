import './helpers/hermetic-models.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { LiveDoc, InboxDoc } = await import('@earendil-works/pi-durable');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-queue-composer-edit-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { queuedAllAttachments, queuedAttachments } = await import('../src/runtime/live-view.js');
const { isBlobPreviewUrl, pendingFromExistingAttachment } = await importWeb<
  typeof import('../web/src/lib/attachmentQueue.js')
>('lib/attachmentQueue');
const { PendingAttachmentList, buildPendingLightboxImages } = await importWeb<
  typeof import('../web/src/features/chat/PendingAttachmentList.js')
>('features/chat/PendingAttachmentList');
const { QueueEditBanner } = await importWeb<
  typeof import('../web/src/features/chat/area/QueueEditBanner.js')
>('features/chat/area/QueueEditBanner');
const { QueueEditIdleDialog } = await importWeb<
  typeof import('../web/src/features/dialogs/QueueEditIdleDialog.js')
>('features/dialogs/QueueEditIdleDialog');
const { QueuedMessageRow } = await importWeb<
  typeof import('../web/src/features/chat/QueuedMessageRow.js')
>('features/chat/QueuedMessageRow');
const { ComposerActionButtons } = await importWeb<
  typeof import('../web/src/features/chat/composer/ComposerActionButtons.js')
>('features/chat/composer/ComposerActionButtons');
const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

const dummyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

await platform.ready;

const bot = platform.store.createBot({ name: 'QueueEditPiBot', model: { provider: 'pi-test', modelId: 'test-plain' } });
const otherBot = platform.store.createBot({ name: 'OtherBot', model: { provider: 'pi-test', modelId: 'test-plain' } });
const dm = await platform.ensureDmThread(bot.id);
const conversationId = Number(dm.id);
const dmKey = String(dm.id);

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function apiJson(
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const res = await app.request(urlPath, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function stageFile(targetBotId: string, filename: string, mime: string, bytes: Buffer): Promise<string> {
  const res = await app.request(`/api/bots/${encodeURIComponent(targetBotId)}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': encodeURIComponent(filename),
      'x-upload-mime': mime,
    },
    body: new Uint8Array(bytes),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { stageId: string };
  return body.stageId;
}

const fakeRunning = async (): Promise<void> => {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, conversationId);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, BACKGROUND_CONTEXT);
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

async function drainQueue(): Promise<void> {
  const inspection = await platform.harnessInstance.inspect(BACKGROUND_CONTEXT);
  for (const submission of inspection.submissions) {
    if (submission.conversationId !== conversationId || submission.status !== 'queued') continue;
    await platform.harnessInstance.abortSubmission(submission.id, BACKGROUND_CONTEXT, conversationId);
  }
  await platform.harnessInstance.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, conversationId);
    inbox.items.splice(0, inbox.items.length);
  }, BACKGROUND_CONTEXT);
}

beforeEach(async () => {
  await drainQueue();
  await clearRunning();
});

async function waitFor<T>(
  fn: () => Promise<T | false | undefined> | T | false | undefined,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

async function waitForThread(
  cid: string,
  predicate: (data: any) => boolean,
  timeoutMs = 15_000,
): Promise<any> {
  let lastData: any;
  try {
    return await waitFor(
      async () => {
        const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
        lastData = res.data;
        return predicate(lastData) ? lastData : false;
      },
      `thread ${cid}`,
      timeoutMs,
    );
  } catch {
    throw new Error(
      `waitForThread timed out for ${cid}; live=${JSON.stringify(lastData?.live)} entries=${JSON.stringify(lastData?.entries?.slice(-4))}`,
    );
  }
}

async function setupAcpBot(agentId: string, name: string): Promise<{ botId: string; cid: string }> {
  const putRes = await apiJson('PUT', `/api/acp/${encodeURIComponent(agentId)}`, {
    name: `Agent ${agentId}`,
    description: 'Fake ACP Agent',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putRes.status, 200);

  const createRes = await apiJson('POST', '/api/bots', {
    name,
    acpAgentId: agentId,
  });
  assert.equal(createRes.status, 200);
  const botId = createRes.data.id as string;
  const acpDm = await platform.ensureDmThread(botId);
  return { botId, cid: String(acpDm.id) };
}

test('Pi 队列：begin-edit 原子撤出并返回完整附件与锚点，reinsert 支持混排新旧图片并插回原队列位置', async () => {
  const seedReplyEntry = await dm.submit(
    { type: 'write', entry: { kind: 'app.acp-reply', data: { text: '原Bot回复内容', at: Date.now() } } },
    BACKGROUND_CONTEXT,
  );
  const replyEntryId = String((await seedReplyEntry.status(BACKGROUND_CONTEXT)).entry!);

  await fakeRunning();

  const q1 = await platform.sendUserMessage({ botId: bot.id, threadId: dmKey, text: '第一条消息' });
  const q2 = await platform.sendUserMessage({
    botId: bot.id,
    threadId: dmKey,
    text: '第二条带图和文档',
    mode: 'steer',
    replyToEntryId: replyEntryId,
    files: [
      { name: 'old.png', mime: 'image/png', bytes: dummyPng },
      { name: 'notes.txt', mime: 'text/plain', bytes: Buffer.from('hello notes', 'utf8') },
    ],
  });
  const q3 = await platform.sendUserMessage({ botId: bot.id, threadId: dmKey, text: '第三条消息' });

  const beginRes = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/${encodeURIComponent(q2.submissionId)}/begin-edit`,
  );
  assert.equal(beginRes.status, 200);
  assert.equal(beginRes.data.ok, true);
  assert.equal(beginRes.data.item.text, '第二条带图和文档');
  assert.equal(beginRes.data.item.mode, 'steer');
  assert.equal(beginRes.data.item.reply?.entryId, replyEntryId);
  assert.equal(beginRes.data.item.attachments?.length, 2, 'begin-edit 必须保留图片和非图片文件');
  assert.equal(beginRes.data.item.attachments[0].name, 'old.png');
  assert.equal(beginRes.data.item.attachments[1].name, 'notes.txt');
  assert.deepEqual(beginRes.data.item.anchor, {
    leadingIds: [q1.submissionId],
    trailingIds: [q3.submissionId],
  });

  // 撤出后立刻不在队列中，仅剩 Q1, Q3
  const itemsAfterPop = await getInboxItems();
  assert.deepEqual(
    itemsAfterPop.map((i) => String(i.id)),
    [q1.submissionId, q3.submissionId],
  );

  // 对已被撤出的同一条重复 begin-edit 返回 not_found / already_placed，不会重复弹出
  const duplicateBegin = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/${encodeURIComponent(q2.submissionId)}/begin-edit`,
  );
  assert.equal(duplicateBegin.status, 200);
  assert.equal(duplicateBegin.data.ok, false);

  // 编辑期间新上传一张图，保留 old.png，丢弃 notes.txt，插回原队列位置（Q1 和 Q3 之间）
  const newStageId = await stageFile(bot.id, 'added.png', 'image/png', dummyPng);
  const reinsertRes = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/reinsert`,
    {
      text: '第二条已编辑并加图',
      mode: beginRes.data.item.mode,
      existingAttachments: [beginRes.data.item.attachments[0]],
      stagedUploads: [newStageId],
      replyToEntryId: beginRes.data.item.reply.entryId,
      anchor: beginRes.data.item.anchor,
    },
  );
  assert.equal(reinsertRes.status, 200);
  assert.equal(reinsertRes.data.ok, true);
  assert.equal(reinsertRes.data.state, 'queued');

  const itemsAfterReinsert = await getInboxItems();
  assert.equal(itemsAfterReinsert.length, 3);
  const texts = itemsAfterReinsert.map((i) => i.entry?.data?.text);
  assert.deepEqual(texts, ['第一条消息', '第二条已编辑并加图', '第三条消息']);

  const reinserted = itemsAfterReinsert[1]!;
  assert.equal(reinserted.mode, 'steer');
  assert.equal(reinserted.entry.data.reply?.entryId, replyEntryId);
  const atts = queuedAllAttachments(bot.id, reinserted);
  assert.equal(atts?.length, 2);
  assert.deepEqual(
    atts?.map((a) => a.name),
    ['old.png', 'added.png'],
  );
  assert.equal(queuedAttachments(bot.id, reinserted)?.length, 2);
});

test('Pi 队列：编辑期间前序任务完成只剩后继+新排队消息时，仍插回后继之前；空闲时 onlyIfBusy 拒绝、保存则直接发送', async () => {
  await fakeRunning();

  const q1 = await platform.sendUserMessage({ botId: bot.id, threadId: dmKey, text: '前序 Q1' });
  const q2 = await platform.sendUserMessage({ botId: bot.id, threadId: dmKey, text: '编辑中 Q2' });
  await platform.sendUserMessage({ botId: bot.id, threadId: dmKey, text: '后继 Q3' });

  const beginRes = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/${encodeURIComponent(q2.submissionId)}/begin-edit`,
  );
  assert.equal(beginRes.data.ok, true);

  // 模拟编辑期间 Q1 已被消费，同时有新消息 Q4 入队
  await platform.cancelQueueItem(dmKey, q1.submissionId);
  await platform.sendUserMessage({ botId: bot.id, threadId: dmKey, text: '新到 Q4' });

  const reinsertWhileBusy = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/reinsert`,
    {
      text: 'Q2 回到 Q3 之前',
      mode: 'followUp',
      anchor: beginRes.data.item.anchor,
    },
  );
  assert.equal(reinsertWhileBusy.status, 200);
  assert.equal(reinsertWhileBusy.data.state, 'queued');

  const itemsMid = await getInboxItems();
  assert.deepEqual(
    itemsMid.map((i) => i.entry?.data?.text),
    ['Q2 回到 Q3 之前', '后继 Q3', '新到 Q4'],
  );

  // 清空队列与运行态模拟「编辑期间 Bot 已变空闲」
  await drainQueue();
  await clearRunning();

  // 1) 取消编辑带 onlyIfBusy: true → 拒绝自动发送，返回 idle_rejected
  const cancelWhenIdle = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/reinsert`,
    {
      text: '空闲时取消不应自动发出',
      mode: 'followUp',
      anchor: beginRes.data.item.anchor,
      onlyIfBusy: true,
    },
  );
  assert.equal(cancelWhenIdle.status, 200);
  assert.equal(cancelWhenIdle.data.ok, true);
  assert.equal(cancelWhenIdle.data.state, 'idle_rejected');

  // 2) 确认发送（不带 onlyIfBusy）→ 直接发出并返回 state: 'started'
  const stageId = await stageFile(bot.id, 'idle-send.png', 'image/png', dummyPng);
  const sendWhenIdle = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/reinsert`,
    {
      text: '空闲后确认发送',
      mode: 'followUp',
      stagedUploads: [stageId],
      anchor: beginRes.data.item.anchor,
    },
  );
  assert.equal(sendWhenIdle.status, 200);
  assert.equal(sendWhenIdle.data.ok, true);
  assert.equal(sendWhenIdle.data.state, 'started');
  assert.ok(sendWhenIdle.data.submissionId);

  // 等刚触发的测试运行（baseUrl=127.0.0.1:9 快速失败）收尾后清理
  await waitForThread(dmKey, (d) => !d?.live?.running);
});

test('Pi 队列安全与边界：禁止引用其他 Bot 附件、禁止编辑 bot/system 消息、waitingForUser 时不误关决定卡', async () => {
  await fakeRunning();

  // 其他 Bot 上传一张图
  const otherMsg = await platform.sendUserMessage({
    botId: otherBot.id,
    text: 'other bot image',
    files: [{ name: 'secret.png', mime: 'image/png', bytes: dummyPng }],
  });
  assert.ok(otherMsg.submissionId);
  const otherConvId = Number((await platform.ensureDmThread(otherBot.id)).id);
  const otherEntries = await platform.transcript(String(otherConvId));
  const otherUrl = otherEntries.find((e) => e.attachments?.length)?.attachments?.[0]?.url;
  assert.ok(otherUrl);

  const crossBotRes = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/reinsert`,
    {
      text: '试图跨 Bot 引用附件',
      existingAttachments: [{ name: 'secret.png', kind: 'image', url: otherUrl }],
    },
  );
  assert.equal(crossBotRes.status, 400);
  assert.match(String(crossBotRes.data.error), /不属于当前 Bot/);

  // 注入一条 bot-message 排队项，begin-edit 必须返回 not_editable 且不从队列删除
  const botMsgSub = await dm.submit(
    {
      type: 'input',
      content: '来自同事的传话',
      whenBusy: 'followUp',
      entry: { kind: 'app.bot-message', data: { from: otherBot.id, to: bot.id, text: '来自同事的传话' } },
    },
    BACKGROUND_CONTEXT,
  );
  const botMsgId = String(botMsgSub.id);
  const notEditableRes = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/${encodeURIComponent(botMsgId)}/begin-edit`,
  );
  assert.equal(notEditableRes.status, 200);
  assert.equal(notEditableRes.data.ok, false);
  assert.equal(notEditableRes.data.reason, 'not_editable');
  assert.equal((await getInboxItems()).some((i) => String(i.id) === botMsgId), true);

  // 打开一张待处理决定卡，reinsertQueueItem 不得关闭它
  const createdCard = await platform.reportToUser(
    {
      fromBotId: bot.id,
      conversationId: dmKey,
      text: '请确认？',
      kind: 'decision',
      options: [{ label: 'A' }, { label: 'B' }],
    },
    { now: Date.now() },
  );
  assert.equal(createdCard.ok, true);

  const reinsertDuringCard = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/reinsert`,
    { text: '修改排队消息不影响决定卡', mode: 'followUp' },
  );
  assert.equal(reinsertDuringCard.status, 200);
  assert.equal(reinsertDuringCard.data.state, 'queued');
  assert.equal(
    platform.db.hasOpenDmDecisionOnConversation(dmKey),
    true,
    'reinsertQueueItem 不得触发 finalizeUserMessageCards 误关待处理决定卡',
  );
});

test('POST /api/bots/:id/messages 支持 existingAttachments（编辑期间空闲后用户选「保留在输入框」再发出）', async () => {
  await fakeRunning();
  const q1 = await platform.sendUserMessage({
    botId: bot.id,
    threadId: dmKey,
    text: '待保留的消息',
    files: [{ name: 'keep-later.png', mime: 'image/png', bytes: dummyPng }],
  });
  const beginRes = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(dmKey)}/queue/${encodeURIComponent(q1.submissionId)}/begin-edit`,
  );
  assert.equal(beginRes.data.ok, true);
  await clearRunning();

  const newStage = await stageFile(bot.id, 'extra.png', 'image/png', dummyPng);
  const sendRes = await apiJson('POST', `/api/bots/${encodeURIComponent(bot.id)}/messages`, {
    text: '用户保留后补充发送',
    threadId: dmKey,
    existingAttachments: beginRes.data.item.attachments,
    stagedUploads: [newStage],
  });
  assert.equal(sendRes.status, 200);
  assert.ok(sendRes.data.submissionId);

  const view = await waitForThread(dmKey, (d) => !d?.live?.running);
  const userEntry = view.entries.find((e: any) => e.role === 'user' && String(e.text).includes('用户保留后补充发送'));
  assert.ok(userEntry);
  assert.deepEqual(
    userEntry.attachments?.map((a: any) => a.name),
    ['keep-later.png', 'extra.png'],
  );
});

test('ACP 队列：begin-edit 撤出后加图再 reinsert 回到原位置并按原序执行，空闲时 onlyIfBusy 拒绝', async () => {
  const { botId, cid } = await setupAcpBot('fake-q-composer-edit', 'ACP输入框重排编辑');

  const t1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'DELAY_MS:1500 ACP_TURN_1',
  });
  assert.equal(t1.status, 200);
  await waitForThread(cid, (d) => Boolean(d?.live?.running));

  const q1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'ACP_Q1',
    mode: 'followUp',
  });
  const q2 = await platform.sendUserMessage({
    botId,
    threadId: cid,
    text: 'ACP_Q2_OLD',
    mode: 'followUp',
    files: [{ name: 'acp-old.png', mime: 'image/png', bytes: dummyPng }],
  });
  const q3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'ACP_Q3',
    mode: 'followUp',
  });

  await waitForThread(cid, (d) => Array.isArray(d?.live?.queue) && d.live.queue.length === 3);

  const beginRes = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(cid)}/queue/${encodeURIComponent(q2.submissionId)}/begin-edit`,
  );
  assert.equal(beginRes.status, 200);
  assert.equal(beginRes.data.ok, true);
  assert.equal(beginRes.data.item.text, 'ACP_Q2_OLD');
  assert.equal(beginRes.data.item.attachments?.length, 1);
  assert.deepEqual(beginRes.data.item.anchor, {
    leadingIds: [q1.data.submissionId],
    trailingIds: [q3.data.submissionId],
  });

  const stage2 = await stageFile(botId, 'acp-new.png', 'image/png', dummyPng);
  const reinsertRes = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(cid)}/queue/reinsert`,
    {
      text: 'ACP_Q2_EDITED_WITH_2_IMAGES',
      mode: 'followUp',
      existingAttachments: beginRes.data.item.attachments,
      stagedUploads: [stage2],
      anchor: beginRes.data.item.anchor,
    },
  );
  assert.equal(reinsertRes.status, 200);
  assert.equal(reinsertRes.data.ok, true);
  assert.equal(reinsertRes.data.state, 'queued');

  const settled = await waitForThread(
    cid,
    (d) =>
      !d?.live?.running &&
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('ACP_Q3')),
  );

  const userTexts = settled.entries
    .filter((e: any) => e.role === 'user')
    .map((e: any) => String(e.text));
  assert.deepEqual(userTexts, [
    'DELAY_MS:1500 ACP_TURN_1',
    'ACP_Q1',
    'ACP_Q2_EDITED_WITH_2_IMAGES',
    'ACP_Q3',
  ]);
  const editedReply = settled.entries.find(
    (e: any) => e.role === 'assistant' && String(e.text).includes('ACP_Q2_EDITED_WITH_2_IMAGES'),
  );
  assert.equal(String(editedReply?.text ?? '').match(/IMAGE_RECEIVED:/g)?.length ?? 0, 2);

  // 空闲时 onlyIfBusy: true 返回 idle_rejected，不触发新回合
  const idleCancel = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(cid)}/queue/reinsert`,
    {
      text: 'ACP_IDLE_SHOULD_NOT_RUN',
      onlyIfBusy: true,
    },
  );
  assert.equal(idleCancel.status, 200);
  assert.equal(idleCancel.data.state, 'idle_rejected');
  const afterIdleCancel = (await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`)).data;
  assert.equal(
    afterIdleCancel.entries.some((e: any) => String(e.text).includes('ACP_IDLE_SHOULD_NOT_RUN')),
    false,
  );
});

test('前端：既有附件转换、QueueEditBanner、QueueEditIdleDialog、ComposerActionButtons 与接线', async () => {
  const existing = pendingFromExistingAttachment(
    { name: 'shot.png', kind: 'image', url: '/api/bots/b1/uploads/shot.png' },
    0,
  );
  assert.equal(existing.uploadStatus, 'ready');
  assert.equal(existing.existingAttachment?.url, '/api/bots/b1/uploads/shot.png');
  assert.equal(isBlobPreviewUrl(existing.previewUrl), false);
  assert.equal(isBlobPreviewUrl('blob:http://localhost/123'), true);

  const lightboxImages = buildPendingLightboxImages([existing]);
  assert.equal(lightboxImages.length, 1);
  assert.equal('fullBlob' in lightboxImages[0]!, false, '既有服务端附件不应把 0 字节占位 File 传给 Lightbox');

  const pendingHtml = await renderUi(
    h(
      TooltipProvider,
      null,
      h(PendingAttachmentList, {
        items: [existing],
        brokenPreviews: {},
        onPreviewBroken: () => {},
        onRemove: () => {},
        onRetryUpload: () => {},
      }),
    ),
  );
  assert.match(pendingHtml, /shot\.png/);

  const busyBannerHtml = await renderUi(
    h(QueueEditBanner, {
      mode: 'steer',
      busy: true,
      onCancel: () => {},
    }),
  );
  assert.match(busyBannerHtml, /正在编辑原干预消息/);
  assert.match(busyBannerHtml, /保存后将放回原队列位置/);
  assert.match(busyBannerHtml, /取消编辑/);

  const idleBannerHtml = await renderUi(
    h(QueueEditBanner, {
      mode: 'followUp',
      busy: false,
      error: '示例错误',
      onCancel: () => {},
      onDismissError: () => {},
    }),
  );
  assert.match(idleBannerHtml, /智能体已空闲，发送将直接开始处理/);
  assert.match(idleBannerHtml, /示例错误/);

  const idleDialogHtml = await renderUi(
    h(QueueEditIdleDialog, {
      open: true,
      onOpenChange: () => {},
      previewText: '等待确认的消息',
      attachmentCount: 2,
      hasSavedDraft: true,
      onKeepInComposer: () => {},
      onDiscard: () => {},
    }),
  );
  assert.match(idleDialogHtml, /role="dialog"/);
  assert.match(idleDialogHtml, /智能体已空闲/);
  assert.match(idleDialogHtml, /含 2 个附件/);
  assert.match(idleDialogHtml, /放弃并恢复原草稿/);
  assert.match(idleDialogHtml, /保留在输入框/);

  const editBtnsBusyEmpty = await renderUi(
    h(
      TooltipProvider,
      null,
      h(ComposerActionButtons, {
        running: true,
        hasContent: false,
        sending: false,
        modelsAvailable: true,
        queueEditMode: { busy: true },
        onSubmit: () => {},
        onFollowUp: () => {},
      }),
    ),
  );
  assert.match(editBtnsBusyEmpty, /保存并放回原队列/);
  assert.equal(editBtnsBusyEmpty.includes('停止生成'), false, '编辑队列态清空输入时按钮不得变成停止生成');

  const rowHtml = await renderUi(
    h(
      TooltipProvider,
      null,
      h(QueuedMessageRow, {
        item: { id: 'q-9', text: '回填编辑按钮测试', mode: 'followUp', origin: 'user' },
        allBots: [],
        onStartEdit: async () => {},
        editDisabled: true,
      }),
    ),
  );
  assert.match(rowHtml, /编辑/);
  assert.match(rowHtml, /disabled/);

  const threadActionsSrc = readWebSource('app/useThreadActions.ts');
  for (const fnName of ['handleBeginEditQueue', 'handleReinsertQueue']) {
    const idx = threadActionsSrc.indexOf(`const ${fnName} = useCallback`);
    assert.ok(idx >= 0, `${fnName} must exist`);
    const slice = threadActionsSrc.slice(idx, idx + 1500);
    assert.match(slice, /if \(!res\?\.ok\)/, `${fnName} 必须检查服务端 ok 字段`);
  }
});
