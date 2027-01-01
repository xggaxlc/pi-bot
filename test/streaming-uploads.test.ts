import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import sharp from 'sharp';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-streaming-uploads-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { botUploadsDir } = await import('../src/config.js');
const {
  AttachmentError,
  AttachmentQuotaError,
  TEXT_PROBE_BYTES,
  commitStagedUploads,
  reapExpiredInboundStaging,
  stageUploadStream,
} = await import('../src/media/inbound-attachments.js');
const { uploadsTrashRoot } = await import('../src/domain/uploads-trash.js');
const { STAGING_UPLOAD_STALE_MS, UploadsGc, stagingDirOf } = await import('../src/media/uploads-gc.js');
const { importWeb, readWebSource } = await import('./helpers/web.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

function bytesToStream(buf: Uint8Array, chunkSize = 16 * 1024): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= buf.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(buf.byteLength, offset + chunkSize);
      controller.enqueue(buf.subarray(offset, end));
      offset = end;
    },
  });
}

test('streaming stage + message commit handles text, document, and >1568px image end-to-end', async () => {
  const bot = platform.store.createBot({ name: 'StreamBot' });
  const stagingDir = stagingDirOf(botUploadsDir(bot.id));

  // 1. Text file
  const textPayload = Buffer.from('hello streaming world\n第二行内容', 'utf8');
  const stageTxtRes = await app.request(`/api/bots/${bot.id}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': encodeURIComponent('笔记.txt'),
      'x-upload-mime': 'text/plain',
    },
    body: textPayload,
  });
  assert.equal(stageTxtRes.status, 200);
  const txtStaged = (await stageTxtRes.json()) as {
    stageId: string;
    name: string;
    kind: string;
    mime: string;
    bytes: number;
  };
  assert.match(txtStaged.stageId, /^in-[0-9a-f]{32}$/);
  assert.equal(txtStaged.name, '笔记.txt');
  assert.equal(txtStaged.kind, 'text');
  assert.equal(txtStaged.bytes, textPayload.length);
  assert.ok(fs.existsSync(path.join(stagingDir, `${txtStaged.stageId}.part`)));
  assert.ok(fs.existsSync(path.join(stagingDir, `${txtStaged.stageId}.meta.json`)));

  // 2. Document file
  const pdfPayload = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');
  const stagePdfRes = await app.request(`/api/bots/${bot.id}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': encodeURIComponent('report.pdf'),
      'x-upload-mime': 'application/pdf',
    },
    body: pdfPayload,
  });
  assert.equal(stagePdfRes.status, 200);
  const pdfStaged = (await stagePdfRes.json()) as { stageId: string; kind: string; bytes: number };
  assert.equal(pdfStaged.kind, 'file');
  assert.equal(pdfStaged.bytes, pdfPayload.length);

  // 3. Oversized-edge image (2400x1200 -> downscaled to 1568x784 during staging)
  const bigPng = await sharp({
    create: { width: 2400, height: 1200, channels: 3, background: { r: 30, g: 120, b: 220 } },
  }).png().toBuffer();
  const stageImgRes = await app.request(`/api/bots/${bot.id}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': encodeURIComponent('wide.png'),
      'x-upload-mime': 'image/png',
    },
    body: new Uint8Array(bigPng),
  });
  assert.equal(stageImgRes.status, 200);
  const imgStaged = (await stageImgRes.json()) as { stageId: string; kind: string; bytes: number };
  assert.equal(imgStaged.kind, 'image');
  const stagedMeta = await sharp(path.join(stagingDir, `${imgStaged.stageId}.part`)).metadata();
  assert.equal(stagedMeta.width, 1568);
  assert.equal(stagedMeta.height, 784);

  // 4. Commit all three via JSON POST /api/bots/:id/messages
  const msgRes = await app.request(`/api/bots/${bot.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: '请分析这三个附件',
      stagedUploads: [txtStaged.stageId, pdfStaged.stageId, imgStaged.stageId],
    }),
  });
  assert.equal(msgRes.status, 200);
  const msgBody = (await msgRes.json()) as { conversationId: string; submissionId: string };
  assert.ok(msgBody.conversationId);

  // Staged artifacts in .staging/ must be cleaned/moved after commit
  for (const id of [txtStaged.stageId, pdfStaged.stageId, imgStaged.stageId]) {
    assert.equal(fs.existsSync(path.join(stagingDir, `${id}.part`)), false);
    assert.equal(fs.existsSync(path.join(stagingDir, `${id}.meta.json`)), false);
  }

  // Transcript must show all three attachments and clean user text
  const transcript = await platform.transcript(msgBody.conversationId);
  const userEntry = transcript.find((entry) => entry.role === 'user');
  assert.ok(userEntry);
  assert.equal(userEntry!.text, '请分析这三个附件');
  assert.equal(userEntry!.attachments?.length, 3);
  assert.deepEqual(
    userEntry!.attachments?.map((att) => [att.name, att.kind]),
    [
      ['笔记.txt', 'text'],
      ['report.pdf', 'file'],
      ['wide.png', 'image'],
    ],
  );
  for (const att of userEntry!.attachments!) {
    const fileRes = await app.request(att.url);
    assert.equal(fileRes.status, 200);
  }
});

