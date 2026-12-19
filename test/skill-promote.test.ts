import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * K-e：`skill_promote` 把本 Bot 的私有技能**复制**到实例共享根 `{data-dir}/skills`（按普通能力 `skill.promote` 走安全策略）。
 *
 * 审批走真的 security 插件钩子（`createSecurityPlugin(...).hooks[0].handlers.beforeTool`）+ 真的审批队列
 * （`platform.listApprovals` / `decideApproval`），执行走真的工具 `execute` —— 和 harness 里的顺序一样：钩子放行了
 * 才轮到 `execute`。所有路径都在临时 `HOME` / `PI_BOT_DATA` 下，真实的 `~/.agents/skills` 碰不到。
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skill-promote-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skill-promote-home-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;
process.env.PI_BOT_BUILTIN_SKILLS_DIR = path.join(home, 'empty-builtin-skills');
process.env.PI_BOT_NO_SERVE = '1';

const { createSkillsPlugin } = await import('../src/plugins/skills.js');
const { createSecurityPlugin } = await import('../src/plugins/security.js');
const { botSkillsDir, PATHS } = await import('../src/config.js');
const { Platform } = await import('../src/runtime/platform.js');
const { saveSecurityPolicy, effectiveRules, SECURITY_PRESETS } = await import('../src/domain/security.js');

const platform = new Platform();
await platform.start();

