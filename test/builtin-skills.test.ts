import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-builtin-skills-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-builtin-skills-home-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;
process.env.PI_BOT_NO_SERVE = '1';
// 刻意不覆写 PI_BOT_BUILTIN_SKILLS_DIR，验证真实仓库 skills/ 自动对所有 Bot 生效。
delete process.env.PI_BOT_BUILTIN_SKILLS_DIR;

const { app, platform } = await import('../src/server.js');
const { botSkillsDir, PATHS } = await import('../src/config.js');
const { REPO_BUILTIN_SKILLS_DIR, builtinSkillsDir } = await import('../src/domain/skills.js');

const botA = platform.store.createBot({ name: 'Coder A' });
const botB = platform.store.createBot({ name: 'Planner B' });

function writeSkill(root: string, dirName: string, description: string, body = '# custom') {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    ['---', `name: ${dirName}`, `description: ${description}`, '---', '', body].join('\n'),
    'utf-8',
  );
}

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('仓库内置 skills/ 对所有 Bot 可见，默认来源为 builtin', () => {
  assert.equal(builtinSkillsDir(), REPO_BUILTIN_SKILLS_DIR);

  for (const botId of [botA.id, botB.id]) {
    const listed = platform.listSkills(botId);
    const fast = listed.find((s) => s.name === 'fast-coding');
    const sub = listed.find((s) => s.name === 'subagent-coding');
    assert.ok(fast, `${botId} 应能看到 fast-coding`);
    assert.ok(sub, `${botId} 应能看到 subagent-coding`);
    assert.equal(fast.source, 'builtin');
    assert.equal(sub.source, 'builtin');

    const fastBody = platform.readSkill(botId, 'fast-coding');
    assert.equal(fastBody.ok, true);
    assert.match(fastBody.ok ? fastBody.text : '', /快速编码工作流/);

    const subBody = platform.readSkill(botId, 'subagent-coding');
    assert.equal(subBody.ok, true);
    assert.match(subBody.ok ? subBody.text : '', /models\.list/);
    assert.match(subBody.ok ? subBody.text : '', /省略 `model` 与 `thinkingLevel`/);
  }
});

test('技能优先级：bot > shared > agents > builtin，并在 catalog 与 /api/skills 中准确标注覆盖关系', async () => {
  const agentsRoot = path.join(home, '.agents', 'skills');
  const sharedRoot = PATHS.skills;
  const botARoot = botSkillsDir(botA.id);

  // agents 覆盖 subagent-coding；botA 私有覆盖 fast-coding；shared 覆盖两者之上或与 agents 对比。
  writeSkill(agentsRoot, 'subagent-coding', 'agents 版本的分身编码。', '# agents subagent');
  writeSkill(botARoot, 'fast-coding', 'botA 私有的快速编码。', '# botA fast');
  writeSkill(sharedRoot, 'fast-coding', '实例共享的快速编码。', '# shared fast');

  try {
    // botA：fast-coding 走 bot，subagent-coding 走 agents
    assert.equal(platform.listSkills(botA.id).find((s) => s.name === 'fast-coding')?.source, 'bot');
    assert.equal(platform.listSkills(botA.id).find((s) => s.name === 'subagent-coding')?.source, 'agents');

    // botB：fast-coding 走 shared（盖住 builtin），subagent-coding 走 agents（盖住 builtin）
    assert.equal(platform.listSkills(botB.id).find((s) => s.name === 'fast-coding')?.source, 'shared');
    assert.equal(platform.listSkills(botB.id).find((s) => s.name === 'subagent-coding')?.source, 'agents');

    // API / catalog 展示完整覆盖链路
    const resA = await app.request(`/api/skills/${encodeURIComponent(botA.id)}`);
    assert.equal(resA.status, 200);
    const bodyA = (await resA.json()) as any;
    assert.equal(bodyA.roots.builtin, REPO_BUILTIN_SKILLS_DIR);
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

test('skill_save 覆写同名 builtin 技能时只写私有目录，不改仓库文件且标记 overridesShared', () => {
  const repoBefore = fs.readFileSync(path.join(REPO_BUILTIN_SKILLS_DIR, 'fast-coding', 'SKILL.md'), 'utf-8');
  const saved = platform.saveSkill({
    botId: botB.id,
    name: 'fast-coding',
    description: 'botB 自定义的快编。',
    body: '# custom fast',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.ok && saved.overridesShared, true);
  assert.equal(
    fs.readFileSync(path.join(REPO_BUILTIN_SKILLS_DIR, 'fast-coding', 'SKILL.md'), 'utf-8'),
    repoBefore,
    '仓库内置技能原文件不应被改动',
  );
  assert.equal(platform.listSkills(botB.id).find((s) => s.name === 'fast-coding')?.source, 'bot');
});
