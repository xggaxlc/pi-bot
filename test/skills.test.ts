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
process.env.PI_BOT_NO_SERVE = '1';

const { createSkillsPlugin } = await import('../src/plugins/skills.js');
const { botSkillsDir } = await import('../src/config.js');
const { Platform } = await import('../src/runtime/platform.js');

const platform = new Platform();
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
const piRoot = path.join(home, '.pi', 'agent', 'skills');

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
const index = async () => {
  const render = plugin.sections![0].render as unknown as (
    input: unknown,
    ctx: unknown,
  ) => Promise<string | undefined>;
  return (
    (await render({ conversationId: 1, read: { snapshot: async () => ({ botId }) } }, undefined)) ?? ''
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