after(async () => {
  saveSecurityPolicy({ preset: 'standard' });
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

const author = platform.store.createBot({ name: 'Author' });
const reader = platform.store.createBot({ name: 'Reader' });
const authorDm = await platform.ensureDmThread(author.id);
const conversationId = String(authorDm.id);
const privateRoot = botSkillsDir(author.id);
const sharedRoot = PATHS.skills;
const agentsRoot = path.join(home, '.agents', 'skills');

function writeTree(root: string, files: Record<string, string>): void {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf-8');
  }
}

/** relative path → content of every regular file under `root`; `{}` when it does not exist. */
function readTree(root: string): Record<string, string> {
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
  walk(root, '');
  return out;
}

const skillMd = (name: string, text: string) => ['---', `name: ${name}`, `description: ${text}`, '---', '', `# ${text}`, ''].join('\n');

const PRIVATE_V1 = {
  'SKILL.md': skillMd('deploy-flow', '发版流程 v1'),
  'scripts/run.sh': '#!/bin/sh\necho v1\n',
  'notes/old.md': '旧笔记\n',
};
writeTree(path.join(privateRoot, 'deploy-flow'), PRIVATE_V1);
// The same name in ~/.agents/skills: an instance-shared copy must win it, and must never touch it.
const AGENTS_COPY = { 'SKILL.md': skillMd('deploy-flow', 'agents 里的那份') };
writeTree(path.join(agentsRoot, 'deploy-flow'), AGENTS_COPY);
// Only in agents: not this bot's private skill, so it cannot be promoted.
writeTree(path.join(agentsRoot, 'agents-only'), { 'SKILL.md': skillMd('agents-only', '只在 agents') });

type ToolResult = { output: Array<{ text?: string }>; isError?: boolean; details?: Record<string, unknown> };
const fakeApi = { conversationId: Number(conversationId), snapshot: async () => ({ botId: author.id }) } as never;
const skillsPlugin = createSkillsPlugin(platform as never);
const promoteTool = skillsPlugin.tools!.find((tool) => tool.name === 'skill_promote')!;
const execute = promoteTool.execute as unknown as (args: Record<string, unknown>, api: unknown, ctx: unknown) => Promise<ToolResult>;
const securityPlugin = createSecurityPlugin(platform as never);
const beforeTool = (securityPlugin.hooks![0].handlers as {
  beforeTool: (call: { id: string; name: string; arguments: Record<string, unknown> }, api: unknown) => Promise<{ block?: string } | undefined>;
}).beforeTool;

let callSeq = 0;
/**
 * One `skill_promote` call the way the harness runs it: the security hook first (it raises the approval card and
 * waits), `execute` only when the hook let it through. `decide` answers the card the moment it appears.
 */
async function promoteThroughGate(
  args: Record<string, unknown>,
  decide: 'allow' | 'deny' | 'always',
): Promise<{ asked: boolean; blocked?: string; result?: ToolResult }> {
  callSeq += 1;
  const before = new Set(platform.listApprovals('pending').map((approval) => approval.id));
  const verdict = await beforeTool(
    { id: `call-${callSeq}`, name: 'skill_promote', arguments: args },
    { conversationId: Number(conversationId), taskId: `task-${callSeq}` },
  );
  if (!verdict?.block) {
    return { asked: false, result: await execute(args, fakeApi, undefined) };
  }
  const fresh = platform.listApprovals('pending').find((approval) => !before.has(approval.id));
  if (!fresh) {
    return { asked: false, blocked: verdict.block };
  }
  assert.equal(fresh.capability, 'skill.promote');
  assert.equal(fresh.tool, 'skill_promote');
  await platform.decideApproval(fresh.id, decide);
  if (decide === 'deny') {
    return { asked: true, blocked: verdict.block };
  }
  const replay = await beforeTool(
    { id: `call-${callSeq}-resume`, name: 'skill_promote', arguments: args },
    { conversationId: Number(conversationId), taskId: `task-${callSeq}-resume` },
  );
  assert.equal(replay?.block, undefined, 'single-use grant should allow the resumed call without re-asking');
  return { asked: true, result: await execute(args, fakeApi, undefined) };
}

const promoteEvents = () => platform.db.listSkillEvents(author.id).filter((event) => event.op === 'promote');
const textOf = (result: ToolResult | undefined) => result?.output[0]?.text ?? '';

test('skill.promote 按普通能力走预设与 Bot 覆盖：strict/standard 为 ask，open 为 allow，覆盖 allow/deny 均生效', () => {
  for (const preset of ['strict', 'standard', 'open'] as const) {
    const expected = preset === 'open' ? 'allow' : 'ask';
    assert.equal(SECURITY_PRESETS[preset]['skill.promote'], expected, `${preset} 预设`);
    assert.equal(effectiveRules({ preset }).rules['skill.promote'], expected, `${preset} 生效规则`);
    for (const overridePreset of [undefined, 'open'] as const) {
      const allow = { preset: overridePreset, rules: { 'skill.promote': 'allow' as const } };
      assert.equal(effectiveRules({ preset }, allow).rules['skill.promote'], 'allow', `${preset} + 覆盖 allow`);
      const deny = { preset: overridePreset, rules: { 'skill.promote': 'deny' as const } };
      assert.equal(effectiveRules({ preset }, deny).rules['skill.promote'], 'deny', `${preset} + 覆盖 deny`);
    }
  }
  // Bot 显式 deny 规则在全局 open 下照样生效（支持全局开放、个别 Bot 单独收紧，D279）。
  assert.equal(effectiveRules({ preset: 'open' }, { rules: { 'fs.write.outside': 'deny' } }).rules['fs.write.outside'], 'deny');
});

test('evaluateCall：standard/strict 为 ask，open、Bot 规则 allow、Bot preset open 均为 allow，capabilityOf 映射到 skill.promote', async () => {
  const ask = async () =>
    platform.evaluateCall({ conversationId, taskId: 't-eval', tool: 'skill_promote', args: { name: 'deploy-flow', overwrite: true } });

  saveSecurityPolicy({ preset: 'strict' });
  let verdict = await ask();
  assert.equal(verdict.decision, 'ask');
  assert.equal(verdict.capability, 'skill.promote');

  saveSecurityPolicy({ preset: 'standard' });
  verdict = await ask();
  assert.equal(verdict.decision, 'ask');
  assert.equal(verdict.capability, 'skill.promote');
  assert.match(verdict.reason, /deploy-flow/);
  assert.match(verdict.reason, /覆盖同名共享技能/);

  saveSecurityPolicy({ preset: 'open' });
  verdict = await ask();
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.capability, 'skill.promote');

  saveSecurityPolicy({ preset: 'standard' });
  const original = platform.store.getBot(author.id)!;
  platform.store.saveBot({ ...original, security: { rules: { 'skill.promote': 'allow' } } });
  verdict = await ask();
  assert.equal(verdict.decision, 'allow', 'Bot 覆盖 allow 生效');

  platform.store.saveBot({ ...platform.store.getBot(author.id)!, security: { preset: 'open' } });
  verdict = await ask();
  assert.equal(verdict.decision, 'allow', 'Bot open 预设生效');

  platform.store.saveBot({ ...original });
});

