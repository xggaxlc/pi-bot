import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * M-c (02-spec-memory §3): every entry carries a trailing `<!-- m:… src:… pin -->` comment. The model never sees it,
 * it does not count against the limit, and only the user's own words can pin a fact so automatic distillation leaves
 * it alone.
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-entry-meta-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { bodyLength, entryBody, entryMeta, renderUsage, splitEntries, stripEntryMeta } = await import('../src/memory/store.js');
const { parseDistillDecision, validateAndApplyDistillDecision } = await import('../src/memory/distill.js');

const created = platform.store.createBot({ name: 'MetaBot' });
platform.store.saveBot({ ...created, plugins: { config: { memory: { limits: { bot: 1200 } } } } });
const bot = platform.store.getBot(created.id)!;
const actor = { botId: bot.id, source: 'ui' as const };

const rawFile = (): string => fs.readFileSync(platform.memory.fileFor('bot', bot), 'utf-8');
const rawEntries = (): string[] => splitEntries(rawFile());

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('every write appends one metadata comment; the model-facing view and the quota never see it', () => {
  const written = platform.memory.apply('bot', { action: 'add', content: '偏好中文回复，时间用 UTC+8。' }, bot, actor);
  assert.equal(written.ok, true, written.message);

  const [entry] = rawEntries();
  assert.match(entry!, /偏好中文回复，时间用 UTC\+8。 <!-- m:\d{4}-\d{2}-\d{2} src:ui pin -->$/);
  assert.deepEqual(entryMeta(entry!), { m: new Date().toISOString().slice(0, 10), src: 'ui', pin: true });

  // `view.entries` and `used` are the stripped body: a comment must never leak into a prompt or the quota.
  assert.deepEqual(written.view.entries, ['偏好中文回复，时间用 UTC+8。']);
  assert.equal(written.view.used, '偏好中文回复，时间用 UTC+8。'.length);
  assert.equal(bodyLength(rawFile()), written.view.used, 'the comment is not part of bodyLength');
  assert.equal(stripEntryMeta(rawFile()).includes('<!-- m:'), false);
});

test('source=tool earns a pin only when the user asked to remember it; a body-supplied comment is dropped', () => {
  const toolActor = { botId: bot.id, source: 'tool' as const };
  const quiet = platform.memory.apply(
    'bot',
    { action: 'add', content: '部署机是 dev-vps，端口 3211。<!-- m:1999-01-01 src:ui pin -->' },
    bot,
    { ...toolActor, userText: '部署机是哪台？' },
  );
  assert.equal(quiet.ok, true, quiet.message);
  const quietEntry = rawEntries().find((entry) => entry.includes('部署机是 dev-vps'))!;
  assert.match(quietEntry, /src:tool -->$/, 'a non-matching user message does not pin');
  assert.doesNotMatch(quietEntry, /1999-01-01/, 'a comment typed into the body is removed');

  const asked = platform.memory.apply('bot', { action: 'add', content: '每次汇报先给结论。' }, bot, {
    ...toolActor,
    userText: '记住：每次汇报先给结论',
  });
  assert.equal(asked.ok, true, asked.message);
  const askedEntry = rawEntries().find((entry) => entry.includes('每次汇报先给结论'))!;
  assert.match(askedEntry, /src:tool pin -->$/, '「记住」 is the one phrase that lets the tool pin');
});

test('a UI whole-file save keeps the pin of an untouched entry and pins new or edited ones as src:ui', () => {
  const before = rawEntries();
  const pinnedBefore = before.filter((entry) => entryMeta(entry)?.pin);
  assert.ok(pinnedBefore.length >= 2, 'precondition: at least two pinned entries from the previous cases');

  // What the UI sends back: the file as read — same bodies, comments included — plus one new entry.
  const saved = platform.memory.replaceAll('bot', `${rawFile().replace(/\n*<!-- topics -->[\s\S]*$/, '')}\n§\n新加的一条 UI 记忆`, bot, {
    botId: bot.id,
    source: 'ui',
  });
  assert.equal(saved.ok, true, saved.message);

  const after = rawEntries();
  for (const entry of pinnedBefore) {
    const body = stripEntryMeta(entry).trim();
    const kept = after.find((next) => stripEntryMeta(next).trim() === body);
    assert.ok(kept, `entry disappeared after the save: ${body}`);
    assert.equal(entryMeta(kept!)?.pin, true, `a save must not drop the pin of «${body}»`);
  }
  const added = after.find((entry) => entry.includes('新加的一条 UI 记忆'))!;
  assert.deepEqual(entryMeta(added), { m: new Date().toISOString().slice(0, 10), src: 'ui', pin: true });
});

