import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-create-id-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { BotIdExistsError, BotIdInvalidError } = await import('../src/domain/store.js');
const { createPlatformPlugin } = await import('../src/plugins/platform.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('createBot: 指定合规 id 创建', () => {
  const customId = 'my-custom-bot-1';
  const bot = platform.store.createBot({ name: 'Alpha Bot', id: customId });

  assert.equal(bot.id, customId);
  const fetched = platform.store.getBot(customId);
  assert.ok(fetched, 'getBot(id) 必须存在');
  assert.equal(fetched.id, customId);
  assert.equal(fetched.name, 'Alpha Bot');

  const yamlPath = path.join(data, 'bots', customId, 'bot.yaml');
  assert.ok(fs.existsSync(yamlPath), `bots/${customId}/bot.yaml 必须存在`);
});

test('createBot: 重复指定已存在的 id 抛错，断言没有生成 xxx-2 目录', () => {
  const customId = 'collision-bot';
  platform.store.createBot({ name: 'Collision First', id: customId });
  assert.ok(fs.existsSync(path.join(data, 'bots', customId)));

  assert.throws(
    () => {
      platform.store.createBot({ name: 'Collision Second', id: customId });
    },
    (err: unknown) => {
      assert.ok(err instanceof BotIdExistsError);
      assert.ok((err as Error).message.includes('已被占用'));
      return true;
    },
  );

  const suffixedDir = path.join(data, 'bots', `${customId}-2`);
  assert.ok(!fs.existsSync(suffixedDir), '绝不静默生成 -2 目录');
});

test('createBot: 非法 id 创建抛错', () => {
  const illegalIds = [
    'Bad-Id', // 含大写字母
    'bad_id', // 含下划线
    'bad id', // 含空格
    ' bad-id', // 前导空格
    'bad-id ', // 后置空格
    'a'.repeat(41), // 超长 > 40 字符
    '', // 空串
    '   ', // 纯空格
    '-bad-id', // 以连字符开头
    'bot@test', // 特殊字符
  ];

  for (const illegalId of illegalIds) {
    assert.throws(
      () => {
        platform.store.createBot({ name: 'Test Invalid', id: illegalId });
      },
      (err: unknown) => {
        assert.ok(err instanceof BotIdInvalidError, `id="${illegalId}" 必须抛出 BotIdInvalidError`);
        assert.ok((err as Error).message.includes('不合法'));
        return true;
      },
      `id="${illegalId}" 应该校验失败抛出错误`,
    );
  }
});

test('createBot: 不传 id 行为完全不变', () => {
  // 1. 英文名生成原名 slug
  const bot1 = platform.store.createBot({ name: 'UniqueName' });
  assert.equal(bot1.id, 'uniquename');

  // 2. 重复英文名自动加 -2
  const bot2 = platform.store.createBot({ name: 'UniqueName' });
  assert.equal(bot2.id, 'uniquename-2');

  // 3. 中文名生成基于短指纹的安全 id
  const botChinese = platform.store.createBot({ name: '中文助理' });
  assert.match(botChinese.id, /^bot-[a-z0-9]{4}$/);
});

test('createBotFromTemplate: 模板创建支持显式指定 id', () => {
  const customId = 'custom-dev-expert';
  const bot = platform.store.createBotFromTemplate('dev', {
    name: '开发专家',
    id: customId,
  });

  assert.equal(bot.id, customId);
  const fetched = platform.store.getBot(customId);
  assert.ok(fetched);
  assert.equal(fetched.id, customId);
  assert.ok(fs.existsSync(path.join(data, 'bots', customId, 'bot.yaml')));

  // 重复模板创建抛错
  assert.throws(
    () => {
      platform.store.createBotFromTemplate('dev', {
        name: '开发专家二代',
        id: customId,
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof BotIdExistsError);
      return true;
    },
  );

  // 非法 id 模板创建抛错
  assert.throws(
    () => {
      platform.store.createBotFromTemplate('dev', {
        name: '开发专家非法',
        id: 'Invalid_Id',
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof BotIdInvalidError);
      return true;
    },
  );
});

test('platform tool: bots.create 支持显式指定 id 与回执校验', async () => {
  const plugin = createPlatformPlugin((platform as any).services);
  const tool = plugin.tools?.[0];
  assert.ok(tool);

  // 1. 成功指定 id 创建
  const res = await (tool.execute as any)({
    action: 'bots.create',
    name: 'Tool Created Bot',
    id: 'tool-custom-id',
  });
  assert.equal(res.isError, undefined);
  assert.equal(res.details.bot.id, 'tool-custom-id');
  assert.ok(res.output[0].text.includes('ID: `tool-custom-id`'));

  // 2. 重复 id 报错
  const resDup = await (tool.execute as any)({
    action: 'bots.create',
    name: 'Tool Dup Bot',
    id: 'tool-custom-id',
  });
  assert.equal(resDup.isError, true);
  assert.ok(resDup.output[0].text.includes('已被占用'));

  // 3. 非法 id 报错
  const resInvalid = await (tool.execute as any)({
    action: 'bots.create',
    name: 'Tool Invalid Bot',
    id: 'Bad_Id',
  });
  assert.equal(resInvalid.isError, true);
  assert.ok(resInvalid.output[0].text.includes('不合法'));

  // 4. 空串 id 按未提供处理（自动生成）
  const resEmpty = await (tool.execute as any)({
    action: 'bots.create',
    name: 'Tool Empty Id Bot',
    id: '   ',
  });
  assert.equal(resEmpty.isError, undefined);
  assert.equal(resEmpty.details.bot.id, 'tool-empty-id-bot');
});

test('POST /api/bots: 接口端到端测试', async () => {
  // 1. 成功指定合规 id
  const res1 = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Api Bot', id: 'api-bot-explicit' }),
  });
  assert.equal(res1.status, 200);
  const data1 = (await res1.json()) as any;
  assert.equal(data1.id, 'api-bot-explicit');
  assert.equal(data1.name, 'Api Bot');

  // 2. 重复 id 返回 409
  const resDup = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Api Bot Dup', id: 'api-bot-explicit' }),
  });
  assert.equal(resDup.status, 409);
  const dataDup = (await resDup.json()) as any;
  assert.ok(dataDup.error.includes('已被占用'));

  // 3. 非法 id 返回 400
  const resInvalid = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Api Bot Invalid', id: 'Bad_Id' }),
  });
  assert.equal(resInvalid.status, 400);
  const dataInvalid = (await resInvalid.json()) as any;
  assert.ok(dataInvalid.error.includes('不合法'));

  // 4. 模板创建支持显式指定 id
  const resTpl = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Api Dev Bot', template: 'dev', id: 'api-dev-explicit' }),
  });
  assert.equal(resTpl.status, 200);
  const dataTpl = (await resTpl.json()) as any;
  assert.equal(dataTpl.id, 'api-dev-explicit');

  // 5. 不传 id 正常自动生成
  const resNormal = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Api Normal Bot' }),
  });
  assert.equal(resNormal.status, 200);
  const dataNormal = (await resNormal.json()) as any;
  assert.equal(dataNormal.id, 'api-normal-bot');
});
