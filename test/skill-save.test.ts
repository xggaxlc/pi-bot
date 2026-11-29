import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Same isolation as skills.test.ts: both skill roots go through `$HOME` / `PI_BOT_DATA` at call time, so the
// real `~/.pi-bot` and `~/.agents/skills` are never touched.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skill-save-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skill-save-home-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;
process.env.PI_BOT_BUILTIN_SKILLS_DIR = path.join(home, 'empty-builtin-skills');
process.env.PI_BOT_NO_SERVE = '1';

const { createSkillsPlugin } = await import('../src/plugins/skills.js');
const { botSkillsDir } = await import('../src/config.js');
const { createPlatform, Platform } = await import('../src/cli/create-platform.js');

const platform = createPlatform();
await platform.start();

const bot = platform.store.createBot({ name: 'Saver' });
const botId = bot.id;
const privateRoot = botSkillsDir(botId);
const sharedRoot = path.join(home, '.agents', 'skills');

// A shared skill with the same name as the first save: `skill_save` must not touch one byte of it.
const sharedDir = path.join(sharedRoot, 'shared-dup');
const sharedFile = path.join(sharedDir, 'SKILL.md');
fs.mkdirSync(sharedDir, { recursive: true });
const sharedText = ['---', 'name: shared-dup', 'description: 共享目录里的那份。', '---', '', '# 共享版本'].join('\n');
fs.writeFileSync(sharedFile, sharedText, 'utf-8');

const fakeApi = { conversationId: 1, snapshot: async () => ({ botId }) } as never;
const plugin = createSkillsPlugin(platform);
const tool = (name: string) =>
  plugin.tools!.find((candidate) => candidate.name === name)!.execute as unknown as (
    args: Record<string, unknown>,
    api: unknown,
    ctx: unknown,
  ) => Promise<{ output: Array<{ text?: string }>; isError?: boolean; details?: Record<string, unknown> }>;
const save = (args: Record<string, unknown>) => tool('skill_save')(args, fakeApi, undefined);
const textOf = (result: { output: Array<{ text?: string }> }) => result.output[0].text ?? '';

