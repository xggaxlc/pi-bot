import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-vision-test-'));
process.env.PI_BOT_DATA = testDir;

const {
  extractModelsFromResponse,
  readModelsJson,
  saveProvider,
  toProviderSummary,
} = await import('../src/domain/providers.js');
const { cleanUserMessageText, createLiveView } = await import('../src/runtime/live-view.js');
import { importWeb } from './helpers/web.js';

// W-w：前端不再自己剥前缀（`cleanDisplayMessage` 已删），只看视图层给它的文本。
const { shouldRenderChatEntry } = await importWeb('features/chat/ChatMessageList');

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

const mockLiveView = createLiveView({
  store: { getBot: () => undefined },
  models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
  threads: { botIdOf: () => undefined },
  memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
} as any);

test('extractModelsFromResponse correctly parses various upstream vision multimodal formats', () => {
  const rawResponse = {
    data: [
      // 1. Direct input array
      {
        id: 'model-input-array',
        name: 'Model Input Array',
        input: ['text', 'image'],
      },
      // 2. architecture.input_modalities
      {
        id: 'model-arch-modalities',
        name: 'Model Arch Modalities',
        architecture: {
          input_modalities: ['text', 'image'],
        },
      },
      // 3. architecture.modality string
      {
        id: 'model-arch-modality-str',
        name: 'Model Arch Modality Str',
        architecture: {
          modality: 'text+image->text',
        },
      },
      // 4. input_modalities array
      {
        id: 'model-input-modalities',
        name: 'Model Input Modalities',
        input_modalities: ['image', 'text'],
      },
      // 5. modalities array (OpenRouter etc.)
      {
        id: 'model-modalities',
        name: 'Model Modalities',
        modalities: ['text', 'image'],
      },
      // 6. capabilities.vision: true
      {
        id: 'model-caps-vision',
        name: 'Model Capabilities Vision',
        capabilities: {
          vision: true,
        },
      },
      // 7. vision: true
      {
        id: 'model-vision-bool',
        name: 'Model Vision Boolean',
        vision: true,
      },
      // 8. vision: 1
      {
        id: 'model-vision-num',
        name: 'Model Vision Number',
        vision: 1,
      },
      // 9. Pure text model
      {
        id: 'model-pure-text',
        name: 'Model Pure Text',
      },
      // 10. Gateway model omitting modality fields, matched via built-in pi-ai catalog
      {
        id: 'opencode-go/deepseek-v4.1-flash',
        display_name: 'DeepSeek V4.1 Flash 1017',
      },
      {
        id: 'remote-gateway/opencode-go/deepseek-v4.1-flash',
      },
      {
        id: 'cpa/gemini-3.8-flash-high',
      },
      {
        id: 'cpa/grok-4.7-build-fast',
      },
      {
        id: 'cpa/translate',
      },
      // 11. Explicit negative upstream modality must NOT be overridden by built-in catalog
      {
        id: 'opencode-go/deepseek-v4.1-flash',
        vision: false,
      },
      {
        id: 'cpa/grok-4.7',
        input: ['text'],
      },
      // 12. Additional upstream vision conventions
      {
        id: 'custom-caps-image',
        capabilities: { image: true },
      },
      {
        id: 'custom-supports-vision',
        supports_vision: true,
      },
      {
        id: 'custom-vision-str',
        vision: 'true',
      },
      // 13. Empty string vision / modality must not block built-in vision fallback
      {
        id: 'opencode-go/deepseek-v4.1-flash',
        vision: '',
      },
      {
        id: 'cpa/grok-4.7',
        architecture: { modality: '   ' },
      },
      // 14. Multi-segment provider prefix (gateway/org/model) matches built-in catalog
      {
        id: 'huggingface/zai-org/GLM-5.3',
      },
    ],
  };

  const models = extractModelsFromResponse(rawResponse);
  assert.equal(models.length, 22);

  // 1-8 all support vision
  assert.deepEqual(models[0].input, ['text', 'image']);
  assert.deepEqual(models[1].input, ['text', 'image']);
  assert.deepEqual(models[2].input, ['text', 'image']);
  assert.deepEqual(models[3].input, ['text', 'image']);
  assert.deepEqual(models[4].input, ['text', 'image']);
  assert.deepEqual(models[5].input, ['text', 'image']);
  assert.deepEqual(models[6].input, ['text', 'image']);
  assert.deepEqual(models[7].input, ['text', 'image']);

  // 9 pure text
  assert.deepEqual(models[8].input, ['text']);

  // 10 gateway models matched from pi-ai built-in catalog
  assert.deepEqual(models[9].input, ['text', 'image']);
  assert.deepEqual(models[10].input, ['text', 'image']);
  assert.deepEqual(models[11].input, ['text', 'image']);
  assert.deepEqual(models[12].input, ['text', 'image']);
  assert.deepEqual(models[13].input, ['text']);

  // 11 explicit upstream negative preserved
  assert.deepEqual(models[14].input, ['text']);
  assert.deepEqual(models[15].input, ['text']);

  // 12 additional upstream vision fields
  assert.deepEqual(models[16].input, ['text', 'image']);
  assert.deepEqual(models[17].input, ['text', 'image']);
  assert.deepEqual(models[18].input, ['text', 'image']);

  // 13 empty-string modality/vision falls back to built-in vision index
  assert.deepEqual(models[19].input, ['text', 'image']);
  assert.deepEqual(models[20].input, ['text', 'image']);

  // 14 multi-segment provider prefix matches built-in text-only model accurately
  assert.deepEqual(models[21].input, ['text']);
});

