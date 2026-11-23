import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// `src/config.ts` reads the data dir when it is first imported, so both knobs come first.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-uploads-gc-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { botDir, botUploadsDir } = await import('../src/config.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const { UploadsGc, invalidateUploadsIndex, isStoredUploadPresent, listBotUploads, parseUploadUrl, planUploadsCleanup } =
  await import('../src/media/uploads-gc.js');

/**
 * All module-level setup happens **before** the first `test()`: registering a test, then awaiting something, then
 * registering more makes the runner start the first batch while the module is still loading (and its `after` hook
 * then tears the data dir down under the later tests).
 */
const bot = platform.store.createBot({ name: 'GcBot' });
const dm = await platform.ensureDmThread(bot.id);
const conversationId = String(dm.id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const DAY = 24 * 60 * 60 * 1000;

/** A stored-file record as the planner sees it (`listBotUploads` shape), without touching the disk. */
function entry(name: string, bytes: number, ageDays: number, now: number) {
  return {
    botId: 'bot-1',
    storedName: name,
    path: `/nowhere/${name}`,
    bytes,
    mtimeMs: now - ageDays * DAY,
  };
}

/** Write a file and backdate it. */
function plant(dir: string, name: string, ageDays: number, bytes = PNG): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  const stamp = new Date(Date.now() - ageDays * DAY);
  fs.utimesSync(file, stamp, stamp);
  return file;
}

const storedName = (tag: string): string => `${tag.padEnd(32, '0')}.png`;

/** A name in the shape `randomStoredName` really produces: 32 lowercase hex digits + an optional extension. */
const HEX = '0123456789abcdef'.repeat(2);
const hexName = (ext = ''): string => `${HEX}${ext}`;

// ------------------------------------------------------------------ planning (pure)

test('计划：超过保留期的文件全部删掉，新的留着', () => {
  const now = 1_700_000_000_000;
  const files = [entry('old-1.png', 100, 40, now), entry('old-2.png', 200, 31, now), entry('new.png', 300, 3, now)];
  const plan = planUploadsCleanup(files, { nowMs: now, retentionMs: 30 * DAY, quotaBytes: 1024 * 1024 });
  assert.deepEqual(plan.remove.map((file) => file.storedName), ['old-1.png', 'old-2.png'], 'oldest first');
  assert.equal(plan.byAge, 2);
  assert.equal(plan.byQuota, 0);
  assert.equal(plan.freedBytes, 300);
  assert.equal(plan.totalBytes, 600);
  assert.equal(plan.keptBytes, 300);
});

test('计划：总大小超配额时从最旧删到配额以下', () => {
  const now = 1_700_000_000_000;
  // 4 files × 400 bytes = 1600 bytes; quota 1000 must evict the two oldest (800 bytes out).
  const files = [
    entry('a.png', 400, 4, now),
    entry('b.png', 400, 3, now),
    entry('c.png', 400, 2, now),
    entry('d.png', 400, 1, now),
  ];
  const plan = planUploadsCleanup(files, { nowMs: now, retentionMs: 365 * DAY, quotaBytes: 1000 });
  assert.deepEqual(plan.remove.map((file) => file.storedName), ['a.png', 'b.png']);
  assert.equal(plan.byAge, 0);
  assert.equal(plan.byQuota, 2);
  assert.equal(plan.keptBytes, 800);
});

test('计划：配额够用、也没超期时什么都不删', () => {
  const now = 1_700_000_000_000;
  const plan = planUploadsCleanup([entry('a.png', 10, 1, now)], {
    nowMs: now,
    retentionMs: 30 * DAY,
    quotaBytes: 2048 * 1024 * 1024,
  });
  assert.equal(plan.remove.length, 0);
  assert.equal(plan.freedBytes, 0);
});

test('URL 解析只认自己的下载路由：外部链接 / 穿越 / 缺字段都不算附件', () => {
  assert.deepEqual(parseUploadUrl('/api/bots/b1/uploads/abc.png'), { botId: 'b1', storedName: 'abc.png' });
  assert.equal(parseUploadUrl('/api/bots/b1/uploads/..%2Fsecret'), undefined);
  assert.equal(parseUploadUrl('/api/bots/b1/uploads/a/b.png'), undefined);
  assert.equal(parseUploadUrl('https://example.com/x.png'), undefined);
  assert.equal(parseUploadUrl(undefined), undefined);
});