/** Everything currently under the private root, relative path → content. Used to prove "the disk did not move". */
function snapshotDisk(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(absolute, relative);
      else if (entry.isFile()) out[relative] = fs.readFileSync(absolute, 'utf-8');
    }
  };
  walk(privateRoot, '');
  return out;
}

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('K-d: a new skill is written into the private root, the shared skill of the same name untouched', async () => {
  const result = await save({
    name: 'shared-dup',
    description: '  本 Bot 自己保存的版本。 ',
    body: '# 私有版本\n\n正文。',
    files: [{ path: 'scripts/run.sh', content: '#!/bin/sh\necho hi\n' }],
  });
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(result.details?.created, true);

  const dir = path.join(privateRoot, 'shared-dup');
  assert.equal(fs.existsSync(path.join(dir, 'SKILL.md')), true);
  assert.equal(fs.readFileSync(path.join(dir, 'scripts/run.sh'), 'utf-8'), '#!/bin/sh\necho hi\n');
  // Existing bytes elsewhere are not the tool's business.
  assert.equal(fs.readFileSync(sharedFile, 'utf-8'), sharedText, '共享 SKILL.md 一个字节都没变');

  // Frontmatter: name / description / origin / updated, no `hidden` (a skill cannot hide itself).
  const written = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8');
  assert.match(written, /^---\n/);
  assert.match(written, /^name: shared-dup$/m);
  assert.match(written, /^description: "本 Bot 自己保存的版本。"$/m, '描述被折叠并安全引用');
  assert.match(written, new RegExp(`^origin: "bot:${botId}"$`, 'm'));
  assert.match(written, /^updated: "\d{4}-\d{2}-\d{2}"$/m);
  assert.doesNotMatch(written, /^hidden:/m, 'skill_save 不写 hidden');

  // The private copy wins the name in this bot's index, and the index line carries no origin/updated.
  const skill = platform.listSkills(botId).find((candidate) => candidate.name === 'shared-dup');
  assert.equal(skill?.source, 'bot');
  const entry = platform.skillCatalog(botId).private.find((candidate) => candidate.name === 'shared-dup');
  assert.equal(entry?.origin, `bot:${botId}`);
  assert.match(entry?.updated ?? '', /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(result.details?.overridesShared, undefined, 'shared-dup 是共享同名，返回值用文字说明');
  assert.match(textOf(result), /共享目录里有同名技能/, '返回值写明共享文件没动');
});

test('K-d: saving again needs overwrite: true, and the refused call does not move the disk', async () => {
  const before = snapshotDisk();
  const refused = await save({ name: 'shared-dup', description: '改描述', body: '# 改', overwrite: false });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /overwrite: true/);
  assert.deepEqual(snapshotDisk(), before, '拒绝时磁盘不动');

  const replaced = await save({ name: 'shared-dup', description: '改描述', body: '# 改', overwrite: true });
  assert.equal(replaced.isError, undefined, textOf(replaced));
  assert.equal(replaced.details?.created, false);
  assert.match(fs.readFileSync(path.join(privateRoot, 'shared-dup', 'SKILL.md'), 'utf-8'), /# 改/);
});

test('K-d: a file the save was not given stays where it is', async () => {
  const keep = path.join(privateRoot, 'shared-dup', 'keep.txt');
  fs.writeFileSync(keep, '不要动我', 'utf-8');

  const result = await save({
    name: 'shared-dup',
    description: '覆盖但不删',
    body: '# 覆盖',
    files: [{ path: 'scripts/run.sh', content: '#!/bin/sh\necho v2\n' }],
    overwrite: true,
  });
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(fs.readFileSync(keep, 'utf-8'), '不要动我', '没点名的旧文件还在');
  assert.equal(fs.readFileSync(path.join(privateRoot, 'shared-dup', 'scripts/run.sh'), 'utf-8'), '#!/bin/sh\necho v2\n');
});

test('K-d: bad names, oversized fields and illegal file paths are refused before any write', async () => {
  const before = snapshotDisk();
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ name: 'Not-A-Slug', description: 'x', body: 'y' }, /技能名/],
    [{ name: 'a--b', description: 'x', body: 'y' }, /技能名/],
    [{ name: '', description: 'x', body: 'y' }, /技能名/],
    [{ name: 'x'.repeat(65), description: 'x', body: 'y' }, /技能名/],
    [{ name: 'ok-name', description: 'x'.repeat(301), body: 'y' }, /描述/],
    [{ name: 'ok-name', description: 'x', body: 'y'.repeat(32_001) }, /正文/],
    [
      { name: 'ok-name', description: 'x', body: 'y', files: Array.from({ length: 21 }, (_, i) => ({ path: `f${i}.txt`, content: 'x' })) },
      /超过 20 个上限/,
    ],
    [{ name: 'ok-name', description: 'x', body: 'y', files: [{ path: '../x.txt', content: 'x' }] }, /文件路径/],
    [{ name: 'ok-name', description: 'x', body: 'y', files: [{ path: '/etc/passwd', content: 'x' }] }, /文件路径/],
    [{ name: 'ok-name', description: 'x', body: 'y', files: [{ path: 'a\\b.txt', content: 'x' }] }, /文件路径/],
    [{ name: 'ok-name', description: 'x', body: 'y', files: [{ path: 'SKILL.md', content: 'x' }] }, /SKILL\.md/],
    [{ name: 'ok-name', description: 'x', body: 'y', files: [{ path: 'big.txt', content: 'x'.repeat(64 * 1024 + 1) }] }, /字节/],
  ];
  for (const [args, pattern] of cases) {
    const result = await save(args);
    assert.equal(result.isError, true, `${JSON.stringify(args).slice(0, 60)} must be refused`);
    assert.match(textOf(result), pattern);
  }
  assert.deepEqual(snapshotDisk(), before, '一次都没写盘');
});

