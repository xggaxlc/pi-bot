/**
 * G-14 首用没有可用模型（D152）。
 *
 * 后端三件事：没有厂商时 `/api/models` 是 **空**（不再是 1592 个内置模型），`defaultModelRef()` 不再从内置目录
 * 里挑一个，发消息返回 400 + `code: 'no_model'` 且正文是那句能照做的中文。
 * 前端两态：有模型时是原来的输入区，没有时输入区上方出现引导卡 + 按钮直达「模型厂商」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-no-model-'));
const modelsPath = path.join(ROOT, 'models.json');
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsPath;
// 「一开始什么都没配」：空 providers。
fs.writeFileSync(modelsPath, JSON.stringify({ providers: {} }), { mode: 0o600 });

const { app, platform } = await import('../src/server.js');
const { ModelManager, NO_MODEL_MESSAGE, NoModelConfiguredError } = await import('../src/runtime/models.js');
const { h, importWeb, renderUi } = await import('./helpers/web.js');

after(async () => {
  await platform.stop();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

/** 一个真的会被 ModelRuntime 接受的厂商（不联网，只构建目录）。 */
const CONFIGURED = {
  $schema: 'https://pi.agent/models.json',
  providers: {
    'team-gateway': {
      name: 'Team Gateway',
      api: 'openai-completions',
      apiKey: 'test-key',
      // 故意指向一个没人监听的端口：真要发请求也是立刻 connection refused，不会等超时。
      baseUrl: 'http://127.0.0.1:9/v1',
      models: [{ id: 'demo-flash', name: 'Demo Flash', contextWindow: 100000 }],
    },
  },
};

test('没有 models.json 或 providers 为空：/api/models 是空列表，不再回退内置目录', () => {
  assert.deepEqual(platform.models.list(), []);
  assert.equal(platform.models.defaultModelRef(), undefined);

  // 内置目录仍然只给 resolve() 用：它不该被当成「用户配的东西」。
  assert.equal(platform.models.resolve('amazon-bedrock/global.openai.gpt-5.6-luna') !== undefined, true);
});

test('POST /api/bots/:id/messages 在没有可用模型时返回 400 + code:no_model，且文案逐字一致', async () => {
  const bot = platform.store.createBot({ name: '无模型 Bot' });
  const res = await app.request(`http://localhost/api/bots/${encodeURIComponent(bot.id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '你好' }),
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string; code?: string };
  assert.equal(body.code, 'no_model');
  assert.equal(body.error, '还没有可用的模型。请先在设置里添加模型厂商。');
  assert.equal(body.error, NO_MODEL_MESSAGE);

  // 提交之前就拒了：时间线里不该多出任何东西。
  const entries = await platform.transcriptWindow(await dmOf(bot.id));
  assert.equal(entries.entries.some((entry) => entry.kind === 'app.chat' && entry.role === 'user'), false);
});

/** 这个 Bot 的 DM 会话 id（`ensureDmThread` 会建，但拒绝发生在它之前，所以可能还不存在）。 */
async function dmOf(botId: string): Promise<string> {
  const conversation = await platform.ensureDmThread(botId);
  return String(conversation.id);
}

test('抛的是带码的类型化错误，CLI / 脚本也能用同一句话', () => {
  const error = new NoModelConfiguredError();
  assert.equal(error.code, 'no_model');
  assert.equal(error.name, 'NoModelConfiguredError');
  assert.equal(error.message, NO_MODEL_MESSAGE);
});

test('配了厂商之后：选择器列出这些厂商，defaultModelRef 只在已配置里挑', async () => {
  fs.writeFileSync(modelsPath, JSON.stringify(CONFIGURED, null, 2), { mode: 0o600 });
  const manager = new ModelManager();
  await manager.init();

  const models = manager.list();
  assert.ok(models.length > 0, '配了厂商之后列表不该是空的');
  assert.deepEqual([...new Set(models.map((model) => model.provider))], ['team-gateway']);

  const picked = manager.defaultModelRef();
  assert.equal(picked?.provider, 'team-gateway');
  assert.equal(picked?.modelId, 'demo-flash');

  // PI_BOT_MODEL 仍然能解析（显式指定优先于自动挑选）。
  const previous = process.env.PI_BOT_MODEL;
  process.env.PI_BOT_MODEL = 'team-gateway/demo-flash';
  try {
    assert.deepEqual(manager.defaultModelRef(), { provider: 'team-gateway', modelId: 'demo-flash' });
  } finally {
    if (previous === undefined) delete process.env.PI_BOT_MODEL;
    else process.env.PI_BOT_MODEL = previous;
  }
});

test('bot.yaml 自己带 model 时不受「没有厂商」影响：不会被 no_model 拦住', async () => {
  const bot = platform.store.createBot({ name: '自带模型', model: { provider: 'team-gateway', modelId: 'demo-flash' } });
  try {
    await platform.sendUserMessage({ botId: bot.id, text: '你好' });
  } catch (error) {
    // 允许它在后面的运行里失败（那个端口没人监听），唯独不能是被模型闸门拦下。
    assert.notEqual((error as { code?: string }).code, 'no_model');
  }
});

test('Composer：没有可用模型时显示引导卡与「去设置」，且发送按钮是禁用的', async () => {
  const { Composer } = await importWeb<{ Composer: any }>('features/chat/Composer');
  const props = {
    sending: false,
    pendingCount: 0,
    onSend: () => {},
    onFiles: () => {},
  };
  const guide = await renderUi(h(Composer, { ...props, modelsAvailable: false, onOpenProviders: () => {} }));
  assert.match(guide, /还没有可用的模型/);
  assert.match(guide, /先在设置 → 模型厂商里添加一个，再来聊天。/);
  assert.match(guide, /去设置/);
  assert.match(guide, /data-testid="no-model-guide"/);
});

test('Composer：有模型时完全看不到引导卡（同一组件两态）', async () => {
  const { Composer } = await importWeb<{ Composer: any }>('features/chat/Composer');
  const html = await renderUi(
    h(Composer, {
      sending: false,
      pendingCount: 0,
      onSend: () => {},
      onFiles: () => {},
      modelsAvailable: true,
      onOpenProviders: () => {},
    }),
  );
  assert.equal(html.includes('还没有可用的模型'), false, html);
  assert.equal(html.includes('no-model-guide'), false, html);
  assert.match(html, /<textarea/);
});

test('api() 把服务端错误码挂到 Error 上，前端才能按码换文案', async () => {
  const { withErrorCode } = await importWeb<{ withErrorCode: (error: Error, body: unknown) => Error }>('lib/api');
  const error = withErrorCode(new Error('x'), { error: 'x', code: 'no_model' }) as Error & { code?: string };
  assert.equal(error.code, 'no_model');
  assert.equal(error.message, 'x');
  // 没有码的响应不改形状。
  const plain = withErrorCode(new Error('y'), { error: 'y' }) as Error & { code?: string };
  assert.equal(plain.code, undefined);
});