test('unknown-extension streaming upload accepts UTF-8 multi-byte character split at 64KB probe boundary', async () => {
  const bot = platform.store.createBot({ name: 'ProbeBot' });
  // Construct 64KB + 100 bytes where a 3-byte Chinese char ('中' = E4 B8 AD) starts at TEXT_PROBE_BYTES - 1.
  const payload = Buffer.alloc(TEXT_PROBE_BYTES + 100, 0x61);
  const ch = Buffer.from('中', 'utf8');
  ch.copy(payload, TEXT_PROBE_BYTES - 1);

  const meta = await stageUploadStream({
    botId: bot.id,
    name: 'custom.logx',
    mime: 'application/octet-stream',
    stream: bytesToStream(payload, 8192),
  });
  assert.equal(meta.kind, 'text');
  assert.equal(meta.bytes, payload.length);

  const committed = await commitStagedUploads(bot.id, [meta.stageId]);
  assert.equal(committed.length, 1);
  assert.deepEqual(fs.readFileSync(committed[0]!.path), payload);
});

test('streaming stage rejects empty, binary, invalid UTF-8, Content-Length oversize, and mid-stream oversize without leaving .part', async () => {
  const bot = platform.store.createBot({ name: 'RejectBot' });
  const stagingDir = stagingDirOf(botUploadsDir(bot.id));

  // Empty
  const emptyRes = await app.request(`/api/bots/${bot.id}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': encodeURIComponent('empty.pdf'),
    },
    body: new Uint8Array(0),
  });
  assert.equal(emptyRes.status, 400);

  // Known binary extension
  const exeRes = await app.request(`/api/bots/${bot.id}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': encodeURIComponent('malware.exe'),
    },
    body: Buffer.from('MZ'),
  });
  assert.equal(exeRes.status, 400);

  // Invalid UTF-8 in unknown extension
  await assert.rejects(
    () =>
      stageUploadStream({
        botId: bot.id,
        name: 'blob.dat',
        mime: '',
        stream: bytesToStream(Buffer.from([0xff, 0xfe, 0x00, 0x01])),
      }),
    (err: unknown) => err instanceof AttachmentError && /不支持「blob\.dat」/.test(err.message),
  );

  // Content-Length header oversize
  await assert.rejects(
    () =>
      stageUploadStream({
        botId: bot.id,
        name: 'big.pdf',
        mime: 'application/pdf',
        contentLength: 2048,
        stream: bytesToStream(Buffer.alloc(2048, 1)),
        limits: { maxDocumentBytes: 1024 },
      }),
    (err: unknown) => err instanceof AttachmentError && /超过/.test(err.message),
  );

  // Mid-stream oversize (no Content-Length declared)
  await assert.rejects(
    () =>
      stageUploadStream({
        botId: bot.id,
        name: 'stream-over.pdf',
        mime: 'application/pdf',
        stream: bytesToStream(Buffer.alloc(2500, 2), 500),
        limits: { maxDocumentBytes: 1024 },
      }),
    (err: unknown) => err instanceof AttachmentError && /超过/.test(err.message),
  );

  // Ensure .staging/ has zero leftover files
  const leftovers = fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : [];
  assert.deepEqual(leftovers, []);
});

