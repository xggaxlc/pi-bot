import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// `src/config.ts` reads the data dir when it is first imported: everything here stays inside one temp dir (#490).
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-trash-origin-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';

const {
  STAGING_DIRNAME,
  UploadsGc,
  invalidateUploadsIndex,
  isStoredUploadPresent,
  listBotUploads,
  stagingDirOf,
  uploadsUsage,
} = await import('../src/media/uploads-gc.js');
const {
  UPLOADS_TRASH_STAGING_DIRNAME,
  UploadsTrashFragmentError,
  listTrashedUploads,
  moveUploadsToTrash,
  pruneUploadsTrash,
  restoreTrashedUpload,
  uploadsTrashRoot,
} = await import('../src/domain/uploads-trash.js');

/**
 * #490：暂存清扫把未完成投递的残片移进回收站后，恢复逻辑不区分来源，会把它搬回 `uploads/` 变成一个可下载、
 * 计配额的「正式附件」。这里钉住来源标记与恢复规则：
 *
 * 1. 残片进回收站在 `<日期>/<botId>/.staging/` 下（来源记在路径里，与 `uploads/` 的布局一一对应），恢复被拒；
 * 2. 已发布附件过保留期 / 被配额清掉 → 恢复后仍是正式附件（不能把正常路径改坏）；
 * 3. 老条目（本改动之前搬进去的，没有 `.staging/` 那一层）按已发布附件处理——向后兼容，见模块注释；
 * 4. 7 天后物理删，`.staging/` 空目录跟着收掉（否则空层会把批次目录卡住）。
 */

const DAY = 24 * 60 * 60 * 1000;

/** `<32 hex><ext>`：uploads 里正式文件名的形状。 */
const hexName = (tag: string, ext = '.png'): string => `${tag.padEnd(32, '0')}${ext}`;

const uploadsDirOf = (botId: string): string => path.join(dataDir, 'bots', botId, 'uploads');

/** 放一个文件并把 mtime 往回拨（保留期只看 mtime）。 */
function plant(dir: string, name: string, ageDays: number, bytes = 'half of a delivery'): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  const stamp = new Date(Date.now() - ageDays * DAY);
  fs.utimesSync(file, stamp, stamp);
  return file;
}

/** 跑一轮真实的 `UploadsGc`（数据目录、uploads 目录、时钟都注入，不碰 `PATHS`）。 */
function sweep(botIds: string[], policy = { retentionDays: 30, quotaMb: 2048 }): ReturnType<UploadsGc['runOnce']> {
  const gc = new UploadsGc({ botIds: () => botIds, dirOf: uploadsDirOf, dataDir, policy: () => policy });
  return gc.runOnce();
}

const trashedOfBot = (botId: string) => listTrashedUploads({ dataDir }).filter((entry) => entry.botId === botId);

