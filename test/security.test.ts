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
  // All capabilities in open mode are allow (including `skill.promote` and `acp.delegate`).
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

test('global open allows unconfigured bots while per-bot security can tighten under global open (D279)', async () => {
  // 1. Global open without bot override allows all capabilities
  const openPolicy = { preset: 'open' as const };
  const openDefault = effectiveRules(openPolicy);
  assert.equal(openDefault.preset, 'open');
  for (const cap of CAPABILITIES) {
    assert.equal(openDefault.rules[cap], 'allow', `Capability ${cap} must be allow under unconfigured open`);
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

  // Unconfigured bot follows global open (all capabilities allowed)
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

test('acp_run 按普通能力 acp.delegate 走安全策略：strict/standard 为 ask，open/覆盖 allow/始终允许放行，deny 与 secrets cwd 拒绝', async () => {
  const bot = platform.store.createBot({ name: 'AcpDelegateBot' });
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = conversation.id;

  const prevPolicy = loadSecurityPolicy();
  const originalBot = platform.store.getBot(bot.id)!;
  try {
    saveSecurityPolicy({ preset: 'strict' });
    const strict = await platform.evaluateCall({
      conversationId,
      taskId: 't-acp-delegate-strict',
      tool: 'acp_run',
      args: { agent: 'antigravity', prompt: '重构这个仓库' },
    });
    assert.equal(strict.capability, 'acp.delegate');
    assert.equal(strict.decision, 'ask');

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

    // Bot 级 open 预设生效
    platform.store.saveBot({ ...platform.store.getBot(bot.id)!, security: { preset: 'open' } });
    const botOpen = await platform.evaluateCall({
      conversationId,
      taskId: 't-acp-delegate-bot-open',
      tool: 'acp_run',
      args: { agent: 'antigravity', prompt: '重构这个仓库' },
    });
    assert.equal(botOpen.decision, 'allow');

    // Bot 级显式 allow 规则在 standard 下生效
    platform.store.saveBot({ ...platform.store.getBot(bot.id)!, security: { rules: { 'acp.delegate': 'allow' } } });
    const botAllow = await platform.evaluateCall({
      conversationId,
      taskId: 't-acp-delegate-bot-allow',
      tool: 'acp_run',
      args: { agent: 'antigravity', prompt: '重构这个仓库' },
    });
    assert.equal(botAllow.decision, 'allow');
    platform.store.saveBot({ ...platform.store.getBot(bot.id)!, security: undefined });

    // 全局 open 预设直接放行（evaluateCall 与 deferApproval）
    saveSecurityPolicy({ preset: 'open' });
    const open = await platform.evaluateCall({
      conversationId,
      taskId: 't-acp-delegate-open',
      tool: 'acp_run',
      args: { agent: 'antigravity', prompt: '重构这个仓库' },
    });
    assert.equal(open.capability, 'acp.delegate');
    assert.equal(open.decision, 'allow');
    const openDefer = await platform.approvals.deferApproval({
      conversationId,
      taskId: 't-acp-delegate-open-defer',
      tool: 'acp_run',
      capability: 'acp.delegate',
      args: { agent: 'antigravity', prompt: '重构这个仓库' },
      reason: 'open defer check',
    });
    assert.equal(openDefer.status, 'approved');
    const openPromoteDefer = await platform.approvals.deferApproval({
      conversationId,
      taskId: 't-skill-promote-open-defer',
      tool: 'skill_promote',
      capability: 'skill.promote',
      args: { name: 'demo' },
      reason: 'open promote defer check',
    });
    assert.equal(openPromoteDefer.status, 'approved');

    // 显式 deny 在全局 open 下仍拒绝
    platform.store.saveBot({ ...platform.store.getBot(bot.id)!, security: { rules: { 'acp.delegate': 'deny' } } });
    const explicitDeny = await platform.evaluateCall({
      conversationId,
      taskId: 't-acp-delegate-deny',
      tool: 'acp_run',
      args: { agent: 'antigravity', prompt: '重构这个仓库' },
    });
    assert.equal(explicitDeny.decision, 'deny');
    assert.equal(explicitDeny.capability, 'acp.delegate');
    platform.store.saveBot({ ...platform.store.getBot(bot.id)!, security: undefined });

    // cwd 指向隔离凭据目录：open 下仍直接拒绝，不弹卡
    const secretsCwd = await platform.evaluateCall({
      conversationId,
      taskId: 't-acp-delegate-secrets',
      tool: 'acp_run',
      args: { agent: 'antigravity', prompt: '看看密钥', cwd: PATHS.secrets },
    });
    assert.equal(secretsCwd.decision, 'deny');
    assert.equal(secretsCwd.capability, 'acp.delegate');

    // 「始终允许」对 acp.delegate 会持久化进 bot.yaml，下次不再弹审批
    saveSecurityPolicy({ preset: 'standard' });
    const deferred = await platform.approvals.deferApproval({
      conversationId,
      taskId: 't-acp-delegate-always',
      tool: 'acp_run',
      capability: 'acp.delegate',
      args: { agent: 'antigravity', prompt: '首次审批' },
      reason: 'first delegate',
    });
    assert.equal(deferred.status, 'deferred');
    const outcome = await platform.approvals.decideApprovalWithStatus(deferred.approval!.id, 'always');
    assert.equal(outcome.status, 200);
    assert.equal(outcome.approval?.remember, true);
    assert.equal(platform.store.getBot(bot.id)!.security?.rules?.['acp.delegate'], 'allow');
    const afterAlways = await platform.evaluateCall({
      conversationId,
      taskId: 't-acp-delegate-after-always',
      tool: 'acp_run',
      args: { agent: 'antigravity', prompt: '第二次调用' },
    });
    assert.equal(afterAlways.decision, 'allow');
    const afterAlwaysDefer = await platform.approvals.deferApproval({
      conversationId,
      taskId: 't-acp-delegate-after-always-defer',
      tool: 'acp_run',
      capability: 'acp.delegate',
      args: { agent: 'antigravity', prompt: '第二次调用' },
      reason: 'second delegate',
    });
    assert.equal(afterAlwaysDefer.status, 'approved');
  } finally {
    platform.approvals.alwaysAllow.delete(`${bot.id}:acp.delegate`);
    platform.store.saveBot({ ...originalBot });
    saveSecurityPolicy(prevPolicy);
  }
});

test('readonly preset is monotonically stricter than strict/standard/open and enforced end-to-end', async () => {
  const rank = { deny: 0, ask: 1, allow: 2 } as const;
  for (const cap of CAPABILITIES) {
    assert.ok(
      rank[SECURITY_PRESETS.readonly[cap]] <= rank[SECURITY_PRESETS.strict[cap]],
      `readonly.${cap} must be <= strict.${cap}`,
    );
    assert.ok(
      rank[SECURITY_PRESETS.strict[cap]] <= rank[SECURITY_PRESETS.standard[cap]],
      `strict.${cap} must be <= standard.${cap}`,
    );
    assert.ok(
      rank[SECURITY_PRESETS.standard[cap]] <= rank[SECURITY_PRESETS.open[cap]],
      `standard.${cap} must be <= open.${cap}`,
    );
  }
  assert.equal(SECURITY_PRESETS.readonly['fs.read.inside'], 'allow');
  assert.equal(SECURITY_PRESETS.readonly['fs.read.outside'], 'ask');
  assert.equal(SECURITY_PRESETS.readonly['fs.write.inside'], 'deny');
  assert.equal(SECURITY_PRESETS.readonly['fs.write.outside'], 'deny');
  assert.equal(SECURITY_PRESETS.readonly.shell, 'deny');
  assert.equal(SECURITY_PRESETS.readonly.network, 'ask');
  assert.equal(SECURITY_PRESETS.readonly['platform.write'], 'deny');
  assert.equal(SECURITY_PRESETS.readonly['memory.write.user'], 'deny');

  const { normalizeBotSecurityPatch } = await import('../src/domain/security.js');
  const setReadonly = normalizeBotSecurityPatch(
    { preset: 'readonly' },
    { preset: 'standard', rules: { 'acp.delegate': 'allow' } },
  );
  assert.deepEqual(setReadonly, {
    ok: true,
    value: { preset: 'readonly', rules: { 'acp.delegate': 'allow' } },
  });
  const clearPreset = normalizeBotSecurityPatch(
    { preset: null },
    { preset: 'readonly', rules: { 'acp.delegate': 'allow' } },
  );
  assert.deepEqual(clearPreset, {
    ok: true,
    value: { rules: { 'acp.delegate': 'allow' } },
  });
  const clearAll = normalizeBotSecurityPatch({ preset: null }, { preset: 'readonly' });
  assert.deepEqual(clearAll, { ok: true, value: undefined });

  const prevPolicy = loadSecurityPolicy();
  const bot = platform.store.listBots()[0] ?? platform.store.createBot({ name: 'ro-bot' });
  const originalBot = structuredClone(bot);
  const conv = await platform.ensureDmThread(bot.id);
  const conversationId = conv.id;
  try {
    saveSecurityPolicy({ preset: 'readonly' });
    platform.store.saveBot({ ...bot, security: undefined });
    const cwd = platform.store.resolveCwd(bot);

    const readInside = await platform.evaluateCall({
      conversationId,
      taskId: 't-ro-read-in',
      tool: 'read',
      args: { path: path.join(cwd, 'README.md') },
    });
    assert.equal(readInside.decision, 'allow');

    const writeInside = await platform.evaluateCall({
      conversationId,
      taskId: 't-ro-write-in',
      tool: 'write',
      args: { path: path.join(cwd, 'out.txt'), content: 'nope' },
    });
    assert.equal(writeInside.decision, 'deny');
    assert.equal(writeInside.capability, 'fs.write.inside');

    const shellCall = await platform.evaluateCall({
      conversationId,
      taskId: 't-ro-shell',
      tool: 'bash',
      args: { command: 'ls' },
    });
    assert.equal(shellCall.decision, 'deny');
    assert.equal(shellCall.capability, 'shell');

    const fetchCall = await platform.evaluateCall({
      conversationId,
      taskId: 't-ro-net',
      tool: 'web_fetch',
      args: { url: 'https://example.com' },
    });
    assert.equal(fetchCall.decision, 'ask');
    assert.equal(fetchCall.capability, 'network');

    const bootstrapRes = await call('GET', '/api/bootstrap');
    assert.equal(bootstrapRes.status, 200);
    const bootstrapBody = (await bootstrapRes.json()) as {
      settings?: { security?: { preset: string } };
    };
    assert.equal(bootstrapBody.settings?.security?.preset, 'readonly');

    // PATCH /api/bots/:id preserves rules when changing preset or clearing preset to null.
    const patchRes1 = await app.request(`http://localhost/api/bots/${encodeURIComponent(bot.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ security: { preset: 'readonly', rules: { 'acp.delegate': 'allow' } } }),
    });
    assert.equal(patchRes1.status, 200);
    const patchRes2 = await app.request(`http://localhost/api/bots/${encodeURIComponent(bot.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ security: { preset: null } }),
    });
    assert.equal(patchRes2.status, 200);
    const patchBody2 = (await patchRes2.json()) as { security?: { preset?: string; rules?: Record<string, string> } };
    assert.equal(patchBody2.security?.preset, undefined);
    assert.deepEqual(patchBody2.security?.rules, { 'acp.delegate': 'allow' });

    const { hasTightenedSecurityRules } = await import('../src/domain/security.js');
    assert.equal(hasTightenedSecurityRules(SECURITY_PRESETS.open), false);
    assert.equal(hasTightenedSecurityRules({ ...SECURITY_PRESETS.open, shell: 'deny' }), true);

    const { RiskClassifier } = await import('../src/runtime/risk-classifier.js');
    const rc = new RiskClassifier();
    const elevated = await rc.classify({
      preset: 'readonly',
      autoMode: false,
      tool: 'bash',
      args: { command: 'rm -rf /' },
      cwd,
      base: { decision: 'allow', capability: 'shell', reason: 'override' },
    });
    assert.equal(elevated.decision.decision, 'deny');
    assert.equal(elevated.source, 'rule-elevated');
  } finally {
    platform.store.saveBot({ ...originalBot });
    saveSecurityPolicy(prevPolicy);
  }
});