// ------------------------------------------------------------------ the sweep on disk

test('清理：只删 uploads 里超期的文件，memory / skills / 工作区一个都不碰', () => {
  writeGlobalSettings({ 'uploads.retentionDays': 30, 'uploads.quotaMb': 2048 });
  const uploads = botUploadsDir(bot.id);
  const stale = plant(uploads, storedName('stale'), 40);
  const fresh = plant(uploads, storedName('fresh'), 1);
  // Same age, different directories: these must survive.
  const memoryFile = plant(path.join(botDir(bot.id), 'memory'), 'MEMORY.md', 400, Buffer.from('memory'));
  const skillFile = plant(path.join(botDir(bot.id), 'skills', 'demo'), 'SKILL.md', 400, Buffer.from('skill'));
  const workspaceFile = plant(platform.ensureHome(bot.id), 'notes.md', 400, Buffer.from('notes'));

  const result = platform.runUploadsGcNow();
  assert.equal(result.ok, true);
  assert.equal(result.removed, 1, `only the stale upload goes: ${JSON.stringify(result)}`);
  assert.equal(result.byAge, 1);
  assert.equal(result.freedBytes, PNG.length);
  assert.equal(fs.existsSync(stale), false, 'the stale upload is gone');
  assert.equal(fs.existsSync(fresh), true, 'the fresh upload stays');
  assert.equal(fs.existsSync(memoryFile), true, "memory/ is not the GC's business");
  assert.equal(fs.existsSync(skillFile), true, "skills/ is not the GC's business");
  assert.equal(fs.existsSync(workspaceFile), true, 'a workspace is not the GC\'s business');
});

test('清理：总大小超配额时按最旧先删', () => {
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-gc-quota-'));
  const oldest = plant(tempUploads, storedName('quotaold'), 3, Buffer.alloc(600, 1));
  const newest = plant(tempUploads, storedName('quotanew'), 1, Buffer.alloc(600, 1));
  // 0.0008 MB ≈ 838 bytes: the two 600-byte files do not fit, so the older one is evicted.
  const gc = new UploadsGc({
    botIds: () => ['quota-bot'],
    dirOf: () => tempUploads,
    policy: () => ({ retentionDays: 3650, quotaMb: 0.0008 }),
  });
  const result = gc.runOnce();
  assert.equal(result.ok, true);
  assert.equal(result.byQuota, 1);
  assert.equal(result.byAge, 0);
  assert.equal(result.removed, 1);
  assert.equal(fs.existsSync(oldest), false, 'the oldest went first');
  assert.equal(fs.existsSync(newest), true);
  fs.rmSync(tempUploads, { recursive: true, force: true });
});

test('清理后：文件没了的附件不再出现在消息里（历史 entry 不改）', async () => {
  writeGlobalSettings({ 'uploads.retentionDays': 30, 'uploads.quotaMb': 2048 });
  const root = platform.ensureHome(bot.id);
  const source = path.join(root, 'gc-delivered.png');
  fs.writeFileSync(source, PNG);
  const delivered = await platform.sendFile({ botId: bot.id, conversationId, rawPath: source, caption: '' });
  assert.equal(delivered.ok, true, delivered.message);

  const before = (await platform.transcriptWindow(conversationId, 200)).entries.find(
    (entryItem) => entryItem.role === 'bot-file',
  );
  assert.ok(before, 'the delivery renders');
  assert.equal(before!.attachments?.length, 1);
  const parsed = parseUploadUrl(before!.attachments![0].url);
  assert.ok(parsed);
  assert.equal(isStoredUploadPresent(parsed!.botId, parsed!.storedName), true);

  // Age the copy past the retention window, then sweep.
  const file = path.join(botUploadsDir(bot.id), parsed!.storedName);
  const stamp = new Date(Date.now() - 40 * DAY);
  fs.utimesSync(file, stamp, stamp);
  const result = platform.runUploadsGcNow();
  assert.ok(result.removed >= 1, JSON.stringify(result));
  assert.equal(fs.existsSync(file), false);
  invalidateUploadsIndex();

  const afterRun = (await platform.transcriptWindow(conversationId, 200)).entries.find(
    (entryItem) => entryItem.role === 'bot-file' && entryItem.id === before!.id,
  );
  assert.equal(afterRun, undefined, 'an empty delivery stops rendering instead of showing a broken link');

  // The raw entry is untouched: history is immutable, only the read filters.
  const conversation = await platform.harnessInstance.conversation(Number(conversationId) as never, BACKGROUND_CONTEXT);
  const page = await conversation!.entries({ order: 'descending' }, 200, undefined, BACKGROUND_CONTEXT);
  const raw = page.items.find((record) => String(record.id) === before!.id);
  assert.ok(raw, 'the delivery entry is still in the log');
  assert.equal(
    (raw!.data as { attachments?: unknown[] }).attachments?.length,
    1,
    'and its data still names the attachment — nothing rewrote history',
  );
});