test('DELETE /api/bots/:id/uploads/stage/:stageId deletes staged files and returns 404 when missing or cross-bot', async () => {
  const bot = platform.store.createBot({ name: 'DeleteStageBot' });
  const otherBot = platform.store.createBot({ name: 'OtherStageBot' });
  const stagingDir = stagingDirOf(botUploadsDir(bot.id));

  const stageRes = await app.request(`/api/bots/${bot.id}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': encodeURIComponent('temp.txt'),
    },
    body: 'temporary content',
  });
  assert.equal(stageRes.status, 200);
  const { stageId } = (await stageRes.json()) as { stageId: string };
  assert.ok(fs.existsSync(path.join(stagingDir, `${stageId}.part`)));

  // Cross-bot delete must return 404 and leave the owner's staged file intact
  const crossDel = await app.request(`/api/bots/${otherBot.id}/uploads/stage/${stageId}`, { method: 'DELETE' });
  assert.equal(crossDel.status, 404);
  assert.ok(fs.existsSync(path.join(stagingDir, `${stageId}.part`)));

  const del1 = await app.request(`/api/bots/${bot.id}/uploads/stage/${stageId}`, { method: 'DELETE' });
  assert.equal(del1.status, 200);
  assert.equal(fs.existsSync(path.join(stagingDir, `${stageId}.part`)), false);
  assert.equal(fs.existsSync(path.join(stagingDir, `${stageId}.meta.json`)), false);

  const del2 = await app.request(`/api/bots/${bot.id}/uploads/stage/${stageId}`, { method: 'DELETE' });
  assert.equal(del2.status, 404);

  const badDel = await app.request(`/api/bots/${bot.id}/uploads/stage/not-a-valid-id`, { method: 'DELETE' });
  assert.equal(badDel.status, 400);
});

test('concurrent staging respects quotaBytes without oversubscribing disk and rejects HTTP stage with 507', async () => {
  const bot = platform.store.createBot({ name: 'QuotaStageBot' });
  const stagingDir = stagingDirOf(botUploadsDir(bot.id));
  const quotaBytes = 100 * 1024;
  const payload = Buffer.alloc(60 * 1024, 0x61);

  // 1. Concurrent chunked streams (no contentLength declared): 4 x 60KB against 100KB quota.
  const results = await Promise.allSettled(
    Array.from({ length: 4 }, (_, i) =>
      stageUploadStream({
        botId: bot.id,
        name: `chunk-${i}.txt`,
        mime: 'text/plain',
        stream: bytesToStream(payload, 15 * 1024),
        limits: { quotaBytes },
      }),
    ),
  );
  const succeeded = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof stageUploadStream>>> => r.status === 'fulfilled');
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(succeeded.length, 1, `only 1 x 60KB fits in 100KB quota, got ${succeeded.length}`);
  assert.equal(rejected.length, 3);
  for (const r of rejected) {
    assert.ok(r.reason instanceof AttachmentQuotaError);
  }
  const diskFiles = fs.readdirSync(stagingDir);
  assert.equal(diskFiles.filter((n) => n.endsWith('.part')).length, 1);

  // Clean up staged file
  for (const s of succeeded) {
    await app.request(`/api/bots/${bot.id}/uploads/stage/${s.value.stageId}`, { method: 'DELETE' });
  }

  // 2. Concurrent streams WITH contentLength declared: rejected immediately before writing any .part
  const declaredResults = await Promise.allSettled(
    Array.from({ length: 4 }, (_, i) =>
      stageUploadStream({
        botId: bot.id,
        name: `decl-${i}.txt`,
        mime: 'text/plain',
        contentLength: payload.length,
        stream: bytesToStream(payload, 15 * 1024),
        limits: { quotaBytes },
      }),
    ),
  );
  assert.equal(declaredResults.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(declaredResults.filter((r) => r.status === 'rejected').length, 3);

  // Clean up
  for (const r of declaredResults) {
    if (r.status === 'fulfilled') {
      await app.request(`/api/bots/${bot.id}/uploads/stage/${r.value.stageId}`, { method: 'DELETE' });
    }
  }

  // 3. HTTP endpoint returns 507 when global quota is exceeded
  const putRes = await app.request('/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ values: { 'uploads.quotaMb': 100 } }),
  });
  assert.equal(putRes.status, 200);
  try {
    // Plant 100 MB + 1 KB finished file in uploads so quota (100 MB) is exhausted
    const big = path.join(botUploadsDir(bot.id), 'already-full.bin');
    fs.writeFileSync(big, Buffer.alloc(1));
    fs.truncateSync(big, 100 * 1024 * 1024 + 1024);
    try {
      const http507 = await app.request(`/api/bots/${bot.id}/uploads/stage`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-upload-filename': encodeURIComponent('over-quota.txt'),
        },
        body: 'hello',
      });
      assert.equal(http507.status, 507);
      const body = (await http507.json()) as { code?: string };
      assert.equal(body.code, 'quota_exceeded');
    } finally {
      fs.rmSync(big, { force: true });
    }
  } finally {
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: { 'uploads.quotaMb': 10240 } }),
    });
  }
});

test('staging rejects 9th staged file per bot and commitStagedUploads catches tampered meta.botId', async () => {
  const botA = platform.store.createBot({ name: 'CapBotA' });
  const botB = platform.store.createBot({ name: 'CapBotB' });
  const stagedIds: string[] = [];

  for (let i = 0; i < 8; i++) {
    const res = await app.request(`/api/bots/${botA.id}/uploads/stage`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-upload-filename': encodeURIComponent(`f-${i}.txt`),
      },
      body: `file-${i}`,
    });
    assert.equal(res.status, 200);
    stagedIds.push(((await res.json()) as { stageId: string }).stageId);
  }

  const ninth = await app.request(`/api/bots/${botA.id}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': encodeURIComponent('ninth.txt'),
    },
    body: 'overflow',
  });
  assert.equal(ninth.status, 400);
  assert.match(((await ninth.json()) as { error: string }).error, /最多 8 个/);

  // Clean up botA
  for (const id of stagedIds) {
    await app.request(`/api/bots/${botA.id}/uploads/stage/${id}`, { method: 'DELETE' });
  }

  // Plant a staged pair inside botB's .staging/ whose meta.botId belongs to botA (defense-in-depth check)
  const fakeStageId = 'in-0123456789abcdef0123456789abcdef';
  const stageDirB = stagingDirOf(botUploadsDir(botB.id));
  fs.mkdirSync(stageDirB, { recursive: true });
  fs.writeFileSync(path.join(stageDirB, `${fakeStageId}.part`), 'payload');
  fs.writeFileSync(
    path.join(stageDirB, `${fakeStageId}.meta.json`),
    JSON.stringify({
      stageId: fakeStageId,
      botId: botA.id,
      name: 'tampered.txt',
      kind: 'text',
      mime: 'text/plain',
      ext: '.txt',
      bytes: 7,
      createdAt: Date.now(),
    }),
  );
  await assert.rejects(
    () => commitStagedUploads(botB.id, [fakeStageId]),
    (err: unknown) => err instanceof AttachmentError && /过期或已损坏/.test(err.message),
  );
});

