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
const { PATHS } = await import('../src/config.js');
const {
  loadSecurityPolicy,
  saveSecurityPolicy,
  effectiveRules,
  SECURITY_PRESETS,
  CAPABILITIES,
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
  // All capabilities in open mode are allow — except the ALWAYS_ASK ones (`skill.promote`, `acp.delegate`, D219).
  for (const cap of Object.keys(res3.rules)) {
    const alwaysAsk = cap === 'skill.promote' || cap === 'acp.delegate';
    assert.equal(res3.rules[cap as keyof typeof res3.rules], alwaysAsk ? 'ask' : 'allow');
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

test('global open preset overrides bot-level strict security and rules (absolute YOLO pass-through)', async () => {
  // 1. effectiveRules unit verification: when global policy is 'open', no bot override can restrict it
  const openPolicy = { preset: 'open' as const };
  const strictBotOverride = {
    preset: 'strict' as const,
    rules: {
      'shell': 'deny' as const,
      'shell.dangerous': 'deny' as const,
      'fs.write.outside': 'deny' as const,
      'fs.read.outside': 'ask' as const,
    },
  };
  const effective = effectiveRules(openPolicy, strictBotOverride);
  assert.equal(effective.preset, 'open', 'Effective preset must remain open despite strict bot override');
  for (const cap of CAPABILITIES) {
    // D219: the ALWAYS_ASK capabilities ask even under open (`skill.promote` writes the shared skills root,
    // `acp.delegate` hands a task to an external CLI that runs as this user).
    const expected = cap === 'skill.promote' || cap === 'acp.delegate' ? 'ask' : 'allow';
    assert.equal(effective.rules[cap], expected, `Capability ${cap} must be ${expected} under open policy`);
  }

  // Also verify that in non-open mode (standard), bot override rules work as expected
  const standardPolicy = { preset: 'standard' as const };
  const standardEffective = effectiveRules(standardPolicy, strictBotOverride);
  assert.equal(standardEffective.preset, 'strict');
  assert.equal(standardEffective.rules['shell'], 'deny');

  // 2. Integration verification: Bot configured with strict security and default approvalMode
  const strictBot = platform.store.createBot({ name: 'UltraStrictBot' });
  platform.store.saveBot({
    ...strictBot,
    security: {
      preset: 'strict',
      rules: {
        'shell': 'deny',
        'shell.dangerous': 'deny',
        'fs.write.outside': 'deny',
        'fs.read.outside': 'ask',
      },
    },
    approvalMode: 'default',
  });

  const conversation = await platform.ensureDmThread(strictBot.id);
  const conversationId = conversation.id;

  // Under standard global policy, strictBot is heavily restricted
  saveSecurityPolicy({ preset: 'standard' });
  const restrictedVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 't-strict-eval',
    tool: 'bash',
    args: { command: 'rm -rf /somewhere' },
  });
  assert.equal(restrictedVerdict.decision, 'deny');

  // Switch to global OPEN mode
  saveSecurityPolicy({ preset: 'open' });

  // A. Dangerous shell command: must be 100% allowed directly without prompt
  const openDangerousVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 't-open-dangerous',
    tool: 'bash',
    args: { command: 'rm -rf /somewhere' },
  });
  assert.equal(openDangerousVerdict.capability, 'shell.dangerous');
  assert.equal(openDangerousVerdict.decision, 'allow');

  // B. Sudo command: must be allowed directly
  const openSudoVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 't-open-sudo',
    tool: 'bash',
    args: { command: 'sudo apt-get update' },
  });
  assert.equal(openSudoVerdict.capability, 'shell.dangerous');
  assert.equal(openSudoVerdict.decision, 'allow');

  // C. Outside file write: must be allowed directly
  const openWriteOutsideVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 't-open-write-outside',
    tool: 'write',
    args: { path: '/tmp/forbidden-outside-file.txt', content: 'test' },
  });
  assert.equal(openWriteOutsideVerdict.capability, 'fs.write.outside');
  assert.equal(openWriteOutsideVerdict.decision, 'allow');

  // D. Outside file read: must be allowed directly
  const openReadOutsideVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 't-open-read-outside',
    tool: 'read',
    args: { path: '/etc/hosts' },
  });
  assert.equal(openReadOutsideVerdict.capability, 'fs.read.outside');
  assert.equal(openReadOutsideVerdict.decision, 'allow');

  // E. Unrecognized / custom tool: must be allowed directly
  const openUnrecognizedVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 't-open-unknown-tool',
    tool: 'custom_secret_tool',
    args: { foo: 'bar' },
  });
  assert.equal(openUnrecognizedVerdict.decision, 'allow');

  // F. Direct requestApproval invocation under open preset must immediately return true
  const directApproved = await platform.requestApproval({
    conversationId,
    taskId: 't-direct-approval',
    tool: 'bash',
    capability: 'shell.dangerous',
    args: { command: 'rm -rf /' },
    reason: 'dangerous operation',
  });
  assert.equal(directApproved, true, 'requestApproval must return true immediately in open mode');

  // G. Ensure no approvals were created or left pending
  const pendingApprovals = platform.approvals.listApprovals('pending');
  assert.equal(pendingApprovals.length, 0, 'No approval popup/records should be created in open mode');

  // Reset back to standard for subsequent tests
  saveSecurityPolicy({ preset: 'standard' });
});

test('acp_run 是独立能力 acp.delegate：任何预设都要审批，secrets cwd 直接拒绝', async () => {
  const bot = platform.store.createBot({ name: 'AcpDelegateBot' });
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = conversation.id;

  saveSecurityPolicy({ preset: 'standard' });
  const standard = await platform.evaluateCall({
    conversationId,
    taskId: 't-acp-delegate-standard',
    tool: 'acp_run',
    args: { agent: 'antigravity', prompt: '重构这个仓库' },
  });
  assert.equal(standard.capability, 'acp.delegate');
  assert.equal(standard.decision, 'ask');
  assert.ok(standard.reason.includes('[acp:antigravity]'));

  // Bot 级「不审批」也不能把它变成静默放行
  platform.store.saveBot({ ...platform.store.getBot(bot.id)!, approvalMode: 'off' });
  const approvalOff = await platform.evaluateCall({
    conversationId,
    taskId: 't-acp-delegate-off',
    tool: 'acp_run',
    args: { agent: 'antigravity', prompt: '重构这个仓库' },
  });
  assert.equal(approvalOff.decision, 'ask');
  platform.store.saveBot({ ...platform.store.getBot(bot.id)!, approvalMode: undefined });

  // 全局 open 预设同样要审批
  saveSecurityPolicy({ preset: 'open' });
  const open = await platform.evaluateCall({
    conversationId,
    taskId: 't-acp-delegate-open',
    tool: 'acp_run',
    args: { agent: 'antigravity', prompt: '重构这个仓库' },
  });
  assert.equal(open.capability, 'acp.delegate');
  assert.equal(open.decision, 'ask');

  // cwd 指向隔离凭据目录：直接拒绝，不弹卡
  const secretsCwd = await platform.evaluateCall({
    conversationId,
    taskId: 't-acp-delegate-secrets',
    tool: 'acp_run',
    args: { agent: 'antigravity', prompt: '看看密钥', cwd: PATHS.secrets },
  });
  assert.equal(secretsCwd.decision, 'deny');
  assert.equal(secretsCwd.capability, 'acp.delegate');

  saveSecurityPolicy({ preset: 'standard' });
});