test('toProviderSummary exposes input field for configured models', () => {
  const rawProvider = {
    name: 'Custom Vision Provider',
    models: [
      {
        id: 'v-model',
        name: 'Vision Model',
        input: ['text', 'image'],
      },
      {
        id: 't-model',
        name: 'Text Model',
      },
    ],
  };

  const summary = toProviderSummary('custom-vision', rawProvider);
  assert.equal(summary.models.length, 2);
  assert.deepEqual(summary.models[0].input, ['text', 'image']);
  assert.deepEqual(summary.models[1].input, ['text']);
});

test('saveProvider preserves unsubmitted fields (input, cost, compat) via deep merge', () => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-merge-test-'));
  const modelsPath = path.join(testDir, 'models.json');

  try {
    // 1. Initial write with rich model definitions
    saveProvider(
      'merge-provider',
      {
        name: 'Merge Provider',
        api: 'openai-completions',
        baseUrl: 'http://localhost:8000/v1',
        apiKey: 'secret-key',
        models: [
          {
            id: 'gpt-4o',
            name: 'GPT-4o',
            contextWindow: 128000,
            input: ['text', 'image'],
            cost: {
              input: 2.5,
              output: 10,
              cacheRead: 1.25,
            },
            compat: {
              customOption: true,
            },
          },
        ],
      },
      modelsPath,
    );

    let onDisk = readModelsJson(modelsPath);
    let modelOnDisk = onDisk.providers?.['merge-provider']?.models?.[0] as any;
    assert.deepEqual(modelOnDisk.input, ['text', 'image']);
    assert.deepEqual(modelOnDisk.cost, { input: 2.5, output: 10, cacheRead: 1.25 });
    assert.deepEqual(modelOnDisk.compat, { customOption: true });

    // 2. Partial update without submitting input, cost, or compat
    saveProvider(
      'merge-provider',
      {
        name: 'Updated Merge Provider',
        models: [
          {
            id: 'gpt-4o',
            name: 'GPT-4o Renamed',
            contextWindow: 128000,
          },
        ],
      },
      modelsPath,
    );

    onDisk = readModelsJson(modelsPath);
    modelOnDisk = onDisk.providers?.['merge-provider']?.models?.[0] as any;
    assert.equal(modelOnDisk.name, 'GPT-4o Renamed');
    // input, cost, compat must remain intact
    assert.deepEqual(modelOnDisk.input, ['text', 'image']);
    assert.deepEqual(modelOnDisk.cost, { input: 2.5, output: 10, cacheRead: 1.25 });
    assert.deepEqual(modelOnDisk.compat, { customOption: true });

    // 3. Explicitly updating input to text-only works
    saveProvider(
      'merge-provider',
      {
        models: [
          {
            id: 'gpt-4o',
            input: ['text'],
          },
        ],
      },
      modelsPath,
    );

    onDisk = readModelsJson(modelsPath);
    modelOnDisk = onDisk.providers?.['merge-provider']?.models?.[0] as any;
    assert.deepEqual(modelOnDisk.input, ['text']);
    assert.deepEqual(modelOnDisk.cost, { input: 2.5, output: 10, cacheRead: 1.25 });
    assert.equal(modelOnDisk.name, 'GPT-4o Renamed');

    // 4. Passing name: '' clears stale display name while preserving other unsubmitted fields
    saveProvider(
      'merge-provider',
      {
        models: [
          {
            id: 'gpt-4o',
            name: '',
          },
        ],
      },
      modelsPath,
    );

    onDisk = readModelsJson(modelsPath);
    modelOnDisk = onDisk.providers?.['merge-provider']?.models?.[0] as any;
    assert.equal('name' in modelOnDisk, false);
    assert.deepEqual(modelOnDisk.input, ['text']);
    assert.deepEqual(modelOnDisk.cost, { input: 2.5, output: 10, cacheRead: 1.25 });
  } finally {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
});

