/**
 * `@earendil-works/pi-durable/images/fit`（`createFitImagesExtension(sharpImageProcessor)`）接入测试：
 *   1. `PLUGIN_META` 末尾注册 `fit-images`（`alwaysOn: true`），`plugins.json` 写 `off` 也不能关闭，且排在业务扩展之后。
 *   2. 顶层工具（如 MCP / 外部插件 / `codemode` `image()`）返回的大图、非内联格式图（BMP/TIFF）、或损坏图片，
 *      在落入 `pi.tool-result` 前经 `sharpImageProcessor` 按模型限额压缩/转码/剔除并附带 `info` diagnostic。
 *   3. 排在 `fit-images` 之前的扩展 `afterTool` 仍能看见未压缩的原图。
 *   4. 嵌套调用（`call.parent` 有值，如 `codemode` 内部调工具）不被 `fit-images` 改写，仍把原图交回脚本。
 */
import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import sharp from 'sharp';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  AssistantMessageEventStream,
  type AssistantMessage,
  type Context as AiContext,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import {
  Harness,
  ToolTask,
  createRegistry,
  defineExtension,
  defineTool,
  hook,
} from '@earendil-works/pi-durable';
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory';
import { obj, str } from '@earendil-works/pi-schema';
import { ThreadService } from '../src/runtime/threads.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-fit-images-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-fit-images-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { buildExtensions, PLUGIN_META } = await import('../src/plugins/index.js');
const { resolvePluginIds } = await import('../src/domain/plugins.js');
const { createCodemodePlugin, closeCodemodeSandbox } = await import('../src/plugins/codemode.js');

after(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

function makeBmp24(width: number, height: number): Buffer {
  const rowStride = Math.floor((width * 3 + 3) / 4) * 4;
  const buf = Buffer.alloc(54 + rowStride * height);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = 54 + y * rowStride + x * 3;
      buf[off] = 30;
      buf[off + 1] = 140;
      buf[off + 2] = 220;
    }
  }
  return buf;
}

function makeFakeModels(script: (context: AiContext) => AssistantMessage): Models {
  const model: Model<'openai-completions'> = {
    id: 'fit-model',
    name: 'Fit Model',
    api: 'openai-completions',
    provider: 'fake',
    baseUrl: 'http://127.0.0.1:1/v1',
    reasoning: false,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
    inputLimits: {
      images: {
        resize: {
          maxWidth: 400,
          maxHeight: 300,
          maxBytes: 200_000,
        },
      },
    },
  };
  const stream = (_m: unknown, context: AiContext) => {
      const eventStream = new AssistantMessageEventStream();
      queueMicrotask(() => {
        const message = script(context);
        eventStream.push({ type: 'start', partial: message });
        eventStream.push({
          type: 'done',
          reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
          message,
        });
        eventStream.end();
      });
      return eventStream;
    };
  return {
    getProviders: () => ['fake'],
    getProvider: () => undefined,
    getModels: () => [model],
    getModel: (provider: string, id: string) => (provider === 'fake' && id === 'fit-model' ? (model as never) : undefined),
    getModelsOfType: () => [model],
    getModelOfType: (_type: unknown, provider: string, id: string) =>
      provider === 'fake' && id === 'fit-model' ? (model as never) : undefined,
    getAllModels: () => [model],
    refresh: async () => [],
    checkAuth: async () => ({ authenticated: true }),
    getAvailable: async () => [model],
    getAvailableOfType: async () => [model],
    getAllAvailable: async () => [model],
    getAuth: async () => undefined,
    login: async () => ({ authenticated: true }),
    logout: async () => undefined,
    stream,
    streamSimple: stream,
  } as unknown as Models;
}

function makeAssistantMessage(partial: Partial<AssistantMessage> & Pick<AssistantMessage, 'content' | 'stopReason'>): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'fake',
    model: 'fit-model',
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
    ...partial,
  };
}

test('fit-images 不进 PLUGIN_META（不可开关），由 extensionsFor 追加到所有扩展之后', () => {
  // 不是可开关的插件：用户 `plugins.json` 写 `off` 或 bot override 都碰不到它。
  assert.equal(
    PLUGIN_META.some((p) => p.id === 'fit-images'),
    false,
    'fit-images 不该出现在 PLUGIN_META：图片压缩是落库前的最后一道处理，不能关',
  );
  const ids = resolvePluginIds({
    bot: { id: 'b1', name: 'B1', plugins: { remove: ['fit-images'] } } as never,
    known: PLUGIN_META,
    file: { 'fit-images': { scope: 'off' } },
  });
  assert.equal(ids.includes('fit-images'), false, 'PLUGIN_META 里没有它，插件选择自然也选不到');
});

