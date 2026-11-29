/**
 * K-f / K-g / T-l：技能索引按会话冻结、超过 100 个只列名字、技能段长度预算
 * （`docs/archive/refactor/10-spec-phase3.md` §3，排期见 `11-plan-060.md` §1.1）。
 *
 * 四条冻结验收都在这里：① 同一会话两轮之间磁盘上新加技能，索引不变，reset 之后才变；② >100 只列名字、
 * ≤100 名字 + 120 字描述（100/101 边界各一条）；③ 名字清单就在同一份快照里；④ 目录读失败沿用上一份，不变空。
 * 另加：`skill_list` 不带 `query` 与今天逐字一致（含 hidden）、带 `query` 能过滤；T-l 的字符上限。
 *
 * 全部走临时 `PI_BOT_DATA` / `$HOME`，不碰真实技能目录，也不起 HTTP 服务（与 `skills.test.ts` 同一套隔离）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConversationId } from '@earendil-works/pi-durable';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skills-snapshot-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skills-snapshot-home-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;
process.env.PI_BOT_BUILTIN_SKILLS_DIR = path.join(home, 'empty-builtin-skills');
process.env.PI_BOT_NO_SERVE = '1';

const { createSkillsPlugin } = await import('../src/plugins/skills.js');
const { AppSkills } = await import('../src/runtime/docs.js');
const { botSkillsDir } = await import('../src/config.js');
const { skillIndexCache } = await import('../src/domain/skills-cache.js');
const { renderSkillIndexText, SKILL_INDEX_NAME_ONLY_ABOVE } = await import('../src/domain/skills-index.js');
const { conversationKey } = await import('../src/runtime/ids.js');
const { createPlatform, Platform } = await import('../src/cli/create-platform.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const platform = createPlatform();
await platform.start();
const plugin = createSkillsPlugin(platform);

const agentsRoot = path.join(home, '.agents', 'skills');

/** 写一个技能；`extra` 是 frontmatter 里额外的行（`hidden: true` 之类）。 */
function writeSkill(root: string, dirName: string, description: string, extra: string[] = []): void {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    ['---', `name: ${dirName}`, `description: ${description}`, ...extra, '---', '', `# ${dirName}`, '正文'].join('\n'),
    'utf-8',
  );
}

/** 一个新 Bot 的私有技能根（每个用例一个 Bot，互不干扰）。 */
function rootOf(botId: string): string {
  return botSkillsDir(botId);
}

/** `skills` 段就是「读会话上的 `app.skills.snapshot`」，所以这里给它一个真的文档读取器。 */
async function renderIndex(conversationId: ConversationId): Promise<string | undefined> {
  const render = plugin.sections!.find((candidate) => candidate.key === 'skills')!.render as unknown as (
    input: unknown,
    ctx: unknown,
  ) => Promise<string | undefined>;
  const input = {
    conversationId,
    // The section reads exactly one document; a failing read would throw here, which is what we want in a test.
    read: { snapshot: (doc: never, id: ConversationId, ctx: never) => platform.harnessInstance.snapshot(doc, id, ctx) },
  };
  return render(input, BACKGROUND_CONTEXT);
}

/** 落盘的那份快照本身（不是 section 的返回值），用来断言名字清单在里面。 */
async function frozen(conversationId: ConversationId) {
  const doc = await platform.harnessInstance.snapshot(AppSkills, conversationId, BACKGROUND_CONTEXT);
  return doc ?? { text: '', count: 0, namesOnly: false, takenAt: 0 };
}

/** 一个新 Bot + 它的 DM 会话（会话一建就冻结一次）。 */
async function openConversation(name: string): Promise<{ botId: string; conversationId: ConversationId }> {
  const bot = platform.store.createBot({ name });
  const conversation = await platform.ensureDmThread(bot.id);
  return { botId: bot.id, conversationId: conversation.id };
}

const resetThread = (conversationId: ConversationId) => platform.resetThread(conversationKey(conversationId));

/** `skill_list` 只需要当前 Bot 的 id，所以用一个桩 api 直接驱动工具。 */
function tool(name: string, botId: string) {
  const execute = plugin.tools!.find((candidate) => candidate.name === name)!.execute as unknown as (
    args: Record<string, unknown>,
    api: unknown,
    ctx: unknown,
  ) => Promise<{ output: Array<{ text?: string }>; isError?: boolean; details?: Record<string, unknown> }>;
  return (args: Record<string, unknown> = {}) =>
    execute(args, { conversationId: 1, snapshot: async () => ({ botId }) }, undefined);
}