test('staging TTL is 2 hours and sweepStaleStagingOnce moves >2h orphans while keeping 1h files', async () => {
  assert.equal(STAGING_UPLOAD_STALE_MS, 2 * 60 * 60 * 1000);
  const bot = platform.store.createBot({ name: 'TtlStageBot' });
  const stageDir = stagingDirOf(botUploadsDir(bot.id));
  fs.mkdirSync(stageDir, { recursive: true });

  const now = Date.now();
  const oldPart = path.join(stageDir, 'in-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.part');
  const freshPart = path.join(stageDir, 'in-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.part');
  fs.writeFileSync(oldPart, 'old');
  fs.writeFileSync(freshPart, 'fresh');

  const oldDate = new Date(now - 2.5 * 60 * 60 * 1000);
  const freshDate = new Date(now - 60 * 60 * 1000);
  fs.utimesSync(oldPart, oldDate, oldDate);
  fs.utimesSync(freshPart, freshDate, freshDate);

  const gc = new UploadsGc({ botIds: () => [bot.id], now: () => now });
  const moved = gc.sweepStaleStagingOnce();
  assert.equal(moved, 1);
  assert.equal(fs.existsSync(oldPart), false);
  assert.equal(fs.existsSync(freshPart), true);
});

test('frontend unloads staged attachments on non-persisted pagehide, skips bfcache, and guards missing botId', async () => {
  const { shouldCleanupStagedOnPageHide } = await importWeb<typeof import('../web/src/features/chat/lib/pendingAttachments.js')>(
    'features/chat/lib/pendingAttachments.ts',
  );
  assert.equal(shouldCleanupStagedOnPageHide({ persisted: false }), true);
  assert.equal(shouldCleanupStagedOnPageHide({ persisted: true }), false);

  // pagehide 清理跟暂存附件一起搬到 useStagedAttachments。
  const inputBarSrc = readWebSource('features/chat/useStagedAttachments.ts');
  assert.ok(inputBarSrc.includes("'pagehide'"));
  assert.ok(inputBarSrc.includes('shouldCleanupStagedOnPageHide'));
  assert.ok(inputBarSrc.includes("t('chat.attach.selectBotFirst')"), '缺 botId 时用 selectBotFirst 报错');
  const zhHansChatSrc = readWebSource('lib/i18n/locales/zh-Hans/chat.ts');
  assert.ok(zhHansChatSrc.includes(`'chat.attach.selectBotFirst': "请先选择一个 Bot 再添加附件"`), 'zh-Hans 语言包保留原句');
  assert.ok(inputBarSrc.includes('keepalive: true'));
  const clientSrc = readWebSource('lib/api/client.ts');
  assert.ok(clientSrc.includes('keepalive: true'));
});

