/**
 * Bot 导出（R-17 段 1 / G-12 的导出那一半，D195）。
 *
 * 三条判据：
 * 1. **正控**：解开的 zip 里 SOUL / 记忆 / 技能 / 会话 Markdown 四类都在，且每个会话的 Markdown 块数
 *    与 `runtime.db` 里该会话的 `entries` 行数逐条相等。
 * 2. **反控**：`bot.yaml` 里塞了假 key / 假 token，zip 的字节流与解开后的每个文件里都搜不到它。
 * 3. 不存在的 botId → 404 且带固定 `code`，正文不含 SQLite 原文；文件名不含 Windows 非法字符。
 *
 * 会话是这么造出来的（不跑模型）：
 * - DM：`platform.ensureDmThread()`
 * - 工单会话：直接开一个会话 + 往 `thread_index` 写一行 `kind='task'` —— 生产里由 `ConversationService` 写
 * - 只经 `work_items` 能反查到的会话：只插账本行，不插 `thread_index`（§10.1 / §10.2 的第二条路）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-export-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
// 干净的模型目录：这个用例不碰模型，不希望 G-14 的“没有可用模型”插进来。
process.env.PI_MODELS_PATH = path.join(data, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, JSON.stringify({ providers: {} }));

const { app, platform } = await import('../src/server.js');
const { upsertThreadIndexRows } = await import('../src/runtime/thread-index.js');
const { exportFileName } = await import('../src/runtime/bot-export.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** 放进 bot.yaml 的假密钥：真 key / token 绝不能出现在导出里。 */
const FAKE_KEY = ['sk', 'g12', 'leak', '9c1f'].join('-'); // 运行时拼出来：字面量会被平台的密钥掩码改写

const bot = platform.store.createBot({ name: '导出 Bot', soul: '# 你是一只被导出的 Bot\n\n只回答一句话。\n' });
const botPath = path.join(data, 'bots', bot.id);
fs.appendFileSync(
  path.join(botPath, 'bot.yaml'),
  `\napiKey: ${FAKE_KEY}\nprovider:\n  apiKey: ${FAKE_KEY}\n  baseUrl: https://example.invalid\n`,
  'utf-8',
);
fs.writeFileSync(path.join(botPath, 'memory', 'MEMORY.md'), '- 用户喜欢短回答\n\n<!-- topics -->\n', 'utf-8');
fs.mkdirSync(path.join(botPath, 'memory', 'topics'), { recursive: true });
fs.writeFileSync(path.join(botPath, 'memory', 'topics', 'demo.md'), '主题：导出\n', 'utf-8');
fs.mkdirSync(path.join(botPath, 'memory', 'journal'), { recursive: true });
fs.writeFileSync(path.join(botPath, 'memory', 'journal', '2026-11-12.md'), '- 2026-11-12 建了这只 Bot\n', 'utf-8');
const skillDir = path.join(botPath, 'skills', 'demo-skill');
fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: 演示技能\n---\n\n按步骤做。\n', 'utf-8');
fs.writeFileSync(path.join(skillDir, 'scripts', 'run.sh'), 'echo demo\n', 'utf-8');

const dm = await platform.ensureDmThread(bot.id);

/** 往会话里追加一条 `app.chat`，不经过模型。 */
async function appendChat(conversationId: unknown, text: string, role: 'user' | 'assistant'): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversationId as never, {
      kind: 'app.chat',
      model: [{ role, content: [{ type: 'text', text }] }],
      data: { text, author: role },
    } as never);
  }, BACKGROUND_CONTEXT);
}

await appendChat(dm.id, '第一条：你好', 'user');
await appendChat(dm.id, '第一条：你也好', 'assistant');
await appendChat(dm.id, '第二条：再说一句', 'user');

// 工单会话：thread_index 里一行 kind='task'，指向这只 Bot（生产里由 ConversationService 写）。
const taskConversation = await platform.harnessInstance.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
upsertThreadIndexRows(platform.db.db, [
  {
    conversationId: String(taskConversation.id),
    botId: bot.id,
    kind: 'task',
    taskId: 'g12-task-1',
    title: 'G-12 工单会话',
    depth: 1,
    createdAt: Date.now(),
    archived: false,
  },
]);
await appendChat(taskConversation.id, '工单要求：导出', 'user');
await appendChat(taskConversation.id, '工单结果：好的', 'assistant');