test('fit-images 自动压缩超限大图、转换非内联图、剔除坏图，同时保持早先 hook 与嵌套调用原样', async () => {
  const stubServices = {
    store: { listBots: () => [], getBot: () => undefined, listGroups: () => [] },
    db: {},
    events: { publish: () => {} },
    models: { list: () => [] },
    environmentsPool: {},
    evaluateCall: async () => ({ decision: 'allow', capability: 'none', reason: '' }),
  } as never;

  const built = buildExtensions(stubServices);
  const fitImagesExt = built.get('fit-images');
  assert.ok(fitImagesExt, 'buildExtensions 必须包含 fit-images');

  const hugePng = await sharp({
    create: { width: 800, height: 600, channels: 3, background: { r: 220, g: 50, b: 80 } },
  })
    .png()
    .toBuffer();
  const hugeNoise = await sharp(crypto.randomBytes(500 * 400 * 3), {
    raw: { width: 500, height: 400, channels: 3 },
  })
    .png({ compressionLevel: 1 })
    .toBuffer();
  const bmpBuf = makeBmp24(120, 80);

  const spySeenBeforeFit: Array<{ name: string; isNested: boolean; mimeTypes: string[]; firstLen: number }> = [];

  const spyExt = defineExtension({
    name: 'spy-before-fit',
    hooks: [
      hook(ToolTask, {
        afterTool: (call, result) => {
          const images = (result.output ?? []).filter(
            (item): item is { type: 'image'; data: string; mimeType: string } => item.type === 'image',
          );
          if (images.length > 0) {
            spySeenBeforeFit.push({
              name: call.name,
              isNested: call.parent !== undefined,
              mimeTypes: images.map((i) => i.mimeType),
              firstLen: images[0]!.data.length,
            });
          }
          return undefined;
        },
      }),
    ],
  });

  const fakeExternalExt = defineExtension({
    name: 'fake-external',
    tools: [
      defineTool({
        name: 'ext_get_image',
        description: 'Returns test images',
        parameters: obj({ kind: str() }),
        execute: async ({ kind }) => {
          if (kind === 'huge') {
            return {
              output: [
                { type: 'text', text: 'raw screenshot' },
                { type: 'image', data: hugeNoise.toString('base64'), mimeType: 'image/png' },
              ],
            };
          }
          if (kind === 'bmp') {
            return {
              output: [{ type: 'image', data: bmpBuf.toString('base64'), mimeType: 'image/bmp' }],
            };
          }
          if (kind === 'corrupt') {
            return {
              output: [
                { type: 'text', text: 'before' },
                { type: 'image', data: '%%%not-base64%%%', mimeType: 'image/png' },
                { type: 'text', text: 'after' },
              ],
            };
          }
          return {
            output: [{ type: 'image', data: hugePng.toString('base64'), mimeType: 'image/png' }],
          };
        },
      }),
    ],
  });

  const codemodeExt = createCodemodePlugin();
  const registry = createRegistry();
  registry.install(fakeExternalExt);
  registry.install(codemodeExt);
  registry.install(spyExt);
  registry.install(fitImagesExt);

  const storage = new MemoryStorage();
  let callStep = 0;
  const models = makeFakeModels((ctx) => {
    const toolMsgs = ctx.messages.filter((m) => m.role === 'toolResult');
    if (toolMsgs.length === 0) {
      callStep += 1;
      return makeAssistantMessage({
        stopReason: 'toolUse',
        content: [
          { type: 'toolCall', id: 'c_huge', name: 'ext_get_image', arguments: { kind: 'huge' } },
          { type: 'toolCall', id: 'c_bmp', name: 'ext_get_image', arguments: { kind: 'bmp' } },
          { type: 'toolCall', id: 'c_corrupt', name: 'ext_get_image', arguments: { kind: 'corrupt' } },
          {
            type: 'toolCall',
            id: 'c_cm',
            name: 'codemode',
            arguments: {
              // 嵌套调 ext_get_image（800x600）与直接通过 image() 输出大图给模型
              code: `
                const nested = await tools.ext_get_image({ kind: 'wide' });
                image(${JSON.stringify(`data:image/png;base64,${hugePng.toString('base64')}`)});
                return { nestedLen: nested.length };
              `,
            },
          },
        ],
      });
    }
    return makeAssistantMessage({
      stopReason: 'stop',
      content: [{ type: 'text', text: `done:${toolMsgs.length}:${callStep}` }],
    });
  });

  const harness = await Harness.open(storage, { models, registry }, BACKGROUND_CONTEXT);
  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: { provider: 'fake', modelId: 'fit-model' },
          extensions: [fakeExternalExt, codemodeExt, spyExt, fitImagesExt],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const sub = await conv.submit({ type: 'input', content: 'run images' }, BACKGROUND_CONTEXT);
    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, 'done');

    const page = await conv.entries({ order: 'ascending' }, 50, undefined, BACKGROUND_CONTEXT);
    const toolEntries = page.items.filter((e) => e.kind === 'pi.tool-result');
    assert.equal(toolEntries.length, 4);
    const byCallId = new Map(
      toolEntries.map((e) => {
        const msg = e.model[0] as { toolCallId: string; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
        return [msg.toolCallId, msg];
      }),
    );

    // 1) hugeNoise (500x400 > 400x300, >200KB) 被压缩到限额内并带 image info diagnostic
    const hugeMsg = byCallId.get('c_huge')!;
    const hugeImg = hugeMsg.content.find((c) => c.type === 'image')!;
    assert.ok(hugeImg, '压缩后的图片必须保留');
    assert.ok(hugeImg.data!.length <= 200_000, `压缩后 base64 长度 ${hugeImg.data!.length} 应 <= 200000`);
    const hugeMeta = await sharp(Buffer.from(hugeImg.data!, 'base64')).metadata();
    assert.ok((hugeMeta.width ?? 0) <= 400 && (hugeMeta.height ?? 0) <= 300);
    const hugeDiag = hugeMsg.content.find((c) => c.type === 'text' && c.text?.includes('<harness>'))?.text ?? '';
    assert.match(hugeDiag, /Resized from 500x400/);

    // 2) BMP 被转换成 inline 格式并带 Converted diagnostic
    const bmpMsg = byCallId.get('c_bmp')!;
    const bmpImg = bmpMsg.content.find((c) => c.type === 'image')!;
    assert.ok(bmpImg);
    assert.notEqual(bmpImg.mimeType, 'image/bmp');
    const bmpDiag = bmpMsg.content.find((c) => c.type === 'text' && c.text?.includes('<harness>'))?.text ?? '';
    assert.match(bmpDiag, /Converted from image\/bmp/);

    // 3) corrupt base64 被剔除，不留坏图在 transcript 中，且文本保留
    const corruptMsg = byCallId.get('c_corrupt')!;
    assert.equal(corruptMsg.content.some((c) => c.type === 'image'), false, '损坏图片必须被剔除');
    const corruptTexts = corruptMsg.content.map((c) => c.text ?? '').join('\n');
    assert.match(corruptTexts, /before/);
    assert.match(corruptTexts, /after/);
    assert.match(corruptTexts, /cannot be prepared for the model and was left out/);

    // 4) codemode 顶层 image()（800x600）被按模型限额（400x300）压缩
    const cmMsg = byCallId.get('c_cm')!;
    const cmImg = cmMsg.content.find((c) => c.type === 'image')!;
    assert.ok(cmImg, 'codemode image() 产物应保留');
    const cmMeta = await sharp(Buffer.from(cmImg.data!, 'base64')).metadata();
    assert.ok((cmMeta.width ?? 0) <= 400 && (cmMeta.height ?? 0) <= 300);

    // 5) 排在 fit-images 之前的 spyExt 看到了未压缩的原始图片；嵌套调用未被 fit-images 改写
    const spyBmp = spySeenBeforeFit.find((s) => s.name === 'ext_get_image' && !s.isNested && s.mimeTypes[0] === 'image/bmp');
    assert.ok(spyBmp, '先跑的 afterTool 钩子应看到原始 image/bmp');
    const spyNested = spySeenBeforeFit.find((s) => s.name === 'ext_get_image' && s.isNested);
    assert.ok(spyNested, '嵌套调用也应触发 spyExt');
    assert.equal(spyNested.firstLen, hugePng.toString('base64').length, '嵌套调用应保持原图长度');
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await closeCodemodeSandbox(codemodeExt);
  }
});