test('reapExpiredInboundStaging moves >2h staging orphans into uploads trash instead of unlinking', () => {
  const bot = platform.store.createBot({ name: 'TrashReapBot' });
  const stageDir = stagingDirOf(botUploadsDir(bot.id));
  fs.mkdirSync(stageDir, { recursive: true });

  const now = Date.now();
  const oldPartName = 'in-cccccccccccccccccccccccccccccccc.part';
  const oldMetaName = 'in-cccccccccccccccccccccccccccccccc.meta.json';
  const freshPartName = 'in-dddddddddddddddddddddddddddddddd.part';
  const oldPart = path.join(stageDir, oldPartName);
  const oldMeta = path.join(stageDir, oldMetaName);
  const freshPart = path.join(stageDir, freshPartName);

  fs.writeFileSync(oldPart, 'stale-part');
  fs.writeFileSync(oldMeta, '{"name":"stale.txt"}');
  fs.writeFileSync(freshPart, 'fresh-part');

  const oldDate = new Date(now - 2.5 * 60 * 60 * 1000);
  const freshDate = new Date(now - 30 * 60 * 1000);
  fs.utimesSync(oldPart, oldDate, oldDate);
  fs.utimesSync(oldMeta, oldDate, oldDate);
  fs.utimesSync(freshPart, freshDate, freshDate);

  const moved = reapExpiredInboundStaging([bot.id], now);
  assert.equal(moved, 2);
  assert.equal(fs.existsSync(oldPart), false);
  assert.equal(fs.existsSync(oldMeta), false);
  assert.equal(fs.existsSync(freshPart), true);

  const trashBuckets = fs.readdirSync(uploadsTrashRoot());
  assert.ok(trashBuckets.length >= 1);
  const trashedNames = trashBuckets.flatMap((bucket) => {
    const dir = path.join(uploadsTrashRoot(), bucket, bot.id, '.staging');
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  });
  assert.ok(trashedNames.includes(oldPartName));
  assert.ok(trashedNames.includes(oldMetaName));
});

test('commitStagedUploads rejects expired, duplicate, cross-bot, and batch-oversized stageIds', async () => {
  const botA = platform.store.createBot({ name: 'BotA' });
  const botB = platform.store.createBot({ name: 'BotB' });

  const metaA = await stageUploadStream({
    botId: botA.id,
    name: 'a.txt',
    mime: 'text/plain',
    stream: bytesToStream(Buffer.alloc(1024, 0x61)),
  });

  // Duplicate stageId rejected
  await assert.rejects(
    () => commitStagedUploads(botA.id, [metaA.stageId, metaA.stageId]),
    (err: unknown) => err instanceof AttachmentError && /无效或重复/.test(err.message),
  );

  // Cross-bot stageId rejected
  await assert.rejects(
    () => commitStagedUploads(botB.id, [metaA.stageId]),
    (err: unknown) => err instanceof AttachmentError && /过期或不存在/.test(err.message),
  );

  // Batch size limit enforced
  await assert.rejects(
    () => commitStagedUploads(botA.id, [metaA.stageId], { maxTotalBytes: 512 }),
    (err: unknown) => err instanceof AttachmentError && /总计不能超过/.test(err.message),
  );

  // Original staged file is still intact after rejected commits, and succeeds within limit
  const ok = await commitStagedUploads(botA.id, [metaA.stageId], { maxTotalBytes: 2048 });
  assert.equal(ok.length, 1);

  // Missing / already-consumed stageId rejected
  await assert.rejects(
    () => commitStagedUploads(botA.id, [metaA.stageId]),
    (err: unknown) => err instanceof AttachmentError && /过期或不存在/.test(err.message),
  );
});
