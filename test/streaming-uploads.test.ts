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
  TEXT_PROBE_BYTES,
  commitStagedUploads,
  stageUploadStream,
} = await import('../src/media/inbound-attachments.js');
const { stagingDirOf } = await import('../src/media/uploads-gc.js');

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

test('DELETE /api/bots/:id/uploads/stage/:stageId deletes staged files and is idempotent', async () => {
  const bot = platform.store.createBot({ name: 'DeleteStageBot' });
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

  const del1 = await app.request(`/api/bots/${bot.id}/uploads/stage/${stageId}`, { method: 'DELETE' });
  assert.equal(del1.status, 200);
  assert.equal(fs.existsSync(path.join(stagingDir, `${stageId}.part`)), false);
  assert.equal(fs.existsSync(path.join(stagingDir, `${stageId}.meta.json`)), false);

  const del2 = await app.request(`/api/bots/${bot.id}/uploads/stage/${stageId}`, { method: 'DELETE' });
  assert.equal(del2.status, 200);

  const badDel = await app.request(`/api/bots/${bot.id}/uploads/stage/not-a-valid-id`, { method: 'DELETE' });
  assert.equal(badDel.status, 400);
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
