import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-secret-throttle-'));
process.env.PI_BOT_DATA = data;
after(() => fs.rmSync(data, { recursive: true, force: true }));

const {
  botSecretsPath,
  listBotSecrets,
  resolveBotSecretsForExecution,
  setBotSecret,
} = await import('../src/domain/secrets.js');

const FIVE_MIN_MS = 5 * 60 * 1000;

test('resolveBotSecretsForExecution throttles lastUsedAt writes to 5 minutes without caching values', () => {
  const botId = 'throttle-bot';
  const file = botSecretsPath(botId);
  const t0 = 1_700_000_000_000;

  setBotSecret({ botId, name: 'API_TOKEN', value: 'initial-secret-value-1111', now: t0 });
  const statAfterCreate = fs.statSync(file);

  // 1. First execution: missing lastUsedAt triggers atomic rewrite.
  const r1 = resolveBotSecretsForExecution(botId, t0 + 1_000);
  assert.deepEqual(r1.env, { API_TOKEN: 'initial-secret-value-1111' });
  assert.deepEqual(r1.values, ['initial-secret-value-1111']);
  const statAfterFirst = fs.statSync(file);
  assert.notEqual(statAfterFirst.ino, statAfterCreate.ino, 'first read must persist lastUsedAt');
  assert.equal(listBotSecrets(botId).find((s) => s.name === 'API_TOKEN')?.lastUsedAt, t0 + 1_000);

  // 2. Within 5 minutes (1ms before threshold): must NOT rewrite vault file.
  const r2 = resolveBotSecretsForExecution(botId, t0 + 1_000 + FIVE_MIN_MS - 1);
  assert.deepEqual(r2.env, { API_TOKEN: 'initial-secret-value-1111' });
  assert.deepEqual(r2.values, ['initial-secret-value-1111']);
  const statWithinWindow = fs.statSync(file);
  assert.equal(statWithinWindow.ino, statAfterFirst.ino, 'within 5 min must not rewrite vault file');
  assert.equal(statWithinWindow.mtimeMs, statAfterFirst.mtimeMs, 'within 5 min must keep mtime unchanged');
  assert.equal(listBotSecrets(botId).find((s) => s.name === 'API_TOKEN')?.lastUsedAt, t0 + 1_000);

  // 3. At exactly 5 minutes: must rewrite and advance lastUsedAt.
  const tFive = t0 + 1_000 + FIVE_MIN_MS;
  const r3 = resolveBotSecretsForExecution(botId, tFive);
  assert.deepEqual(r3.env, { API_TOKEN: 'initial-secret-value-1111' });
  assert.deepEqual(r3.values, ['initial-secret-value-1111']);
  const statAfterFive = fs.statSync(file);
  assert.notEqual(statAfterFive.ino, statWithinWindow.ino, 'at 5 min must rewrite vault file');
  assert.equal(listBotSecrets(botId).find((s) => s.name === 'API_TOKEN')?.lastUsedAt, tFive);

  // 4. Adding a new secret (without lastUsedAt) triggers rewrite immediately on next execution.
  const tAdd = tFive + 1_000;
  setBotSecret({ botId, name: 'SECOND_TOKEN', value: 'second-secret-value-2222', now: tAdd });
  const statAfterAdd = fs.statSync(file);
  const r4 = resolveBotSecretsForExecution(botId, tAdd + 500);
  assert.deepEqual(r4.env, {
    API_TOKEN: 'initial-secret-value-1111',
    SECOND_TOKEN: 'second-secret-value-2222',
  });
  assert.deepEqual(r4.values.sort(), ['initial-secret-value-1111', 'second-secret-value-2222']);
  const statAfterNewExec = fs.statSync(file);
  assert.notEqual(statAfterNewExec.ino, statAfterAdd.ino, 'new secret without lastUsedAt must trigger write');
  const metasAfterAdd = listBotSecrets(botId);
  assert.equal(metasAfterAdd.find((s) => s.name === 'API_TOKEN')?.lastUsedAt, tFive);
  assert.equal(metasAfterAdd.find((s) => s.name === 'SECOND_TOKEN')?.lastUsedAt, tAdd + 500);

  // 5. Updating a secret value is observed immediately without caching or extra rewrite within 5 min.
  const tUpdate = tAdd + 2_000;
  setBotSecret({ botId, name: 'API_TOKEN', value: 'updated-secret-value-3333', now: tUpdate });
  const statAfterUpdate = fs.statSync(file);
  const r5 = resolveBotSecretsForExecution(botId, tUpdate + 500);
  assert.deepEqual(r5.env, {
    API_TOKEN: 'updated-secret-value-3333',
    SECOND_TOKEN: 'second-secret-value-2222',
  });
  assert.deepEqual(r5.values.sort(), ['second-secret-value-2222', 'updated-secret-value-3333']);
  const statAfterUpdateExec = fs.statSync(file);
  assert.equal(statAfterUpdateExec.ino, statAfterUpdate.ino, 'reading updated secret within 5 min must not rewrite');
  assert.equal(statAfterUpdateExec.mtimeMs, statAfterUpdate.mtimeMs);
});