test('K-d: a symlinked target directory is refused, nothing is written through it', async () => {
  const elsewhere = path.join(home, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.symlinkSync(elsewhere, path.join(privateRoot, 'linked'));
  try {
    const result = await save({ name: 'linked', description: 'x', body: 'y' });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /符号链接/);
    assert.deepEqual(fs.readdirSync(elsewhere), [], '没有东西被写到链接目标里');
  } finally {
    fs.rmSync(path.join(privateRoot, 'linked'), { force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('K-d: a write that fails halfway rolls back what it created and keeps existing files', async () => {
  // `blocker` is a file, so `blocker/x.txt` cannot be created: the second helper fails after the first is on disk.
  const dir = path.join(privateRoot, 'rollback');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'blocker'), 'not a directory', 'utf-8');

  const result = await save({
    name: 'rollback',
    description: '中途失败',
    body: '# rollback',
    files: [
      { path: 'first.txt', content: 'first' },
      { path: 'blocker/second.txt', content: 'second' },
    ],
  });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /写入失败/);
  assert.equal(fs.existsSync(path.join(dir, 'first.txt')), false, '本次新建的文件被删掉');
  assert.equal(fs.existsSync(path.join(dir, 'SKILL.md')), false, 'SKILL.md 最后写，失败时不存在');
  assert.equal(fs.readFileSync(path.join(dir, 'blocker'), 'utf-8'), 'not a directory', '原有文件不动');
});

test('K-d: one skill_events row per save, and bot.yaml never grows a skill switch', async () => {
  const before = platform.db.listSkillEvents(botId).length;
  const body = '# 审计\n\n这段正文不该进 summary。';
  const saved = await save({ name: 'audited', description: '审计用。', body });
  assert.equal(saved.isError, undefined, textOf(saved));

  const events = platform.db.listSkillEvents(botId);
  assert.equal(events.length, before + 1);
  const [event] = events;
  assert.equal(event.name, 'audited');
  assert.equal(event.op, 'save');
  assert.equal(event.overwrite, 0);
  assert.equal(event.conversationId, '1');
  assert.doesNotMatch(event.summary, /这段正文不该进 summary/, 'summary 不含正文');

  // A later saveBot (model change and friends) rewrites bot.yaml: the skill file must survive untouched.
  const skillFile = path.join(privateRoot, 'audited', 'SKILL.md');
  const skillText = fs.readFileSync(skillFile, 'utf-8');
  platform.store.saveBot({ ...platform.store.getBot(botId)!, model: { provider: 'fake', model: 'other' } });
  assert.equal(fs.readFileSync(skillFile, 'utf-8'), skillText, 'SKILL.md 还在且没被改写');
  const yaml = fs.readFileSync(path.join(data, 'bots', botId, 'bot.yaml'), 'utf-8');
  assert.doesNotMatch(yaml, /origin|updated: "\d{4}-|skill_save|hidden/, 'bot.yaml 不出现技能开关或 origin');
});

test('K-d: the write lands atomically — no temp files, and the index sees it immediately', async () => {
  const saved = await save({ name: 'atomic', description: '原子写入。', body: '# atomic\n\n正文。' });
  assert.equal(saved.isError, undefined, textOf(saved));
  const dir = path.join(privateRoot, 'atomic');
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.startsWith('.kbd-save-')),
    [],
    '写临时文件 + rename，不留在目录里',
  );
  // No index freeze (K-f is out of scope): the next read of the index is already the new description.
  assert.equal(
    platform.listSkills(botId).find((skill) => skill.name === 'atomic')?.description,
    '原子写入。',
    '保存后不用 clear() 缓存，下一次扫描就看得见',
  );
});

test('K-d: the saved skill is readable and listed like any other', async () => {
  const listing = await tool('skill_list')({}, fakeApi, undefined);
  assert.match(textOf(listing), /- audited \(bot\): 审计用。/);
  const read = await tool('skill_read')({ name: 'audited' }, fakeApi, undefined);
  assert.match(textOf(read), /这段正文不该进 summary/, '正文可读');
});