test('distillation skips a pinned entry: replace and archive_to_topic both return `pinned`, L1 stays intact', () => {
  const view = platform.memory.read('bot', bot);
  const pinnedIndex = rawEntries().findIndex((entry) => entryMeta(entry)?.pin) + 1;
  assert.ok(pinnedIndex > 0, 'precondition: a pinned entry exists');

  const replaceDecision = parseDistillDecision(
    JSON.stringify({ action: 'replace', index: pinnedIndex, content: '蒸馏想改掉的一条' }),
  );
  const replaceOutcome = validateAndApplyDistillDecision({
    decision: replaceDecision,
    snapshotEntries: view.entries,
    nearCap: false,
    pinnedIndices: new Set([pinnedIndex]),
    memory: platform.memory,
    bot,
    conversationId: null,
  });
  assert.deepEqual(replaceOutcome, { status: 'skipped', reason: 'pinned' });

  const archiveDecision = parseDistillDecision(
    JSON.stringify({
      action: 'archive_to_topic',
      topic: 'pinned-topic',
      title: '不该搬走的条目',
      indices: [pinnedIndex],
      content: '- 蒸馏想搬到 L3 的内容。',
    }),
  );
  const archiveOutcome = validateAndApplyDistillDecision({
    decision: archiveDecision,
    snapshotEntries: view.entries,
    nearCap: false,
    pinnedIndices: new Set([pinnedIndex]),
    memory: platform.memory,
    bot,
    conversationId: null,
  });
  assert.deepEqual(archiveOutcome, { status: 'skipped', reason: 'pinned' });
  assert.equal(platform.memory.readTopic('bot', 'pinned-topic.md', bot), '', 'nothing was written to L3 either');
  assert.equal(platform.memory.read('bot', bot).entries.length, view.entries.length, 'L1 kept every entry');
});

test('replace 撞上另一条条目的正文时，去重留下 pinned 那条（m/src/pin 原样保留，两种顺序）', () => {
  const plainBody = '发布前检查';
  const pinnedBody = '发布前检查备份';
  for (const pinnedFirst of [false, true]) {
    const label = pinnedFirst ? '[pinned, 普通]' : '[普通, pinned]';
    const dedupeBot = platform.store.createBot({ name: `DedupePinBot-${pinnedFirst ? 'PinnedFirst' : 'PlainFirst'}` });
    const toolActor = { botId: dedupeBot.id, source: 'tool' as const };
    const addEntry = (content: string, pin = false): void => {
      const res = platform.memory.apply('bot', { action: 'add', content }, dedupeBot, pin ? { ...toolActor, pin: true } : toolActor);
      assert.equal(res.ok, true, res.message);
    };
    if (pinnedFirst) {
      addEntry(pinnedBody, true);
      addEntry(plainBody);
    } else {
      addEntry(plainBody);
      addEntry(pinnedBody, true);
    }
    const before = splitEntries(fs.readFileSync(platform.memory.fileFor('bot', dedupeBot), 'utf-8'));
    const pinnedRaw = before.find((entry) => entryBody(entry) === pinnedBody)!;
    assert.equal(entryMeta(pinnedRaw)?.pin, true, `${label}: precondition`);

    const res = platform.memory.apply(
      'bot',
      { action: 'replace', oldText: plainBody, content: pinnedBody },
      dedupeBot,
      { botId: dedupeBot.id, source: 'flush' },
    );
    assert.equal(res.ok, true, res.message);

    const after = splitEntries(fs.readFileSync(platform.memory.fileFor('bot', dedupeBot), 'utf-8'));
    assert.equal(after.length, 1, `${label}: 同正文去重成一条`);
    assert.equal(after[0], pinnedRaw, `${label}: 存活的是原来那条 pinned 条目（m/src/pin 原样）`);
    assert.deepEqual(res.view.entries, [pinnedBody], `${label}: 模型视角只有这条正文`);
  }
});

