/**
 * G-5 删 Bot 走回收站（D152）。
 *
 * 两层：`domain/trash.ts` 的纯函数（搬、列、恢复、按名字里的 stamp 过期），以及真正跑一遍
 * `DELETE /api/bots/:id` → `POST /api/trash/:dirname/restore`。后者钉的是「路由不会在失败时假装成功」和
 * 「同 id 已存在时不覆盖」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-trash-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';
// 干净的 models.json：本文件只关心删除/恢复，不希望 G-14 的“没有可用模型”插进来。
process.env.PI_MODELS_PATH = path.join(ROOT, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, JSON.stringify({ providers: {} }));

const { app, platform } = await import('../src/server.js');
const { MaintenanceService } = await import('../src/runtime/maintenance.js');
const { countPurgedThreadIndexRows } = await import('../src/db/thread-index.js');
const { BotIdInTrashError } = await import('../src/domain/store.js');
const {
  TRASH_RETENTION_DAYS,
  TrashEntryNotFoundError,
  TrashRestoreConflictError,
  isSafeBotId,
  isSafeTrashName,
  listTrash,
  moveBotToTrash,
  pruneTrash,
  restoreFromTrash,
  trashRoot,
} = await import('../src/domain/trash.js');

after(async () => {
  await platform.stop();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;

/** 一个最小的 Bot 目录（真实的 `bots/<id>` 形状：SOUL.md + uploads）。 */
function seedBotDir(dataDir: string, id: string): string {
  const dir = path.join(dataDir, 'bots', id);
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${id}\n`);
  fs.writeFileSync(path.join(dir, 'uploads', 'a.txt'), 'hi');
  return dir;
}

test('moveBotToTrash 把目录搬走（不 copy、不 rm），名字里带删除时间', () => {
  const dataDir = path.join(ROOT, 'pure-move');
  const source = seedBotDir(dataDir, 'alpha');
  const now = Date.parse('2026-11-12T03:00:00.000Z');
  const entry = moveBotToTrash('alpha', { dataDir, now: () => now });

  assert.equal(fs.existsSync(source), false, 'bots/<id> 应该已经不在');
  assert.equal(entry.botId, 'alpha');
  assert.equal(entry.dirname, 'alpha--2026-11-12T03-00-00-000Z');
  assert.equal(entry.deletedAt, now);
  const moved = path.join(trashRoot({ dataDir }), entry.dirname);
  assert.equal(fs.readFileSync(path.join(moved, 'SOUL.md'), 'utf8'), '# alpha\n');
  assert.equal(fs.existsSync(path.join(moved, 'uploads', 'a.txt')), true, 'uploads 跟着一起搬');
});

test('目录名带非法 id（/ 或 ..）一律拒绝，不给越界搬目录的机会', () => {
  assert.equal(isSafeBotId('ok-id'), true);
  assert.equal(isSafeBotId('..'), false);
  assert.equal(isSafeBotId('../etc'), false);
  assert.equal(isSafeBotId('a/b'), false);
  assert.equal(isSafeBotId(''), false);
  assert.equal(isSafeTrashName('a--2026-11-12T03-00-00-000Z'), true);
  assert.equal(isSafeTrashName('a--2026-11-12T03-00-00-000Z-1'), true);
  assert.equal(isSafeTrashName('../../etc'), false);
  assert.equal(isSafeTrashName('a--not-a-stamp'), false);

  const dataDir = path.join(ROOT, 'pure-unsafe');
  assert.throws(() => moveBotToTrash('../etc', { dataDir }), /不合法/);
});

test('restoreFromTrash 把目录搬回 bots/<id>；同 id 已存在则报冲突且两边都不动', () => {
  const dataDir = path.join(ROOT, 'pure-restore');
  seedBotDir(dataDir, 'beta');
  const entry = moveBotToTrash('beta', { dataDir });

  // 已经有人用同一个 id 建了新 Bot：不能覆盖。
  seedBotDir(dataDir, 'beta');
  assert.throws(() => restoreFromTrash(entry.dirname, { dataDir }), TrashRestoreConflictError);
  assert.equal(fs.readFileSync(path.join(dataDir, 'bots', 'beta', 'SOUL.md'), 'utf8'), '# beta\n');
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir }), entry.dirname)), true);

  fs.rmSync(path.join(dataDir, 'bots', 'beta'), { recursive: true, force: true });
  const restored = restoreFromTrash(entry.dirname, { dataDir });
  assert.equal(restored.botId, 'beta');
  assert.equal(fs.existsSync(path.join(dataDir, 'bots', 'beta', 'SOUL.md')), true);
  assert.equal(listTrash({ dataDir }).length, 0);

  assert.throws(() => restoreFromTrash(entry.dirname, { dataDir }), TrashEntryNotFoundError);
  assert.throws(() => restoreFromTrash('../../etc', { dataDir }), TrashEntryNotFoundError);
});

test('pruneTrash 按名字里的 stamp 过期（不看 mtime），只删超期的那几个', () => {
  const dataDir = path.join(ROOT, 'pure-prune');
  const now = Date.parse('2026-11-20T00:00:00.000Z');
  const names = [
    `old--${new Date(now - (TRASH_RETENTION_DAYS + 2) * DAY).toISOString().replace(/[:.]/g, '-')}`,
    `edge--${new Date(now - (TRASH_RETENTION_DAYS - 1) * DAY).toISOString().replace(/[:.]/g, '-')}`,
  ];
  for (const name of names) fs.mkdirSync(path.join(trashRoot({ dataDir }), name), { recursive: true });
  // 把 mtime 改成“刚刚”：结论仍然该由名字决定。
  for (const name of names) fs.utimesSync(path.join(trashRoot({ dataDir }), name), new Date(now), new Date(now));

  const result = pruneTrash({ dataDir, now: () => now });
  assert.deepEqual(result.removed, [names[0]]);
  assert.equal(result.kept, 1);
  assert.equal(fs.existsSync(path.join(trashRoot({ dataDir }), names[1])), true);
});

test('DELETE /api/bots/:id 后目录进回收站，恢复接口能把它搬回来', async () => {
  const bot = platform.store.createBot({ name: 'Trash Me', soul: '# 我是被删的\n' });
  const botPath = path.join(ROOT, 'bots', bot.id);
  assert.equal(fs.existsSync(botPath), true);

  const res = await app.request(`http://localhost/api/bots/${encodeURIComponent(bot.id)}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.equal(fs.existsSync(botPath), false, '删除后 bots/<id> 应该不在了');
  assert.equal(platform.store.getBot(bot.id), undefined);

  const listed = await app.request('http://localhost/api/trash');
  assert.equal(listed.status, 200);
  const payload = (await listed.json()) as {
    entries: Array<{ dirname: string; botId: string; deletedAt: number; idTaken: boolean }>;
    retentionDays: number;
  };
  const entry = payload.entries.find((item) => item.botId === bot.id);
  assert.ok(entry, `回收站里没有 ${bot.id}: ${JSON.stringify(payload)}`);
  assert.equal(payload.retentionDays, TRASH_RETENTION_DAYS);
  assert.equal(entry!.idTaken, false);
  // 列表里不能出现绝对路径。
  assert.equal(JSON.stringify(payload).includes(ROOT), false, '回收站接口泄露了绝对路径');

  const restored = await app.request(
    `http://localhost/api/trash/${encodeURIComponent(entry!.dirname)}/restore`,
    { method: 'POST' },
  );
  assert.equal(restored.status, 200);
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id, '恢复后 getBot 应该回来');
  assert.ok(
    platform.store.listBots().some((candidate) => candidate.id === bot.id),
    '恢复后 listBots() 必须立刻可见（botIds 缓存同步失效）',
  );
  assert.equal(fs.readFileSync(path.join(botPath, 'SOUL.md'), 'utf8'), '# 我是被删的\n');

  // 再删一次：回收站里还有它时，直接按同 id 新建会被拒；若磁盘上已有同 id 目录，恢复必须 409 且不覆盖。
  await app.request(`http://localhost/api/bots/${encodeURIComponent(bot.id)}`, { method: 'DELETE' });
  const second = (await (await app.request('http://localhost/api/trash')).json()) as {
    entries: Array<{ dirname: string; botId: string }>;
  };
  const secondEntry = second.entries.find((item) => item.botId === bot.id)!;
  assert.throws(
    () => platform.store.createBot({ id: bot.id, name: 'Same Id Again', soul: '# 新的\n' }),
    BotIdInTrashError,
  );
  fs.mkdirSync(botPath, { recursive: true });
  fs.writeFileSync(path.join(botPath, 'SOUL.md'), '# 新的\n');
  platform.store.invalidateBotsListing();

  const conflict = await app.request(
    `http://localhost/api/trash/${encodeURIComponent(secondEntry.dirname)}/restore`,
    { method: 'POST' },
  );
  assert.equal(conflict.status, 409);
  assert.match(((await conflict.json()) as { error: string }).error, /已存在/);
  assert.equal(fs.readFileSync(path.join(botPath, 'SOUL.md'), 'utf8'), '# 新的\n', '恢复覆盖了现有的 Bot');

  const missing = await app.request('http://localhost/api/trash/nope--2026-11-12T03-00-00-000Z/restore', {
    method: 'POST',
  });
  assert.equal(missing.status, 404);
});

