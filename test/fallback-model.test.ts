import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory: never touch the real ~/.pi-bot.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-fallback-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { DomainStore } = await import('../src/domain/store.js');

const REF = 'home/opencode-go/deepseek-v4.1-flash';
const yamlOf = (botId: string): string => fs.readFileSync(path.join(data, 'bots', botId, 'bot.yaml'), 'utf-8');
const hasKey = (text: string): boolean => /^fallbackModel:/m.test(text);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('反控：没配 fallbackModel 时 getBot 没有这个键，bot.yaml 也不多一行', () => {
  const bot = platform.store.createBot({ name: '无备用模型' });
  const loaded = platform.store.getBot(bot.id);
  assert.ok(loaded);
  assert.equal(loaded.fallbackModel, undefined);
  assert.equal(hasKey(yamlOf(bot.id)), false, 'bot.yaml 里不该凭空出现 fallbackModel');

  // 改一个别的字段再存：不能「顺手」把这个键写进去。
  platform.store.saveBot({ ...loaded, name: '无备用模型改名' });
  const saved = platform.store.getBot(bot.id);
  assert.equal(saved?.name, '无备用模型改名');
  assert.equal(saved?.fallbackModel, undefined);
  assert.equal(hasKey(yamlOf(bot.id)), false, '改别的字段也不许写出这个键');
});

test('配了 fallbackModel：读出来与写进去逐字相同（含冷启动）', () => {
  const bot = platform.store.createBot({ name: '带备用模型' });
  platform.store.saveBot({ ...platform.store.requireBot(bot.id), fallbackModel: REF });

  assert.equal(platform.store.getBot(bot.id)?.fallbackModel, REF);
  assert.match(yamlOf(bot.id), /^fallbackModel: home\/opencode-go\/deepseek-v4\.1-flash$/m);

  // 新的 DomainStore 只读盘，确认这份值真的落在 yaml 里。
  const fresh = new DomainStore();
  assert.equal(fresh.getBot(bot.id)?.fallbackModel, REF);
});

test('往返：只改 name 保存后 fallbackModel 与其它字段都还在', async () => {
  const bot = platform.store.createBot({ name: '往返Bot', title: '标题' });
  platform.store.saveBot({
    ...platform.store.requireBot(bot.id),
    fallbackModel: REF,
    thinkingLevel: 'medium',
    defaultEnv: 'jp-arm',
    plugins: { 'bot-comm': { scope: 'global' } },
    overrides: { 'runtime.concurrency': 2 },
  });

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '往返Bot改名' }),
  });
  assert.equal(res.status, 200);

  const saved = platform.store.getBot(bot.id);
  assert.equal(saved?.name, '往返Bot改名');
  assert.equal(saved?.fallbackModel, REF, '改别的字段不能把备用模型抹掉');
  assert.equal(saved?.thinkingLevel, 'medium');
  assert.equal(saved?.defaultEnv, 'jp-arm');
  assert.deepEqual(saved?.overrides, { 'runtime.concurrency': 2 });

  const fresh = new DomainStore();
  assert.equal(fresh.getBot(bot.id)?.fallbackModel, REF);
});

test('手写未知类型 fallbackModel: 123 不崩，按「没配」处理', () => {
  const bot = platform.store.createBot({ name: '脏值Bot' });
  const file = path.join(data, 'bots', bot.id, 'bot.yaml');
  fs.appendFileSync(file, '\nfallbackModel: 123\n');

  const fresh = new DomainStore();
  const loaded = fresh.getBot(bot.id);
  assert.ok(loaded);
  assert.equal(loaded.fallbackModel, undefined, '数字不是模型引用，按没配处理');

  // 选择：脏值当没配，不在读取时改文件；下一次保存自然把这一行丢掉（与 `pinned: "yes"` 的既有口径一致）。
  fresh.saveBot({ ...loaded, name: '脏值Bot改名' });
  assert.equal(hasKey(fs.readFileSync(file, 'utf-8')), false);
});

test('空串 / 纯空白 = 没配：读出来是 undefined，写口也不落盘', () => {
  const bot = platform.store.createBot({ name: '空串Bot' });
  const file = path.join(data, 'bots', bot.id, 'bot.yaml');
  fs.appendFileSync(file, '\nfallbackModel: "   "\n');

  const fresh = new DomainStore();
  const loaded = fresh.getBot(bot.id);
  assert.ok(loaded);
  assert.equal(loaded.fallbackModel, undefined);

  // 写口同样收口：非字符串脏值（路由会把请求体直接摊进 BotConfig）不许落到 yaml。
  fresh.saveBot({ ...loaded, fallbackModel: 123 as unknown as string });
  assert.equal(hasKey(fs.readFileSync(file, 'utf-8')), false);
  assert.equal(fresh.getBot(bot.id)?.fallbackModel, undefined);
});
