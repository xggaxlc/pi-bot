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
const { TemplateNotFoundError } = await import('../src/domain/store.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const json = async (response: Response): Promise<Record<string, unknown>> =>
  (await response.json()) as Record<string, unknown>;

const templateDir = (id: string): string => path.join(PATHS.templates, 'bots', id);

/** Capture `global` events: template mutations must reach other windows through `settings` (D45). */
function watchGlobalChanges(): Array<{ what: string }> {
  const seen: Array<{ what: string }> = [];
  platform.store.setChangeListener((what) => seen.push({ what }));
  return seen;
}

test('GET /api/templates lists flat templates without source', async () => {
  const res = await app.request('/api/templates');
  assert.equal(res.status, 200);
  const listed = (await res.json()) as unknown as Array<Record<string, unknown>>;
  const ids = listed.map((t) => t.id as string);
  assert.ok(ids.includes('dev'), 'shipped dev template is listed');
  assert.ok(ids.includes('assistant'));

  const dev = listed.find((t) => t.id === 'dev')!;
  assert.equal(dev.source, undefined, 'no source property in response');
  assert.equal(dev.name, 'Dev');
  assert.equal(dev.title, '研发工程师');
  assert.deepEqual(dev.avatar, { icon: 'code', color: '#10b981', shape: 'squircle' });

  for (const template of listed) {
    assert.match(template.id as string, /^[a-z0-9][a-z0-9-]{0,62}$/, 'id is a pure slug');
    assert.equal('source' in template, false, 'source field is removed');
  }
});

test('GET/PUT /api/templates/:id round-trips soul and full configuration', async () => {
  const changes = watchGlobalChanges();
  const getRes = await app.request('/api/templates/dev');
  assert.equal(getRes.status, 200);
  const detail = (await getRes.json()) as Record<string, unknown>;
  assert.equal(detail.id, 'dev');
  assert.equal(detail.name, 'Dev');
  assert.ok(typeof detail.soul === 'string' && detail.soul.length > 0);

  // PUT update
  const newSoul = '# 新的开发者指令\n\n测试往返写入。\n';
  const putRes = await app.request('/api/templates/dev', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Dev Pro',
      title: '资深研发',
      description: '全栈专家',
      avatar: { shape: 'hexagon', color: '#3b82f6' },
      thinkingLevel: 'high',
      plugins: { add: ['coding', 'shell'] },
      // 老客户端仍可能传 security：模板不接受该字段，响应与磁盘都不应出现。
      security: { rules: { shell: 'ask' } },
      soul: newSoul,
    }),
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as Record<string, unknown>;
  assert.equal(putBody.name, 'Dev Pro');
  assert.equal(putBody.title, '资深研发');
  assert.equal(putBody.description, '全栈专家');
  assert.deepEqual(putBody.avatar, { shape: 'hexagon', color: '#3b82f6' });
  assert.equal(putBody.thinkingLevel, 'high');
  assert.equal(putBody.soul, newSoul);
  assert.equal(putBody.security, undefined, 'template must not accept security');
  assert.equal(
    fs.readFileSync(path.join(templateDir('dev'), 'bot.yaml'), 'utf-8').includes('security:'),
    false,
    'security must not be written to bot.yaml',
  );

  // Re-read with GET
  const verifyRes = await app.request('/api/templates/dev');
  assert.equal(verifyRes.status, 200);
  const verifyBody = (await verifyRes.json()) as Record<string, unknown>;
  assert.equal(verifyBody.name, 'Dev Pro');
  assert.equal(verifyBody.soul, newSoul);

  // Changes triggered 'settings'
  assert.ok(changes.some((c) => c.what === 'settings'));

  // Validation: empty name/title/soul rejected with 400 template_invalid
  const badPut = await app.request('/api/templates/dev', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '', title: 'Title', soul: 'Soul' }),
  });
  assert.equal(badPut.status, 400);
  assert.equal((await json(badPut)).code, 'template_invalid');
});

test('PUT之后用该模板建Bot，再改模板，Bot的SOUL不变（零关联）', async () => {
  // 1. Set template soul
  const soulV1 = '# 模板第1版\n\nInitial Persona.\n';
  const put1 = await app.request('/api/templates/ops', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '运维专家',
      title: 'DevOps',
      soul: soulV1,
    }),
  });
  assert.equal(put1.status, 200);

  // 2. Create Bot from this template
  const createRes = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'MyOpsBot',
      template: 'ops',
    }),
  });
  assert.equal(createRes.status, 200);
  const bot = (await createRes.json()) as { id: string; name: string };
  assert.equal('template' in bot, false, 'Bot does not store template id');
  assert.equal(platform.store.readSoul(bot.id), soulV1, 'Bot receives soulV1');

  // 3. Update template to soulV2
  const soulV2 = '# 模板第2版\n\nUpdated Persona.\n';
  const put2 = await app.request('/api/templates/ops', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '运维专家 V2',
      title: 'DevOps',
      soul: soulV2,
    }),
  });
  assert.equal(put2.status, 200);

  // 4. Verify Bot's SOUL is completely unchanged
  assert.equal(platform.store.readSoul(bot.id), soulV1, 'Bot SOUL remains soulV1 after template edit');
});

