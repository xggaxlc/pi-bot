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
const { REPO_TEMPLATES_DIR, parseTemplateId } = await import('../src/domain/templates.js');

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

const seedState = (): {
  revision: number;
  ids: string[];
  deleted: string[];
  fingerprints: Record<string, Record<string, string>>;
} => JSON.parse(fs.readFileSync(PATHS.templateSeed, 'utf-8'));

test('seeding twice changes nothing: same files, same revision', () => {
  new DomainStore();
  const first = snapshot(PATHS.templates);

  // A second store over the same data dir is what a restart does.
  new DomainStore();
  assert.deepEqual(snapshot(PATHS.templates), first, 'the second seed must not touch a single byte');

  const seed = seedState();
  assert.equal(seed.revision, 2, 'revision 2 added the content fingerprints (D49)');
  assert.deepEqual(Object.keys(seed.fingerprints.dev).sort(), ['SOUL.md', 'bot.yaml']);
  assert.match(seed.fingerprints.dev['SOUL.md'], /^sha256:[0-9a-f]{64}$/);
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
    restarted.listTemplates().some((template) => template.id === 'builtin:dev'),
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

  const both = store.listTemplates().filter((template) => template.id.endsWith(':dev'));
  assert.deepEqual(
    both.map((template) => template.id).sort(),
    ['builtin:dev', 'user:dev'],
    'the same name in both namespaces is two distinct, addressable templates (D50)',
  );
  assert.deepEqual(
    both.map((template) => template.source).sort(),
    ['builtin', 'user'],
  );
});

test('all seven shipped templates survive the move out of TypeScript', () => {
  const store = new DomainStore();
  const builtin = store.listTemplates().filter((template) => template.source === 'builtin');
  assert.deepEqual(
    builtin.map((template) => template.id),
    ['builtin:assistant', 'builtin:dev', 'builtin:ops', 'builtin:pm', 'builtin:researcher', 'builtin:reviewer', 'builtin:tester'],
  );

  const dev = builtin.find((template) => template.id === 'builtin:dev')!;
  assert.equal(dev.name, 'Dev');
  assert.equal(dev.title, '研发工程师');
  assert.deepEqual(dev.avatar, { shape: 'squircle', color: '#10b981' });
  assert.equal(dev.thinkingLevel, 'medium');
  assert.deepEqual(dev.plugins, { add: ['coding', 'shell'] });
  // `sudo ` keeps its trailing space — a YAML round trip that eats it would change a security rule.
  assert.ok(dev.security?.dangerousPatterns?.includes('sudo '));
  assert.equal(dev.security?.rules?.['fs.write.inside'], 'allow');
  assert.equal(dev.soul, repoFile('dev', 'SOUL.md'), 'the persona is the file, byte for byte');

  const pm = builtin.find((template) => template.id === 'builtin:pm')!;
  assert.equal(pm.thinkingLevel, 'high');
  assert.deepEqual(pm.security, { rules: { 'fs.write.inside': 'ask', shell: 'ask' } });
  for (const template of builtin) {
    assert.ok(template.name.length > 0, `${template.id} has a name`);
    assert.ok(template.description.length > 0, `${template.id} has a description`);
    assert.ok(template.soul.length > 0, `${template.id} has a persona`);
  }
});

test('a bare id is rejected: no built-in-first fallback (D24/D50)', () => {
  // `dev` used to mean "the built-in one, and the user template if there is none" — which is exactly why a user
  // template of the same name could never be reached.
  assert.throws(() => parseTemplateId('dev'), /必须是「builtin:<id>」或「user:<id>」/);
  assert.throws(() => parseTemplateId(':dev'), /必须是/);
  assert.throws(() => parseTemplateId('builtin:'), /必须是/);
  assert.throws(() => parseTemplateId('team:dev'), /未知的模板来源/);
  assert.throws(() => parseTemplateId('builtin:a:b'), /不许再出现冒号/);
  assert.deepEqual(parseTemplateId('builtin:dev'), { source: 'builtin', id: 'dev' });
  assert.deepEqual(parseTemplateId('user:dev'), { source: 'user', id: 'dev' });

  const store = new DomainStore();
  assert.throws(() => store.createBotFromTemplate('dev'), /必须是/);
  assert.throws(() => store.createBotFromTemplate('builtin:nope'), /模板不存在/);
});