test('GET /api/uploads/usage：只读占用统计，带配额与保留天数', async () => {
  const response = await app.request('/api/uploads/usage');
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    totalBytes: number;
    totalFiles: number;
    quotaMb: number;
    retentionDays: number;
    bots: Array<{ botId: string; files: number; bytes: number }>;
  };
  assert.equal(body.quotaMb, 2048);
  assert.equal(body.retentionDays, 30);
  assert.ok(Array.isArray(body.bots) && body.bots.length >= 1);
  assert.ok(body.totalFiles >= 1, 'the fresh upload from the earlier test is counted');
});

test('大附件流式投递期间触发 UploadsGc 配额清扫（远端分块与本机分块）：在途文件不被移进回收站，投递完成后可直接下载（#466）', async () => {
  const { resolveUpload } = await import('../src/media/inbound-attachments.js');
  const { prepareOutboundFileAsync } = await import('../src/media/outbound-files.js');

  // 1. `.part` 暂存文件既不被下载路由解析，也不被 isStoredUploadPresent 当成已就绪附件
  const uploadsDir = botUploadsDir(bot.id);
  const fakePartName = `${hexName('.png')}.part`;
  const fakePartPath = path.join(uploadsDir, fakePartName);
  fs.writeFileSync(fakePartPath, PNG);
  assert.equal(resolveUpload(bot.id, fakePartName), undefined, '.part staging name must not resolve for download');
  assert.equal(isStoredUploadPresent(bot.id, fakePartName), false, '.part staging name must not count as present');
  const partResp = await app.request(`/api/bots/${encodeURIComponent(bot.id)}/uploads/${encodeURIComponent(fakePartName)}`);
  assert.equal(partResp.status, 404, 'GET /api/bots/:id/uploads/:name must reject .part staging files');
  fs.unlinkSync(fakePartPath);

  // 2. 远端多块流式投递进行到中途时触发极低配额 GC：旧已完成文件被移入回收站，在途 .part 文件安然无恙，最终卡片可下载
  const tightGc = new UploadsGc({
    botIds: () => [bot.id],
    policy: () => ({ retentionDays: 30, quotaMb: 0.0001 }), // ~104 bytes quota
  });
  const oldCompleted = plant(uploadsDir, storedName('oldcompleted'), 2, Buffer.alloc(600, 7));

  const remotePayload = Buffer.concat([PNG, Buffer.alloc(2048, 0x41)]);
  let sweptMidRemote = false;
  let midRemotePartFiles: string[] = [];
  const remoteEnv = {
    async canonicalPath(p: string) {
      return { ok: true as const, value: p };
    },
    async fileInfo() {
      return { ok: true as const, value: { kind: 'file' as const, size: remotePayload.length, mtimeMs: Date.now() } };
    },
    async readBinaryFile() {
      throw new Error('must stream via openBinaryReader');
    },
    async openBinaryReader() {
      return {
        ok: true as const,
        value: {
          async info() {
            return {
              ok: true as const,
              value: { kind: 'file' as const, size: remotePayload.length, mtimeMs: Date.now() },
            };
          },
          async read(offset: number, length: number) {
            if (offset > 0 && !sweptMidRemote) {
              sweptMidRemote = true;
              midRemotePartFiles = fs.readdirSync(uploadsDir).filter((n) => n.endsWith('.part'));
              // Mid-stream quota sweep while the first chunk is already on disk under `<storedName>.part`
              const midGc = tightGc.runOnce();
              assert.equal(midGc.ok, true);
            }
            if (offset >= remotePayload.length) return { ok: true as const, value: new Uint8Array(0) };
            const slice = remotePayload.subarray(offset, Math.min(offset + Math.min(length, 700), remotePayload.length));
            return { ok: true as const, value: new Uint8Array(slice) };
          },
          async close() {
            return { ok: true as const, value: undefined };
          },
        },
      };
    },
  };

  const remoteSent = await platform.sendFile({
    botId: bot.id,
    conversationId,
    rawPath: 'chart.png',
    caption: '远端大图',
    remote: { env: remoteEnv as never, root: '/srv/work', context: BACKGROUND_CONTEXT },
  });
  assert.equal(remoteSent.ok, true, remoteSent.message);
  assert.equal(sweptMidRemote, true, 'GC ran mid-stream during remote delivery');
  assert.equal(midRemotePartFiles.length, 1, 'in-progress remote file lived under .part during streaming');
  assert.equal(fs.existsSync(oldCompleted), false, 'older completed file was swept by quota');
  assert.equal(
    fs.readdirSync(uploadsDir).filter((n) => n.endsWith('.part')).length,
    0,
    'no .part files remain after delivery finishes',
  );

  const remoteEntries = (await platform.transcriptWindow(conversationId, 200)).entries.filter(
    (e) => e.role === 'bot-file' && e.text === '远端大图',
  );
  assert.equal(remoteEntries.length, 1, 'delivered remote bot-file card is visible in transcript');
  const remoteUrl = remoteEntries[0]!.attachments?.[0]?.url;
  assert.ok(remoteUrl);
  const downloadRemote = await app.request(remoteUrl!);
  assert.equal(downloadRemote.status, 200, 'delivered remote attachment downloads cleanly with 200');
  assert.equal(Buffer.from(await downloadRemote.arrayBuffer()).length, remotePayload.length);

  // 3. 本机多块流式复制（> 1 MB 触发多次 read）中途跑 GC：同样不会把在途文件移走
  const localRoot = platform.ensureHome(bot.id);
  const localLargePayload = Buffer.concat([PNG, Buffer.alloc(1500 * 1024, 0x5a)]);
  const localSource = path.join(localRoot, 'local-large.png');
  fs.writeFileSync(localSource, localLargePayload);

  const origOpen = fs.promises.open;
  let sweptMidLocal = false;
  let midLocalPartFiles: string[] = [];
  fs.promises.open = (async (...args: Parameters<typeof fs.promises.open>) => {
    const handle = await origOpen(...args);
    if (String(args[0]) === localSource) {
      const origRead = handle.read.bind(handle);
      let reads = 0;
      handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
        reads += 1;
        if (reads === 2 && !sweptMidLocal) {
          sweptMidLocal = true;
          midLocalPartFiles = fs.readdirSync(uploadsDir).filter((n) => n.endsWith('.part'));
          const midGc = tightGc.runOnce();
          assert.equal(midGc.ok, true);
        }
        return await origRead(...readArgs);
      }) as typeof handle.read;
    }
    return handle;
  }) as typeof fs.promises.open;

  try {
    const localDelivery = await prepareOutboundFileAsync({
      botId: bot.id,
      root: localRoot,
      rawPath: localSource,
      archived: false,
      round: { count: 0, bytes: 0 },
    });
    assert.equal(sweptMidLocal, true, 'GC ran mid-stream during local multi-chunk copy');
    assert.equal(midLocalPartFiles.length, 1, 'in-progress local file lived under .part during streaming');
    assert.equal(fs.existsSync(localDelivery.path), true, 'published local delivery exists on disk');
    assert.equal(fs.statSync(localDelivery.path).size, localLargePayload.length);
  } finally {
    fs.promises.open = origOpen;
  }
});