test('Bot 显式 deny：evaluateCall 为 deny，不弹审批卡、不进审批队列、不写盘（standard 与 open 都一样）', async () => {
  const original = platform.store.getBot(author.id)!;
  platform.store.saveBot({ ...original, security: { rules: { 'skill.promote': 'deny' } } });
  try {
    for (const preset of ['standard', 'open'] as const) {
      saveSecurityPolicy({ preset });
      const pendingBefore = platform.listApprovals().length;
      const verdict = await platform.evaluateCall({ conversationId, taskId: 't-deny', tool: 'skill_promote', args: { name: 'deploy-flow' } });
      assert.equal(verdict.decision, 'deny', `${preset}：显式 deny 仍然拒绝`);
      assert.equal(verdict.capability, 'skill.promote');
      assert.equal(verdict.refused, undefined, '是策略拒绝，不是预检');

      const outcome = await promoteThroughGate({ name: 'deploy-flow', overwrite: true }, 'allow');
      assert.equal(outcome.asked, false, `${preset}：没有弹审批`);
      assert.match(outcome.blocked ?? '', /策略禁止该操作（skill\.promote）/);
      assert.equal(platform.listApprovals().length, pendingBefore, '审批队列没有新增');
      assert.equal(fs.existsSync(sharedRoot), false, '共享根没建');
      assert.equal(fs.existsSync(PATHS.skillBackups), false, '备份根没建');
      assert.equal(promoteEvents().length, 0);
    }
  } finally {
    platform.store.saveBot({ ...original });
  }
});

test('只读预检：非法名 / 私有根没有 / 技能里有符号链接，在弹审批之前就报错，且预检本身不写盘', async () => {
  writeTree(path.join(privateRoot, 'pre-linky'), { 'SKILL.md': skillMd('pre-linky', '预检用的链接') });
  fs.writeFileSync(path.join(home, 'pre-outside.txt'), '技能目录外\n');
  fs.symlinkSync(path.join(home, 'pre-outside.txt'), path.join(privateRoot, 'pre-linky', 'leak.txt'));
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ name: '../etc' }, /不合法/],
    [{ name: 'Bad_Name' }, /不合法/],
    [{ name: 'agents-only' }, /私有技能里没有 agents-only/],
    [{ name: 'nope', overwrite: true }, /私有技能里没有 nope/],
    [{ name: 'pre-linky' }, /leak\.txt 是符号链接/],
  ];
  try {
    // standard（decision=ask）：在弹审批之前预检报错
    saveSecurityPolicy({ preset: 'standard' });
    for (const [args, message] of cases) {
      const pendingBefore = platform.listApprovals().length;
      const verdict = await platform.evaluateCall({ conversationId, taskId: 't-pre', tool: 'skill_promote', args });
      assert.equal(verdict.decision, 'deny', `standard ${JSON.stringify(args)}`);
      assert.match(verdict.refused ?? '', message);

      const outcome = await promoteThroughGate(args, 'allow');
      assert.equal(outcome.asked, false, `standard ${JSON.stringify(args)}：没弹审批`);
      assert.match(outcome.blocked ?? '', message, '模型拿到的是预检的错误，不是「策略禁止」');
      assert.doesNotMatch(outcome.blocked ?? '', /策略禁止/);
      assert.equal(platform.listApprovals().length, pendingBefore);
    }
    // open（decision=allow）：策略层直接放行，由 execute 执行同样的校验并报错
    saveSecurityPolicy({ preset: 'open' });
    for (const [args, message] of cases) {
      const verdict = await platform.evaluateCall({ conversationId, taskId: 't-pre-open', tool: 'skill_promote', args });
      assert.equal(verdict.decision, 'allow', `open ${JSON.stringify(args)}`);
      const res = await execute(args, fakeApi, undefined);
      assert.equal(res.isError, true, `open ${JSON.stringify(args)}：execute 拒写`);
      assert.match(textOf(res), message);
    }
    assert.equal(fs.existsSync(sharedRoot), false, '预检没建共享根');
    assert.equal(fs.existsSync(PATHS.skillBackups), false, '预检没建备份根');
    assert.equal(promoteEvents().length, 0);
  } finally {
    fs.rmSync(path.join(privateRoot, 'pre-linky'), { recursive: true, force: true });
  }
});

