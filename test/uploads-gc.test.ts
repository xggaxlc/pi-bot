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
const {
  hasExecutableUrlScheme,
  isAttachmentPresent,
  UploadsGc,
  invalidateUploadsIndex,
  isStoredUploadPresent,
  listBotUploads,
  parseUploadUrl,
  planUploadsCleanup,
  stagingDirOf,
} = await import('../src/media/uploads-gc.js');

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

// B1：可执行 scheme 不当附件（导入端已经只收本实例 upload 路径，这里是历史数据的兜底闸门）。
test('可执行 scheme 的 URL 不算附件：javascript: / data: / vbscript: / file: 隐藏，blob: 与老形状照旧可见', () => {
  for (const url of [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
  ]) {
    assert.equal(hasExecutableUrlScheme(url), true, `${JSON.stringify(url)} 应被认成可执行 scheme`);
    assert.equal(isAttachmentPresent({ url }), false, `${JSON.stringify(url)} 不该出现在消息里`);
  }
  // 负对照：不是 scheme 的东西一个都不能误伤（相对路径、blob:、上传路由、没有 url）。
  for (const url of ['/api/bots/b1/uploads/abc.png', 'blob:http://localhost/abc', '/uploads/a.png', 'a:b', undefined]) {
    assert.equal(hasExecutableUrlScheme(url), false, `${JSON.stringify(url)} 被误判成可执行 scheme`);
  }
  assert.equal(isAttachmentPresent({ url: 'blob:http://localhost/abc' }), true, 'blob: 附件不该被隐藏');
  assert.equal(isAttachmentPresent({ url: '/uploads/a.png' }), true, '未知形状的历史附件默认照旧可见');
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

  // 1. 出站暂存只活在 `.staging/` 子目录里：目录本身不是已发布附件，也拿不到 URL（#486）
  const uploadsDir = botUploadsDir(bot.id);
  const stagingDir = stagingDirOf(uploadsDir);
  fs.mkdirSync(stagingDir, { recursive: true });
  const stagedLeftover = path.join(stagingDir, `${hexName('.png')}.part`);
  fs.writeFileSync(stagedLeftover, PNG);
  assert.equal(resolveUpload(bot.id, '.staging'), undefined, 'the staging directory name is reserved');
  assert.equal(isStoredUploadPresent(bot.id, '.staging'), false, 'the staging directory is not an attachment');
  assert.equal(
    listBotUploads(bot.id).some((file) => file.path.startsWith(`${stagingDir}${path.sep}`)),
    false,
    'an in-progress copy is never listed as a published upload',
  );
  const stagingResp = await app.request(`/api/bots/${encodeURIComponent(bot.id)}/uploads/.staging`);
  assert.equal(stagingResp.status, 404, 'the download route cannot reach the staging directory');
  fs.unlinkSync(stagedLeftover);

  // 2. 远端多块流式投递进行到中途时触发极低配额 GC：旧已完成文件被移入回收站，在途暂存文件安然无恙，最终卡片可下载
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
              midRemotePartFiles = fs.readdirSync(stagingDir).filter((n) => n.endsWith('.part'));
              // Mid-stream quota sweep while the first chunk is already on disk under `.staging/<storedName>.part`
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
  assert.equal(midRemotePartFiles.length, 1, 'in-progress remote file lived in .staging/ during streaming');
  assert.equal(fs.existsSync(oldCompleted), false, 'older completed file was swept by quota');
  assert.equal(
    fs.readdirSync(stagingDir).filter((n) => n.endsWith('.part')).length,
    0,
    'no staged copy remains in .staging/ after delivery finishes',
  );
  assert.equal(
    fs.readdirSync(uploadsDir).filter((n) => n.endsWith('.part')).length,
    0,
    'and nothing staged ever appears among the published uploads',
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
          midLocalPartFiles = fs.readdirSync(stagingDir).filter((n) => n.endsWith('.part'));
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
    assert.equal(midLocalPartFiles.length, 1, 'in-progress local file lived in .staging/ during streaming');
    assert.equal(fs.existsSync(localDelivery.path), true, 'published local delivery exists on disk');
    assert.equal(fs.statSync(localDelivery.path).size, localLargePayload.length);
  } finally {
    fs.promises.open = origOpen;
  }
});


