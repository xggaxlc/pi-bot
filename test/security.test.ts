import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server with isolated data dir.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-security-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const {
  loadSecurityPolicy,
  saveSecurityPolicy,
  effectiveRules,
  DEFAULT_SECURITY,
  SECURITY_PRESETS,
  isDangerousCommand,
  PROBLEMATIC,
} = await import('../src/domain/security.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

async function call(method: 'GET' | 'PUT', path: string, body?: unknown) {
  return app.request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

test('loadSecurityPolicy defaults to standard preset', () => {
  const policy = loadSecurityPolicy();
  assert.equal(policy.preset, 'standard');
  const effective = effectiveRules(policy);
  assert.equal(effective.preset, 'standard');
  assert.deepEqual(effective.rules, SECURITY_PRESETS.standard);
  assert.deepEqual(effective.dangerousPatterns, PROBLEMATIC);
});

test('saveSecurityPolicy persists strict, standard, and open presets', () => {
  const original = loadSecurityPolicy();

  saveSecurityPolicy({ preset: 'strict' });
  let current = loadSecurityPolicy();
  assert.equal(current.preset, 'strict');
  assert.deepEqual(effectiveRules(current).rules, SECURITY_PRESETS.strict);

  saveSecurityPolicy({ preset: 'open' });
  current = loadSecurityPolicy();
  assert.equal(current.preset, 'open');
  assert.deepEqual(effectiveRules(current).rules, SECURITY_PRESETS.open);

  saveSecurityPolicy({ preset: 'standard' });
  current = loadSecurityPolicy();
  assert.equal(current.preset, 'standard');
  assert.deepEqual(effectiveRules(current).rules, SECURITY_PRESETS.standard);

  // Restore original
  saveSecurityPolicy(original);
});

test('effectiveRules derives correct rules for each preset and respects bot override', () => {
  const standardPolicy = { preset: 'standard' as const };
  const strictOverride = { preset: 'strict' as const };

  const res1 = effectiveRules(standardPolicy);
  assert.equal(res1.preset, 'standard');
  assert.equal(res1.rules['shell.dangerous'], 'ask');
  assert.equal(res1.rules['fs.write.outside'], 'deny');

  const res2 = effectiveRules(standardPolicy, strictOverride);
  assert.equal(res2.preset, 'strict');
  assert.equal(res2.rules['shell.dangerous'], 'deny');
  assert.equal(res2.rules['shell'], 'ask');

  const openOverride = { preset: 'open' as const };
  const res3 = effectiveRules(standardPolicy, openOverride);
  assert.equal(res3.preset, 'open');
  assert.equal(res3.rules['shell'], 'allow');
  assert.equal(res3.rules['shell.dangerous'], 'allow');
  assert.equal(res3.rules['fs.write.outside'], 'allow');
  assert.equal(res3.rules['fs.read.outside'], 'allow');
  assert.equal(res3.rules['network'], 'allow');
  // All capabilities in open mode are allow
  for (const cap of Object.keys(res3.rules)) {
    assert.equal(res3.rules[cap as keyof typeof res3.rules], 'allow');
  }
});

test('HTTP GET and PUT /api/security round-trips preset', async () => {
  const getRes = await call('GET', '/api/security');
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as { policy: { preset: string }; effective: { preset: string } };
  assert.equal(getBody.policy.preset, 'standard');
  assert.equal(getBody.effective.preset, 'standard');

  const putRes = await call('PUT', '/api/security', { preset: 'strict' });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as { preset: string };
  assert.equal(putBody.preset, 'strict');

  const getRes2 = await call('GET', '/api/security');
  const getBody2 = (await getRes2.json()) as { policy: { preset: string }; effective: { preset: string } };
  assert.equal(getBody2.policy.preset, 'strict');
  assert.equal(getBody2.effective.preset, 'strict');

  // Reset back to standard.
  await call('PUT', '/api/security', { preset: 'standard' });
});

test('dangerous commands are flagged and evaluated under strict, standard, and open presets', async () => {
  const bot = platform.store.createBot({ name: 'SecBot' });
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = conversation.id;

  // 1. In standard preset: dangerous command evaluates to 'ask'.
  saveSecurityPolicy({ preset: 'standard' });
  const standardVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 'task-std',
    tool: 'bash',
    args: { command: 'rm -rf /some/dir' },
  });
  assert.equal(standardVerdict.capability, 'shell.dangerous');
  assert.equal(standardVerdict.decision, 'ask');

  // 2. In strict preset: dangerous command evaluates to 'deny'.
  saveSecurityPolicy({ preset: 'strict' });
  const strictVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 'task-strict',
    tool: 'bash',
    args: { command: 'sudo rm file' },
  });
  assert.equal(strictVerdict.capability, 'shell.dangerous');
  assert.equal(strictVerdict.decision, 'deny');

  // 3. Regular command in standard is allowed
  saveSecurityPolicy({ preset: 'standard' });
  const regularVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 'task-reg',
    tool: 'bash',
    args: { command: 'ls -la' },
  });
  assert.equal(regularVerdict.capability, 'shell');
  assert.equal(regularVerdict.decision, 'allow');

  // 4. In open preset: dangerous command evaluates to 'allow' with zero approvals (true YOLO mode)
  saveSecurityPolicy({ preset: 'open' });
  const openVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 'task-open',
    tool: 'bash',
    args: { command: 'rm -rf /some/dir' },
  });
  assert.equal(openVerdict.capability, 'shell.dangerous');
  assert.equal(openVerdict.decision, 'allow');

  // Outside write in open preset is also allowed directly
  const openWriteVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 'task-open-write',
    tool: 'write',
    args: { path: '/tmp/test.txt', content: 'hello' },
  });
  assert.equal(openWriteVerdict.capability, 'fs.write.outside');
  assert.equal(openWriteVerdict.decision, 'allow');
});
