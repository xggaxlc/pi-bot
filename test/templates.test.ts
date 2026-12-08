import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Throwaway data dir before anything reads `PATHS` (module-level `DATA_DIR`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-templates-'));
process.env.PI_BOT_DATA = data;

const { PATHS } = await import('../src/config.js');
const { DomainStore } = await import('../src/domain/store.js');
const { repoTemplateIds } = await import('../src/domain/templates.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

test('1. 目录不存在时拷 7 个；目录已存在为空时不拷', () => {
  const tplBotsDir = path.join(PATHS.templates, 'bots');
  fs.rmSync(PATHS.templates, { recursive: true, force: true });
  assert.equal(fs.existsSync(tplBotsDir), false, 'pre-condition: templates/bots does not exist');

  // First start: templates/bots did not exist, so it copies the 7 shipped templates
  const store1 = new DomainStore();
  assert.equal(fs.existsSync(tplBotsDir), true);
  const shipped = repoTemplateIds();
  assert.deepEqual(shipped, ['assistant', 'dev', 'ops', 'pm', 'researcher', 'reviewer', 'tester']);
  assert.deepEqual(store1.listTemplates().map((t) => t.id).sort(), shipped.sort());
  for (const id of shipped) {
    const yamlText = fs.readFileSync(path.join(tplBotsDir, id, 'bot.yaml'), 'utf-8');
    assert.equal(/^security:/m.test(yamlText), false, `${id} template bot.yaml must not declare security`);
  }

  // User deletes all templates, leaving templates/bots/ as an empty directory
  for (const id of shipped) {
    store1.deleteTemplate(id);
  }
  assert.equal(store1.listTemplates().length, 0);
  assert.equal(fs.existsSync(tplBotsDir), true);
  assert.deepEqual(fs.readdirSync(tplBotsDir), []);

  // Second start: directory already exists (even though empty), so it must NOT re-seed
  const store2 = new DomainStore();
  assert.equal(store2.listTemplates().length, 0, 'deleted templates must not be resurrected');
});

test('2. 改过 SOUL 再启动不被仓库覆盖', () => {
  fs.rmSync(PATHS.templates, { recursive: true, force: true });
  new DomainStore();
  const soulPath = path.join(PATHS.templates, 'bots', 'dev', 'SOUL.md');
  const customSoul = '# 自定义开发者人设\n\n测试改过之后不被覆盖。\n';
  fs.writeFileSync(soulPath, customSoul, 'utf-8');

  // Restart
  const store2 = new DomainStore();
  assert.equal(fs.readFileSync(soulPath, 'utf-8'), customSoul);
  assert.equal(store2.getTemplate('dev')?.soul, customSoul);
});

test('3. 删掉再启动不再出现', () => {
  fs.rmSync(PATHS.templates, { recursive: true, force: true });
  const store1 = new DomainStore();
  assert.ok(store1.getTemplate('pm'));
  store1.deleteTemplate('pm');
  assert.equal(store1.getTemplate('pm'), undefined);

  // Restart
  const store2 = new DomainStore();
  assert.equal(store2.getTemplate('pm'), undefined, 'deleted template must not reappear on restart');
  assert.equal(store2.listTemplates().some((t) => t.id === 'pm'), false);
});

test('4. 迁移时用户目录优先于 builtin 副本（同名），且旧目录与 seed 被清除', () => {
  fs.rmSync(PATHS.templates, { recursive: true, force: true });

  // Simulate legacy directory structure
  const builtinBotsDir = path.join(PATHS.templates, 'builtin', 'bots');
  const userBotsDir = path.join(PATHS.templates, 'bots');
  const seedPath = path.join(PATHS.templates, '.seed.json');

  fs.mkdirSync(path.join(builtinBotsDir, 'dev'), { recursive: true });
  fs.writeFileSync(path.join(builtinBotsDir, 'dev', 'bot.yaml'), 'name: BuiltinDev\ntitle: Dev\n');
  fs.writeFileSync(path.join(builtinBotsDir, 'dev', 'SOUL.md'), '内置dev');

  fs.mkdirSync(path.join(builtinBotsDir, 'tester'), { recursive: true });
  fs.writeFileSync(path.join(builtinBotsDir, 'tester', 'bot.yaml'), 'name: Tester\ntitle: Test\n');
  fs.writeFileSync(path.join(builtinBotsDir, 'tester', 'SOUL.md'), '内置tester');

  fs.mkdirSync(path.join(builtinBotsDir, 'researcher'), { recursive: true });
  fs.writeFileSync(path.join(builtinBotsDir, 'researcher', 'bot.yaml'), 'name: Researcher\ntitle: R\n');
  fs.writeFileSync(path.join(builtinBotsDir, 'researcher', 'SOUL.md'), '内置researcher');

  // User already has dev
  fs.mkdirSync(path.join(userBotsDir, 'dev'), { recursive: true });
  fs.writeFileSync(path.join(userBotsDir, 'dev', 'bot.yaml'), 'name: UserDev\ntitle: User Dev\n');
  fs.writeFileSync(path.join(userBotsDir, 'dev', 'SOUL.md'), '用户dev');

  // .seed.json marks researcher as deleted
  fs.writeFileSync(seedPath, JSON.stringify({ revision: 1, ids: ['dev', 'tester', 'researcher'], deleted: ['researcher'] }));

  // Start store to trigger migration
  const store = new DomainStore();

  // Legacy directories removed
  assert.equal(fs.existsSync(path.join(PATHS.templates, 'builtin')), false, 'templates/builtin removed');
  assert.equal(fs.existsSync(seedPath), false, 'seed.json removed');

  // dev kept user version
  const dev = store.getTemplate('dev')!;
  assert.ok(dev);
  assert.equal(dev.name, 'UserDev');
  assert.equal(dev.soul, '用户dev');

  // tester moved to templates/bots
  const tester = store.getTemplate('tester')!;
  assert.ok(tester);
  assert.equal(tester.name, 'Tester');
  assert.equal(tester.soul, '内置tester');

  // researcher in deleted list was discarded
  assert.equal(store.getTemplate('researcher'), undefined);
});

test('5. createTemplate creates a new template directory with auto-generated unique ID', () => {
  const store = new DomainStore();
  const tpl = store.createTemplate({
    name: 'NewTemplate',
    title: 'Custom Title',
    soul: '# Custom Template Soul\n',
  });
  assert.ok(tpl.id);
  assert.match(tpl.id, /^tpl_[a-z0-9]+_[a-z0-9]+$/);
  assert.equal(tpl.name, 'NewTemplate');
  assert.equal(tpl.title, 'Custom Title');
  assert.equal(tpl.soul, '# Custom Template Soul\n');

  const dir = path.join(PATHS.templates, 'bots', tpl.id);
  assert.ok(fs.existsSync(dir));
  assert.ok(fs.existsSync(path.join(dir, 'bot.yaml')));
  assert.equal(fs.readFileSync(path.join(dir, 'SOUL.md'), 'utf-8'), '# Custom Template Soul\n');

  const found = store.getTemplate(tpl.id);
  assert.ok(found);
  assert.equal(found.name, 'NewTemplate');
});

test('6. 首启默认 Bot 为 Pi Bot (id: pi-bot) 且不附加插件/安全/思考深度限制', async () => {
  fs.rmSync(PATHS.templates, { recursive: true, force: true });
  fs.rmSync(PATHS.bots, { recursive: true, force: true });

  const { DEFAULT_SECURITY, effectiveRules } = await import('../src/domain/security.js');
  const { resolvePluginIds } = await import('../src/domain/plugins.js');

  const store = new DomainStore();
  const bots = store.listBots();
  assert.equal(bots.length, 1);

  const defaultBot = bots[0]!;
  assert.equal(defaultBot.id, 'pi-bot');
  assert.equal(defaultBot.name, 'Pi Bot');
  assert.equal(defaultBot.title, '日常事务');
  assert.equal(defaultBot.plugins, undefined);
  assert.equal(defaultBot.security, undefined);
  assert.equal(defaultBot.thinkingLevel, undefined);

  // Security rules match global default policy (shell allowed under standard preset)
  const { rules } = effectiveRules(DEFAULT_SECURITY, defaultBot.security);
  assert.equal(rules.shell, 'allow');

  // Plugins match global default (includes coding & shell)
  const enabledPlugins = resolvePluginIds({
    bot: defaultBot,
    known: [{ id: 'coding' }, { id: 'shell' }, { id: 'web' }],
  });
  assert.equal(enabledPlugins.includes('coding'), true);
  assert.equal(enabledPlugins.includes('shell'), true);

  // Assistant template itself carries no extra restrictions and its persona welcomes all daily tasks
  const assistantTpl = store.getTemplate('assistant')!;
  assert.ok(assistantTpl);
  assert.equal(assistantTpl.plugins, undefined);
  const assistantYaml = fs.readFileSync(path.join(PATHS.templates, 'bots', 'assistant', 'bot.yaml'), 'utf-8');
  assert.equal(/^security:/m.test(assistantYaml), false, 'assistant template bot.yaml must not declare security');
  assert.equal(assistantTpl.thinkingLevel, undefined);
  assert.equal(assistantTpl.soul.includes('超出你的职责'), false);
  assert.equal(store.readSoul('pi-bot'), assistantTpl.soul);
});