// ------------------------------------------------------------------ staging namespace vs. the user's own file names
// #481/#484 recognised staging by *name* (`<32 hex>[.<ext>].part`, the shape `randomStoredName` produces). Inbound
// uploads keep the user's own file name (`uniqueName`), so a user may send a file that legitimately *is*
// `<32 hex>.part`: under the name rule it 404'd on download, was missing from `isStoredUploadPresent`, and the sweep
// moved it to the trash 24 h later (#486). Staging now lives in its own `.staging/` namespace, and no name at the top
// of `uploads/` is judged as unfinished at all.

test('入站附件名字正好是 `<32hex>.part`：能下载、算存在、能被列出、永不被当暂存收走（#486）', async () => {
  const { resolveUpload, storeAttachments } = await import('../src/media/inbound-attachments.js');
  const uploads = botUploadsDir(bot.id);
  const hexPart = `${hexName()}.part`;
  const hexPartWithExt = `${hexName('.mp4')}.part`;

  // The real path: whatever the user sends is what `storeAttachments` writes, and what the route must serve.
  const saved = await storeAttachments(bot.id, [
    { name: hexPart, mime: 'text/plain', bytes: Buffer.from('hex part\n') },
    { name: hexPartWithExt, mime: 'application/octet-stream', bytes: Buffer.from('hex mp4 part\n') },
  ]);
  assert.deepEqual(
    saved.map((file) => file.storedName),
    [hexPart, hexPartWithExt],
    'an inbound upload keeps the user name — the staging shape included',
  );

  for (const storedName of [hexPart, hexPartWithExt]) {
    assert.equal(resolveUpload(bot.id, storedName), path.join(uploads, storedName), `resolvable: ${storedName}`);
    assert.equal(isStoredUploadPresent(bot.id, storedName), true, `visible in the transcript: ${storedName}`);
    assert.equal(
      listBotUploads(bot.id).some((file) => file.storedName === storedName),
      true,
      `the sweep can see it (so it can also expire): ${storedName}`,
    );
    const response = await app.request(
      `/api/bots/${encodeURIComponent(bot.id)}/uploads/${encodeURIComponent(storedName)}`,
    );
    assert.equal(response.status, 200, `the download route serves it: ${storedName}`);
  }

  // Backdate well past the 24 h staging-staleness window and sweep with retention effectively off: a name at the top
  // of `uploads/` may never be "stale staging" again.
  const stamp = new Date(Date.now() - 3 * DAY);
  for (const storedName of [hexPart, hexPartWithExt]) fs.utimesSync(path.join(uploads, storedName), stamp, stamp);
  const gc = new UploadsGc({
    botIds: () => [bot.id],
    policy: () => ({ retentionDays: 36500, quotaMb: 2048 }),
  });
  const result = gc.runOnce();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.stagingRemoved, 0, `no file at the root of uploads/ is a staging leftover: ${JSON.stringify(result)}`);
  for (const storedName of [hexPart, hexPartWithExt]) {
    assert.equal(fs.existsSync(path.join(uploads, storedName)), true, `still on disk after the sweep: ${storedName}`);
    assert.equal(isStoredUploadPresent(bot.id, storedName), true, `still present after the sweep: ${storedName}`);
    const response = await app.request(
      `/api/bots/${encodeURIComponent(bot.id)}/uploads/${encodeURIComponent(storedName)}`,
    );
    assert.equal(response.status, 200, `still downloadable after the sweep: ${storedName}`);
  }
});

