import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Physical isolation: `config.ts` reads `PI_BOT_DATA` at module load and refuses to boot under
// `PI_BOT_TEST=1` unless it points at a throwaway dir, so this must run before any business import.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-approval-mode-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

async function call(method: 'GET' | 'POST' | 'PATCH', endpoint: string, body?: unknown) {
  return app.request(`http://localhost${endpoint}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

/** `bot.yaml` is the source of truth: the UI reads the field back from the file, not from a cache. */
const botYaml = (id: string) => fs.readFileSync(path.join(data, 'bots', id, 'bot.yaml'), 'utf8');

const createBot = async (name: string): Promise<string> => {
  const res = await call('POST', '/api/bots', { name });
  assert.equal(res.status, 200);
  return ((await res.json()) as { id: string }).id;
};

test('a new bot follows the global policy: no approvalMode is written', async () => {
  const id = await createBot('ApprovalDefault');
  const payload = (await (await call('GET', `/api/bots/${id}`)).json()) as { approvalMode?: string };
  assert.equal(payload.approvalMode, undefined);
  assert.ok(!botYaml(id).includes('approvalMode'), 'bot.yaml must not carry an override by default');
});

test('choosing "force no approval" persists approvalMode: off', async () => {
  const id = await createBot('ApprovalOff');
  const res = await call('PATCH', `/api/bots/${id}`, { approvalMode: 'off' });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { approvalMode?: string }).approvalMode, 'off');
  assert.match(botYaml(id), /approvalMode: off/);
});

test('choosing "follow global" again clears the override (null, not a stale off)', async () => {
  const id = await createBot('ApprovalInherit');
  await call('PATCH', `/api/bots/${id}`, { approvalMode: 'off' });
  // The edit dialog sends `null` on purpose: `JSON.stringify` drops `undefined`, and a body without the
  // key makes the server keep the stored `off` — the user would pick "follow global" and nothing changes.
  const res = await call('PATCH', `/api/bots/${id}`, { approvalMode: null });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { approvalMode?: string }).approvalMode, undefined);
  assert.ok(!botYaml(id).includes('approvalMode'), 'the override must be gone, not just hidden from the payload');
});

test('a patch that says nothing about approval leaves the override alone', async () => {
  const id = await createBot('ApprovalUntouched');
  await call('PATCH', `/api/bots/${id}`, { approvalMode: 'off' });
  const res = await call('PATCH', `/api/bots/${id}`, { title: 'renamed' });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { approvalMode?: string }).approvalMode, 'off');
});

test('the global security policy is readable for the dialog hint', async () => {
  const res = await call('GET', '/api/security');
  assert.equal(res.status, 200);
  const payload = (await res.json()) as { policy?: { preset?: string } };
  assert.ok(payload.policy?.preset, 'the edit dialog renders "follow global (current: …)" from this field');
});