test('拒绝（standard 预设下）：钩子拦下，execute 不运行，实例共享根一字不写，也没有审计行', async () => {
  saveSecurityPolicy({ preset: 'standard' });
  const outcome = await promoteThroughGate({ name: 'deploy-flow' }, 'deny');
  assert.equal(outcome.asked, true, 'standard 预设下弹了审批');
  assert.ok(outcome.blocked, '被拦下');
  assert.match(outcome.blocked!, /skill\.promote/);
  assert.equal(fs.existsSync(sharedRoot), false, '共享根连目录都没建');
  assert.equal(fs.existsSync(PATHS.skillBackups), false);
  assert.equal(promoteEvents().length, 0);
});

test('通过（standard 预设审批后）：整目录复制进实例共享根，私有副本不动，agents 不动，审计一行不存正文', async () => {
  saveSecurityPolicy({ preset: 'standard' });
  const outcome = await promoteThroughGate({ name: 'deploy-flow' }, 'allow');
  assert.equal(outcome.asked, true);
  assert.equal(outcome.blocked, undefined);
  const result = outcome.result!;
  assert.equal(result.isError, undefined, textOf(result));

  assert.deepEqual(readTree(path.join(sharedRoot, 'deploy-flow')), PRIVATE_V1, '共享副本与私有逐字节相同');
  assert.deepEqual(readTree(path.join(privateRoot, 'deploy-flow')), PRIVATE_V1, '私有副本保留、未改动');
  assert.deepEqual(readTree(path.join(agentsRoot, 'deploy-flow')), AGENTS_COPY, '~/.agents/skills 未改动');

  const text = textOf(result);
  assert.match(text, /实例共享技能目录/);
  assert.match(text, /本 Bot 仍优先用私有副本/);
  assert.match(text, /其他 Bot 用共享版/);
  assert.match(text, /需要用户自己删除或改名私有目录/);
  assert.match(text, /~\/\.agents\/skills 里也有同名技能/);

  const events = promoteEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].name, 'deploy-flow');
  assert.equal(events[0].overwrite, 0);
  assert.doesNotMatch(events[0].summary, /echo v1|# 发版流程/, '审计不存正文');

  // 另一个 Bot：看得到实例共享那份（它盖住了 agents 的同名技能）。
  const seen = platform.listSkills(reader.id).find((skill) => skill.name === 'deploy-flow');
  assert.equal(seen?.source, 'shared');
  // 本 Bot：仍是私有那份。
  assert.equal(platform.listSkills(author.id).find((skill) => skill.name === 'deploy-flow')?.source, 'bot');

  const catalog = platform.skillCatalog(reader.id);
  const entries = catalog.shared.filter((entry) => entry.name === 'deploy-flow');
  assert.deepEqual(entries.map((entry) => entry.source), ['shared', 'agents'], '实例共享排在 agents 前');
  assert.equal(entries[0].overriddenBy, undefined);
  assert.equal(entries[1].overriddenBy, 'deploy-flow');
  assert.equal(entries[1].overriddenBySource, 'shared');
  assert.equal(catalog.roots.shared, sharedRoot);
  assert.equal(catalog.roots.agents, agentsRoot);
});