/**
 * R-17 段 2（D204）：回收站过期清理**连同库行一起处理**。
 *
 * 段 1 的那一版钉的是现状（「只删磁盘目录，DB 行一行不动」），而且是有用的：它挡住了「过期后自动清库」
 * 变成一句假承诺。本段把清理接上之后，钉子必须拔掉——留着它反而钉死了旧行为。**这是有意的修改**，不是
 * 为了让测试变绿。
 *
 * 跑的是**真实入口**：`new MaintenanceService(...).runOnce({ force: true })`，deps 与 `server.ts` 同一套接线
 * （`botRetention` → `Platform.applyTrashRetention`）。过期靠**注入时钟**造，不改目录名：条目名里的 stamp
 * 就是删除时刻，而库行的时间也是真的，两边必须对得上才能验「只清早于删除时间的行」这条判据
 * （同 id 重建之后，新 Bot 的行必须留下）。
 */
test('回收站过期清理把库行一起处理：目录没了、runtime.db 正文没了、thread_index 标记（R-17 段 2）', async () => {
  const bot = platform.store.createBot({ name: 'Prune Me', soul: '# 会被清理的 Bot\n' });
  const conversation = await platform.ensureDmThread(bot.id);
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversation.id, {
      kind: 'app.chat',
      model: [{ role: 'user', content: [{ type: 'text', text: 'prune me' }] }],
      data: { text: 'prune me', author: 'user' },
    } as never);
  }, BACKGROUND_CONTEXT);

  const deleted = await app.request(`http://localhost/api/bots/${encodeURIComponent(bot.id)}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);

  // 反控（同一只 Bot、同一个用例）：不传 `purgeConversations` 删除时，库行一行不动。
  const before = await platform.transcript(String(conversation.id));
  assert.equal(before.length, 1);
  assert.equal((await platform.listThreads(bot.id)).length, 1);

  const entry = listTrash({ dataDir: ROOT }).find((candidate) => candidate.botId === bot.id);
  assert.ok(entry, '删除后回收站里应该有这只 Bot');
  const trashRootDir = trashRoot({ dataDir: ROOT });

  // 时钟拨到过期之后：保留期按目录名里的 stamp 算，不看 mtime。
  const later = Date.now() + (TRASH_RETENTION_DAYS + 2) * DAY;
  const service = new MaintenanceService({
    dataDir: ROOT,
    botIds: () => platform.store.listBots().map((candidate) => candidate.id),
    quotaMb: () => 2048,
    now: () => later,
    // 与 `server.ts` 同一套接线。
    botRetention: (entries) => platform.applyTrashRetention(entries),
  });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error ?? result.note);
  assert.equal(result.trashRemoved.includes(entry!.dirname), true, `过期目录应该被删掉：${JSON.stringify(result.trashRemoved)}`);
  assert.equal(fs.existsSync(path.join(trashRootDir, entry!.dirname)), false);

  assert.deepEqual(await platform.transcript(String(conversation.id)), [], 'runtime.db 的正文应当删掉');
  assert.equal((await platform.listThreads(bot.id)).length, 0, 'thread_index 的行应当被标记（读路径看不见）');
  assert.ok(countPurgedThreadIndexRows(platform.db.db) >= 1, '标记位没写下去');
});