test('残片：`.staging/` 里的过期半成品进回收站后**不能**恢复成正式附件（#490）', () => {
  // 回收站里那一层的目录名与 uploads 的暂存目录同名，两边靠一个常量对齐（漂移了就是另一套语义）。
  assert.equal(UPLOADS_TRASH_STAGING_DIRNAME, STAGING_DIRNAME);

  const botId = 'bot-fragment';
  const uploadsDir = uploadsDirOf(botId);
  const fragment = `${hexName('fragment', '.pdf')}.part`;
  plant(stagingDirOf(uploadsDir), fragment, 3); // 三天前被杀掉的投递留下的半成品

  const result = sweep([botId]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.stagingRemoved, 1, `只有暂存清扫会碰它：${JSON.stringify(result)}`);
  assert.equal(result.byAge, 0, '它不是「过期附件」');
  assert.equal(result.byQuota, 0);

  const [entry] = trashedOfBot(botId);
  assert.ok(entry, '它进了回收站（不是被 unlink）');
  assert.equal(entry.origin, 'staging', '来源显式标成残片');
  assert.equal(
    path.dirname(entry.path),
    path.join(uploadsTrashRoot({ dataDir }), entry.bucket, botId, UPLOADS_TRASH_STAGING_DIRNAME),
    '回收站里放在自己那一层 `.staging/`，不靠名字猜',
  );

  // 恢复：拒绝，并且两边都不动。
  assert.throws(
    () => restoreTrashedUpload({ bucket: entry.bucket, botId, storedName: entry.storedName }, { dataDir }),
    (error: unknown) => {
      assert.ok(error instanceof UploadsTrashFragmentError, `要抛残片专用错误：${String(error)}`);
      assert.match(error.message, /残片/);
      assert.match(error.message, /不能恢复成正式附件/);
      return true;
    },
  );
  assert.equal(fs.existsSync(path.join(uploadsDir, fragment)), false, 'uploads/ 里没有它（拒绝之后也没多出来一份）');
  assert.deepEqual(listBotUploads(botId, { dirOf: uploadsDirOf }), [], '不是可被引用的正式附件');
  assert.equal(uploadsUsage([botId], uploadsDirOf).totalFiles, 0, '不计入配额');
  assert.equal(isStoredUploadPresent(botId, fragment, { dirOf: uploadsDirOf }), false, '没有存在性');
  assert.equal(fs.existsSync(entry.path), true, '残片还在回收站里，等 7 天后物理删');
});

test('正常路径：过保留期的正式附件恢复后仍是正式附件（可下载、计配额）', () => {
  const botId = 'bot-published-age';
  const name = hexName('published-age');
  plant(uploadsDirOf(botId), name, 40);

  const result = sweep([botId], { retentionDays: 30, quotaMb: 2048 });
  assert.equal(result.byAge, 1, JSON.stringify(result));
  assert.equal(result.stagingRemoved, 0, '正式附件不走暂存那条规则');

  const [entry] = trashedOfBot(botId);
  assert.ok(entry);
  assert.equal(entry.origin, 'published');
  assert.equal(fs.existsSync(path.join(uploadsDirOf(botId), name)), false, '原路径不再存在');

  const restored = restoreTrashedUpload({ bucket: entry.bucket, botId, storedName: name }, { dataDir });
  assert.equal(restored.path, path.join(uploadsDirOf(botId), name), '搬回正式附件目录');
  invalidateUploadsIndex(botId);
  assert.deepEqual(
    listBotUploads(botId, { dirOf: uploadsDirOf }).map((file) => file.storedName),
    [name],
    '回到可被引用的附件列表',
  );
  assert.equal(isStoredUploadPresent(botId, name, { dirOf: uploadsDirOf }), true, '能下载（存在性检查为真）');
  assert.equal(uploadsUsage([botId], uploadsDirOf).totalFiles, 1, '计入配额');
  assert.equal(trashedOfBot(botId).length, 0, '回收站里那条没了');
});

test('配额清扫删掉的正常附件：恢复后照样是正式附件', () => {
  const botId = 'bot-published-quota';
  const name = hexName('published-quota');
  // 配额 10 字节、文件 20 字节 → 按配额进回收站（不是按保留期）。
  plant(uploadsDirOf(botId), name, 0.5, 'x'.repeat(20));

  const result = sweep([botId], { retentionDays: 30, quotaMb: 10 / (1024 * 1024) });
  assert.equal(result.byQuota, 1, JSON.stringify(result));
  assert.equal(result.byAge, 0);

  const [entry] = trashedOfBot(botId);
  assert.ok(entry);
  assert.equal(entry.origin, 'published', '配额清掉的是正式附件，来源不变');

  restoreTrashedUpload({ bucket: entry.bucket, botId, storedName: name }, { dataDir });
  assert.equal(fs.existsSync(path.join(uploadsDirOf(botId), name)), true);
  assert.equal(uploadsUsage([botId], uploadsDirOf).totalBytes, 20, '恢复后字节数照旧计入');
});

