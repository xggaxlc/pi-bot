import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Throwaway data dir before anything reads `PATHS` (module-level `DATA_DIR`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-templates-'));
process.env.PI_BOT_DATA = data;

const { PATHS, ensureLayout } = await import('../src/config.js');
const { DomainStore } = await import('../src/domain/store.js');
const { REPO_TEMPLATES_DIR } = await import('../src/domain/templates.js');

ensureLayout();

const seededDir = path.join(PATHS.builtinTemplates, 'bots');
const templateFile = (dir: string, id: string, file: string): string => path.join(dir, id, file);
const repoFile = (id: string, file: string): string => fs.readFileSync(templateFile(REPO_TEMPLATES_DIR, id, file), 'utf-8');

/** Every file under `dir` with its bytes: the cheapest "nothing changed" proof. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf-8');
    }
  };
  try {
    walk(dir);
  } catch {
    /* no dir yet */
  }
  return out;
}

const seedState = (): { revision: number; ids: string[]; deleted: string[] } =>
  JSON.parse(fs.readFileSync(PATHS.templateSeed, 'utf-8'));

test('seeding twice changes nothing: same files, same revision', () => {
  new DomainStore();
  const first = snapshot(PATHS.templates);

  // A second store over the same data dir is what a restart does.
  new DomainStore();
  assert.deepEqual(snapshot(PATHS.templates), first, 'the second seed must not touch a single byte');

  const seed = seedState();
  assert.equal(seed.revision, 1);
  assert.deepEqual(seed.ids, ['assistant', 'dev', 'ops', 'pm', 'researcher', 'reviewer', 'tester']);
  assert.deepEqual(seed.deleted, []);
});

test('a built-in template the user edited is never overwritten', () => {
  const soul = templateFile(seededDir, 'dev', 'SOUL.md');
  const edited = '# 我改过的人设\n\n只说日语。\n';
  fs.writeFileSync(soul, edited, 'utf-8');

  const store = new DomainStore();
  assert.equal(fs.readFileSync(soul, 'utf-8'), edited, 'the edited SOUL.md survives a restart');
  assert.equal(store.findBotTemplate('dev')?.soul, edited, 'and it is what the runtime reads');
  // The untouched sibling file still matches the repo: missing-only, not "never anything".
  assert.equal(fs.readFileSync(templateFile(seededDir, 'dev', 'bot.yaml'), 'utf-8'), repoFile('dev', 'bot.yaml'));

  fs.writeFileSync(soul, repoFile('dev', 'SOUL.md'), 'utf-8'); // keep later tests on the shipped persona
});

test('a deleted built-in template stays deleted, and can be restored', () => {
  const store = new DomainStore();
  assert.equal(store.deleteBuiltinTemplate('dev'), true);
  assert.equal(fs.existsSync(path.join(seededDir, 'dev')), false);
  assert.deepEqual(seedState().deleted, ['dev']);

  // Restart: without the tombstone the next sync would copy it straight back.
  const restarted = new DomainStore();
  assert.equal(fs.existsSync(path.join(seededDir, 'dev')), false, 'the tombstone survives the restart');
  assert.equal(restarted.findBotTemplate('dev'), undefined);
  assert.equal(
    restarted.listTemplates().some((template) => template.builtin && template.id === 'dev'),
    false,
    'a deleted template is not listed',
  );

  assert.equal(restarted.restoreBuiltinTemplate('dev'), true);
  assert.deepEqual(seedState().deleted, []);
  assert.equal(fs.readFileSync(templateFile(seededDir, 'dev', 'SOUL.md'), 'utf-8'), repoFile('dev', 'SOUL.md'));
});

test('a user template with the same id is a different namespace', () => {
  const userDir = path.join(PATHS.templates, 'bots', 'dev');
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'bot.yaml'), 'name: My Dev\ntitle: 我的开发\n', 'utf-8');
  fs.writeFileSync(path.join(userDir, 'SOUL.md'), '用户自己保存的模板\n', 'utf-8');
  const before = snapshot(userDir);

  const store = new DomainStore();
  assert.deepEqual(snapshot(userDir), before, 'seeding never touches the user namespace');
  assert.equal(store.findBotTemplate('dev')?.name, 'Dev', 'builtin:dev is the shipped one');
  assert.equal(store.findUserTemplate('dev')?.name, 'My Dev', 'user:dev is the saved one');

  const both = store.listTemplates().filter((template) => template.id === 'dev');
  assert.equal(both.length, 2, 'both are listed (the composite id is the next step)');
  assert.deepEqual(
    both.map((template) => template.builtin).sort(),
    [false, true],
  );
});

test('all seven shipped templates survive the move out of TypeScript', () => {
  const store = new DomainStore();
  const builtin = store.listTemplates().filter((template) => template.builtin);
  assert.deepEqual(
    builtin.map((template) => template.id),
    ['assistant', 'dev', 'ops', 'pm', 'researcher', 'reviewer', 'tester'],
  );

  const dev = builtin.find((template) => template.id === 'dev')!;
  assert.equal(dev.name, 'Dev');
  assert.equal(dev.title, '研发工程师');
  assert.deepEqual(dev.avatar, { shape: 'squircle', color: '#10b981' });
  assert.equal(dev.thinkingLevel, 'medium');
  assert.deepEqual(dev.plugins, { add: ['coding', 'shell'] });
  // `sudo ` keeps its trailing space — a YAML round trip that eats it would change a security rule.
  assert.ok(dev.security?.dangerousPatterns?.includes('sudo '));
  assert.equal(dev.security?.rules?.['fs.write.inside'], 'allow');
  assert.equal(dev.soul, repoFile('dev', 'SOUL.md'), 'the persona is the file, byte for byte');

  const pm = builtin.find((template) => template.id === 'pm')!;
  assert.equal(pm.thinkingLevel, 'high');
  assert.deepEqual(pm.security, { rules: { 'fs.write.inside': 'ask', shell: 'ask' } });
  for (const template of builtin) {
    assert.ok(template.name.length > 0, `${template.id} has a name`);
    assert.ok(template.description.length > 0, `${template.id} has a description`);
    assert.ok(template.soul.length > 0, `${template.id} has a persona`);
  }
});