test('builtin:dev 等带冒号的旧 id 返回 400 template_invalid', async () => {
  // GET with colon id
  const getBad = await app.request('/api/templates/builtin:dev');
  assert.equal(getBad.status, 400);
  assert.equal((await json(getBad)).code, 'template_invalid');

  // PUT with colon id
  const putBad = await app.request('/api/templates/builtin:dev', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Dev', title: 'T', soul: 'S' }),
  });
  assert.equal(putBad.status, 400);
  assert.equal((await json(putBad)).code, 'template_invalid');

  // DELETE with colon id
  const delBad = await app.request('/api/templates/builtin:dev', { method: 'DELETE' });
  assert.equal(delBad.status, 400);
  assert.equal((await json(delBad)).code, 'template_invalid');

  // POST /api/bots with colon template id
  const createBad = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'ColonBot', template: 'builtin:dev' }),
  });
  assert.equal(createBad.status, 400);
  assert.equal((await json(createBad)).code, 'template_invalid');
});

test('PUT /api/templates/:id allows updating only name and soul, preserving other fields', async () => {
  // Read existing template to observe original title and avatar
  const orig = (await json(await app.request('/api/templates/assistant'))) as Record<string, unknown>;
  const origTitle = orig.title;
  const origAvatar = orig.avatar;

  // PUT with only name and soul
  const putRes = await app.request('/api/templates/assistant', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '极简小助理',
      soul: '# 极简小助理人设\n',
    }),
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as Record<string, unknown>;
  assert.equal(putBody.name, '极简小助理');
  assert.equal(putBody.soul, '# 极简小助理人设\n');
  assert.equal(putBody.title, origTitle, 'preserved existing title');
  assert.deepEqual(putBody.avatar, origAvatar, 'preserved existing avatar');
});

test('POST /api/bots with template respects custom avatar and soul if provided (prefill & override)', async () => {
  const customAvatar = { shape: 'triangle', color: '#8b5cf6' };
  const customSoul = '# 用户在新建时自定义的人设\n';

  const res = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'CustomizedBot',
      template: 'dev',
      avatar: customAvatar,
      soul: customSoul,
    }),
  });
  assert.equal(res.status, 200);
  const bot = (await res.json()) as { id: string; name: string; avatar: unknown };
  assert.deepEqual(bot.avatar, customAvatar, 'bot uses customized avatar instead of template default');
  assert.equal(platform.store.readSoul(bot.id), customSoul, 'bot uses customized soul instead of template default');
});

