import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// `~/.agents/skills` is resolved through `os.homedir()`, so HOME has to point at a scratch directory
// before the server module is imported. Same in-process pattern as `topics.test.ts`: no listener.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skills-api-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skills-api-home-'));
const emptyBuiltinRoot = path.join(home, 'empty-builtin-skills');
process.env.PI_BOT_DATA = data;
process.env.HOME = home;
process.env.PI_BOT_BUILTIN_SKILLS_DIR = emptyBuiltinRoot;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { botSkillsDir, PATHS } = await import('../src/config.js');

const bot = platform.store.createBot({ name: 'Skill Api' });

function writeSkill(root: string, dirName: string, body: string) {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf-8');
}

const privateRoot = botSkillsDir(bot.id);
const sharedRoot = path.join(home, '.agents', 'skills');

// One private skill that shadows a shared name, one hidden shared skill, one ordinary shared skill.
writeSkill(privateRoot, 'alpha', ['---', 'name: alpha', 'description: 私有的 alpha。', '---', '', '# private alpha'].join('\n'));
writeSkill(sharedRoot, 'alpha', ['---', 'name: alpha', 'description: 共享的 alpha。', '---', '', '# shared alpha'].join('\n'));
writeSkill(sharedRoot, 'beta', ['---', 'name: beta', 'description: 隐藏的 beta。', 'hidden: true', '---', '', '# beta'].join('\n'));
writeSkill(sharedRoot, 'gamma', ['---', 'name: gamma', 'description: 普通的 gamma。', '---', '', '# gamma'].join('\n'));

type SkillEntry = {
  name: string;
  description: string;
  source: 'bot' | 'shared' | 'agents' | 'builtin';
  hidden: boolean;
  dir: string;
  overridesShared?: boolean;
  overriddenBy?: string;
  overriddenBySource?: 'bot' | 'shared' | 'agents';
};
type Payload = {
  botId: string;
  private: SkillEntry[];
  shared: SkillEntry[];
  counts: { private: number; shared: number; indexVisible: number };
  roots: { private: string; shared: string; agents: string; builtin: string };
  error?: string;
  code?: string;
};

const get = async (botId: string) => {
  const res = await app.request(`/api/skills/${encodeURIComponent(botId)}`);
  return { status: res.status, body: (await res.json()) as Payload };
};

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('GET /api/skills/:botId splits the two roots and shows shadowing both ways', async () => {
  const { status, body } = await get(bot.id);
  assert.equal(status, 200);
  assert.equal(body.botId, bot.id);

  // Private first-class: only the bot directory, with the clash flagged.
  assert.deepEqual(
    body.private.map((skill) => ({ name: skill.name, source: skill.source, overridesShared: skill.overridesShared })),
    [{ name: 'alpha', source: 'bot', overridesShared: true }],
    'the private skill covers a shared name of the same name',
  );
  assert.equal(body.private[0].description, '私有的 alpha。');
  assert.equal(path.isAbsolute(body.private[0].dir), true, 'dir is absolute — the UI copies it');
  assert.equal(body.private[0].dir, path.join(privateRoot, 'alpha'));
  assert.equal(body.private[0].hidden, false);

  // Shared: sorted by name, the shadowed one points back at the private owner, `beta` stays visible in the
  // payload even though it is hidden from the prompt.
  assert.deepEqual(
    body.shared.map((skill) => ({ name: skill.name, source: skill.source, hidden: skill.hidden, overriddenBy: skill.overriddenBy })),
    [
      { name: 'alpha', source: 'agents', hidden: false, overriddenBy: 'alpha' },
      { name: 'beta', source: 'agents', hidden: true, overriddenBy: undefined },
      { name: 'gamma', source: 'agents', hidden: false, overriddenBy: undefined },
    ],
    'shared skills keep their own order and mark who shadows them',
  );
  assert.equal(body.shared[1].dir, path.join(sharedRoot, 'beta'));

  // indexVisible = private and non-hidden (alpha) + shared and non-hidden and not shadowed (gamma).
  assert.deepEqual(body.counts, { private: 1, shared: 3, indexVisible: 2 });
  assert.deepEqual(body.roots, { private: privateRoot, shared: PATHS.skills, agents: sharedRoot, builtin: emptyBuiltinRoot });
});

test('D219：实例共享根 {data-dir}/skills 是第三个来源，排在 agents 前面并盖住它的同名项', async () => {
  const instanceRoot = PATHS.skills;
  writeSkill(instanceRoot, 'gamma', ['---', 'name: gamma', 'description: 实例共享的 gamma。', '---', '', '# instance gamma'].join('\n'));
  writeSkill(instanceRoot, 'delta', ['---', 'name: delta', 'description: 只在实例共享。', '---', '', '# delta'].join('\n'));
  try {
    const { status, body } = await get(bot.id);
    assert.equal(status, 200);
    assert.deepEqual(
      body.shared.map((skill) => ({ name: skill.name, source: skill.source, by: skill.overriddenBy, from: skill.overriddenBySource })),
      [
        { name: 'alpha', source: 'agents', by: 'alpha', from: 'bot' },
        { name: 'beta', source: 'agents', by: undefined, from: undefined },
        { name: 'delta', source: 'shared', by: undefined, from: undefined },
        { name: 'gamma', source: 'shared', by: undefined, from: undefined },
        { name: 'gamma', source: 'agents', by: 'gamma', from: 'shared' },
      ],
    );
    // alpha（私有）+ delta + gamma（实例共享）进索引；agents 的 gamma 被盖住，beta 隐藏。
    assert.deepEqual(body.counts, { private: 1, shared: 5, indexVisible: 3 });
    const index = platform.listSkills(bot.id).map((skill) => `${skill.name}:${skill.source}`).sort();
    assert.deepEqual(index, ['alpha:bot', 'beta:agents', 'delta:shared', 'gamma:shared']);
    // agents 那份没被改动。
    assert.match(fs.readFileSync(path.join(sharedRoot, 'gamma', 'SKILL.md'), 'utf-8'), /普通的 gamma/);
  } finally {
    fs.rmSync(instanceRoot, { recursive: true, force: true });
  }
});

test('GET /api/skills/:botId is 404 for an unknown bot', async () => {
  const { status, body } = await get('no-such-bot');
  assert.equal(status, 404);
  assert.equal(body.code, 'bot_not_found');
  assert.ok(body.error);
});
