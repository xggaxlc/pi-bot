import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// `~/.agents/skills` is read through `os.homedir()`, which follows `$HOME` at call time, so pointing HOME at a
// temp directory keeps this test off the machine's real skills.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skills-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skills-home-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;
process.env.PI_BOT_BUILTIN_SKILLS_DIR = path.join(home, 'empty-builtin-skills');
process.env.PI_BOT_NO_SERVE = '1';

const { createSkillsPlugin } = await import('../src/plugins/skills.js');
const { renderSkillIndex } = await import('../src/domain/skills-index.js');
const { botSkillsDir } = await import('../src/config.js');
const { createPlatform, Platform } = await import('../src/cli/create-platform.js');

const platform = createPlatform();
await platform.start();

const bot = platform.store.createBot({ name: 'Skilled' });
const botId = bot.id;

function writeSkill(root: string, dirName: string, body: string) {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf-8');
}

const botRoot = botSkillsDir(botId);
const agentsRoot = path.join(home, '.agents', 'skills');

writeSkill(
  botRoot,
  'same',
  ['---', 'name: same', 'description: bot 私有的同名技能。', '---', '', '# BOT VERSION', 'bot 的正文'].join('\n'),
);
writeSkill(
  botRoot,
  'long',
  ['---', 'name: long', 'description: ' + '很长的描述'.repeat(40), '---', '', '# long'].join('\n'),
);
writeSkill(
  agentsRoot,
  'same',
  ['---', 'name: same', 'description: agents 里的同名技能。', '---', '', '# AGENTS VERSION', 'agents 的正文'].join('\n'),
);
writeSkill(
  agentsRoot,
  'multi',
  [
    '---',
    'name: multi',
    'description: >',
    '  GitLab CLI (glab) for managing GitLab resources from the command line.',
    '  Use this skill when you need to work with merge requests, issues,',
    '  CI/CD pipelines, or any other GitLab resource.',
    '---',
    '',
    '# GitLab CLI',
  ].join('\n'),
);
// K-c: the upstream spelling pi-coding-agent writes itself — same "not advertised" as `hidden: true`.
writeSkill(
  agentsRoot,
  'upstream-hidden',
  [
    '---',
    'name: upstream-hidden',
    'description: 上游用 disable-model-invocation 关掉的技能。',
    'disable-model-invocation: true',
    '---',
    '',
    '# upstream-hidden',
    '上游正文',
  ].join('\n'),
);
// K-c: a key that exists but is not true must not disable anything (only a real `true` counts).
writeSkill(
  agentsRoot,
  'flags-off',
  [
    '---',
    'name: flags-off',
    'description: 两个开关都写成假值。',
    'hidden: "false"',
    'disable-model-invocation: 0',
    '---',
    '',
    '# flags-off',
  ].join('\n'),
);
// Mirrors the real `~/.agents/skills/agent-browser`, which pi keeps out of the index via `hidden: true`.
writeSkill(
  agentsRoot,
  'agent-browser',
  ['---', 'name: agent-browser', 'description: 浏览器自动化 CLI。', 'hidden: true', '---', '', '# agent-browser', '用法正文'].join('\n'),
);

