/**
 * R-10 段 2 的 journal 只读面：`GET /api/memory/:scope/journal`（D216）。
 *
 * 为什么这条用例必须在后端：真 journal 行的注释是 `m:<ISO 时间戳> src:<src>`（`appendJournalLine` 写的），
 * 与 L1 条目的 `m:<day> src:<src>` **不是一个形状** —— 段 1 的 `stripMemoryMeta` 只认后者。所以
 * 「注释原文不进页面」（R-10 判据 ④）这件事，在 journal 这一侧是**后端**剥的：路由复用
 * `src/memory/journal.ts` 的 `journalHitLine`（journal 注释唯一的剥离规则），不另写一份正则。
 * 前端渲染用例只能用 `m:<day>` 形状的夹具（它能剥的那种），真形状由这条用例钉住。
 *
 * 四条：① 空目录 = 200 + `days: []`（不是 404、不是 undefined）；② 真 ISO 注释在响应里一个字都不剩，
 * 正文一字不改；③ 按天升序返回（倒序是展示层的事，见 `test/web-render-memory-tab.test.ts`）；
 * ④ 两个 400（未知作用域 / 缺 `conversationId`）跟同文件的其它路由一致。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-journal-route-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { appendJournalLine, journalFile } = await import('../src/memory/journal.js');

const created = platform.store.createBot({ name: 'JournalPageBot' });
const bot = platform.store.getBot(created.id)!;
const conversationId = String((await platform.ensureDmThread(bot.id)).id);

const getJournal = async (query: string, scope = 'bot'): Promise<{ status: number; body: any }> => {
  const res = await app.request(`/api/memory/${scope}/journal${query}`);
  return { status: res.status, body: await res.json() };
};

// 时区钉成 UTC：日期 / `HH:MM` 前缀按实例时区算（见 `test/memory-journal-timezone.test.ts`），这里只测注释剥离。
const DAY_A = Date.UTC(2026, 10, 9, 8, 31);
const DAY_B = Date.UTC(2026, 10, 10, 9, 2);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('空目录：200 + `days: []` + 目录路径（不是 404，也不是 undefined）', async () => {
  const res = await getJournal(`?conversationId=${conversationId}`);

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.days, []);
  assert.equal(res.body.scope, 'bot');
  assert.ok(String(res.body.dir).endsWith(`${path.sep}journal`), `目录要在响应里：${res.body.dir}`);
  // 只读路由：一次 GET 不该把目录造出来。
  assert.equal(fs.existsSync(res.body.dir), false, '读空目录不建目录');
});

test('真 ISO 注释在响应里一个字都不剩，正文一字不改；按天升序', async () => {
  assert.equal(
    appendJournalLine({ botId: bot.id, text: '记忆 add：生产端口是 3210。', src: 'tool', at: DAY_A, timeZone: 'UTC' }),
    true,
  );
  assert.equal(appendJournalLine({ botId: bot.id, text: '定时运行完成', src: 'routine/abc', at: DAY_B, timeZone: 'UTC' }), true);

  // 先确认盘上确实写进了注释（否则这条用例什么也没证明）。
  const raw = fs.readFileSync(journalFile(bot.id, DAY_B, 'UTC'), 'utf-8');
  assert.match(raw, /<!-- m:\d{4}-\d{2}-\d{2}T[\d:.]+Z src:routine\/abc -->/, `盘上的行应该带注释：${raw}`);

  const res = await getJournal(`?conversationId=${conversationId}`);
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.body.days.map((day: any) => day.day),
    ['2026-11-09', '2026-11-10'],
    '按天升序；倒序是页面（展示层）的事',
  );
  assert.deepEqual(res.body.days[0].lines, ['08:31 记忆 add：生产端口是 3210。'], '正文与时间前缀一字不改，注释没了');
  assert.deepEqual(res.body.days[1].lines, ['09:02 定时运行完成']);

  // 判据 ④ 的硬断言：整个响应里不许出现注释的任何一个片段。
  const payload = JSON.stringify(res.body);
  assert.equal(payload.includes('<!--'), false, `注释进了响应：${payload}`);
  assert.equal(payload.includes('src:'), false, '`src:` 是注释原文，不该出接口');
  assert.equal(payload.includes('T09:02:00.000Z'), false, 'ISO 时间戳也不该漏出去');
});

test('另一个 Bot 的 journal 不串场（按 conversationId 定位 Bot）', async () => {
  const other = platform.store.createBot({ name: 'OtherBot' });
  const otherConversation = String((await platform.ensureDmThread(other.id)).id);

  const res = await getJournal(`?conversationId=${otherConversation}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.days, []);
  assert.equal(String(res.body.dir).includes(bot.id), false, '目录得是那个 Bot 自己的');
});

test('两个 400：未知作用域 / 缺 conversationId（与同文件其它路由一致）', async () => {
  const badScope = await getJournal(`?conversationId=${conversationId}`, 'nope');
  assert.equal(badScope.status, 400);
  assert.equal(badScope.body.error, '未知作用域');

  const noConversation = await getJournal('');
  assert.equal(noConversation.status, 400);
  assert.equal(noConversation.body.error, 'conversationId 必填');
});