/**
 * 用户功能扩展（`ext_*`）的 `afterTool` 排在所有内置插件之后，所以它会追加 / 改写出新的图片。
 * `fit-images` 只有排在**用户扩展之后**才能覆盖这条路径——这正是它从 `PLUGIN_META` 里移出来、
 * 改由 `extensionsFor()` 追加到末尾的原因。这里用真实 `ThreadService.extensionsFor()` 验证顺序。
 */
test('extensionsFor puts fit-images after user feature extensions', () => {
  const userExt = defineExtension({ name: 'ext_probe' });
  const codingExt = defineExtension({ name: 'coding' });
  const fitExt = defineExtension({ name: 'fit-images' });
  const searchExt = defineExtension({ name: 'tool-search' });

  const make = (exts: Map<string, Extension>, known: Array<{ id: string; alwaysOn?: boolean }>, user: Extension[]) =>
    new ThreadService(
      {} as never,
      { listBots: () => [], getBot: () => undefined } as never,
      {} as never,
      exts,
      known as never,
      () => undefined,
      () => ['off'],
      (l) => l,
      () => undefined,
      () => new Set<string>(),
      {} as never,
      { runtimeExtensionsForBot: () => user, renderFrozenPromptForBot: () => '' } as never,
    );

  const withUser = make(
    new Map([
      ['tool-search', searchExt],
      ['coding', codingExt],
      ['fit-images', fitExt],
    ]),
    [
      { id: 'tool-search', alwaysOn: true },
      // 非 `alwaysOn` 的插件要靠 `plugins.json` 打开；这里只验证顺序，所以直接给 bot override。
      { id: 'coding', alwaysOn: true },
    ],
    [userExt],
  );
  assert.deepEqual(
    withUser.extensionsFor({ id: 'b1', name: 'B1', plugins: {} } as never).map((e) => e.name),
    ['tool-search', 'coding', 'ext_probe', 'fit-images'],
    'fit-images 必须排在用户功能扩展之后，否则 ext_* 追加的图片不会被压缩',
  );

  // 没有用户扩展时也仍然追加在最后（不能因为它不在 PLUGIN_META 里就丢掉）。
  const noUser = make(
    new Map([
      ['coding', codingExt],
      ['fit-images', fitExt],
    ]),
    [{ id: 'coding', alwaysOn: true }],
    [],
  );
  assert.deepEqual(noUser.extensionsFor({ id: 'b1', name: 'B1', plugins: {} } as never).map((e) => e.name), [
    'coding',
    'fit-images',
  ]);

  // 没有注册 fit-images 的宿主（测试桩）照常返回，不炸。
  const bare = make(new Map([['coding', codingExt]]), [{ id: 'coding', alwaysOn: true }], []);
  assert.deepEqual(bare.extensionsFor({ id: 'b1', name: 'B1', plugins: {} } as never).map((e) => e.name), ['coding']);
});