// K-b: a skill with files next to its SKILL.md — scripts, notes, a symlink that escapes, the two directories
// that are never skill content, and one file over the 64KB limit.
const helpersDir = path.join(botRoot, 'helpers');
fs.mkdirSync(path.join(helpersDir, 'scripts'), { recursive: true });
fs.mkdirSync(path.join(helpersDir, '.git'), { recursive: true });
fs.mkdirSync(path.join(helpersDir, 'node_modules'), { recursive: true });
writeSkill(
  botRoot,
  'helpers',
  ['---', 'name: helpers', 'description: 带脚本的技能。', '---', '', '# helpers', '正文'].join('\n'),
);
fs.writeFileSync(path.join(helpersDir, 'scripts', 'a.sh'), '#!/bin/sh\necho hi\n', 'utf-8');
fs.writeFileSync(path.join(helpersDir, 'notes.md'), '参考说明', 'utf-8');
fs.writeFileSync(path.join(helpersDir, '.git', 'HEAD'), 'ref: refs/heads/main', 'utf-8');
fs.writeFileSync(path.join(helpersDir, 'node_modules', 'noop.js'), 'module.exports = 1;', 'utf-8');
fs.writeFileSync(path.join(helpersDir, 'big.txt'), 'x'.repeat(65 * 1024), 'utf-8');
// A save in another session writes `.kbd-save-*.tmp` then renames: the listing must never advertise one.
fs.writeFileSync(path.join(helpersDir, '.kbd-save-123-abc.tmp'), 'half a file', 'utf-8');
// A helper symlinked outside the skill directory: listed nowhere, read nowhere.
fs.symlinkSync(os.tmpdir(), path.join(helpersDir, 'escape'));
// `root/nested/inner/SKILL.md` is a file inside `nested` (which is not a skill itself), never a skill of its own.
writeSkill(
  botRoot,
  path.join('nested', 'inner'),
  ['---', 'name: inner', 'description: 嵌套的 SKILL.md 不是技能。', '---', '', '# inner'].join('\n'),
);

// 45 helpers: the listing is capped at 40 sorted paths and says how many were left out.
writeSkill(botRoot, 'many', ['---', 'name: many', 'description: 文件很多。', '---', '', '# many'].join('\n'));
for (let index = 0; index < 45; index += 1) {
  fs.writeFileSync(path.join(botRoot, 'many', `f${String(index).padStart(2, '0')}.txt`), 'x', 'utf-8');
}

/** `skill_read`/`skill_list` only need the thread's bot id, so the tools are driven with a stub api. */
const fakeApi = { conversationId: 1, snapshot: async () => ({ botId }) } as never;
const plugin = createSkillsPlugin(platform);
const tool = (name: string) =>
  plugin.tools!.find((candidate) => candidate.name === name)!.execute as unknown as (
    args: Record<string, unknown>,
    api: unknown,
    ctx: unknown,
  ) => Promise<{ output: Array<{ text?: string }>; isError?: boolean; details?: Record<string, unknown> }>;

const list = async () => {
  const result = await tool('skill_list')({}, fakeApi, undefined);
  return (result.output[0].text ?? '').split('\n');
};
const read = (name: string) => tool('skill_read')({ name }, fakeApi, undefined);
const readFile = (name: string, file: string) => tool('skill_read')({ name, file }, fakeApi, undefined);
/**
 * K-f 之后 `skills` 段只读会话上的冻结快照，不自己扫盘。这里把同一份渲染（`domain/skills-index.ts`）当成快照喂进去，
 * 所以本文件仍然测的是「内容」：描述截断、hidden 不过滤、折叠成一行。冻结本身（中途写文件不变、reset 才变）在
 * `test/skills-snapshot.test.ts`。
 */
const frozenText = () => {
  const rendered = renderSkillIndex(botId);
  assert.equal(rendered.ok, true, 'fixture 里的技能目录必须读得出来');
  return rendered.ok ? rendered.index.text : '';
};
const index = async () => {
  const render = plugin.sections![0].render as unknown as (
    input: unknown,
    ctx: unknown,
  ) => Promise<string | undefined>;
  return (
    (await render(
      { conversationId: 1, read: { snapshot: async () => ({ text: frozenText() }) } },
      undefined,
    )) ?? ''
  ).split('\n');
};

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('the bot-private skill wins over the same name under ~/.agents', async () => {
  const lines = await list();
  const same = lines.filter((line) => line.startsWith('- same '));
  assert.equal(same.length, 1, 'a duplicate name is listed once');
  assert.match(same[0], /\(bot\)/);

  const body = await read('same');
  assert.equal(body.isError, undefined);
  assert.match(body.output[0].text ?? '', /BOT VERSION/);
  assert.doesNotMatch(body.output[0].text ?? '', /AGENTS VERSION/);
});