// ------------------------------------------------------------------ staging names vs. the user's own file names
// #481 staged outbound copies as `<storedName>.part` and skipped "anything ending in .part or starting with ." —
// which also matched real attachments, because an inbound upload keeps the user's file name. `.env.txt` and
// `notes.part` became invisible (resolveUpload → undefined, isStoredUploadPresent → false) and were never collected.

test('暂存名判定：只有 `<32hex>[.<ext>].part` 算暂存，`.env` / `notes.part` 这类真实文件名不算', async () => {
  const { isStagingUploadName } = await import('../src/media/uploads-gc.js');
  for (const name of [`${hexName()}.part`, `${hexName('.mp4')}.part`, `${hexName('.zip')}.part`]) {
    assert.equal(isStagingUploadName(name), true, `staged: ${name}`);
  }
  for (const name of [
    '.env',
    '.env.txt',
    'notes.part',
    '报告.part',
    'readme.md',
    'a.txt',
    hexName('.png'),
    hexName(),
    '',
    '.',
  ]) {
    assert.equal(isStagingUploadName(name), false, `a real file name: ${JSON.stringify(name)}`);
  }
});

test('resolveUpload：`.env` / `.env.txt` / `notes.part` 能解析并下载，暂存名照旧拒绝（#481 回归）', async () => {
  const { resolveUpload, storeAttachments } = await import('../src/media/inbound-attachments.js');
  const uploads = botUploadsDir(bot.id);

  // The real path: whatever the user sends is what `storeAttachments` writes, and what the route must serve.
  const savedEnv = await storeAttachments(bot.id, [
    { name: '.env', mime: 'text/plain', bytes: Buffer.from('API_KEY=1\n') },
  ]);
  assert.equal(savedEnv[0]!.storedName, '.env.txt', 'a dot file lands as .env.txt');
  const savedPart = await storeAttachments(bot.id, [
    { name: 'notes.part', mime: 'application/octet-stream', bytes: Buffer.from('hello\n') },
  ]);
  assert.equal(savedPart[0]!.storedName, 'notes.part', 'a user file may legitimately end in .part');

  for (const saved of [savedEnv[0]!, savedPart[0]!]) {
    assert.equal(resolveUpload(bot.id, saved.storedName), saved.path, `resolvable: ${saved.storedName}`);
    assert.equal(isStoredUploadPresent(bot.id, saved.storedName), true, `visible in the transcript: ${saved.storedName}`);
    assert.equal(
      listBotUploads(bot.id).some((file) => file.storedName === saved.storedName),
      true,
      `the sweep can see it (so it can also expire): ${saved.storedName}`,
    );
    const response = await app.request(`/api/bots/${encodeURIComponent(bot.id)}/uploads/${encodeURIComponent(saved.storedName)}`);
    assert.equal(response.status, 200, `the download route serves it: ${saved.storedName}`);
  }

  // Staging shapes are still refused: never resolvable, never "present".
  assert.ok(fs.existsSync(uploads));
  for (const name of [`${hexName()}.part`, `${hexName('.mp4')}.part`]) {
    assert.equal(resolveUpload(bot.id, name), undefined, `staged: ${name}`);
    assert.equal(isStoredUploadPresent(bot.id, name), false, `staged: ${name}`);
    const response = await app.request(`/api/bots/${encodeURIComponent(bot.id)}/uploads/${encodeURIComponent(name)}`);
    assert.equal(response.status, 404, `the download route refuses it: ${name}`);
  }
});

