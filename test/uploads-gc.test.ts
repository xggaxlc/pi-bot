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
const { UploadsGc, invalidateUploadsIndex, isStoredUploadPresent, parseUploadUrl, planUploadsCleanup } =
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