test('共享根已有同名、没有 overwrite：standard 弹审批之前报错，open 直接放行由 execute 报错，共享根和备份目录都不动', async () => {
  const before = readTree(sharedRoot);
  saveSecurityPolicy({ preset: 'standard' });
  const pendingBefore = platform.listApprovals().length;
  const standardOutcome = await promoteThroughGate({ name: 'deploy-flow' }, 'allow');
  assert.equal(standardOutcome.asked, false, 'standard：不让用户先点批准再拒绝');
  assert.equal(standardOutcome.result, undefined, 'execute 没运行');
  assert.match(standardOutcome.blocked ?? '', /已有 deploy-flow.*overwrite: true/);
  assert.equal(platform.listApprovals().length, pendingBefore);
  assert.deepEqual(readTree(sharedRoot), before);

  saveSecurityPolicy({ preset: 'open' });
  const openOutcome = await promoteThroughGate({ name: 'deploy-flow' }, 'allow');
  assert.equal(openOutcome.asked, false, 'open：不弹审批');
  assert.equal(openOutcome.result?.isError, true, 'execute 拒写');
  assert.match(textOf(openOutcome.result), /已有 deploy-flow.*overwrite: true/);
  assert.deepEqual(readTree(sharedRoot), before);

  // 后备：直接调用（绕过钩子）时执行侧也照样拒绝。
  const direct = platform.promoteSkill({ botId: author.id, name: 'deploy-flow' });
  assert.equal(direct.ok === false && direct.reason, 'exists');
  assert.equal(fs.existsSync(path.join(PATHS.skillBackups, 'promote')), false);
  assert.equal(promoteEvents().length, 1);
});

test('「始终允许」对 skill.promote 生效：写进 Bot 规则，下一次不再弹审批', async () => {
  saveSecurityPolicy({ preset: 'standard' });
  const original = platform.store.getBot(author.id)!;
  writeTree(path.join(privateRoot, 'second-skill'), { 'SKILL.md': skillMd('second-skill', '第二个') });
  writeTree(path.join(privateRoot, 'third-skill'), { 'SKILL.md': skillMd('third-skill', '第三个') });

  try {
    const first = await promoteThroughGate({ name: 'second-skill' }, 'always');
    assert.equal(first.asked, true);
    assert.equal(first.result?.isError, undefined, textOf(first.result));
    assert.equal(platform.store.getBot(author.id)!.security?.rules?.['skill.promote'], 'allow', '已写进 bot.yaml');
    const decided = platform.listApprovals().find((approval) => approval.capability === 'skill.promote' && approval.status === 'allowed' && approval.remember === true);
    assert.ok(decided);

    const second = await promoteThroughGate({ name: 'third-skill' }, 'allow');
    assert.equal(second.asked, false, '第二次不再弹审批');
    assert.equal(second.result?.isError, undefined, textOf(second.result));
  } finally {
    platform.approvals.alwaysAllow.delete(`${author.id}:skill.promote`);
    platform.store.saveBot({ ...original });
  }
});

