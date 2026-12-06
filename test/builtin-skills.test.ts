import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-builtin-skills-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-builtin-skills-home-'));
const fixtureBuiltin = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-builtin-fixture-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;
process.env.PI_BOT_NO_SERVE = '1';

function writeSkill(root: string, dirName: string, description: string, body = '# custom') {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    ['---', `name: ${dirName}`, `description: ${description}`, '---', '', body].join('\n'),
    'utf-8',
  );
}

writeSkill(fixtureBuiltin, 'fast-coding', '快速编码工作流 fixture', '# 快速编码工作流\n');
writeSkill(fixtureBuiltin, 'subagent-coding', '分身协同工作流 fixture', '# fixture subagent body\n');
process.env.PI_BOT_BUILTIN_SKILLS_DIR = fixtureBuiltin;

const { app, platform } = await import('../src/server.js');
const { botSkillsDir, PATHS } = await import('../src/config.js');
const { REPO_BUILTIN_SKILLS_DIR, builtinSkillsDir } = await import('../src/domain/skills.js');
const { skillIndexCache } = await import('../src/domain/skills-cache.js');

const botA = platform.store.createBot({ name: 'Coder A' });
const botB = platform.store.createBot({ name: 'Planner B' });

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(fixtureBuiltin, { recursive: true, force: true });
});

test('默认未设 PI_BOT_BUILTIN_SKILLS_DIR 时指向 REPO_BUILTIN_SKILLS_DIR；builtin 根技能对所有 Bot 可见', () => {
  const savedEnv = process.env.PI_BOT_BUILTIN_SKILLS_DIR;
  delete process.env.PI_BOT_BUILTIN_SKILLS_DIR;
  try {
    assert.equal(builtinSkillsDir(), REPO_BUILTIN_SKILLS_DIR);
  } finally {
    process.env.PI_BOT_BUILTIN_SKILLS_DIR = savedEnv;
  }

  for (const botId of [botA.id, botB.id]) {
    const listed = platform.listSkills(botId);
    const fast = listed.find((s) => s.name === 'fast-coding');
    const sub = listed.find((s) => s.name === 'subagent-coding');
    assert.ok(fast, `${botId} 应能看到 fast-coding`);
    assert.ok(sub, `${botId} 应能看到 subagent-coding`);
    assert.equal(fast.source, 'builtin');
    assert.equal(sub.source, 'builtin');
  }
});

test('仓库 skills/ 下的每个内置技能都通过 listSkills() 对所有 Bot 生效（目录动态读取，不写死名单）', () => {
  const repoDirs = fs
    .readdirSync(REPO_BUILTIN_SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assert.ok(repoDirs.length > 0, '仓库 skills/ 不能为空');

  // 回归钉：技能目录被删时，上面的动态清单会跟着变短（两边一起缩水就永远是绿的）。
  // 用入库的提示词快照里的 builtin 行当「应该有哪些技能」的独立名单——删技能但不重生成快照，
  // 这里立刻变红；将来新增技能按流程更新快照后也自动纳入，不需要改本文件。
  const snapshotPath = path.join(import.meta.dirname, '__snapshots__', 'prompts', 'assistant-dm.txt');
  const snapshotBuiltins = [...fs.readFileSync(snapshotPath, 'utf-8').matchAll(/^- (.+) \(builtin\): /gm)].map(
    (match) => match[1]!,
  );
  assert.ok(snapshotBuiltins.length > 0, '提示词快照里应至少有一个 builtin 技能');
  for (const name of snapshotBuiltins) {
    assert.ok(repoDirs.includes(name), `仓库 skills/ 缺少提示词快照里已有的内置技能 ${name}`);
  }

  const savedEnv = process.env.PI_BOT_BUILTIN_SKILLS_DIR;
  delete process.env.PI_BOT_BUILTIN_SKILLS_DIR;
  skillIndexCache.clear();
  try {
    for (const botId of [botA.id, botB.id]) {
      const listed = new Set(
        platform
          .listSkills(botId)
          .filter((skill) => skill.source === 'builtin')
          .map((skill) => skill.name),
      );
      for (const name of repoDirs) {
        assert.ok(listed.has(name), `${botId} 的 listSkills() 看不到仓库内置技能 ${name}`);
      }
    }
  } finally {
    process.env.PI_BOT_BUILTIN_SKILLS_DIR = savedEnv;
    skillIndexCache.clear();
  }
});

test('技能优先级：bot > shared > agents > builtin，并在 catalog 与 /api/skills 中准确标注覆盖关系', async () => {
  const agentsRoot = path.join(home, '.agents', 'skills');
  const sharedRoot = PATHS.skills;
  const botARoot = botSkillsDir(botA.id);

  writeSkill(agentsRoot, 'subagent-coding', 'agents 版本的分身编码。', '# agents subagent');
  writeSkill(botARoot, 'fast-coding', 'botA 私有的快速编码。', '# botA fast');
  writeSkill(sharedRoot, 'fast-coding', '实例共享的快速编码。', '# shared fast');

  try {
    assert.equal(platform.listSkills(botA.id).find((s) => s.name === 'fast-coding')?.source, 'bot');
    assert.equal(platform.listSkills(botA.id).find((s) => s.name === 'subagent-coding')?.source, 'agents');

    assert.equal(platform.listSkills(botB.id).find((s) => s.name === 'fast-coding')?.source, 'shared');
    assert.equal(platform.listSkills(botB.id).find((s) => s.name === 'subagent-coding')?.source, 'agents');

    const resA = await app.request(`/api/skills/${encodeURIComponent(botA.id)}`);
    assert.equal(resA.status, 200);
    const bodyA = (await resA.json()) as any;
    assert.equal(bodyA.roots.builtin, fixtureBuiltin);
    assert.equal(bodyA.private.find((s: any) => s.name === 'fast-coding')?.overridesShared, true);

    const fastSharedA = bodyA.shared.filter((s: any) => s.name === 'fast-coding');
    assert.deepEqual(
      fastSharedA.map((s: any) => ({ source: s.source, by: s.overriddenBySource })),
      [
        { source: 'shared', by: 'bot' },
        { source: 'builtin', by: 'bot' },
      ],
    );

    const subSharedB = platform.skillCatalog(botB.id).shared.filter((s) => s.name === 'subagent-coding');
    assert.deepEqual(
      subSharedB.map((s) => ({ source: s.source, by: s.overriddenBySource })),
      [
        { source: 'agents', by: undefined },
        { source: 'builtin', by: 'agents' },
      ],
    );
  } finally {
    fs.rmSync(agentsRoot, { recursive: true, force: true });
    fs.rmSync(sharedRoot, { recursive: true, force: true });
    fs.rmSync(botARoot, { recursive: true, force: true });
  }
});

test('skill_save 覆写同名 builtin 技能时只写私有目录，不改 builtin 源文件且标记 overridesShared', () => {
  const repoBefore = fs.readFileSync(path.join(fixtureBuiltin, 'fast-coding', 'SKILL.md'), 'utf-8');
  const saved = platform.saveSkill({
    botId: botB.id,
    name: 'fast-coding',
    description: 'botB 自定义的快编。',
    body: '# custom fast',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.ok && saved.overridesShared, true);
  assert.equal(
    fs.readFileSync(path.join(fixtureBuiltin, 'fast-coding', 'SKILL.md'), 'utf-8'),
    repoBefore,
    '内置技能原文件不应被改动',
  );
  assert.equal(platform.listSkills(botB.id).find((s) => s.name === 'fast-coding')?.source, 'bot');
});