test('cleanUserMessageText strips system prefix and attachment note guide text', () => {
  // 1. Pure image upload (system prefix + note mark, no user text)
  const pureImageRaw =
    '[来自系统真实用户本人]：\n\n这些文件已经在磁盘上。\n文本用 read 按路径读取需要的部分。图片可以直接看。';
  assert.equal(cleanUserMessageText(pureImageRaw), '');

  // 2. User text + attachments
  const textWithImageRaw =
    '[来自系统真实用户本人]：\n请帮我分析这张架构图\n\n这些文件已经在磁盘上。\n文本用 read 按路径读取需要的部分。图片可以直接看。';
  assert.equal(cleanUserMessageText(textWithImageRaw), '请帮我分析这张架构图');

  // 3. User message without attachments
  const normalRaw = '[来自系统真实用户本人]：\n你好，请问你是谁？';
  assert.equal(cleanUserMessageText(normalRaw), '你好，请问你是谁？');

  // 4. Raw user message without prefix
  assert.equal(cleanUserMessageText('直接输入的消息'), '直接输入的消息');
  assert.equal(cleanUserMessageText(''), '');

  // 5. 旧记录末尾追加的「图片：xxx」/「文件：xxx」行（W-w 把这段裁切从前端搬过来）
  assert.equal(
    cleanUserMessageText('看看这个\n\n图片：a.png\n文件：b.xlsx'),
    '看看这个',
    '旧记录的附件行不进行渲染',
  );
  assert.equal(cleanUserMessageText('图片：只有附件.png'), '', '纯附件消息洗成空串');

  // 6. P2 `<event kind="user_message" ...>...</event>` 边界剥离（保留正文原样，兼容纯附件）
  assert.equal(
    cleanUserMessageText(
      '<event kind="user_message" sender="human_user" time="2026/1/5 09:30:00 周一" timezone="Etc/GMT-8">\n你好，这是 P2 信封\n</event>',
    ),
    '你好，这是 P2 信封',
  );
  // 7. 纯图片消息真实信封（闭合标签在附件引导语之前）完全剥离为空串
  const pureImageEnvelope =
    '< event kind="user_message" sender="human_user" time="2026/11/17 12:27:00 周二" timezone="Asia/Shanghai">\n\n< /event>\n\n这些文件已经在磁盘上。文本和图片可用 read 按路径读取。\n- 图片 test.webp（image/webp，64 KB）：/path/test.webp';
  assert.equal(cleanUserMessageText(pureImageEnvelope), '', '纯图片信封与引导语完全剥离为空串');

  const pureImageEnvelopeNoSpace =
    '<event kind="user_message" sender="human_user" time="2026/11/17 12:27:00 周二" timezone="Asia/Shanghai">\n\n</event>\n\n这些文件已经在磁盘上。文本和图片可用 read 按路径读取。\n- 图片 test.webp（image/webp，64 KB）：/path/test.webp';
  assert.equal(cleanUserMessageText(pureImageEnvelopeNoSpace), '', '无空格闭合标签同样完全剥离');
  assert.equal(
    cleanUserMessageText(
      '<event kind="user_message" sender="human_user" time="2026/1/5 09:30:00 周一" timezone="Etc/GMT-8">\n\n这些文件已经在磁盘上。\n文本用 read 按路径读取需要的部分。图片可以直接看。\n</event>',
    ),
    '',
  );
});

test('liveView.toThreadEntry cleans user prompt and produces empty text for pure images', () => {
  // D116: an attachment whose stored file is gone no longer renders, so the fixture file has to exist on disk
  // (this used to lean on the URL alone).
  const uploads = path.join(testDir, 'bots', 'dev', 'uploads');
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, 'screenshot.png'), 'not really a png');

  const pureImageEntryRecord = {
    id: 1001,
    kind: 'app.chat',
    conversation_id: 'conv-test',
    model: [
      {
        role: 'user',
        content:
          '[来自系统真实用户本人]：\n\n这些文件已经在磁盘上。\n文本用 read 按路径读取需要的部分。图片可以直接看。',
      },
    ],
    data: {
      attachments: [
        {
          name: 'screenshot.png',
          kind: 'image' as const,
          url: '/api/bots/dev/uploads/screenshot.png',
        },
      ],
    },
  };

  const entry = mockLiveView.toThreadEntry(pureImageEntryRecord as any);
  assert.ok(entry);
  assert.equal(entry.role, 'user');
  assert.equal(entry.text, ''); // Clean empty text, no system prompt leak
  assert.equal(entry.attachments?.length, 1);
  assert.equal(entry.attachments?.[0].name, 'screenshot.png');
});

test('shouldRenderChatEntry handles pure attachments correctly', () => {
  // W-w：前缀只在视图层剥（`cleanUserMessageText`），前端拿到什么就画什么。
  // 这里模拟的是**视图层洗完之后的形状**：纯附件消息的 `text` 就是空串。
  assert.equal(cleanUserMessageText('[来自系统真实用户本人]：\n\n这些文件已经在磁盘上。\n文本用 read...'), '');

  const pureImageEntry = {
    id: 'e1',
    conversationId: 'c1',
    kind: 'app.chat',
    role: 'user' as const,
    text: '',
    ts: Date.now(),
    seq: 1,
    attachments: [
      {
        name: 'architecture.png',
        kind: 'image' as const,
        url: 'blob:...',
      },
    ],
  };

  // Outer message line renders for attachments
  assert.equal(shouldRenderChatEntry(pureImageEntry), true);

  // But display text is empty, ensuring no empty black bubble renders
  assert.equal(pureImageEntry.text, '');
});