/** 跑一段可能 `log.warn` 的代码，把 stderr 收走：故意制造的读失败不该刷进 `npm test` 的输出。 */
async function captureWarnings<T>(run: () => Promise<T>): Promise<{ result: T; warnings: string }> {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await run(), warnings: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('K-f: 同一会话两轮之间新加的技能不进索引，reset 之后才进', async () => {
  const { botId, conversationId } = await openConversation('Freezer');
  writeSkill(rootOf(botId), 'alpha', '第一轮就在的技能。');

  // The conversation was frozen when it was created, i.e. before `alpha` existed: nothing shows up yet.
  assert.equal(await renderIndex(conversationId), undefined, '建会话时磁盘上还没有技能，索引段就该是空的');

  await resetThread(conversationId);
  const frozenOnce = await renderIndex(conversationId);
  assert.ok(frozenOnce, 'reset 之后索引段出现');
  assert.match(frozenOnce!, /^- alpha \(bot\): 第一轮就在的技能。$/m);

  // Between two turns: a new skill lands on the disk, the index must not move — not one byte.
  writeSkill(rootOf(botId), 'beta', '后加的技能。');
  assert.equal(await renderIndex(conversationId), frozenOnce, '中途写进磁盘的技能不改当前提示词');

  // And nothing re-scans the directories while the snapshot is frozen.
  const scans = skillIndexCache.scanCount();
  await renderIndex(conversationId);
  await renderIndex(conversationId);
  assert.equal(skillIndexCache.scanCount(), scans, '冻结期间索引段不调 listSkills / 不扫盘');

  await resetThread(conversationId);
  const afterReset = await renderIndex(conversationId);
  assert.match(afterReset!, /^- alpha \(bot\)/m);
  assert.match(afterReset!, /^- beta \(bot\): 后加的技能。$/m, 'reset 之后新技能才进索引');
});

test('K-f: 目录读失败沿用上一份快照，不写成空段', async () => {
  const { botId, conversationId } = await openConversation('Broken');
  const root = rootOf(botId);
  writeSkill(root, 'kept', '权限坏掉之前就在的技能。');
  await resetThread(conversationId);
  const before = await renderIndex(conversationId);
  assert.match(before!, /^- kept \(bot\): 权限坏掉之前就在的技能。$/m);

  // The root exists but cannot be listed: replacing it with a regular file gives ENOTDIR on every readdir.
  // (chmod 000 would be the other way; as root it is not a failure, so this simulation works for any uid.)
  fs.rmSync(root, { recursive: true, force: true });
  fs.writeFileSync(root, 'not a directory', 'utf-8');

  const { result, warnings } = await captureWarnings(async () => {
    await resetThread(conversationId);
    return renderIndex(conversationId);
  });
  assert.equal(result, before, '沿用上一份文本，逐字相同');
  assert.notEqual(result?.trim(), '', '绝不能写成空段');
  assert.match(warnings, /skills index for .* could not be rendered/, '读失败要 warn，不能静默成功');
});

test('K-g: 100 个仍然是名字 + 描述，第 101 个开始只列名字', async () => {
  assert.equal(SKILL_INDEX_NAME_ONLY_ABOVE, 100, '阈值放宽到 100，写死在代码里');
  const { botId, conversationId } = await openConversation('Boundary');
  const root = rootOf(botId);
  // Names are `skill-001`… so the T-l length assertion below is the same text the budget was measured on.
  for (let index = 1; index <= 100; index += 1) {
    writeSkill(root, `skill-${String(index).padStart(3, '0')}`, '描'.repeat(120));
  }
  await resetThread(conversationId);

  const at100 = await renderIndex(conversationId);
  assert.equal((at100!.match(/^- skill-\d+ \(bot\): /gm) ?? []).length, 100, '100 个都带描述');
  // 描述刚好 120 字（截断上限），所以不出现省略号；超过 120 的截断由 `skills.test.ts` 里那条管。
  assert.match(at100!, /^- skill-001 \(bot\): 描{120}$/m, '名字 + 描述，不截断到只有一个名字');
  assert.equal((await frozen(conversationId)).namesOnly, false);

  writeSkill(root, 'skill-101', '描'.repeat(120));
  await resetThread(conversationId);

  const at101 = await renderIndex(conversationId);
  assert.equal((at101!.match(/^- skill-\d+ \(bot\)$/gm) ?? []).length, 101, '101 个只列名字');
  assert.doesNotMatch(at101!, /描/, '只列名字时一个字描述都不剩');
  const doc = await frozen(conversationId);
  assert.equal(doc.namesOnly, true);
  assert.equal(doc.count, 101);
});

test('K-g: 只列名字的那份快照里带全部名字', async () => {
  // Same bot as the boundary case above (it is the 101-skill state): the names ride in the same document.
  const bots = platform.store.listBots();
  const boundary = bots.find((bot) => bot.name === 'Boundary');
  assert.ok(boundary, '边界用例的 Bot 还在');
  const conversation = await platform.ensureDmThread(boundary!.id);
  const doc = await frozen(conversation.id);
  assert.equal(doc.text.trim().length > 0, true, '快照不是空的');
  for (let index = 1; index <= 101; index += 1) {
    assert.match(doc.text, new RegExp(`^- skill-${String(index).padStart(3, '0')} \\(bot\\)$`, 'm'), `快照里要有 skill-${index}`);
  }
});

test('K-g: skill_list 不带 query 与今天逐字一致（含 hidden），带 query 能过滤', async () => {
  const bot = platform.store.createBot({ name: 'Lister' });
  writeSkill(rootOf(bot.id), 'plain', '普通技能。');
  writeSkill(rootOf(bot.id), 'secret', '藏起来的技能。', ['hidden: true']);
  writeSkill(agentsRoot, 'shared-one', '共享技能。');

  const list = tool('skill_list', bot.id);
  const all = await list();
  assert.deepEqual(
    (all.output[0].text ?? '').split('\n'),
    ['- plain (bot): 普通技能。', '- secret (bot, hidden): 藏起来的技能。', '- shared-one (agents): 共享技能。'],
    '不带 query：全部技能、描述不截断、hidden 仍在（索引不放 hidden，工具仍能读）',
  );
  assert.equal(all.details?.count, 3);

  const upper = await list({ query: 'PLAIN' });
  assert.equal(upper.output[0].text, '- plain (bot): 普通技能。', '大小写不敏感，命中名字');
  assert.deepEqual(upper.details, { count: 1, query: 'PLAIN' });

  const byDescription = await list({ query: '藏起来' });
  assert.equal(byDescription.output[0].text, '- secret (bot, hidden): 藏起来的技能。', '按描述过滤，hidden 也能搜到');

  const none = await list({ query: 'zzz' });
  assert.equal(none.output[0].text, '(没有匹配「zzz」的技能)');
  assert.equal(none.details?.count, 0);
});

test('T-l: 101 个技能、描述各 120 字，只列名字的长度在 prompts/budget.json 的预算内', async () => {
  const bot = platform.store.createBot({ name: 'Budget' });
  const root = rootOf(bot.id);
  for (let index = 1; index <= 101; index += 1) {
    writeSkill(root, `skill-${String(index).padStart(3, '0')}`, '描'.repeat(120));
  }
  // Only the bot's own root: the shared root belongs to other cases in this file (`skills.test.ts` 那套隔离是
  // 一个文件一个 HOME，这里几个用例共用一个 HOME，所以把共享根排除掉，量到的就是这 101 个。
  const skills = platform.listSkills(bot.id).filter((skill) => skill.source === 'bot');
  assert.equal(skills.length, 101);
  const full = renderSkillIndexText(skills, false).length;
  const namesOnly = renderSkillIndexText(skills, true).length;

  const budget = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'prompts/budget.json'), 'utf-8')) as {
    sections?: Record<string, number>;
  };
  const limit = budget.sections?.['skills-index'];
  assert.equal(typeof limit, 'number', 'prompts/budget.json 的 sections 里要有 skills-index 这一项（T-l）');

  // 两个数都打出来，PR / 回执里引用的就是这一行（`npm test` 的 stdout 里能捞到）。
  console.log(
    `T-l：101 个技能 · 全描述 ${full} 字符 · 只列名字 ${namesOnly} 字符 · 预算 ${limit}（= ceil(${namesOnly} × 1.1)）`,
  );
  assert.equal(limit, Math.ceil(namesOnly * 1.1), '预算就是「只列名字 × 1.1 向上取整」，改了措辞要一起改这个数');
  assert.ok(namesOnly <= limit!, `只列名字 ${namesOnly} 字符超过预算 ${limit}`);
  assert.ok(full > limit!, '全描述确实比预算长 —— 否则这一项量不出东西');
});
