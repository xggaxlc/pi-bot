import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-template-api-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { DomainStore, TemplateNotFoundError } = await import('../src/domain/store.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const json = async (response: Response): Promise<Record<string, unknown>> =>
  (await response.json()) as Record<string, unknown>;

const userTemplateDir = (id: string): string => path.join(PATHS.templates, 'bots', id);

/** A user template on disk, the way `saveAsTemplate` leaves one. */
function writeUserTemplate(id: string, name: string, soul: string): void {
  const dir = userTemplateDir(id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bot.yaml'), `name: ${name}\ntitle: 手工模板\n`, 'utf-8');
  fs.writeFileSync(path.join(dir, 'SOUL.md'), soul, 'utf-8');
}

/** Capture `global` events: template mutations must reach other windows through `settings` (D45). */
function watchGlobalChanges(): Array<{ what: string }> {
  const seen: Array<{ what: string }> = [];
  platform.store.setChangeListener((what) => seen.push({ what }));
  return seen;
}

test('GET /api/templates lists both namespaces with composite ids', async () => {
  const body = await json(await app.request('/api/templates'));
  const listed = body.templates as Array<Record<string, unknown>>;
  const ids = listed.map((template) => template.id as string);
  assert.ok(ids.includes('builtin:dev'), 'seeded built-in templates are listed');
  assert.ok(ids.includes('builtin:assistant'));

  const dev = listed.find((template) => template.id === 'builtin:dev')!;
  assert.equal(dev.source, 'builtin');
  assert.equal(dev.name, 'Dev');
  assert.equal(dev.title, '研发工程师');
  assert.deepEqual(dev.avatar, { shape: 'squircle', color: '#10b981' });
  for (const template of listed) {
    assert.match(template.id as string, /^(builtin|user):/, 'every id carries its namespace');
    assert.equal(template.id.toLowerCase().startsWith('builtin:'), template.source === 'builtin');
  }
});

test('a template id without a namespace is a 400, not a fallback', async () => {
  const bad = await app.request('/api/templates/dev', { method: 'DELETE' });
  assert.equal(bad.status, 400);
  assert.equal((await json(bad)).code, 'template_invalid');

  const unknownSource = await app.request('/api/templates/team:dev/rename', {
    method: 'POST',
    body: JSON.stringify({ name: 'x' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(unknownSource.status, 400);

  const missing = await app.request('/api/templates/builtin:nope', { method: 'DELETE' });
  assert.equal(missing.status, 404);
  assert.equal((await json(missing)).code, 'template_not_found');

  // A bot cannot be created from a bare id either.
  const create = await app.request('/api/bots', {
    method: 'POST',
    body: JSON.stringify({ name: 'Bare', template: 'dev' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(create.status, 400);
  assert.match(String((await json(create)).error), /builtin:<id>/);
});

test('DELETE /api/templates/:id: built-in is a tombstone, user is a directory', async () => {
  writeUserTemplate('handmade', '手工模板', '手工人设\n');
  const changes = watchGlobalChanges();

  const builtin = await app.request('/api/templates/builtin:reviewer', { method: 'DELETE' });
  assert.equal(builtin.status, 200);
  assert.deepEqual(await json(builtin), { ok: true });
  assert.equal(fs.existsSync(path.join(PATHS.builtinTemplates, 'bots', 'reviewer')), false);
  assert.ok(
    fs.readFileSync(PATHS.templateSeed, 'utf-8').includes('"reviewer"'),
    'the tombstone is recorded so a restart does not bring it back',
  );
  assert.equal(new DomainStore().findBotTemplate('reviewer'), undefined, 'a restart does not revive it');

  const user = await app.request('/api/templates/user:handmade', { method: 'DELETE' });
  assert.equal(user.status, 200);
  assert.equal(fs.existsSync(userTemplateDir('handmade')), false);

  assert.deepEqual(
    changes.map((change) => change.what),
    ['settings', 'settings'],
    'both deletions are settings-family changes (the template list rides in bootstrap)',
  );

  // Deleting a user template must not touch a built-in with the same name.
  writeUserTemplate('dev', 'My Dev', '用户人设\n');
  assert.equal((await app.request('/api/templates/user:dev', { method: 'DELETE' })).status, 200);
  assert.equal(fs.existsSync(userTemplateDir('dev')), false);
  assert.equal(new DomainStore().findBotTemplate('dev')?.name, 'Dev');
});

test('POST /api/templates/:id/rename changes the name, never the id', async () => {
  writeUserTemplate('rename-me', '旧名字', '人设\n');
  const changes = watchGlobalChanges();

  const renamed = await app.request('/api/templates/user:rename-me/rename', {
    method: 'POST',
    body: JSON.stringify({ name: '  新名字  ' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(renamed.status, 200);
  assert.deepEqual(await json(renamed), { ok: true, id: 'user:rename-me', name: '新名字' });

  // The directory (and therefore the id) is untouched; only bot.yaml's `name` moved.
  assert.ok(fs.existsSync(path.join(userTemplateDir('rename-me'), 'bot.yaml')));
  assert.equal(platform.store.findUserTemplate('rename-me')?.name, '新名字');
  assert.equal(platform.store.findUserTemplate('rename-me')?.title, '手工模板', 'other fields survive');
  assert.deepEqual(changes.map((change) => change.what), ['settings']);

  // A built-in template can be renamed too: it edits the seeded copy, which the seed never overwrites (D49).
  const builtin = await app.request('/api/templates/builtin:dev/rename', {
    method: 'POST',
    body: JSON.stringify({ name: '开发者' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(builtin.status, 200);
  assert.equal(platform.store.findBotTemplate('dev')?.name, '开发者');
  assert.equal(new DomainStore().findBotTemplate('dev')?.name, '开发者', 'a restart keeps the rename');

  const empty = await app.request('/api/templates/user:rename-me/rename', {
    method: 'POST',
    body: JSON.stringify({ name: '   ' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(empty.status, 400);
});

test('saving a bot as a template twice is a 409 unless overwrite=1', async () => {
  const created = await json(
    await app.request('/api/bots', {
      method: 'POST',
      body: JSON.stringify({ name: 'Twin', soul: '第一版人设\n' }),
      headers: { 'content-type': 'application/json' },
    }),
  );
  const botId = created.id as string;
  const changes = watchGlobalChanges();

  const first = await app.request(`/api/bots/${botId}/template`, { method: 'POST' });
  assert.equal(first.status, 200);
  assert.equal((await json(first)).templateId, 'user:twin');
  assert.deepEqual(changes.map((change) => change.what), ['settings']);

  // Same bot name again → the same id → refuse instead of silently replacing the persona.
  const second = await app.request(`/api/bots/${botId}/template`, { method: 'POST' });
  assert.equal(second.status, 409);
  const conflict = await json(second);
  assert.equal(conflict.code, 'template_exists');
  assert.match(String(conflict.error), /overwrite=1/);
  assert.equal(fs.readFileSync(path.join(userTemplateDir('twin'), 'SOUL.md'), 'utf-8'), '第一版人设\n');

  // Explicit overwrite: the content really changes.
  await app.request(`/api/bots/${botId}`, {
    method: 'PATCH',
    body: JSON.stringify({ soul: '第二版人设\n' }),
    headers: { 'content-type': 'application/json' },
  });
  const overwritten = await app.request(`/api/bots/${botId}/template?overwrite=1`, { method: 'POST' });
  assert.equal(overwritten.status, 200);
  assert.equal(fs.readFileSync(path.join(userTemplateDir('twin'), 'SOUL.md'), 'utf-8'), '第二版人设\n');
  assert.equal(
    changes.filter((change) => change.what === 'settings').length,
    2,
    'the first save and the overwrite notify; the refused one changed nothing, so it does not',
  );
});

test('a missing template and a missing bot are 404 by type, not by wording', async () => {
  // The store throws a type; the route switches on `instanceof`. Message wording is not an API contract, so this
  // assertion stays valid even if someone rewords the Chinese string.
  assert.throws(() => platform.store.deleteTemplate('user:nope'), TemplateNotFoundError);
  assert.throws(() => platform.store.renameTemplate('builtin:nope', 'x'), TemplateNotFoundError);
  assert.throws(() => platform.store.createBotFromTemplate('user:nope'), TemplateNotFoundError);

  const gone = await app.request('/api/templates/user:nope', { method: 'DELETE' });
  assert.equal(gone.status, 404);
  assert.equal((await json(gone)).code, 'template_not_found');

  const noBot = await app.request('/api/bots/tmissing/template', { method: 'POST' });
  assert.equal(noBot.status, 404, 'a bot that does not exist is 404, not a generic 400');
  assert.equal((await json(noBot)).code, 'bot_not_found');
});

test('an explicit template id is slugged, so it stays addressable', async () => {
  const created = await json(
    await app.request('/api/bots', {
      method: 'POST',
      body: JSON.stringify({ name: 'Slugged', soul: '人设\n' }),
      headers: { 'content-type': 'application/json' },
    }),
  );
  // `a:b` in a directory name would make a template no composite id can ever reach (`user:a:b` is rejected).
  const saved = await json(
    await app.request(`/api/bots/${created.id as string}/template`, { method: 'POST' }),
  );
  assert.equal(saved.templateId, 'user:slugged');

  const store = platform.store;
  const id = store.saveAsTemplate(created.id as string, { id: 'A:B', overwrite: true });
  assert.equal(id, 'user:a-b', 'the id goes through the same slug() as the directory name');
  assert.ok(store.findUserTemplate('a-b'), 'and user:a-b is a template that can be found');
});

test('deleted built-ins are listed, and restore puts them back', async () => {
  const idsOf = async (): Promise<string[]> => {
    const body = await json(await app.request('/api/templates'));
    return (body.deletedBuiltins as Array<{ id: string }>).map((entry) => entry.id);
  };
  const before = await idsOf();

  assert.equal((await app.request('/api/templates/builtin:tester', { method: 'DELETE' })).status, 200);
  const afterDelete = await json(await app.request('/api/templates'));
  assert.deepEqual(await idsOf(), [...before, 'builtin:tester'].sort(), 'the tombstone is visible, so it can be undone');
  assert.deepEqual(
    (afterDelete.deletedBuiltins as Array<{ id: string; name: string }>).find((entry) => entry.id === 'builtin:tester'),
    { id: 'builtin:tester', name: 'Tester' },
    'and it carries a name to show',
  );
  assert.equal(
    (afterDelete.templates as Array<{ id: string }>).some((template) => template.id === 'builtin:tester'),
    false,
    'a tombstoned template is not in the live list',
  );

  const changes = watchGlobalChanges();
  const restored = await app.request('/api/templates/builtin:tester/restore', { method: 'POST' });
  assert.equal(restored.status, 200);
  assert.deepEqual(await json(restored), { ok: true });
  assert.deepEqual(await idsOf(), before, 'restoring removes it from the deleted list');
  assert.deepEqual(changes.map((change) => change.what), ['settings'], 'restore is a settings-family change too (D45)');

  const listed = (await json(await app.request('/api/templates'))).templates as Array<Record<string, unknown>>;
  const tester = listed.find((template) => template.id === 'builtin:tester')!;
  assert.equal(tester.stale, undefined);
  assert.equal(tester.customized, undefined);

  // Only built-ins can be restored; a user template is edited or deleted, not "restored".
  writeUserTemplate('norest', '不可恢复', '人设\n');
  const refused = await app.request('/api/templates/user:norest/restore', { method: 'POST' });
  assert.equal(refused.status, 400);
  assert.equal((await json(refused)).code, 'template_not_builtin');
});