test('builtin:dev and user:dev are two different templates (both create a bot)', () => {
  const userDir = path.join(PATHS.templates, 'bots', 'dev');
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'bot.yaml'), 'name: My Dev\ntitle: 我的开发\n', 'utf-8');
  fs.writeFileSync(path.join(userDir, 'SOUL.md'), '用户自己保存的人设\n', 'utf-8');

  const store = new DomainStore();
  const fromBuiltin = store.createBotFromTemplate('builtin:dev', { name: 'From Builtin' });
  const fromUser = store.createBotFromTemplate('user:dev', { name: 'From User' });

  assert.notEqual(fromBuiltin.id, fromUser.id, 'two bots, not one overwritten');
  assert.equal(fromBuiltin.template, 'builtin:dev');
  assert.equal(fromUser.template, 'user:dev');
  assert.equal(fromBuiltin.title, '研发工程师');
  assert.equal(store.readSoul(fromBuiltin.id), repoFile('dev', 'SOUL.md'));
  assert.equal(store.readSoul(fromUser.id), '用户自己保存的人设\n');
  // Creating a bot from a user template must not overwrite it with a copy of itself, and must not touch built-in.
  assert.equal(fs.readFileSync(path.join(userDir, 'SOUL.md'), 'utf-8'), '用户自己保存的人设\n');
});

test('stale vs customized: what the seeder wrote is remembered per file', () => {
  // A writable copy of the repo templates, so "an upgrade" is just a file edit in here — the working tree stays
  // untouched. `new DomainStore()` over the same data dir is what a restart after an update does.
  const repo = path.join(data, 'upgraded-repo');
  fs.rmSync(repo, { recursive: true, force: true });
  fs.cpSync(REPO_TEMPLATES_DIR, repo, { recursive: true });
  const copySoul = templateFile(seededDir, 'dev', 'SOUL.md');
  const shippedSoul = repoFile('dev', 'SOUL.md');

  const fresh = new DomainStore({ templateRepoDir: repo });
  const freshDev = fresh.listTemplates().find((template) => template.id === 'builtin:dev')!;
  assert.equal(freshDev.stale, undefined, 'nothing moved, nothing edited');
  assert.equal(freshDev.customized, undefined);

  // The user edits the copy: that is theirs, and it must never be called "stale" (no nagging to overwrite it).
  fs.writeFileSync(copySoul, '# 我自己的人设\n', 'utf-8');
  fs.writeFileSync(path.join(repo, 'dev', 'SOUL.md'), '# 仓库新版本\n', 'utf-8');
  const edited = new DomainStore({ templateRepoDir: repo }).listTemplates().find((template) => template.id === 'builtin:dev')!;
  assert.equal(edited.customized, true, 'the copy differs from what the seeder wrote');
  assert.equal(edited.stale, undefined, 'an edited copy is never stale, even when the repo moved on');

  // Put the copy back to the shipped bytes but keep the repo's new content: untouched + behind = stale.
  fs.writeFileSync(copySoul, shippedSoul, 'utf-8');
  const behind = new DomainStore({ templateRepoDir: repo }).listTemplates().find((template) => template.id === 'builtin:dev')!;
  assert.equal(behind.stale, true, 'the copy is untouched and the repo has newer content');
  assert.equal(behind.customized, undefined);

  // Restore factory: the copy becomes the repo content and the flags go away.
  assert.equal(behind && new DomainStore({ templateRepoDir: repo }).restoreBuiltinTemplate('dev'), true);
  assert.equal(fs.readFileSync(copySoul, 'utf-8'), '# 仓库新版本\n');
  const restored = new DomainStore({ templateRepoDir: repo }).listTemplates().find((template) => template.id === 'builtin:dev')!;
  assert.equal(restored.stale, undefined);
  assert.equal(restored.customized, undefined);

  // Leave the shared data dir as later tests expect it: the copy equals the real repo file again.
  fs.writeFileSync(copySoul, shippedSoul, 'utf-8');
  new DomainStore().syncBuiltinTemplates();
});