test('overwrite: true：审批通过后先把旧目录备份到技能根以外，再替换，并返回改动摘要', async () => {
  saveSecurityPolicy({ preset: 'standard' });
  const oldShared = readTree(path.join(sharedRoot, 'deploy-flow'));
  const PRIVATE_V2 = {
    'SKILL.md': skillMd('deploy-flow', '发版流程 v2'),
    'scripts/run.sh': '#!/bin/sh\necho v1\n',
    'scripts/check.sh': '#!/bin/sh\necho check\n',
  };
  fs.rmSync(path.join(privateRoot, 'deploy-flow'), { recursive: true });
  writeTree(path.join(privateRoot, 'deploy-flow'), PRIVATE_V2);

  // Denied first: even with overwrite, nothing is backed up or replaced.
  const denied = await promoteThroughGate({ name: 'deploy-flow', overwrite: true }, 'deny');
  assert.ok(denied.blocked);
  assert.deepEqual(readTree(path.join(sharedRoot, 'deploy-flow')), oldShared);
  assert.equal(fs.existsSync(path.join(PATHS.skillBackups, 'promote')), false, '拒绝时没有备份');

  const outcome = await promoteThroughGate({ name: 'deploy-flow', overwrite: true }, 'allow');
  const result = outcome.result!;
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(readTree(path.join(sharedRoot, 'deploy-flow')), PRIVATE_V2, '共享副本换成新版（没点名的旧文件不留）');

  const backup = String(result.details?.backup ?? '');
  assert.ok(backup.startsWith(path.join(PATHS.skillBackups, 'promote', 'deploy-flow-')), backup);
  assert.ok(!backup.startsWith(sharedRoot + path.sep), '备份不在共享根里');
  assert.deepEqual(readTree(backup), oldShared, '备份是旧版原样');

  const text = textOf(result);
  assert.match(text, /旧版已备份到/);
  assert.match(text, /新增 scripts\/check\.sh/);
  assert.match(text, /修改 SKILL\.md/);
  assert.match(text, /删除 notes\/old\.md/);
  assert.match(text, /未变 1 个/);

  // 备份不会被当成技能：只有原来的那几个名字。
  const sharedNames = platform.skillCatalog(reader.id).shared.filter((entry) => entry.source === 'shared').map((entry) => entry.name);
  assert.deepEqual(sharedNames.sort(), ['deploy-flow', 'second-skill', 'third-skill']);
  const last = promoteEvents()[0];
  assert.equal(last.overwrite, 1);
  assert.match(last.summary, /旧版备份到/);
  assert.equal(fs.readdirSync(PATHS.skillBackups).includes('.staging'), false, '暂存目录清掉了');
});

test('拒写：不是本 Bot 的私有技能、名字不合法、技能里有符号链接、共享根 / 目标是符号链接', () => {
  const promote = (name: string, overwrite = false) => platform.promoteSkill({ botId: author.id, name, overwrite });
  const sharedBefore = readTree(sharedRoot);

  let result = promote('agents-only');
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.reason, 'missing');
  result = promote('../etc');
  assert.equal(result.ok === false && result.reason, 'invalid-name');

  writeTree(path.join(privateRoot, 'linky'), { 'SKILL.md': skillMd('linky', '带链接') });
  fs.writeFileSync(path.join(home, 'outside.txt'), '技能目录外的文件\n');
  fs.symlinkSync(path.join(home, 'outside.txt'), path.join(privateRoot, 'linky', 'leak.txt'));
  result = promote('linky');
  assert.equal(result.ok === false && result.reason, 'symlink');

  writeTree(path.join(privateRoot, 'target-link'), { 'SKILL.md': skillMd('target-link', '目标是链接') });
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skill-promote-elsewhere-'));
  fs.symlinkSync(elsewhere, path.join(sharedRoot, 'target-link'));
  result = promote('target-link', true);
  assert.equal(result.ok === false && result.reason, 'symlink');
  assert.deepEqual(fs.readdirSync(elsewhere), [], '链接指向的目录没被写');
  fs.rmSync(path.join(sharedRoot, 'target-link'));

  // The whole shared root as a symlink.
  const moved = `${sharedRoot}-real`;
  fs.renameSync(sharedRoot, moved);
  fs.symlinkSync(moved, sharedRoot);
  result = promote('second-skill', true);
  assert.equal(result.ok === false && result.reason, 'symlink');
  fs.rmSync(sharedRoot);
  fs.renameSync(moved, sharedRoot);
  fs.rmSync(elsewhere, { recursive: true, force: true });

  assert.deepEqual(readTree(sharedRoot), sharedBefore, '所有拒写都没动共享根');
});