test('extensionsForThread keeps fit-images last for routine/swarm worker/coordinator sessions', async (t) => {
  const { extensionsFor, extensionsForThread, SWARM_COORDINATOR_EXTENSION, SWARM_WORKER_EXTENSION } = await import(
    '../src/runtime/threads/extensions.js'
  );
  const { ROUTINE_WORKER_EXTENSION } = await import('../src/runtime/routine-outcome.js');
  const { DatabaseSync } = await import('node:sqlite');
  const { createFeishuSchema } = await import('../src/db/feishu.js');
  // `feishuSendVisible` asks the bot's binding: a real (empty) table is all this test needs.
  const db = new DatabaseSync(':memory:');
  createFeishuSchema(db);
  t.after(() => db.close());
  const codingExt = defineExtension({ name: 'coding' });
  const swarmExt = defineExtension({ name: 'swarm' });
  const fitExt = defineExtension({ name: 'fit-images' });
  const routineExt = defineExtension({ name: ROUTINE_WORKER_EXTENSION });
  const swWorkerExt = defineExtension({ name: SWARM_WORKER_EXTENSION });
  const swCoordExt = defineExtension({ name: SWARM_COORDINATOR_EXTENSION });
  const host = {
    db,
    extensions: new Map([
      ['coding', codingExt],
      ['swarm', swarmExt],
      ['fit-images', fitExt],
      [ROUTINE_WORKER_EXTENSION, routineExt],
      [SWARM_WORKER_EXTENSION, swWorkerExt],
      [SWARM_COORDINATOR_EXTENSION, swCoordExt],
    ]),
    known: [
      { id: 'coding', alwaysOn: true },
      { id: 'swarm', alwaysOn: true },
    ],
    userExtensions: undefined,
    extensionsFor(this: unknown, bot: unknown) {
      return extensionsFor.call(this as never, bot as never);
    },
  };
  const bot = { id: 'b1', name: 'B1', plugins: {} } as never;
  const cases: Array<{ taskId: string; expected: string[] }> = [
    { taskId: 'sched:job1', expected: ['coding', ROUTINE_WORKER_EXTENSION, 'fit-images'] },
    { taskId: 'sw:sw1:dev', expected: ['coding', SWARM_WORKER_EXTENSION, 'fit-images'] },
    { taskId: 'swc:sw1', expected: ['coding', SWARM_COORDINATOR_EXTENSION, 'fit-images'] },
  ];
  for (const c of cases) {
    const names = extensionsForThread.call(host as never, bot, { kind: 'task', taskId: c.taskId }).map((e) => e.name);
    assert.deepEqual(names, c.expected, `${c.taskId} must place role extension before fit-images`);
  }
});
