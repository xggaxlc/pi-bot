/**
 * Bot 批量导出（跨实例迁移 v1）的形状与反控。
 *
 * 正控：一个包里有 `bundle.json` + 每只 Bot 的 SOUL / 记忆 / 技能 / DM 会话 JSON，计数与库内对得上。
 * 反控：
 * - **只导 DM**：工单会话 / 分身会话（只经 `work_items` 能反查到的）都不进包；
 * - **附件不打包**：`data.attachments` 与 model 里的图片块只计数（`dropped.attachments`），没有附件文件；
 * - **包内无密钥**：`bot.yaml` 里塞的假 apiKey 在 zip 的字节流与每个文件里都搜不到，`bundle.json` 也没有
 *   `security` / `plugins` / `defaultEnv` 这类不该带的字段；
 * - **USER.md 不导**：那是目标实例的全局画像（导入端不覆盖、不合并）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-transfer-export-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
// 干净的模型目录：这个用例不碰模型，不希望「没有可用模型」的启动检查插进来。
process.env.PI_MODELS_PATH = path.join(data, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, JSON.stringify({ providers: {} }));

const { app, platform } = await import('../src/server.js');
const { upsertThreadIndexRows } = await import('../src/db/thread-index.js');
const { readBundleZip } = await import('../src/util/zip-read.js');
const { currentPiBotVersion } = await import('../src/runtime/bot-transfer-export.js');
const { botDir } = await import('../src/config.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** 运行时拼出来：字面量会被平台的密钥掩码改写。 */
const FAKE_KEY = ['sk', 'tr', 'leak', '7f3a'].join('-');

// 目标实例本来就有一份 USER.md：导出**不能**把它打进包（它是全局画像，不是这只 Bot 的）。
fs.writeFileSync(path.join(data, 'USER.md'), '# 用户画像\n\n- 目标实例原样保留\n', 'utf-8');

const bot = platform.store.createBot({
  name: '迁移甲',
  soul: '# 你是一只被迁移的 Bot\n\n只回答一句话。\n',
  model: { provider: 'team-gateway', modelId: 'glm-5.3' },
  thinkingLevel: 'medium',
});
const dir = botDir(bot.id);
fs.appendFileSync(
  path.join(dir, 'bot.yaml'),
  `\napiKey: ${FAKE_KEY}\nsecurity:\n  rules: []\nplugins:\n  add: [demo]\ndefaultEnv: remote-1\n`,
  'utf-8',
);
fs.writeFileSync(path.join(dir, 'memory', 'MEMORY.md'), '- 用户喜欢短回答\n\n<!-- topics -->\n', 'utf-8');
fs.mkdirSync(path.join(dir, 'memory', 'topics'), { recursive: true });
fs.writeFileSync(path.join(dir, 'memory', 'topics', 'demo.md'), '主题：迁移\n', 'utf-8');
fs.mkdirSync(path.join(dir, 'skills', 'demo-skill', 'scripts'), { recursive: true });
fs.writeFileSync(
  path.join(dir, 'skills', 'demo-skill', 'SKILL.md'),
  '---\nname: demo-skill\ndescription: 演示技能\n---\n\n按步骤做。\n',
  'utf-8',
);
fs.writeFileSync(path.join(dir, 'skills', 'demo-skill', 'scripts', 'run.sh'), 'echo demo\n', 'utf-8');

const dm = await platform.ensureDmThread(bot.id);
let firstEntryId: unknown;

/** 往会话里追加一条 entry，不经过模型。 */
async function appendEntry(
  conversationId: unknown,
  draft: { kind: string; model?: unknown; data?: unknown; head?: unknown; edits?: unknown },
): Promise<unknown> {
  return await platform.harnessInstance.commit(async (tx) => {
    const record = await tx.appendEntry(conversationId as never, draft as never);
    return record.id;
  }, BACKGROUND_CONTEXT);
}

firstEntryId = await appendEntry(dm.id, {
  kind: 'app.chat',
  model: [{ role: 'user', content: [{ type: 'text', text: '第一条：你好' }] }],
  data: { text: '第一条：你好', author: 'user' },
});
await appendEntry(dm.id, {
  kind: 'app.chat',
  model: [
    {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', image: 'AAAA', mimeType: 'image/png' },
      ],
    },
  ],
  data: {
    text: '看图',
    author: 'user',
    attachments: [
      { name: 'a.png', kind: 'image', url: '/uploads/a.png' },
      { name: 'b.pdf', kind: 'file', url: '/uploads/b.pdf' },
    ],
  },
});
await appendEntry(dm.id, {
  kind: 'app.chat',
  head: 'self',
  edits: [{ target: firstEntryId, action: 'omit' }],
  model: [{ role: 'assistant', content: [{ type: 'text', text: '收到' }] }],
  data: { text: '收到', author: 'assistant' },
});