test('老条目（没有 `.staging/` 那一层）：按正式附件处理，恢复照旧（向后兼容）', () => {
  // 本改动之前搬进回收站的文件就长这样：`<日期>/<botId>/<name>`，来源无从得知。
  const botId = 'bot-legacy';
  const name = hexName('legacy');
  const bucket = '2026-01-02T03-04-05-006Z';
  const legacyDir = path.join(uploadsTrashRoot({ dataDir }), bucket, botId);
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, name), 'legacy bytes');

  const [entry] = trashedOfBot(botId);
  assert.ok(entry, '老条目照样能列出来');
  assert.equal(entry.origin, 'published', '没标记 = 已发布（保守但可用；见模块注释）');
  assert.equal(entry.trashedAt, Date.parse('2026-01-02T03:04:05.006Z'), '时间仍从目录名读');

  const restored = restoreTrashedUpload({ bucket, botId, storedName: name }, { dataDir });
  assert.equal(restored.path, path.join(uploadsDirOf(botId), name));
  assert.equal(fs.existsSync(path.join(legacyDir, name)), false);
});

test('`moveUploadsToTrash` 显式收 staging：残片与正式附件进**不同**的批次目录', () => {
  const botId = 'bot-mixed-batch';
  const publishedFile = plant(uploadsDirOf(botId), hexName('mixed-pub'), 1);
  const staged = plant(stagingDirOf(uploadsDirOf(botId)), `${hexName('mixed-frag')}.part`, 1);

  const moved = moveUploadsToTrash(
    [
      { botId, storedName: path.basename(publishedFile), path: publishedFile, bytes: 10 },
      { botId, storedName: path.basename(staged), path: staged, bytes: 10, origin: 'staging' },
    ],
    { dataDir },
  );
  assert.equal(moved.moved.length, 2, JSON.stringify(moved.failed));
  const byOrigin = new Map(moved.moved.map((entry) => [entry.origin, entry]));
  const published = byOrigin.get('published')!;
  const staging = byOrigin.get('staging')!;
  assert.equal(
    path.dirname(published.path),
    path.join(uploadsTrashRoot({ dataDir }), published.bucket, botId),
    '正式附件就在 `<botId>/` 下',
  );
  assert.equal(
    path.dirname(staging.path),
    path.join(uploadsTrashRoot({ dataDir }), staging.bucket, botId, UPLOADS_TRASH_STAGING_DIRNAME),
    '残片在 `<botId>/.staging/` 下',
  );
  assert.notEqual(published.bucket, staging.bucket, '一种来源一个批次目录：批次 + 名字唯一定位一个条目');
});

test('物理删：7 天后残片真的没了，`.staging/` 空层也跟着收掉', async () => {
  const botId = 'bot-fragment-prune';
  plant(stagingDirOf(uploadsDirOf(botId)), `${hexName('fragment-prune')}.part`, 3);
  assert.equal(sweep([botId]).stagingRemoved, 1);

  const [entry] = trashedOfBot(botId);
  assert.ok(entry);
  const bucketDir = path.join(uploadsTrashRoot({ dataDir }), entry.bucket);
  assert.equal(fs.existsSync(path.join(bucketDir, botId, UPLOADS_TRASH_STAGING_DIRNAME)), true);

  const pruned = await pruneUploadsTrash({ dataDir, now: Date.now() + 8 * DAY });
  assert.ok(pruned.removed.includes(`${entry.bucket}/${botId}/${UPLOADS_TRASH_STAGING_DIRNAME}/${entry.storedName}`));
  assert.equal(fs.existsSync(entry.path), false, '残片物理删了（7 天窗口结束）');
  assert.equal(fs.existsSync(path.join(bucketDir, botId)), false, '空层 `<botId>/.staging` 与 `<botId>` 都收掉了');
});