test('升级兼容：根目录残留的旧版 `<32hex>.part` 按已发布附件对待，只按保留期进回收站', async () => {
  const { resolveUpload } = await import('../src/media/inbound-attachments.js');
  const uploads = botUploadsDir(bot.id);
  // <= v0.38.0 wrote staging straight into `uploads/`, so an upgrade leaves such files behind in the root.
  const legacyName = `${hexName('.zip')}.part`;
  const legacy = plant(uploads, legacyName, 3, Buffer.from('PK\u0003\u0004 legacy leftover'));

  assert.equal(resolveUpload(bot.id, legacyName), legacy, 'a pre-upgrade name resolves like any attachment');
  assert.equal(isStoredUploadPresent(bot.id, legacyName), true, 'and counts as present, so it is visible');
  const download = await app.request(`/api/bots/${encodeURIComponent(bot.id)}/uploads/${encodeURIComponent(legacyName)}`);
  assert.equal(download.status, 200, 'and downloads');

  // No name-based reaping any more: 3 days old, retention off — it stays put.
  const noReap = new UploadsGc({ botIds: () => [bot.id], policy: () => ({ retentionDays: 36500, quotaMb: 2048 }) });
  const first = noReap.runOnce();
  assert.equal(first.stagingRemoved, 0, 'the sweep never classifies a root file as staging');
  assert.equal(fs.existsSync(legacy), true, 'the leftover stays where it is');

  // Its fate is the fate of any published attachment: retention, and then the trash (reversible for 7 days).
  const expire = new UploadsGc({ botIds: () => [bot.id], policy: () => ({ retentionDays: 1, quotaMb: 2048 }) });
  const second = expire.runOnce();
  assert.equal(second.stagingRemoved, 0, 'still not via the staging rule');
  assert.ok(second.byAge >= 1, `it expired like a normal attachment: ${JSON.stringify(second)}`);
  assert.equal(fs.existsSync(legacy), false, 'moved out by retention');
  assert.equal(fs.existsSync(path.join(data, 'trash', 'uploads')), true, 'and it is in the trash, not unlinked');
});

test('清理：只收 `.staging/` 里过期的残片，已发布附件（含用户自己的 `.part`）一律不动（#486）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-gc-staging-'));
  const staging = stagingDirOf(dir);
  const stale = plant(staging, `${hexName()}.part`, 3);
  const staleWithExt = plant(staging, `${hexName('.mp4')}.part`, 30);
  const inProgress = plant(staging, `${hexName('.png')}.part`, 1 / (24 * 60)); // one minute old
  const userPart = plant(dir, 'notes.part', 3);
  const userHexPart = plant(dir, `${hexName()}.part`, 30);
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
  assert.equal(result.stagingRemoved, 2, `only the stale .staging/ leftovers went: ${JSON.stringify(result)}`);
  assert.equal(result.removed, 2);
  assert.equal(fs.existsSync(stale), false, 'a leftover of a crashed delivery is reaped');
  assert.equal(fs.existsSync(staleWithExt), false, 'the <32hex>.<ext>.part shape too');
  assert.equal(fs.existsSync(inProgress), true, 'a fresh staged copy may be a delivery that is still running');
  assert.equal(fs.existsSync(userPart), true, "the user's own notes.part is a real attachment");
  assert.equal(fs.existsSync(userHexPart), true, "the user's own <32hex>.part is an attachment, not a leftover");
  assert.equal(fs.existsSync(userEnv), true, '.env.txt is a real attachment');
  assert.equal(fs.existsSync(finished), true, 'a finished upload is untouched by the staging rule');

  // `.staging/` is not part of the published set: not counted, not listed, no presence.
  assert.deepEqual(
    listBotUploads('staging-bot', { dirOf: () => dir })
      .map((file) => file.storedName)
      .sort(),
    [userEnv, userHexPart, userPart, finished].map((file) => path.basename(file)).sort(),
    'only published attachments are listed (quota counts these four)',
  );
  assert.equal(isStoredUploadPresent('staging-bot', '.staging', { now: 0, dirOf: () => dir }), false);

  // And the reaped files are in the trash, not unlinked: the same reversibility as every other sweep (D180).
  const trashed = fs.existsSync(path.join(data, 'trash', 'uploads'));
  assert.equal(trashed, true, 'reaped staging leftovers go to the trash');

  fs.rmSync(dir, { recursive: true, force: true });
});