// 工单会话与「只经 work_items 能反查到的」分身会话：都不该进迁移包。
const taskConversation = await platform.harnessInstance.createConversation(
  { ownership: { kind: 'ownerless' } },
  BACKGROUND_CONTEXT,
);
upsertThreadIndexRows(platform.db.db, [
  {
    conversationId: String(taskConversation.id),
    botId: bot.id,
    kind: 'task',
    taskId: 'transfer-task-1',
    title: '不该被导出的工单会话',
    depth: 1,
    createdAt: Date.now(),
    archived: false,
  },
]);
await appendEntry(taskConversation.id, {
  kind: 'app.chat',
  model: [{ role: 'user', content: [{ type: 'text', text: '工单要求' }] }],
  data: { text: '工单要求', author: 'user' },
});
const subagentConversation = await platform.harnessInstance.createConversation(
  { ownership: { kind: 'ownerless' } },
  BACKGROUND_CONTEXT,
);
platform.db.db
  .prepare(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, session_conversation_id, status, title, created_at, updated_at)
     VALUES (?, 'subagent', ?, ?, ?, 'completed', '不该被导出的分身会话', ?, ?)`,
  )
  .run('sa-transfer-1', bot.id, bot.id, String(subagentConversation.id), Date.now(), Date.now());

// 第二只 Bot：没有任何会话（导出要能给出空 conversations[]，而不是凭空造一个）。
const silent = platform.store.createBot({ name: '迁移乙', soul: '# 乙\n' });

async function exportBots(body: unknown): Promise<Response> {
  return await app.request('http://localhost/api/bots/export', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('导出包：bundle.json + SOUL / 记忆 / 技能 / DM 会话，计数与库内一致', async () => {
  const response = await exportBots({ ids: [bot.id, silent.id] });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/zip');
  assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename="pi-bot-bots-\d{8}-\d{6}\.zip"$/);
  assert.equal(response.headers.get('cache-control'), 'no-store');

  const zip = Buffer.from(await response.arrayBuffer());
  const files = new Map(readBundleZip(zip).map((entry) => [entry.path, entry.data]));
  const paths = [...files.keys()].sort();

  const root = `bots/${bot.id}`;
  for (const required of [
    'bundle.json',
    `${root}/SOUL.md`,
    `${root}/memory/MEMORY.md`,
    `${root}/memory/topics/demo.md`,
    `${root}/skills/demo-skill/SKILL.md`,
    `${root}/skills/demo-skill/scripts/run.sh`,
    `${root}/conversations/${String(dm.id)}.json`,
  ]) {
    assert.ok(files.has(required), `缺 ${required}；实际：${paths.join(', ')}`);
  }

  const bundle = JSON.parse(files.get('bundle.json')!.toString('utf8')) as Record<string, any>;
  assert.equal(bundle.schemaVersion, 1);
  assert.equal(bundle.piBotVersion, currentPiBotVersion());
  assert.deepEqual(bundle.options, { memory: true, skills: true, conversations: true });
  assert.equal(bundle.bots.length, 2);

  const meta = bundle.bots.find((item: any) => item.id === bot.id);
  // 白名单：字段表就是这些，多一个都算泄漏（security / plugins / defaultEnv / apiKey 一个都不在）。
  assert.deepEqual(Object.keys(meta).sort(), [
    'acpAgentId',
    'acpModel',
    'acpThinkingLevel',
    'avatar',
    'conversations',
    'fallbackModel',
    'group',
    'id',
    'memory',
    'model',
    'name',
    'skills',
    'soul',
    'thinkingLevel',
    'title',
    'workspace',
  ]);
  assert.equal(meta.name, '迁移甲');
  assert.deepEqual(meta.model, { provider: 'team-gateway', modelId: 'glm-5.3' });
  assert.equal(meta.thinkingLevel, 'medium');
  assert.deepEqual(meta.memory.files, ['MEMORY.md', 'topics/demo.md']);
  assert.deepEqual(meta.skills, [{ path: `${root}/skills/demo-skill/SKILL.md` }]);

  // 只导 DM：工单会话与分身会话都不在包里，也不在清单里。
  assert.equal(meta.conversations.length, 1);
  const conversation = meta.conversations[0];
  assert.equal(conversation.id, String(dm.id));
  assert.equal(conversation.entries, 3);
  assert.equal(conversation.path, `${root}/conversations/${String(dm.id)}.json`);
  assert.deepEqual(conversation.dropped, { attachments: 3, head: 1, edits: 1 });
  assert.equal(files.has(`${root}/conversations/${String(taskConversation.id)}.json`), false);
  assert.equal(files.has(`${root}/conversations/${String(subagentConversation.id)}.json`), false);

  // 会话文件：内容（kind / model / data）+ 包内引用键 ref + 上下文引用（head / edits）。
  const conversationFile = JSON.parse(files.get(conversation.path)!.toString('utf8')) as {
    id: string;
    entries: Record<string, unknown>[];
  };
  assert.equal(conversationFile.id, String(dm.id));
  assert.equal(conversationFile.entries.length, 3);
  const allowedKeys = ['kind', 'model', 'data', 'ref', 'head', 'edits'];
  for (const entry of conversationFile.entries) {
    assert.equal(typeof entry.ref, 'string', `entry 缺包内引用键 ref：${JSON.stringify(entry)}`);
    assert.deepEqual(
      Object.keys(entry).filter((key) => !allowedKeys.includes(key)),
      [],
      '会话文件里出现多余字段',
    );
  }
  // `ref` 就是源实例的 entry id（边界上用字符串，`domain/conversation-id.ts` 的口径），不重新编号。
  assert.equal(conversationFile.entries[0]!.ref, String(firstEntryId));
  assert.equal(conversationFile.entries[0]!.kind, 'app.chat');
  // `head` / `edits` 原样带出：`head: 'self'` 保持 `'self'`，`edits.target` 是源 ref（导入端才重映射）。
  assert.equal(conversationFile.entries[0]!.head, undefined);
  assert.equal(conversationFile.entries[2]!.head, 'self');
  assert.deepEqual(conversationFile.entries[2]!.edits, [{ target: String(firstEntryId), action: 'omit' }]);

  // 没有附件文件、没有 bot.yaml、没有 USER.md。
  assert.equal(paths.some((entry) => entry.endsWith('bot.yaml')), false, 'bot.yaml 不该进包');
  assert.equal(paths.some((entry) => entry.includes('/uploads/')), false, '附件文件不该进包');
  assert.equal(paths.includes(`${root}/memory/USER.md`), false, 'USER.md 是目标实例的全局画像，不导出');

  // 第二只 Bot：没有会话就是空的，不凭空造一个。
  const silentMeta = bundle.bots.find((item: any) => item.id === silent.id);
  assert.deepEqual(silentMeta.conversations, []);
  assert.equal(paths.some((entry) => entry.startsWith(`bots/${silent.id}/conversations/`)), false);
});

test('反控：bot.yaml 里的假 apiKey / security / plugins / defaultEnv 不进包', async () => {
  // 先证明夹具是真的：磁盘上的 bot.yaml 里确实有那个假 key。
  assert.ok(fs.readFileSync(path.join(dir, 'bot.yaml'), 'utf-8').includes(FAKE_KEY), '夹具失效：bot.yaml 里没有假 key');

  const response = await exportBots({ ids: [bot.id] });
  assert.equal(response.status, 200);
  const zip = Buffer.from(await response.arrayBuffer());
  const needle = Buffer.from(FAKE_KEY, 'utf8');
  assert.equal(zip.includes(needle), false, 'zip 的字节流里出现了假 key');

  const files = new Map(readBundleZip(zip).map((entry) => [entry.path, entry.data]));
  for (const [name, body] of files) {
    assert.equal(body.includes(needle), false, `${name} 里出现了假 key`);
  }
  const bundle = JSON.parse(files.get('bundle.json')!.toString('utf8')) as Record<string, any>;
  const meta = bundle.bots[0];
  for (const forbidden of ['security', 'approvalMode', 'plugins', 'defaultEnv', 'maxDepth', 'overrides', 'apiKey']) {
    assert.equal(forbidden in meta, false, `bundle.json 里不该有 ${forbidden}`);
  }
  assert.doesNotMatch(files.get('bundle.json')!.toString('utf8'), /api[_-]?key|password|secret/i);
});

test('edits.replace 的 messages 也剔密钥键：自家包能过导入端的整包扫描（MJ-1）', async () => {
  const secretBot = platform.store.createBot({ name: '迁移上下文密钥', soul: '# 上下文里的密钥\n' });
  const thread = await platform.ensureDmThread(secretBot.id);
  const first = await appendEntry(thread.id, {
    kind: 'app.chat',
    model: [{ role: 'user', content: [{ type: 'text', text: '早' }] }],
    data: { text: '早', author: 'user' },
  });
  await appendEntry(thread.id, {
    kind: 'pi.compaction',
    head: first,
    edits: [
      {
        target: first,
        action: 'replace',
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: '摘要' }],
            request: { headers: { authorization: `Bearer ${FAKE_KEY}`, accept: 'application/json' } },
          },
        ],
      },
    ],
    model: [{ role: 'user', content: [{ type: 'text', text: '摘要' }] }],
    data: { reason: 'manual' },
  });

  const response = await exportBots({ ids: [secretBot.id] });
  assert.equal(response.status, 200);
  const zip = Buffer.from(await response.arrayBuffer());
  const files = new Map(readBundleZip(zip).map((entry) => [entry.path, entry.data]));
  const conversationPath = [...files.keys()].find(
    (key) => key.startsWith(`bots/${secretBot.id}/conversations/`) && key.endsWith('.json'),
  )!;
  const conversationFile = JSON.parse(files.get(conversationPath)!.toString('utf8')) as {
    entries: Record<string, any>[];
  };
  const compaction = conversationFile.entries.find((entry) => entry.kind === 'pi.compaction')!;
  assert.equal(compaction.edits[0].action, 'replace');
  // 容器保留、内层密钥键删除（与 `data` / `model` 同一口径）：导入端扫的是键名，留着它自家包会被整包拒绝。
  assert.equal(compaction.edits[0].messages[0].request.headers.accept, 'application/json');
  assert.equal('authorization' in compaction.edits[0].messages[0].request.headers, false);
  assert.equal(files.get(conversationPath)!.toString('utf8').includes(FAKE_KEY), false);

  const { findSecretKey } = await import('../src/contracts/bot-transfer.js');
  assert.equal(findSecretKey(conversationFile), undefined, '包内还残留密钥类键名，导入端会整包拒绝');
  const bundle = JSON.parse(files.get('bundle.json')!.toString('utf8')) as Record<string, any>;
  assert.ok(
    bundle.warnings.some((line: string) => line.includes('authorization')),
    `导出警告没点名 authorization：${JSON.stringify(bundle.warnings)}`,
  );
});

test('include 关掉记忆 / 技能：bundle 里是 null，包里也没有那些文件', async () => {
  const response = await exportBots({ ids: [bot.id], include: { memory: false, skills: false } });
  assert.equal(response.status, 200);
  const files = new Map(readBundleZip(Buffer.from(await response.arrayBuffer())).map((entry) => [entry.path, entry.data]));
  const bundle = JSON.parse(files.get('bundle.json')!.toString('utf8')) as Record<string, any>;
  assert.equal(bundle.bots[0].memory, null);
  assert.equal(bundle.bots[0].skills, null);
  assert.equal([...files.keys()].some((entry) => entry.includes('/memory/')), false);
  assert.equal([...files.keys()].some((entry) => entry.includes('/skills/')), false);
  // 会话仍然在（只关了记忆与技能）。
  assert.equal(bundle.bots[0].conversations.length, 1);
});

test('导出参数校验：空 ids / 非数组 → invalid_ids；不存在的 Bot → 404 bot_not_found', async () => {
  for (const body of [{ ids: [] }, { ids: 'pi-bot' }, {}, { ids: [1, 2] }]) {
    const response = await exportBots(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(((await response.json()) as { code: string }).code, 'invalid_ids');
  }
  const tooMany = await exportBots({ ids: Array.from({ length: 51 }, (_, index) => `bot-${index}`) });
  assert.equal(tooMany.status, 400);
  assert.equal(((await tooMany.json()) as { code: string }).code, 'invalid_ids');

  const missing = await exportBots({ ids: [bot.id, 'no-such-bot'] });
  assert.equal(missing.status, 404);
  const body = (await missing.json()) as { code: string; error: string };
  assert.equal(body.code, 'bot_not_found');
  assert.doesNotMatch(body.error, /SQLITE|no such column|bot\.db/i);
});

// ------------------------------------------------------------------ B1：导出 ids 穿越

test('导出 ids 穿越：非法 id 直接 400 invalid_ids，不读 bots 目录外的文件（B1）', async () => {
  // 在 `<data>/bots` 外面放一份「看起来像 Bot」的目录：穿越成功的话它会被打进包。
  const outside = path.join(data, 'outside-x');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'bot.yaml'), 'id: outside-x\nname: 外面的\n', 'utf-8');
  fs.writeFileSync(path.join(outside, 'SOUL.md'), '# 不该被打包\n', 'utf-8');

  const bad = [
    ['../../outside-x'],
    ['..'],
    ['../outside-x'],
    ['A-Upper'],
    ['has space'],
    ['x'.repeat(41)],
    ['-lead'],
    ['ok', '../outside-x'],
  ];
  for (const ids of bad) {
    const response = await exportBots({ ids });
    const body = (await response.json()) as { code?: string; error?: string };
    assert.equal(response.status, 400, `${JSON.stringify(ids)} 应被拒绝，实际 ${response.status}`);
    assert.equal(body.code, 'invalid_ids', `${JSON.stringify(ids)}：${JSON.stringify(body)}`);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/, '拒绝时不该回 zip');
    // 正文不回声任何路径（那是给攻击者做探针的）。
    assert.doesNotMatch(String(body.error ?? ''), /outside-x/);
  }

  // 合法 id 仍然 200：不是把整条路封死。
  const ok = await exportBots({ ids: [bot.id] });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'application/zip');
});

// ------------------------------------------------------------------ B2：上传体积与 CPU

test('上传体积：Content-Length 超限 → 413（不读 body）；chunked 无长度时按上限兜住（B2）', async () => {
  // 1) 声明的长度就超了：直接 413，body 只有一个字节（服务端没读它）。
  const declared = await app.request('http://localhost/api/bots/transfer/preview', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=pi-bot-test',
      'content-length': String(200 * 1024 * 1024),
    },
    body: 'x',
  });
  assert.equal(declared.status, 413, `Content-Length 超限回了 ${declared.status}`);
  assert.equal(((await declared.json()) as { code: string }).code, 'zip_too_large');

  // 2) 没有 Content-Length（chunked）的正常包仍然 200：证明流式路径真的接上了。
  const exported = await exportBots({ ids: [bot.id] });
  assert.equal(exported.status, 200);
  const zip = Buffer.from(await exported.arrayBuffer());
  const boundary = '----pi-bot-test-boundary';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="bundle.zip"\r\nContent-Type: application/zip\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const streamOf = (chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });

  const chunked = await app.request('http://localhost/api/bots/transfer/preview', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: streamOf([new Uint8Array(head), new Uint8Array(zip), new Uint8Array(tail)]),
    duplex: 'half',
  } as never);
  assert.equal(chunked.status, 200, `无 Content-Length 的正常包被拒了：${await chunked.clone().text()}`);
  const preview = (await chunked.json()) as { token: string; bots: { sourceId: string }[] };
  assert.equal(preview.bots[0]!.sourceId, bot.id);

  // 3) 同一条流式路径的超限分支（真送 100 MiB 太慢：阈值与分支都是同一个函数）。
  const { readStreamWithLimit } = await import('../src/routes/bot-transfer.js');
  const { BotTransferError } = await import('../src/runtime/bot-transfer-import.js');
  await assert.rejects(
    () => readStreamWithLimit(streamOf([new Uint8Array(768), new Uint8Array(768)]), 1024),
    (error: unknown) =>
      error instanceof BotTransferError && error.code === 'zip_too_large' && error.status === 413,
  );
  assert.equal((await readStreamWithLimit(streamOf([new Uint8Array(1024)]), 1024)).length, 1024);
});

test('crc32：已知向量 + 原生实现与 JS 兜底逐字节一致（B2 CPU）', async () => {
  const { crc32, crc32Fallback } = await import('../src/util/zip.js');
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
  assert.equal(crc32(Buffer.from('The quick brown fox jumps over the lazy dog')), 0x414fa339);
  // 两条实现必须给出同一个值：原生那条只在 Node ≥ 22.2 上跑，老机器上仍然是表驱动。
  for (const sample of [
    Buffer.from('迁移包 CRC 对拍'.repeat(1000), 'utf8'),
    Buffer.alloc(1 << 20, 7),
    Buffer.from([0xff, 0x00, 0x7f, 0x80]),
  ]) {
    assert.equal(crc32(sample), crc32Fallback(sample), `两条 CRC 实现不一致（${sample.length} 字节）`);
  }
});

// ------------------------------------------------------------------ M2 / M4：技能里的密钥与 warnings

test('技能里的密钥文件：.env / 含密钥键的 JSON / 反斜杠文件名被跳过，写进 bundle.warnings（M2/M4/n3）', async () => {
  const leak = ['sk', 'live', 'LEAK'].join('-');
  const leakyBot = platform.store.createBot({ name: '迁移密钥技能', soul: '# 技能密钥\n' });
  const leakyDir = botDir(leakyBot.id);
  const skillDir = path.join(leakyDir, 'skills', 'leaky');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: leaky\ndescription: 带密钥的技能\n---\n', 'utf-8');
  fs.writeFileSync(path.join(skillDir, 'scripts.json'), JSON.stringify({ apiKey: leak }), 'utf-8');
  fs.writeFileSync(path.join(skillDir, '.env'), `OPENAI_API_KEY=${leak}\n`, 'utf-8');
  fs.writeFileSync(path.join(skillDir, 'weird\\name.txt'), '反斜杠文件名', 'utf-8');
  fs.writeFileSync(path.join(skillDir, 'ok.json'), JSON.stringify({ maxTokens: 128 }), 'utf-8');

  const response = await exportBots({ ids: [leakyBot.id] });
  assert.equal(response.status, 200);
  const zip = Buffer.from(await response.arrayBuffer());
  const files = new Map(readBundleZip(zip).map((entry) => [entry.path, entry.data]));
  const root = `bots/${leakyBot.id}`;

  // 正常的技能文件照常进包；三个危险文件一个都不在。
  assert.ok(files.has(`${root}/skills/leaky/SKILL.md`), 'SKILL.md 应该照常导出');
  assert.ok(files.has(`${root}/skills/leaky/ok.json`), '不含密钥的 JSON 应该照常导出');
  assert.equal(files.has(`${root}/skills/leaky/scripts.json`), false, '含 apiKey 的 JSON 进了包');
  assert.equal(files.has(`${root}/skills/leaky/.env`), false, '.env 进了包');
  assert.equal([...files.keys()].some((name) => name.includes('weird')), false, '反斜杠文件名进了包');
  for (const [name, body] of files) {
    assert.ok(!body.toString('utf8').includes(leak), `${name} 里出现了假密钥`);
  }

  // 说明必须跟着包走（路由只把 files 打成 zip，返回值里的 warnings 没人看得到）。
  const bundle = JSON.parse(files.get('bundle.json')!.toString('utf8')) as { warnings?: string[] };
  const warnings = (bundle.warnings ?? []).join('\n');
  assert.match(warnings, /scripts\.json.*apiKey/, `没说明跳过的 JSON：${warnings}`);
  assert.match(warnings, /\.env/, `没说明跳过的 .env：${warnings}`);
  assert.match(warnings, /反斜杠/, `没说明跳过的反斜杠文件名：${warnings}`);

  // 导出的包自己读得回来：导出 → 预览（预览会重跑密钥扫描，包里有密钥就 400）。
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(zip)], { type: 'application/zip' }), 'bundle.zip');
  const preview = await app.request('http://localhost/api/bots/transfer/preview', {
    method: 'POST',
    body: form,
  });
  assert.equal(preview.status, 200, `导出的包自己读不回来：${await preview.clone().text()}`);
});

// ------------------------------------------------------------------ MI-1：反斜杠路径

test('反斜杠路径：记忆文件名 c\\d.md 与技能目录 a\\b 被跳过并 warning，导出仍 200 且包能被自己 preview 读回（MI-1）', async () => {
  const weird = platform.store.createBot({ name: '迁移反斜杠', soul: '# 反斜杠\n' });
  const weirdDir = botDir(weird.id);
  fs.mkdirSync(path.join(weirdDir, 'memory', 'topics'), { recursive: true });
  // Linux 允许文件名里带反斜杠：这是「导出 200、自家 reader 读不回」的那一类（MI-1）。
  fs.writeFileSync(path.join(weirdDir, 'memory', 'topics', 'c\\d.md'), '名字带反斜杠\n', 'utf-8');
  fs.writeFileSync(path.join(weirdDir, 'memory', 'topics', 'ok.md'), '正常文件\n', 'utf-8');
  fs.mkdirSync(path.join(weirdDir, 'skills', 'a\\b'), { recursive: true });
  fs.writeFileSync(
    path.join(weirdDir, 'skills', 'a\\b', 'SKILL.md'),
    '---\nname: evil\ndescription: 反斜杠目录\n---\n',
    'utf-8',
  );

  const response = await exportBots({ ids: [weird.id] });
  assert.equal(response.status, 200);
  const zip = Buffer.from(await response.arrayBuffer());
  const files = new Map(readBundleZip(zip).map((entry) => [entry.path, entry.data]));
  const root = `bots/${weird.id}`;

  // 正常文件照常进包；两条反斜杠路径都没进去（写进去就是自家 reader 眼里的坏包）。
  assert.ok(files.has(`${root}/memory/topics/ok.md`), [...files.keys()].join(', '));
  assert.equal([...files.keys()].some((name) => name.includes('\\')), false, '反斜杠路径进了包');

  const bundle = JSON.parse(files.get('bundle.json')!.toString('utf8')) as {
    bots: { memory: { files: string[] } | null; skills: { path: string }[] | null }[];
    warnings?: string[];
  };
  const meta = bundle.bots[0]!;
  // 清单只列真的进了包的：列上被跳过的文件，导入端会报「缺失」→ 那一只永远导不进去。
  assert.deepEqual(meta.memory!.files, ['topics/ok.md']);
  assert.deepEqual(meta.skills, []);
  const warnings = (bundle.warnings ?? []).join('\n');
  assert.match(warnings, /记忆文件.*c\\d\.md.*路径不安全/, warnings);
  assert.match(warnings, /技能目录.*a\\b.*路径不安全/, warnings);

  // 自家 reader 读得回来：反斜杠路径会让 `zip-read` 整包 bad_zip。
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(zip)], { type: 'application/zip' }), 'bundle.zip');
  const preview = await app.request('http://localhost/api/bots/transfer/preview', {
    method: 'POST',
    body: form,
  });
  assert.equal(preview.status, 200, `导出的包自己读不回来：${await preview.clone().text()}`);
});

// ------------------------------------------------------------------ NI-5：超限文案

test('上传超限文案：阈值小于 1 MiB 时不显示「最大 0 MB」（NI-5）', async () => {
  const { readStreamWithLimit } = await import('../src/routes/bot-transfer.js');
  const halfMegabyte = 512 * 1024;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(halfMegabyte + 1));
      controller.close();
    },
  });
  await assert.rejects(
    () => readStreamWithLimit(stream, halfMegabyte),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      const failure = error as { code?: string; message?: string };
      assert.equal(failure.code, 'zip_too_large');
      assert.match(failure.message ?? '', /最大 0\.5 MB/, failure.message);
      assert.doesNotMatch(failure.message ?? '', /最大 0 MB/, failure.message);
      return true;
    },
  );
});

// ------------------------------------------------------------------ M1：导入端上限预检

/**
 * 导出端必须按**导入端**的上限预检（M1）：一个 116 MB 的 DM 包「导出成功」但在目标实例永远导不进去
 * （`readBundleZip` 单文件 64 MiB）。降级规则：丢掉超限的那条会话 + 写清原因，其余内容照导。
 */
test('单 Bot 的单文件超过导入上限：导出成功但该会话降级 + warning，其它内容照导（M1）', async () => {
  const { buildTransferBundle } = await import('../src/runtime/bot-transfer-export.js');
  const { BOT_TRANSFER_LIMITS } = await import('../src/contracts/bot-transfer.js');
  const { threadIndexRows } = await import('../src/db/thread-index.js');

  const dmRow = threadIndexRows(platform.db.db, { botId: bot.id, kind: 'dm', archived: false })[0];
  assert.ok(dmRow, '前置条件：这只 Bot 有 DM 会话');

  // 假 harness：一条 entry 的 data 就有 65 MiB（JSON 化之后远超单文件上限），不必真写库。
  const huge = 'x'.repeat(BOT_TRANSFER_LIMITS.maxFileBytes + 1024 * 1024);
  const fakeHarness = {
    conversation: async () => ({
      entries: async () => ({
        items: [{ id: 1, kind: 'app.chat', data: { text: huge } }],
        next: undefined,
      }),
    }),
  };

  const result = await buildTransferBundle({
    bots: [bot],
    db: platform.db.db,
    harness: fakeHarness as never,
    now: () => Date.UTC(2026, 11, 2, 0, 0, 0),
  });

  // 1. 导出本身没失败，但那条会话不在包里，清单也不能指向它。
  assert.equal(result.bundle.bots.length, 1, '整只 Bot 被丢掉了：单文件超限只该降级那一条会话');
  assert.deepEqual(result.bundle.bots[0]!.conversations, [], '超限的会话还在清单里');
  assert.ok(
    !result.files.some((file) => file.path.startsWith(`bots/${bot.id}/conversations/`)),
    '超限的会话文件还是被写进了包',
  );
  assert.ok(
    result.files.some((file) => file.path === `bots/${bot.id}/SOUL.md`),
    'SOUL.md 应该照导',
  );

  // 2. 降级原因必须写进 warnings（并且跟着包走）。
  const reason = result.warnings.find((line) => line.includes('超过导入单文件上限'));
  assert.ok(reason, `没有说明为什么少了这条会话：${result.warnings.join(' / ')}`);
  assert.ok(reason!.includes(dmRow.conversationId), 'warning 里要能点名是哪条会话');
  assert.ok(
    (result.bundle.warnings ?? []).some((line) => line.includes('超过导入单文件上限')),
    'bundle.warnings 里没有这条降级说明（导入端的用户看不到）',
  );
});

test('累计体量超过导入上限：整只 Bot 跳过并写 warning（M1）', async () => {
  const { enforceImportBudget } = await import('../src/runtime/bot-transfer-export.js');
  const { BOT_TRANSFER_LIMITS } = await import('../src/contracts/bot-transfer.js');

  const warnings: string[] = [];
  const payload = {
    files: [{ path: 'bots/x/SOUL.md', data: '# x\n' }],
    meta: {
      id: 'x',
      name: 'x',
      title: '',
      avatar: { color: '#10b981' },
      model: null,
      fallbackModel: null,
      thinkingLevel: null,
      acpAgentId: null,
      acpModel: null,
      acpThinkingLevel: null,
      group: null,
      workspace: null,
      soul: 'bots/x/SOUL.md',
      memory: null,
      skills: null,
      conversations: [],
    },
  };
  // 前面几只已经把总量吃满：这一只即便只有一个 4 字节的 SOUL 也进不去。
  const keep = enforceImportBudget(payload as never, { bytes: BOT_TRANSFER_LIMITS.maxTotalBytes, files: 0 }, warnings);
  assert.equal(keep, false, '总量已满时这只 Bot 还被放进包里：导入端会整包 413');
  assert.ok(
    warnings.some((line) => line.includes('整只未导出')),
    `没有写清这只 Bot 为什么没进包：${warnings.join(' / ')}`,
  );
});

test('sliceRecordsForTransfer supports recentTopics, recentDays, and preserves D272 compaction.head', async () => {
  const { sliceRecordsForTransfer, buildTransferBundle } = await import('../src/runtime/bot-transfer-export.js');
  const { parseTransferPackage } = await import('../src/runtime/bot-transfer-import.js');
  const { createZip } = await import('../src/util/zip.js');

  const dayMs = 86_400_000;
  const nowMs = Date.UTC(2026, 11, 4, 0, 0, 0);
  const mk = (id: number, kind: string, extra: Record<string, unknown> = {}) =>
    ({ id, kind, ...extra }) as never;

  const records = [
    mk(1, 'app.chat', { data: { text: 't1-old', at: nowMs - 20 * dayMs } }),
    mk(2, 'pi.assistant'),
    mk(3, 'pi.reset'),
    mk(4, 'app.chat', { data: { text: 't2-mid', at: nowMs - 10 * dayMs } }),
    mk(5, 'pi.reset'),
    mk(6, 'pi.reset'), // 连续空 reset 与第 3 话题合并
    mk(7, 'app.chat', { data: { text: 't3-recent', at: nowMs - 2 * dayMs } }),
    mk(8, 'pi.assistant'),
  ];

  // 最近 1 个话题：保留合并后的第 3 话题（从 id=5 的最早 reset 起）
  const byTopics = sliceRecordsForTransfer(records, { recentTopics: 1, nowMs });
  assert.deepEqual(byTopics.records.map((r) => r.id), [5, 6, 7, 8]);
  assert.equal(byTopics.trimmedCount, 4);

  // 最近 5 天：命中 id=7（2 天前），向前带出紧邻的连续 pi.reset（5, 6）
  const byDays = sliceRecordsForTransfer(records, { recentDays: 5, nowMs });
  assert.deepEqual(byDays.records.map((r) => r.id), [5, 6, 7, 8]);

  // D272 compaction.head 保护：若最近 1 个话题里有一条 compaction 的 head 指向更早 entry（id=2），切点回退到 id=2
  const withCompaction = [
    mk(1, 'app.chat', { data: { text: 'old-1', at: nowMs - 20 * dayMs } }),
    mk(2, 'app.chat', { data: { text: 'kept-head', at: nowMs - 15 * dayMs } }),
    mk(3, 'pi.reset'),
    mk(4, 'app.chat', { data: { text: 'new-1', at: nowMs - 1 * dayMs } }),
    mk(5, 'pi.compaction', { head: 2 }),
  ];
  const safeSlice = sliceRecordsForTransfer(withCompaction, { recentTopics: 1, nowMs });
  assert.deepEqual(safeSlice.records.map((r) => r.id), [2, 3, 4, 5], '不能切断 compaction.head 依赖');

  // 端到端 buildTransferBundle + parseBundleZip 校验裁剪后的包合法且保留 options
  const exported = await buildTransferBundle({
    bots: [bot],
    db: platform.db.db,
    harness: platform.harnessInstance,
    include: { memory: false, skills: false, conversations: true, recentTopics: 1 },
    now: () => nowMs,
  });
  assert.equal(exported.bundle.options.recentTopics, 1);
  const zip = await createZip(exported.files);
  const parsed = parseTransferPackage(Buffer.from(zip));
  assert.equal(parsed.bundle.options.recentTopics, 1);
});