test('POST /api/bots from reviewer template does not inherit security', async () => {
  const res = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'ReviewerFromTemplate', template: 'reviewer' }),
  });
  assert.equal(res.status, 200);
  const bot = (await res.json()) as { id: string; security?: unknown };
  assert.equal(bot.security, undefined, 'template creation must not carry a security policy');
  assert.equal(platform.store.getBot(bot.id)?.security, undefined);

  // 即便模板来源 Bot 自己带 security，存成模板时也不落盘，再从模板建 Bot 同样不带。
  const privileged = (await json(
    await app.request('/api/bots', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'PrivilegedTemplateSource' }),
    }),
  )) as { id: string };
  await app.request(`/api/bots/${privileged.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ security: { preset: 'open', rules: { shell: 'allow' } } }),
  });
  const saved = await app.request(`/api/bots/${privileged.id}/template`, { method: 'POST' });
  assert.equal(saved.status, 200);
  const savedId = (await json(saved)).templateId as string;
  const savedTpl = platform.store.getTemplate(savedId);
  assert.equal(
    (savedTpl as unknown as Record<string, unknown>).security,
    undefined,
    'saved template drops security',
  );
  assert.equal(
    /^security:/m.test(fs.readFileSync(path.join(templateDir(savedId), 'bot.yaml'), 'utf-8')),
    false,
    'saving a bot as a template must not write security to bot.yaml',
  );
  const fromSaved = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'FromPrivilegedTemplate', template: savedId }),
  });
  assert.equal(fromSaved.status, 200);
  assert.equal(((await fromSaved.json()) as { security?: unknown }).security, undefined);
});

test('legacy template yaml with security is read without error and ignored', async () => {
  const dir = templateDir('legacy-security');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'bot.yaml'),
    'name: Legacy\nsecurity:\n  rules:\n    shell: deny\n',
    'utf-8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), '# legacy\n', 'utf-8');

  const tpl = platform.store.getTemplate('legacy-security');
  assert.ok(tpl, 'legacy template still loads');
  assert.equal(
    (tpl as unknown as Record<string, unknown>).security,
    undefined,
    'residual security field is silently ignored',
  );

  const created = await app.request('/api/bots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'LegacySecurityBot', template: 'legacy-security' }),
  });
  assert.equal(created.status, 200);
  assert.equal(((await created.json()) as { security?: unknown }).security, undefined);
});

test('DELETE /api/templates/:id 删目录不写墓碑，再查返回 404', async () => {
  const dir = templateDir('reviewer');
  assert.equal(fs.existsSync(dir), true);

  const delRes = await app.request('/api/templates/reviewer', { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { ok: true });
  assert.equal(fs.existsSync(dir), false, 'directory physically removed');

  // Seed file must not exist
  assert.equal(fs.existsSync(path.join(PATHS.templates, '.seed.json')), false, 'no tombstone written');

  // 404 on subsequent read
  const getGone = await app.request('/api/templates/reviewer');
  assert.equal(getGone.status, 404);
  assert.equal((await json(getGone)).code, 'template_not_found');
});

test('saving a bot as a template: 409 conflict unless overwrite=1', async () => {
  const created = await json(
    await app.request('/api/bots', {
      method: 'POST',
      body: JSON.stringify({ name: 'TwinBot', soul: '第一版人设\n' }),
      headers: { 'content-type': 'application/json' },
    }),
  );
  const botId = created.id as string;

  const first = await app.request(`/api/bots/${botId}/template`, { method: 'POST' });
  assert.equal(first.status, 200);
  const savedId = (await json(first)).templateId as string;
  assert.equal(savedId, 'twinbot');

  // Same bot name again → same id → 409
  const second = await app.request(`/api/bots/${botId}/template`, { method: 'POST' });
  assert.equal(second.status, 409);
  assert.equal((await json(second)).code, 'template_exists');

  // Explicit overwrite
  await app.request(`/api/bots/${botId}`, {
    method: 'PATCH',
    body: JSON.stringify({ soul: '第二版人设\n' }),
    headers: { 'content-type': 'application/json' },
  });
  const overwritten = await app.request(`/api/bots/${botId}/template?overwrite=1`, { method: 'POST' });
  assert.equal(overwritten.status, 200);
  assert.equal(fs.readFileSync(path.join(templateDir('twinbot'), 'SOUL.md'), 'utf-8'), '第二版人设\n');
});

test('missing template throws 404 template_not_found', async () => {
  assert.throws(() => platform.store.deleteTemplate('non-existent'), TemplateNotFoundError);
  const gone = await app.request('/api/templates/non-existent', { method: 'DELETE' });
  assert.equal(gone.status, 404);
  assert.equal((await json(gone)).code, 'template_not_found');
});

test('POST /api/templates creates new template with auto-generated unique id and files on disk', async () => {
  const events = watchGlobalChanges();

  // 1. Parameter validation
  const emptyName = await app.request('/api/templates', {
    method: 'POST',
    body: JSON.stringify({ name: '   ', soul: 'some soul' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(emptyName.status, 400);
  assert.equal((await json(emptyName)).code, 'template_invalid');

  const emptySoul = await app.request('/api/templates', {
    method: 'POST',
    body: JSON.stringify({ name: 'ValidName', soul: '   ' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(emptySoul.status, 400);
  assert.equal((await json(emptySoul)).code, 'template_invalid');

  // 2. Successful creation
  const res1 = await app.request('/api/templates', {
    method: 'POST',
    body: JSON.stringify({ name: 'CustomAssistant', soul: '# Custom Soul 1\n' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(res1.status, 201);
  const tpl1 = (await json(res1)) as unknown as { id: string; name: string; soul: string };
  assert.ok(tpl1.id);
  assert.match(tpl1.id, /^tpl_[a-z0-9]+_[a-z0-9]+$/);
  assert.equal(tpl1.name, 'CustomAssistant');
  assert.equal(tpl1.soul, '# Custom Soul 1\n');

  // Verify files on disk
  const dir1 = templateDir(tpl1.id);
  assert.ok(fs.existsSync(dir1), 'Template directory must exist on disk');
  assert.ok(fs.existsSync(path.join(dir1, 'bot.yaml')), 'bot.yaml must exist');
  assert.equal(fs.readFileSync(path.join(dir1, 'SOUL.md'), 'utf-8'), '# Custom Soul 1\n');

  // Verify global event announcement
  assert.ok(events.some((e) => e.what === 'settings'));

  // 3. Create another template with same name → gets different unique ID, no collision
  const res2 = await app.request('/api/templates', {
    method: 'POST',
    body: JSON.stringify({ name: 'CustomAssistant', soul: '# Custom Soul 2\n' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(res2.status, 201);
  const tpl2 = (await json(res2)) as unknown as { id: string; name: string; soul: string };
  assert.notEqual(tpl1.id, tpl2.id, 'IDs must be uniquely generated and never collide');
  assert.ok(fs.existsSync(templateDir(tpl2.id)));
  assert.equal(fs.readFileSync(path.join(templateDir(tpl2.id), 'SOUL.md'), 'utf-8'), '# Custom Soul 2\n');

  // 4. Appears in GET /api/templates
  const listRes = await app.request('/api/templates');
  const listed = (await listRes.json()) as Array<{ id: string; name: string }>;
  assert.ok(listed.some((t) => t.id === tpl1.id));
  assert.ok(listed.some((t) => t.id === tpl2.id));
});
