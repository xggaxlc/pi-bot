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
} = await import('../src/domain/security.js');
const { createSecurityPlugin } = await import('../src/plugins/security.js');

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

test('loadSecurityPolicy defaults unattended to false', () => {
  const policy = loadSecurityPolicy();
  assert.equal(policy.unattended, false);
  const effective = effectiveRules(policy);
  assert.equal(effective.unattended, false);
});

test('saveSecurityPolicy persists unattended flag', () => {
  const original = loadSecurityPolicy();
  saveSecurityPolicy({ ...original, unattended: true });

  const updated = loadSecurityPolicy();
  assert.equal(updated.unattended, true);
  const effective = effectiveRules(updated);
  assert.equal(effective.unattended, true);

  // Restore for subsequent tests.
  saveSecurityPolicy({ ...original, unattended: false });
});

test('evaluateCall downgrades ask to deny and blocks pending approval when unattended is true', async () => {
  const bot = platform.store.createBot({ name: 'SecBot' });
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = conversation.id;

  // 1. In standard attended mode (unattended: false), dangerous command evaluates to 'ask'.
  saveSecurityPolicy({ ...loadSecurityPolicy(), unattended: false });
  const attendedVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 'task-1',
    tool: 'bash',
    args: { command: 'rm -rf /some/dir' },
  });
  assert.equal(attendedVerdict.capability, 'shell.dangerous');
  assert.equal(attendedVerdict.decision, 'ask');
  assert.notEqual(attendedVerdict.reason, '无人值守模式自动拒绝，避免任务挂死');

  // 2. Switch to unattended mode: same operation downgrades to 'deny'.
  saveSecurityPolicy({ ...loadSecurityPolicy(), unattended: true });
  const unattendedVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 'task-2',
    tool: 'bash',
    args: { command: 'rm -rf /some/dir' },
  });
  assert.equal(unattendedVerdict.capability, 'shell.dangerous');
  assert.equal(unattendedVerdict.decision, 'deny');
  assert.equal(unattendedVerdict.reason, '无人值守模式自动拒绝，避免任务挂死');

  // No pending approval should exist in DB.
  const pending = platform.approvals.listApprovals('pending');
  assert.equal(pending.length, 0, 'unattended mode must not generate pending approval requests');

  // 3. Security plugin beforeTool should block directly without calling requestApproval.
  const plugin = createSecurityPlugin(platform.services);
  const beforeTool = plugin.hooks?.[0]?.handlers?.beforeTool;
  assert.ok(beforeTool, 'security plugin beforeTool hook must be present');

  const blockResult = await beforeTool(
    { name: 'bash', arguments: { command: 'rm -rf /some/dir' } },
    { conversationId, taskId: 'task-3' } as any,
  );
  assert.ok(blockResult && 'block' in blockResult, 'must block execution');
  assert.match(blockResult.block, /无人值守模式自动拒绝，避免任务挂死/);
  assert.equal(platform.approvals.listApprovals('pending').length, 0);

  // 4. Direct requestApproval defense also denies without pending records.
  const directResult = await platform.approvals.requestApproval({
    conversationId,
    taskId: 'task-4',
    tool: 'bash',
    capability: 'shell.dangerous',
    args: { command: 'rm -rf /some/dir' },
    reason: '危险命令',
  });
  assert.equal(directResult, false);
  assert.equal(platform.approvals.listApprovals('pending').length, 0);

  // Restore policy.
  saveSecurityPolicy({ ...loadSecurityPolicy(), unattended: false });
});

test('HTTP GET and PUT /api/security round-trip unattended field', async () => {
  const getRes = await call('GET', '/api/security');
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as { policy: { unattended?: boolean }; effective: { unattended?: boolean } };
  assert.equal(getBody.policy.unattended, false);
  assert.equal(getBody.effective.unattended, false);

  const putRes = await call('PUT', '/api/security', {
    ...getBody.policy,
    unattended: true,
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as { unattended?: boolean };
  assert.equal(putBody.unattended, true);

  const getRes2 = await call('GET', '/api/security');
  const getBody2 = (await getRes2.json()) as { policy: { unattended?: boolean }; effective: { unattended?: boolean } };
  assert.equal(getBody2.policy.unattended, true);
  assert.equal(getBody2.effective.unattended, true);

  // Reset back.
  await call('PUT', '/api/security', { ...getBody.policy, unattended: false });
});
