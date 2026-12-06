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
const { migrateLegacyApprovalMode } = await import('../src/domain/migrate-approval-mode.js');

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

test('a new bot follows the global policy: no security override is written', async () => {
  const id = await createBot('SecurityDefault');
  const payload = (await (await call('GET', `/api/bots/${id}`)).json()) as { security?: unknown };
  assert.equal(payload.security, undefined);
  assert.ok(!botYaml(id).includes('security:'), 'bot.yaml must not carry a security override by default');
  assert.ok(!botYaml(id).includes('approvalMode'), 'bot.yaml must never carry legacy approvalMode');
});

test('PATCH /api/bots/:id persists unified security preset & rules, clears with null, and validates', async () => {
  const id = await createBot('SecurityOverride');

  const strictRes = await call('PATCH', `/api/bots/${id}`, { security: { preset: 'strict' } });
  assert.equal(strictRes.status, 200);
  assert.deepEqual(((await strictRes.json()) as { security?: unknown }).security, { preset: 'strict' });
  assert.match(botYaml(id), /preset: strict/);

  const customRes = await call('PATCH', `/api/bots/${id}`, {
    security: { preset: 'open', rules: { 'fs.write.outside': 'deny' } },
  });
  assert.equal(customRes.status, 200);
  assert.deepEqual(((await customRes.json()) as { security?: unknown }).security, {
    preset: 'open',
    rules: { 'fs.write.outside': 'deny' },
  });

  // Unrelated patch leaves security intact
  const titleRes = await call('PATCH', `/api/bots/${id}`, { title: 'renamed' });
  assert.equal(titleRes.status, 200);
  assert.deepEqual(((await titleRes.json()) as { security?: unknown }).security, {
    preset: 'open',
    rules: { 'fs.write.outside': 'deny' },
  });

  // Clearing back to inherit removes `security` from bot.yaml
  const clearRes = await call('PATCH', `/api/bots/${id}`, { security: null });
  assert.equal(clearRes.status, 200);
  assert.equal(((await clearRes.json()) as { security?: unknown }).security, undefined);
  assert.ok(!botYaml(id).includes('security:'), 'clearing security override must delete it from bot.yaml');

  // Invalid preset or rules returns 400
  const badPreset = await call('PATCH', `/api/bots/${id}`, { security: { preset: 'invalid' } });
  assert.equal(badPreset.status, 400);

  const badRule = await call('PATCH', `/api/bots/${id}`, { security: { rules: { 'fs.read.inside': 'bogus' } } });
  assert.equal(badRule.status, 400);
});

test('legacy approvalMode in PATCH is silently ignored and never persisted', async () => {
  const id = await createBot('LegacyApprovalIgnored');
  const res = await call('PATCH', `/api/bots/${id}`, { approvalMode: 'off', title: 'updated' });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.approvalMode, undefined);
  assert.equal(body.title, 'updated');
  assert.ok(!botYaml(id).includes('approvalMode'));
});

test('migrateLegacyApprovalMode backs up legacy files once, migrates off -> open, and skips clean bots', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-migrate-approval-'));
  try {
    const botsDir = path.join(tmp, 'bots');
    const backupsDir = path.join(tmp, 'backups', 'legacy-approval-mode');

    const offBotDir = path.join(botsDir, 'off-bot');
    const strictBotDir = path.join(botsDir, 'strict-bot');
    const cleanBotDir = path.join(botsDir, 'clean-bot');
    fs.mkdirSync(offBotDir, { recursive: true });
    fs.mkdirSync(strictBotDir, { recursive: true });
    fs.mkdirSync(cleanBotDir, { recursive: true });

    const offOriginal = 'id: off-bot\nname: OffBot\napprovalMode: off\n';
    const strictOriginal = 'id: strict-bot\nname: StrictBot\napprovalMode: off\nsecurity:\n  preset: strict\n';
    const cleanOriginal = 'id: clean-bot\nname: CleanBot\n';
    fs.writeFileSync(path.join(offBotDir, 'bot.yaml'), offOriginal, 'utf8');
    fs.writeFileSync(path.join(strictBotDir, 'bot.yaml'), strictOriginal, 'utf8');
    fs.writeFileSync(path.join(cleanBotDir, 'bot.yaml'), cleanOriginal, 'utf8');

    const summary = migrateLegacyApprovalMode(botsDir, backupsDir);
    assert.equal(summary.migrated, 1);
    assert.equal(summary.removedFieldOnly, 1);
    assert.equal(summary.backedUp, 2);

    // Backups match original bytes verbatim
    assert.equal(fs.readFileSync(path.join(backupsDir, 'off-bot-bot.yaml'), 'utf8'), offOriginal);
    assert.equal(fs.readFileSync(path.join(backupsDir, 'strict-bot-bot.yaml'), 'utf8'), strictOriginal);
    assert.equal(fs.existsSync(path.join(backupsDir, 'clean-bot-bot.yaml')), false);

    // Migrated files removed approvalMode and converted off -> preset: open unless already set
    const offAfter = fs.readFileSync(path.join(offBotDir, 'bot.yaml'), 'utf8');
    assert.ok(!offAfter.includes('approvalMode'));
    assert.match(offAfter, /preset: open/);

    const strictAfter = fs.readFileSync(path.join(strictBotDir, 'bot.yaml'), 'utf8');
    assert.ok(!strictAfter.includes('approvalMode'));
    assert.match(strictAfter, /preset: strict/);

    // Clean bot file remained untouched
    assert.equal(fs.readFileSync(path.join(cleanBotDir, 'bot.yaml'), 'utf8'), cleanOriginal);

    // Second run is a no-op
    const second = migrateLegacyApprovalMode(botsDir, backupsDir);
    assert.deepEqual(second, { scanned: 3, migrated: 0, removedFieldOnly: 0, backedUp: 0 });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the global security policy is readable for the dialog hint', async () => {
  const res = await call('GET', '/api/security');
  assert.equal(res.status, 200);
  const payload = (await res.json()) as { policy?: { preset?: string; backgroundApproval?: string } };
  assert.ok(payload.policy?.preset, 'the edit dialog renders "follow global (current: …)" from this field');
  assert.ok(payload.policy?.backgroundApproval, 'global security policy includes backgroundApproval');
});