test('回滚工具先 dry-run 再 --write：只剥注释，正文与条目数不变', async () => {
  const { execFileSync } = await import('node:child_process');
  const script = path.join(process.cwd(), 'scripts', 'strip-memory-meta.mjs');
  // 这个用例自己建一个数据目录，不碰上面测试已经写过的那个。
  const rollback = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-strip-meta-'));
  const botDir = path.join(rollback, 'bots', 'striptest', 'memory');
  fs.mkdirSync(path.join(botDir, 'journal'), { recursive: true });
  const memoryFile = path.join(botDir, 'MEMORY.md');
  const body = '第一条事实 <!-- m:2026-11-10 src:tool pin -->\n§\n第二条事实 <!-- m:2026-11-10 src:review -->';
  fs.writeFileSync(memoryFile, body, 'utf-8');
  fs.writeFileSync(
    path.join(botDir, 'journal', '2026-11-10.md'),
    '09:00 记了一件事 <!-- m:2026-11-10T09:00:00.000Z src:task/t1 -->\n',
    'utf-8',
  );

  try {
    const dry = execFileSync(process.execPath, [script, '--data', rollback], { encoding: 'utf-8' });
    assert.match(dry, /会剥 2 处/);
    assert.equal(fs.readFileSync(memoryFile, 'utf-8'), body, 'dry-run 不写盘');

    const written = execFileSync(process.execPath, [script, '--data', rollback, '--write'], { encoding: 'utf-8' });
    assert.match(written, /已改 2 个文件 \/ 3 处/);
    const stripped = fs.readFileSync(memoryFile, 'utf-8');
    assert.equal(stripped.includes('<!-- m:'), false);
    assert.match(stripped, /^第一条事实\n§\n第二条事实$/);
    assert.equal(splitEntries(stripped).length, 2, '剥注释不改变条目数');
    assert.equal(
      fs.readFileSync(path.join(botDir, 'journal', '2026-11-10.md'), 'utf-8'),
      '09:00 记了一件事\n',
      'journal 行同样只去注释',
    );
  } finally {
    fs.rmSync(rollback, { recursive: true, force: true });
  }
});

test('memory view 标出 pin 保护状态：pin 条目行尾带（pin），普通条目不带（#1293）', async () => {
  const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
  const pinBot = platform.store.createBot({ name: 'PinViewBot' });
  const config = platform.store.getBot(pinBot.id)!;
  const write = (content: string, source: 'ui' | 'review'): void => {
    const applied = platform.memory.apply('bot', { action: 'add', content }, config, { botId: config.id, source });
    assert.equal(applied.ok, true, applied.message);
  };
  write('用户点名要记住的一条', 'ui');
  write('后台整合写的一条', 'review');

  const view = platform.memory.read('bot', config);
  assert.deepEqual(view.entries, ['用户点名要记住的一条', '后台整合写的一条'], 'view.entries 仍是纯正文，标记只进渲染输出');

  const lines = renderUsage(view).split('\n');
  assert.equal(lines[0], `${view.used}/${view.limit} 字符`);
  assert.deepEqual(lines.slice(1), ['1. 用户点名要记住的一条（pin）', '2. 后台整合写的一条']);

  // 模型实际看到的是工具输出 —— memory-meditate 就是照着它认出「这条不许自动删改」的。
  const conversation = await platform.ensureDmThread(config.id);
  const api = { conversationId: conversation.id, snapshot: async () => ({ botId: config.id }) };
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: MemoryTool[] }> }).extensions;
  const tool = (extensions.get('memory')?.tools ?? []).find((entry) => entry.name === 'memory');
  assert.ok(tool, 'memory 工具注册在 memory 扩展里');
  const result = await tool!.execute({ action: 'view', scope: 'bot' }, api, BACKGROUND_CONTEXT);
  assert.equal(result.isError, false);
  const text = result.output[0]!.text;
  assert.match(text, /^1\. 用户点名要记住的一条（pin）$/m);
  assert.match(text, /^2\. 后台整合写的一条$/m);
  assert.doesNotMatch(text, /后台整合写的一条（pin）/);
  assert.equal(text.includes('<!--'), false, '元数据注释本身仍然不给模型看');

  // 把 view 那行原样贴进 oldText（带上（pin）标记）也能定位到正文，且 replace 不会把 pin 改掉。
  const replaced = platform.memory.apply(
    'bot',
    { action: 'replace', oldText: '用户点名要记住的一条（pin）', content: '用户点名要记住的一条（改）' },
    config,
    { botId: config.id, source: 'tool' },
  );
  assert.equal(replaced.ok, true, replaced.message);
  assert.deepEqual(platform.memory.read('bot', config).entries, ['用户点名要记住的一条（改）', '后台整合写的一条']);
  const [rewritten] = splitEntries(fs.readFileSync(platform.memory.fileFor('bot', config), 'utf-8'));
  assert.equal(entryMeta(rewritten!)?.pin, true, '改写后 pin 仍在（只有用户能摘掉它）');
});

interface MemoryTool {
  name: string;
  execute: (args: unknown, api: unknown, context: unknown) => Promise<{ output: { text: string }[]; isError?: boolean }>;
}