test('清理：崩溃留下的过期 `.part` 被收走，正在写的和用户自己的 `.part` 都留着', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-gc-staging-'));
  const stale = plant(dir, `${hexName()}.part`, 3);
  const staleWithExt = plant(dir, `${hexName('.mp4')}.part`, 30);
  const inProgress = plant(dir, `${hexName('.png')}.part`, 1 / (24 * 60)); // one minute old
  const userPart = plant(dir, 'notes.part', 3);
  const userEnv = plant(dir, '.env.txt', 3);
  const finished = plant(dir, hexName('.png'), 3);

  // Retention is effectively off: only the staging rule can remove anything here.
  const gc = new UploadsGc({
    botIds: () => ['staging-bot'],
    dirOf: () => dir,
    policy: () => ({ retentionDays: 36500, quotaMb: 2048 }),
  });
  const result = gc.runOnce();

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.stagingRemoved, 2, `only the stale staging files went: ${JSON.stringify(result)}`);
  assert.equal(result.removed, 2);
  assert.equal(fs.existsSync(stale), false, 'a .part from a crashed delivery is reaped');
  assert.equal(fs.existsSync(staleWithExt), false, 'the <32hex>.<ext>.part shape too');
  assert.equal(fs.existsSync(inProgress), true, 'a fresh .part may be a copy that is still running');
  assert.equal(fs.existsSync(userPart), true, "the user's own notes.part is a real attachment");
  assert.equal(fs.existsSync(userEnv), true, '.env.txt is a real attachment');
  assert.equal(fs.existsSync(finished), true, 'a finished upload is untouched by the staging rule');

  // And the reaped file is in the trash, not unlinked: the same reversibility as every other sweep (D180).
  const trashed = fs.existsSync(path.join(data, 'trash', 'uploads'));
  assert.equal(trashed, true, 'reaped staging files go to the trash');

  fs.rmSync(dir, { recursive: true, force: true });
});
