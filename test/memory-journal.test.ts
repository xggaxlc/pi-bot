import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * M-d (02-spec-memory §4): one append-only journal file per Bot per day (instance timezone). It never enters a prompt; it is read
 * back through the document index (M-b), where it shows up as `· [journal YYYY-MM-DD] <line>`.
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-journal-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { journalDay, journalFile, MAX_JOURNAL_LINE_CHARS, appendJournalLine } = await import('../src/memory/journal.js');
const { botMemoryDir } = await import('../src/config.js');

const created = platform.store.createBot({ name: 'JournalBot' });
const bot = platform.store.getBot(created.id)!;
const tool = { botId: bot.id, source: 'tool' as const };
const journalLines = (): string[] => {
  const file = journalFile(bot.id);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf-8').split('\n').filter((line) => line.trim().length > 0);
};

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('a successful L1 write appends exactly one journal line; an "already exists" add appends none', () => {
  assert.equal(platform.memory.apply('bot', { action: 'add', content: '生产端口是 3210。' }, bot, tool).ok, true);
  const first = journalLines();
  assert.equal(first.length, 1, JSON.stringify(first));
  assert.match(first[0]!, /^\d{2}:\d{2} 记忆 add：生产端口是 3210。 <!-- m:\d{4}-\d{2}-\d{2}T[\d:.]+Z src:tool -->$/);
  assert.ok(journalFile(bot.id).endsWith(`${journalDay()}.md`), 'file name is the day in the instance timezone');

  // Same body again: the store answers "already exists" before `persist`, so no second line and no second audit row.
  const again = platform.memory.apply('bot', { action: 'add', content: '生产端口是 3210。' }, bot, tool);
  assert.equal(again.ok, true);
  assert.match(again.message, /已存在/);
  assert.equal(journalLines().length, 1, 'a no-op add must not append a journal line');
});

test('the journal is append-only and one line long: a long body is flattened and truncated to 180 chars', () => {
  const before = journalLines();
  const long = `长内容：${'很长的说明'.repeat(60)}`;
  assert.equal(platform.memory.apply('bot', { action: 'add', content: long }, bot, tool).ok, true);

  const lines = journalLines();
  assert.equal(lines.length, before.length + 1, 'the earlier line is still there — append, never rewrite');
  const added = lines[lines.length - 1]!;
  const body = added.slice(6, added.indexOf(' <!--'));
  assert.ok(body.length <= MAX_JOURNAL_LINE_CHARS, `line body is ${body.length} chars`);
  assert.equal(body.includes('\n'), false, 'a journal line is one line');
});

test('a journal that cannot be written logs and gives up: the L1 write it rode on still succeeds', () => {
  const broken = platform.store.createBot({ name: 'BrokenJournalBot' });
  const blocked = platform.store.getBot(broken.id)!;
  // Occupy the journal path with a file so the directory cannot be created.
  fs.mkdirSync(botMemoryDir(blocked.id), { recursive: true });
  fs.writeFileSync(path.join(botMemoryDir(blocked.id), 'journal'), 'not a directory\n', 'utf-8');

  const written = platform.memory.apply('bot', { action: 'add', content: '记忆写坏比不写更糟。' }, blocked, {
    botId: blocked.id,
    source: 'tool',
  });
  assert.equal(written.ok, true, 'the memory write is the thing that must succeed');
  assert.match(platform.memory.read('bot', blocked).text, /记忆写坏比不写更糟/);
  assert.equal(appendJournalLine({ botId: blocked.id, text: '这条写不进去', src: 'tool' }), false, 'failure is reported');
});

test('task / subagent / routine lines are idempotent through index_state, and only the last 90 days are searched', async () => {
  const first = platform.appendJournal({ botId: bot.id, text: '完成任务「A」：结论。', src: 'task/tA', onceKey: 'journaled:task:tA' });
  const replay = platform.appendJournal({ botId: bot.id, text: '完成任务「A」：结论。', src: 'task/tA', onceKey: 'journaled:task:tA' });
  assert.equal(first, true);
  assert.equal(replay, false, 'a replay writes nothing');
  assert.equal(journalLines().filter((line) => line.includes('src:task/tA')).length, 1);

  // An old journal file stays on disk but must not be searchable (90-day window, by file name).
  const oldDir = path.join(botMemoryDir(bot.id), 'journal');
  const oldFile = path.join(oldDir, '2020-01-01.md');
  fs.writeFileSync(oldFile, '09:00 很久以前的一件事 journaloldneedle <!-- m:2020-01-01T09:00:00.000Z src:tool -->\n', 'utf-8');
  platform.memory.reindex();

  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const seated = await platform.searchMemory({ conversationId: dm, query: 'journaloldneedle', scope: 'memory', via: 'tool' });
  assert.match(seated, /没有找到/, 'an out-of-window journal file must not be searched');
  assert.equal(fs.existsSync(oldFile), true, 'and must not be deleted either');

  const today = await platform.searchMemory({ conversationId: dm, query: '完成任务「A」', scope: 'memory', via: 'tool' });
  assert.match(today, /· \[journal \d{4}-\d{2}-\d{2}\] .*完成任务「A」/, today);
});
