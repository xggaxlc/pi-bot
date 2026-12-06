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

test('global open allows unconfigured bots while per-bot security can tighten under global open (D279)', async () => {
  // 1. Global open without bot override allows non-ALWAYS_ASK capabilities
  const openPolicy = { preset: 'open' as const };
  const openDefault = effectiveRules(openPolicy);
  assert.equal(openDefault.preset, 'open');
  for (const cap of CAPABILITIES) {
    const expected = cap === 'skill.promote' || cap === 'acp.delegate' ? 'ask' : 'allow';
    assert.equal(openDefault.rules[cap], expected, `Capability ${cap} must be ${expected} under unconfigured open`);
  }

  // 2. Tightening under global open: strict preset and explicit rules both take effect
  const strictBotOverride = {
    preset: 'strict' as const,
    rules: {
      'shell': 'deny' as const,
      'shell.dangerous': 'deny' as const,
      'fs.write.outside': 'deny' as const,
      'fs.read.outside': 'ask' as const,
    },
  };
  const tightened = effectiveRules(openPolicy, strictBotOverride);
  assert.equal(tightened.preset, 'strict', 'Bot preset must tighten effective preset even when global is open');
  assert.equal(tightened.rules['shell'], 'deny');
  assert.equal(tightened.rules['shell.dangerous'], 'deny');
  assert.equal(tightened.rules['fs.write.outside'], 'deny');
  assert.equal(tightened.rules['fs.read.outside'], 'ask');

  // 3. Explicit bot deny rule overrides even open global + open bot preset
  const denyUnderOpen = effectiveRules(openPolicy, { preset: 'open', rules: { 'fs.write.outside': 'deny' } });
  assert.equal(denyUnderOpen.rules['fs.write.outside'], 'deny');

  // 4. Integration: unconfigured bot vs tightened bot under global open
  const openBot = platform.store.createBot({ name: 'FollowGlobalOpenBot' });
  const strictBot = platform.store.createBot({ name: 'TightenedUnderOpenBot' });
  platform.store.saveBot({
    ...strictBot,
    security: {
      preset: 'strict',
      rules: {
        'shell.dangerous': 'deny',
        'fs.write.outside': 'deny',
        'network': 'ask',
      },
    },
  });

  const openConversation = await platform.ensureDmThread(openBot.id);
  const strictConversation = await platform.ensureDmThread(strictBot.id);

  saveSecurityPolicy({ preset: 'open' });

  // Unconfigured bot follows global open (non-ALWAYS_ASK capabilities allowed)
  const openDangerous = await platform.evaluateCall({
    conversationId: openConversation.id,
    taskId: 't-open-default-dangerous',
    tool: 'bash',
    args: { command: 'rm -rf /somewhere' },
  });
  assert.equal(openDangerous.capability, 'shell.dangerous');
  assert.equal(openDangerous.decision, 'allow');

  // Hard boundary: secrets/ is protected even under global open
  const openSecrets = await platform.evaluateCall({
    conversationId: openConversation.id,
    taskId: 't-open-default-secrets',
    tool: 'read',
    args: { path: path.join(PATHS.secrets, 'vault.json') },
  });
  assert.equal(openSecrets.decision, 'deny');

  // Tightened bot denies dangerous command & outside write, asks for network
  const tightenedDanger = await platform.evaluateCall({
    conversationId: strictConversation.id,
    taskId: 't-tightened-dangerous',
    tool: 'bash',
    args: { command: 'rm -rf /somewhere' },
  });
  assert.equal(tightenedDanger.decision, 'deny');

  const tightenedWriteOutside = await platform.evaluateCall({
    conversationId: strictConversation.id,
    taskId: 't-tightened-write-outside',
    tool: 'write',
    args: { path: '/tmp/forbidden-outside-file.txt', content: 'test' },
  });
  assert.equal(tightenedWriteOutside.decision, 'deny');

  const tightenedNetwork = await platform.evaluateCall({
    conversationId: strictConversation.id,
    taskId: 't-tightened-network',
    tool: 'web_fetch',
    args: { url: 'https://example.com' },
  });
  assert.equal(tightenedNetwork.decision, 'ask');

  // Requesting approval for tightened bot under global open creates a pending card
  const deferred = await platform.approvals.deferApproval({
    conversationId: strictConversation.id,
    taskId: 't-tightened-defer',
    tool: 'web_fetch',
    capability: 'network',
    args: { url: 'https://example.com' },
    reason: 'tightened bot requires network approval',
  });
  assert.equal(deferred.status, 'deferred');
  assert.ok(deferred.approval);
  assert.equal(platform.approvals.listApprovals('pending').some((item) => item.id === deferred.approval!.id), true);
  platform.approvals.decideApproval(deferred.approval!.id, 'deny');

  // PUT /api/security round-trips backgroundApproval & rejects invalid value
  const putBgRes = await call('PUT', '/api/security', { preset: 'open', backgroundApproval: 'ask' });
  assert.equal(putBgRes.status, 200);
  const getBgBody = (await (await call('GET', '/api/security')).json()) as {
    policy: { preset: string; backgroundApproval?: string };
  };
  assert.equal(getBgBody.policy.backgroundApproval, 'ask');

  const badBgRes = await call('PUT', '/api/security', { preset: 'standard', backgroundApproval: 'invalid_mode' });
  assert.equal(badBgRes.status, 400);

  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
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

  // Bot 级 open 也不能把 acp.delegate 变成静默放行
  platform.store.saveBot({ ...platform.store.getBot(bot.id)!, security: { preset: 'open' } });
  const approvalOff = await platform.evaluateCall({
    conversationId,
    taskId: 't-acp-delegate-off',
    tool: 'acp_run',
    args: { agent: 'antigravity', prompt: '重构这个仓库' },
  });
  assert.equal(approvalOff.decision, 'ask');
  platform.store.saveBot({ ...platform.store.getBot(bot.id)!, security: undefined });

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