// 只有 work_items 能反查到的会话（没有 thread_index 行）：分身 / 定时运行在索引被清过之后就是这种形状。
const orphanConversation = await platform.harnessInstance.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
platform.db.db
  .prepare(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, session_conversation_id, status, title, created_at, updated_at)
     VALUES (?, 'subagent', ?, ?, ?, 'completed', '只经账本能找到的分身会话', ?, ?)`,
  )
  .run('sa-g12-export', bot.id, bot.id, String(orphanConversation.id), Date.now(), Date.now());
await appendChat(orphanConversation.id, '分身问：可以吗', 'user');
await appendChat(orphanConversation.id, '分身答：可以', 'assistant');

/** 极简 zip 读取器：按本地文件头顺序走（我们写的包里没有 data descriptor）。 */
function readZip(zip: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 4 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const flags = zip.readUInt16LE(offset + 6);
    assert.equal(flags & 0x0008, 0, '不应该有 data descriptor');
    const method = zip.readUInt16LE(offset + 8);
    const compressed = zip.readUInt32LE(offset + 18);
    const size = zip.readUInt32LE(offset + 22);
    const nameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const start = offset + 30 + nameLength + extraLength;
    const body = zip.subarray(start, start + compressed);
    const raw = method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body);
    assert.equal(raw.length, size, `${name} 的解压长度对不上`);
    files.set(name, raw);
    offset = start + compressed;
  }
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50, 'EOCD 缺失');
  return files;
}

/** `runtime.db` 里这个会话的 entries 行数 —— 「与库里对得上」的那一半，用独立的只读连接数。 */
function dbEntryCount(conversationId: unknown): number {
  const db = new DatabaseSync(path.join(data, 'runtime.db'), { readOnly: true });
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?').get(Number(conversationId)) as {
      n: number;
    };
    return Number(row.n);
  } finally {
    db.close();
  }
}

/** 会话 Markdown 里的块数：每条 entry 一个 `## n.` 块。 */
function blockCount(markdown: string): number {
  return markdown.split('\n').filter((line) => /^## \d+\. /.test(line)).length;
}

async function exportBot(botId: string): Promise<{ status: number; headers: Headers; zip: Buffer }> {
  const response = await app.request(`http://localhost/api/bots/${encodeURIComponent(botId)}/export`);
  return { status: response.status, headers: response.headers, zip: Buffer.from(await response.arrayBuffer()) };
}

test('导出 zip 含 SOUL / 记忆 / 技能 / 会话 Markdown 四类，条目数与库内 entries 对得上', async () => {
  const { status, headers, zip } = await exportBot(bot.id);
  assert.equal(status, 200);
  assert.equal(headers.get('content-type'), 'application/zip');
  const disposition = headers.get('content-disposition') ?? '';
  assert.match(disposition, /^attachment; filename="bot-export-[A-Za-z0-9._-]+-\d{4}-\d{2}-\d{2}\.zip"$/);
  assert.equal(headers.get('cache-control'), 'no-store');

  const files = readZip(zip);
  const paths = [...files.keys()].sort();
  // 顶层目录只有一个：解压出来是一个文件夹，不是一地散文件。
  const roots = new Set(paths.map((entry) => entry.split('/')[0]));
  assert.equal(roots.size, 1, `zip 里只该有一个顶层目录，实际 ${[...roots].join(', ')}`);
  const root = [...roots][0]!;
  assert.match(root, /^bot-export-[A-Za-z0-9._-]+-\d{4}-\d{2}-\d{2}$/);

  // 四类内容逐条点名。
  for (const required of [
    'README.txt',
    'SOUL.md',
    'bot.yaml',
    'memory/MEMORY.md',
    'memory/topics/demo.md',
    'memory/journal/2026-11-12.md',
    'skills/demo-skill/SKILL.md',
    'skills/demo-skill/scripts/run.sh',
    `conversations/dm-${dm.id}.md`,
    `conversations/session-${taskConversation.id}.md`,
    `conversations/session-${orphanConversation.id}.md`,
  ]) {
    assert.ok(paths.includes(`${root}/${required}`), `缺 ${required}；实际：${paths.join(', ')}`);
  }
  assert.match(files.get(`${root}/SOUL.md`)!.toString('utf8'), /被导出的 Bot/);
  assert.match(files.get(`${root}/memory/topics/demo.md`)!.toString('utf8'), /主题：导出/);

  // 正控：三个会话的块数与 runtime.db 的 entries 行数逐条相等，而且都不是 0。
  const expected: [unknown, number][] = [
    [dm.id, 3],
    [taskConversation.id, 2],
    [orphanConversation.id, 2],
  ];
  for (const [conversationId, appended] of expected) {
    const file = files.get(`${root}/conversations/${conversationId === dm.id ? 'dm' : 'session'}-${conversationId}.md`);
    assert.ok(file, `缺会话 ${String(conversationId)} 的 Markdown`);
    const text = file.toString('utf8');
    assert.equal(blockCount(text), appended, `会话 ${String(conversationId)} 的块数`);
    assert.equal(blockCount(text), dbEntryCount(conversationId), `会话 ${String(conversationId)} 的块数与库内 entries 数`);
    assert.ok(dbEntryCount(conversationId) > 0, '这一路反查真的读到了正文');
  }

  // 工单会话的正文按 id 升序（= 写入顺序），第一条在前。
  const taskMarkdown = files.get(`${root}/conversations/session-${taskConversation.id}.md`)!.toString('utf8');
  assert.ok(taskMarkdown.indexOf('工单要求：导出') < taskMarkdown.indexOf('工单结果：好的'));

  // README 说明每个目录是什么，并带上逐会话的对账数字。
  const readme = files.get(`${root}/README.txt`)!.toString('utf8');
  for (const hint of ['SOUL.md', 'memory/', 'skills/', 'conversations/', 'bot.yaml']) {
    assert.ok(readme.includes(hint), `README 没解释 ${hint}`);
  }
  assert.ok(readme.includes(`${String(dm.id)}\tdm\t3 条`), 'README 里没有 DM 的对账行');
  assert.ok(readme.includes(`${String(taskConversation.id)}\ttask\t2 条`), 'README 里没有工单会话的对账行');
});

test('反控：bot.yaml 里的假 apiKey / token 不出现在 zip 的任何字节里', async () => {
  // 先证明夹具是真的：磁盘上的 bot.yaml 里确实有那个假 key，导出不是凭空干净。
  const onDisk = fs.readFileSync(path.join(botPath, 'bot.yaml'), 'utf-8');
  assert.ok(onDisk.includes(FAKE_KEY), '夹具失效：bot.yaml 里没有假 key');

  const { status, zip } = await exportBot(bot.id);
  assert.equal(status, 200);
  const needle = Buffer.from(FAKE_KEY, 'utf8');
  assert.equal(zip.includes(needle), false, 'zip 的字节流里出现了假 key');

  const files = readZip(zip);
  for (const [name, body] of files) {
    assert.equal(body.includes(needle), false, `${name} 里出现了假 key`);
  }
  const yamlName = [...files.keys()].find((name) => name.endsWith('/bot.yaml'));
  assert.ok(yamlName, 'zip 里没有 bot.yaml');
  const yaml = files.get(yamlName!)!.toString('utf8');
  assert.doesNotMatch(yaml, /api[_-]?key|token|password|secret|credential|authorization/i);
  assert.match(yaml, /name: 导出 Bot/, '白名单该留下的人格字段还在');
  assert.doesNotMatch(yaml, /baseUrl|example\.invalid/, 'provider 段整段不导出');
});

test('不存在的 botId → 404 固定 code，正文不含 SQLite 原文', async () => {
  const response = await app.request('http://localhost/api/bots/no-such-bot/export');
  assert.equal(response.status, 404);
  const text = await response.text();
  const body = JSON.parse(text) as { error?: string; code?: string };
  assert.equal(body.code, 'bot_not_found');
  assert.doesNotMatch(text, /SQLITE|no such|bot\.db|runtime\.db|thread_index/i);
});

test('导出文件名在 Windows 上能落地：不含 : * ? " < > | / \\', () => {
  const at = Date.parse('2026-11-12T09:30:00.000Z');
  const name = exportFileName('a b:c*d?e"f<g>h|i/j\\k', at);
  assert.equal(name, 'bot-export-a-b-c-d-e-f-g-h-i-j-k-2026-11-12.zip');
  assert.doesNotMatch(name, /[\\/:*?"<>|]/);
  assert.doesNotMatch(name, /^[. ]|[. ]$/, '首尾不能是点或空格');
  // 正常 id 也走同一条：日期在文件名里，扩展名是 .zip。
  assert.match(exportFileName('bot-8rfn', at), /^bot-export-bot-8rfn-2026-11-12\.zip$/);
});