test('a skill only present under ~/.agents is listed and readable', async () => {
  const lines = await list();
  const multi = lines.find((line) => line.startsWith('- multi '));
  assert.ok(multi, 'the agents skill is listed');
  assert.match(multi!, /\(agents\)/);

  const body = await read('multi');
  assert.equal(body.isError, undefined);
  assert.match(body.output[0].text ?? '', /# GitLab CLI/);
});

test('a folded `description: >` turns into one full line in the index', async () => {
  const folded =
    'GitLab CLI (glab) for managing GitLab resources from the command line. Use this skill when you need to work with merge requests, issues, CI/CD pipelines, or any other GitLab resource.';

  // skill_list carries the whole description, so the fold itself is visible there.
  const listed = (await list()).find((candidate) => candidate.startsWith('- multi '));
  assert.ok(listed, 'the agents skill is listed');
  assert.doesNotMatch(listed!, /:\s*>/, 'the description is not a bare ">"');
  assert.equal(listed!.endsWith(folded), true, 'multi-line block folded onto one line, nothing lost');

  // The prompt index clips it, but still as one line and never as ">".
  const lines = await index();
  const line = lines.find((candidate) => candidate.startsWith('- multi '));
  assert.ok(line, 'the skill is in the prompt index');
  assert.doesNotMatch(line!, /:\s*>/, 'the description is not a bare ">"');
  assert.equal(line!.startsWith('- multi (agents): GitLab CLI (glab) for managing GitLab'), true);
  assert.equal(line!.endsWith('…'), true, 'clipped');

  // Long descriptions are clipped so a shelf of 80 skills cannot blow up the prompt.
  const longLine = lines.find((candidate) => candidate.startsWith('- long '));
  assert.ok(longLine);
  assert.match(longLine!, /…$/, 'clipped with an ellipsis');
  assert.equal((longLine!.length <= '- long (bot): '.length + 121), true, 'at most 120 characters of description');
});

test('a path can never reach the filesystem through skill_read', async () => {
  for (const name of ['../../etc/passwd', 'a/b', '/etc/passwd', '..', 'C:\\Windows\\win.ini']) {
    const result = await read(name);
    assert.equal(result.isError, true, `${name} must be refused`);
    assert.match(result.output[0].text ?? '', /非法技能名/, `${name} is reported as an illegal skill name`);
  }
});

test('K-c: disable-model-invocation: true hides a skill exactly like hidden: true does', async () => {
  const lines = await index();
  assert.equal(
    lines.some((line) => line.startsWith('- upstream-hidden')),
    false,
    'the upstream switch keeps the skill out of the prompt index',
  );

  const listed = (await list()).find((line) => line.startsWith('- upstream-hidden '));
  assert.ok(listed, 'skill_list still shows it');
  assert.match(listed!, /\(agents, hidden\)/, 'both switches share one `hidden` state, no third state');

  const body = await read('upstream-hidden');
  assert.equal(body.isError, undefined, 'disabled is not unavailable');
  assert.match(body.output[0].text ?? '', /上游正文/);
});

test('K-c: a switch written as false / another type leaves the skill in the index', async () => {
  const lines = await index();
  const line = lines.find((candidate) => candidate.startsWith('- flags-off '));
  assert.ok(line, 'the skill is in the prompt index');
  assert.doesNotMatch(line!, /hidden/, 'a key that exists is not a switch that is on');

  const listed = (await list()).find((candidate) => candidate.startsWith('- flags-off '));
  assert.ok(listed, 'skill_list shows it');
  assert.doesNotMatch(listed!, /hidden/);
});

test('K-b: skill_read lists the files next to SKILL.md', async () => {
  const body = await read('helpers');
  assert.equal(body.isError, undefined);
  const text = body.output[0].text ?? '';
  assert.match(text, /## 同目录文件/);
  assert.match(text, /- notes\.md \(\d+ 字节\)/);
  assert.match(text, /- scripts\/a\.sh \(\d+ 字节\)/, 'a nested helper is listed with its relative path');
  assert.doesNotMatch(text, /- SKILL\.md \(/, 'the SKILL.md itself is not a helper');
  assert.doesNotMatch(text, /\.git|node_modules/, 'never skill content');
  assert.doesNotMatch(text, /escape/, 'a symlink leaving the skill directory is not advertised');
  assert.doesNotMatch(text, /\.kbd-save-/, 'half-written temp files of a concurrent save are not advertised');
});

test('K-b: `file` reads one helper and does not repeat the listing', async () => {
  const script = await readFile('helpers', 'scripts/a.sh');
  assert.equal(script.isError, undefined);
  assert.match(script.output[0].text ?? '', /echo hi/);
  assert.doesNotMatch(script.output[0].text ?? '', /## 同目录文件/, 'one file, no listing');
  assert.equal(script.details?.file, 'scripts/a.sh');

  // `file: SKILL.md` is the body path, identical to omitting `file`.
  const asBody = await readFile('helpers', 'SKILL.md');
  assert.equal(asBody.isError, undefined);
  assert.match(asBody.output[0].text ?? '', /# helpers/, 'the body is returned');
  assert.match(asBody.output[0].text ?? '', /## 同目录文件/, 'and the listing still comes with it');
});

test('K-b: `file` refuses escapes and reports a missing or oversized file honestly', async () => {
  for (const file of ['../other/SKILL.md', '/etc/passwd', 'scripts\\a.sh', 'a/../../b', 'x\0y']) {
    const result = await readFile('helpers', file);
    assert.equal(result.isError, true, `${JSON.stringify(file)} must be refused`);
  }
  for (const file of ['../other/SKILL.md', '/etc/passwd', 'scripts\\a.sh', 'a/../../b', 'x\0y']) {
    const result = await readFile('helpers', file);
    assert.match(result.output[0].text ?? '', /非法文件路径/, `${file} is reported as an illegal path`);
  }

  // Inside the skill directory on paper, outside it after realpath: refused, and nothing is read.
  const escape = await readFile('helpers', 'escape');
  assert.equal(escape.isError, true);
  assert.match(escape.output[0].text ?? '', /不在技能目录内/);

  const missing = await readFile('helpers', 'scripts/none.sh');
  assert.equal(missing.isError, true);
  assert.match(missing.output[0].text ?? '', /没有文件/);

  // 64KB: refused with the real size, never truncated.
  const big = await readFile('helpers', 'big.txt');
  assert.equal(big.isError, true);
  assert.match(big.output[0].text ?? '', new RegExp(String(65 * 1024)));
  assert.match(big.output[0].text ?? '', /64KB 上限/);
  assert.doesNotMatch(big.output[0].text ?? '', /xxxx/, 'not a single byte of the body is returned');
});

test('K-b: a nested SKILL.md is a file of its parent, never a skill', async () => {
  const lines = await list();
  assert.equal(
    lines.some((line) => line.startsWith('- inner ')),
    false,
    'only one level of directories is discovered',
  );
});

test('K-b: the file listing stops at 40 sorted paths and counts the rest', async () => {
  const body = await read('many');
  const text = body.output[0].text ?? '';
  const listed = text.split('\n').filter((line) => line.startsWith('- f'));
  assert.equal(listed.length, 40, '40 paths');
  assert.equal(listed[0], '- f00.txt (1 字节)', 'sorted, from the start');
  assert.equal(listed[39], '- f39.txt (1 字节)');
  assert.match(text, /- 还有 5 个未列出/);
});

test('a hidden skill stays out of the prompt index but remains readable', async () => {
  const lines = await index();
  assert.equal(
    lines.some((line) => line.startsWith('- agent-browser')),
    false,
    'hidden skills are not advertised in the prompt',
  );

  const listed = (await list()).find((line) => line.startsWith('- agent-browser '));
  assert.ok(listed, 'skill_list still shows it');
  assert.match(listed!, /\(agents, hidden\)/, 'and marks it as hidden for troubleshooting');

  const body = await read('agent-browser');
  assert.equal(body.isError, undefined, 'hidden is not unavailable');
  assert.match(body.output[0].text ?? '', /用法正文/);
});
