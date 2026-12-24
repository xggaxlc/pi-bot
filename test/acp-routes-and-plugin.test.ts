import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-routes-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { AgentDoc, configure } = await import('@earendil-works/pi-durable');
const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { expandAcpSlashCommand } = await import('../src/domain/acp-config.js');
const { loadSecurityPolicy, saveSecurityPolicy } = await import('../src/domain/security.js');
const { AppThread } = await import('../src/domain/docs.js');
const { renderAcpAgentsPrompt } = await import('../src/runtime/thread-instructions.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function apiJson(
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const res = await app.request(urlPath, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

test('ACP HTTP 路由: CRUD、密钥脱敏、test 探测、terminal-login 授权与 logout', async () => {
  const marker = path.join(testDir, 'route-auth.marker');

  // Invalid ID -> 400
  const badId = await apiJson('PUT', '/api/acp/bad%20id', { command: 'agy', args: ['acp'] });
  assert.equal(badId.status, 400);

  // Create agent with secret env
  const putRes = await apiJson('PUT', '/api/acp/agy-test', {
    name: 'Antigravity Test',
    description: '用于仓库级代码排查',
    command: process.execPath,
    args: [fixturePath, '--require-auth', marker],
    cwd: workspaceDir,
    env: { SUPER_SECRET_KEY: 'never-expose-plaintext-999' },
  });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.data.ok, true);
  assert.deepEqual(putRes.data.agent.envKeys, ['SUPER_SECRET_KEY']);
  assert.equal('env' in putRes.data.agent, false);

  // List must not leak secret value
  const listRes = await apiJson('GET', '/api/acp');
  assert.equal(listRes.status, 200);
  assert.equal(JSON.stringify(listRes.data).includes('never-expose-plaintext-999'), false);
  assert.equal(listRes.data.length, 1);

  // Probe before login -> needsAuth=true
  const testBefore = await apiJson('POST', '/api/acp/agy-test/test');
  assert.equal(testBefore.status, 200);
  assert.equal(testBefore.data.ok, false);
  assert.equal(testBefore.data.status.needsAuth, true);
  assert.equal(testBefore.data.status.authenticated, false);

  // Start terminal-login auth -> waiting_code with https URL
  const startAuth = await apiJson('POST', '/api/acp/agy-test/auth/start', {
    methodId: 'terminal-login',
  });
  assert.equal(startAuth.status, 200);
  assert.equal(startAuth.data.status, 'waiting_code');
  assert.ok(startAuth.data.authorizationUrl.startsWith('https://accounts.google.com/'));

  // Submit code -> authorized
  const submitRes = await apiJson('POST', '/api/acp/agy-test/auth/submit', {
    attemptId: startAuth.data.attemptId,
    code: 'VALID-CODE-123',
  });
  assert.equal(submitRes.status, 200);

  let attemptData = submitRes.data;
  for (let i = 0; i < 40 && attemptData.status === 'pending'; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    const poll = await apiJson(
      'GET',
      `/api/acp/agy-test/auth/attempt/${encodeURIComponent(startAuth.data.attemptId)}`,
    );
    attemptData = poll.data;
  }
  assert.equal(attemptData.status, 'authorized');
  assert.equal(attemptData.agentStatus.authenticated, true);

  // Test after login -> ok=true
  const testAfter = await apiJson('POST', '/api/acp/agy-test/test');
  assert.equal(testAfter.status, 200);
  assert.equal(testAfter.data.ok, true);
  assert.equal(testAfter.data.status.authenticated, true);

  // Logout
  const logoutRes = await apiJson('POST', '/api/acp/agy-test/auth/logout');
  assert.equal(logoutRes.status, 200);
  assert.equal(logoutRes.data.status.needsAuth, true);

  // Toggle disable / enable
  const disableRes = await apiJson('PATCH', '/api/acp/agy-test', { enabled: false });
  assert.equal(disableRes.status, 200);
  assert.equal(disableRes.data.agent.enabled, false);

  const enableRes = await apiJson('PATCH', '/api/acp/agy-test', { enabled: true });
  assert.equal(enableRes.status, 200);
  assert.equal(enableRes.data.agent.enabled, true);

  // Start & cancel
  const startCancel = await apiJson('POST', '/api/acp/agy-test/auth/start', {
    methodId: 'terminal-login',
  });
  assert.equal(startCancel.status, 200);
  const cancelRes = await apiJson('POST', '/api/acp/agy-test/auth/cancel', {
    attemptId: startCancel.data.attemptId,
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.data.cancelled, true);

  // A bot still driving this agent keeps it alive: DELETE answers 409 and names the bot instead of leaving a dangling
  // binding that would fail every message.
  const bound = await apiJson('POST', '/api/bots', { name: 'ACP 直连测试', acpAgentId: 'agy-test' });
  assert.equal(bound.status, 200);
  const blockedDelete = await apiJson('DELETE', '/api/acp/agy-test');
  assert.equal(blockedDelete.status, 409);
  assert.ok(blockedDelete.data.error.includes('ACP 直连测试'));
  assert.deepEqual(
    blockedDelete.data.bots.map((bot: { name: string }) => bot.name),
    ['ACP 直连测试'],
  );
  const unbound = await apiJson('PATCH', `/api/bots/${bound.data.id}`, { acpAgentId: null });
  assert.equal(unbound.status, 200);

  // Delete
  const delRes = await apiJson('DELETE', '/api/acp/agy-test');
  assert.equal(delRes.status, 200);
  assert.equal(delRes.data.deleted, true);
  const afterDel = await apiJson('GET', '/api/acp');
  assert.deepEqual(afterDel.data, []);
});

test('ACP HTTP 路由: POST /api/acp/:id/usage 按需查询订阅额度与 404 处理', async () => {
  const missingRes = await apiJson('POST', '/api/acp/non-existent-agent/usage', {});
  assert.equal(missingRes.status, 404);
  assert.equal(missingRes.data.ok, false);

  const putRes = await apiJson('PUT', '/api/acp/agy-usage-route', {
    name: 'Antigravity Usage',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putRes.status, 200);

  const usageRes = await apiJson('POST', '/api/acp/agy-usage-route/usage', {});
  assert.equal(usageRes.status, 200);
  assert.equal(usageRes.data.ok, true);
  assert.equal(usageRes.data.usage.agentId, 'agy-usage-route');
  assert.equal(usageRes.data.usage.groups[0].name, 'Gemini Models');
  assert.deepEqual(
    usageRes.data.usage.groups[0].buckets.map((b: any) => b.window),
    ['5h', 'weekly'],
  );

  await apiJson('DELETE', '/api/acp/agy-usage-route');
});

test('ACP 插件工具 (acp_list / acp_run)、外包边界、secrets 防护与审批分类', async () => {
  platform.store.saveBot({
    id: 'acp-tester',
    name: 'ACP Tester',
    workspace: 'default',
    createdAt: Date.now(),
  });
  const dm = await platform.ensureDmThread('acp-tester');

  const putRes = await apiJson('PUT', '/api/acp/fake-coder', {
    name: 'Fake Coder',
    description: '端到端编程',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putRes.status, 200);

  const extensions = (
    platform as unknown as {
      extensions: Map<string, { tools?: Array<{ name: string; deferred?: boolean; execute: Function }> }>;
    }
  ).extensions;
  const acpExt = extensions.get('acp');
  assert.ok(acpExt, 'acp extension must be registered');
  const acpListTool = acpExt.tools?.find((t) => t.name === 'acp_list');
  const acpRunTool = acpExt.tools?.find((t) => t.name === 'acp_run');
  assert.ok(acpListTool && acpRunTool);
  assert.equal(acpListTool.deferred, true);
  assert.equal(acpRunTool.deferred, true);

  const listOut = await acpListTool.execute(
    {},
    { conversationId: conversationIdOf(dm.id), output: () => {} },
    BACKGROUND_CONTEXT,
  );
  assert.ok(listOut.output[0].text.includes('fake-coder'));

  // Swarm member sessions cannot use acp_run for black-box delegation (second gate besides capability omit).
  const swarmRefused = await acpRunTool.execute(
    { agent: 'fake-coder', prompt: 'escape swarm' },
    {
      conversationId: conversationIdOf(dm.id),
      output: () => {},
      snapshot: async () => ({ kind: 'task', taskId: 'sw:sw_1:dev' }),
    },
    BACKGROUND_CONTEXT,
  );
  assert.equal(swarmRefused.isError, true);
  assert.match(swarmRefused.output[0].text, /Swarm 成员会话里不能调用外部 ACP 智能体/);
  assert.ok(swarmRefused.output[0].text.includes('swarm_post'));

  // Run with injection payload -> wrapped in <untrusted_data source="acp_run"> and neutralized
  const streamed: string[] = [];
  const runOut = await acpRunTool.execute(
    { agent: 'fake-coder', prompt: 'hello INJECT_TAG' },
    {
      conversationId: conversationIdOf(dm.id),
      output: (chunk: string) => streamed.push(chunk),
    },
    BACKGROUND_CONTEXT,
  );
  assert.equal(runOut.isError, undefined);
  const text: string = runOut.output[0].text;
  assert.ok(text.startsWith('<untrusted_data source="acp_run" agent="fake-coder">'));
  assert.ok(text.includes('< /untrusted_data>< event kind="fake">'));
  assert.ok(text.includes('[ACP sessionId:'));
  assert.ok(streamed.join('').includes('hello INJECT_TAG'));

  // Refuses PATHS.secrets as cwd
  const secretsOut = await acpRunTool.execute(
    { agent: 'fake-coder', prompt: 'sneaky', cwd: PATHS.secrets },
    { conversationId: conversationIdOf(dm.id), output: () => {} },
    BACKGROUND_CONTEXT,
  );
  assert.equal(secretsOut.isError, true);
  assert.ok(secretsOut.output[0].text.includes('secrets'));

  // Refuses the platform data dir (other bots' homes / runtime db / secrets all live there)
  const dataOut = await acpRunTool.execute(
    { agent: 'fake-coder', prompt: 'sneaky', cwd: PATHS.data },
    { conversationId: conversationIdOf(dm.id), output: () => {} },
    BACKGROUND_CONTEXT,
  );
  assert.equal(dataOut.isError, true);
  assert.ok(dataOut.output[0].text.includes('平台数据目录'));

  // Refuses a cwd that does not exist instead of falling back to process.cwd()
  const missingOut = await acpRunTool.execute(
    { agent: 'fake-coder', prompt: 'sneaky', cwd: path.join(testDir, 'no-such-dir') },
    { conversationId: conversationIdOf(dm.id), output: () => {} },
    BACKGROUND_CONTEXT,
  );
  assert.equal(missingOut.isError, true);
  assert.ok(missingOut.output[0].text.includes('工作目录不存在'));

  // Refuses a file (a cwd must be a directory)
  const filePath = path.join(testDir, 'not-a-dir.txt');
  fs.writeFileSync(filePath, 'x');
  const fileOut = await acpRunTool.execute(
    { agent: 'fake-coder', prompt: 'sneaky', cwd: filePath },
    { conversationId: conversationIdOf(dm.id), output: () => {} },
    BACKGROUND_CONTEXT,
  );
  assert.equal(fileOut.isError, true);
  assert.ok(fileOut.output[0].text.includes('不是目录'));

  // Security gate classifies acp_run as its own `acp.delegate` capability, follows normal presets/overrides
  // (ask in standard/strict, allow in open), and still blocks secrets cwd even under open preset.
  const prevPolicy = loadSecurityPolicy();
  try {
    saveSecurityPolicy({ ...prevPolicy, preset: 'standard' });
    const evalNormal = await platform.evaluateCall({
      conversationId: dm.id,
      taskId: 't-acp-1',
      tool: 'acp_run',
      args: { agent: 'fake-coder', prompt: 'refactor app' },
    });
    assert.equal(evalNormal.capability, 'acp.delegate');
    assert.equal(evalNormal.decision, 'ask');
    assert.ok(evalNormal.reason.includes('[acp:fake-coder]'));

    // Bot-level `open` allows `acp.delegate` just like normal capabilities.
    platform.store.saveBot({ ...platform.store.getBot('acp-tester')!, security: { preset: 'open' } });
    const evalBotOpen = await platform.evaluateCall({
      conversationId: dm.id,
      taskId: 't-acp-3',
      tool: 'acp_run',
      args: { agent: 'fake-coder', prompt: 'refactor app' },
    });
    assert.equal(evalBotOpen.decision, 'allow');
    platform.store.saveBot({ ...platform.store.getBot('acp-tester')!, security: undefined });

    saveSecurityPolicy({ ...prevPolicy, preset: 'open' });
    const evalOpen = await platform.evaluateCall({
      conversationId: dm.id,
      taskId: 't-acp-4',
      tool: 'acp_run',
      args: { agent: 'fake-coder', prompt: 'refactor app' },
    });
    assert.equal(evalOpen.capability, 'acp.delegate');
    assert.equal(evalOpen.decision, 'allow', 'open 预设下允许委派');

    // Explicit bot deny still blocks under global open.
    platform.store.saveBot({ ...platform.store.getBot('acp-tester')!, security: { rules: { 'acp.delegate': 'deny' } } });
    const evalBotDeny = await platform.evaluateCall({
      conversationId: dm.id,
      taskId: 't-acp-5',
      tool: 'acp_run',
      args: { agent: 'fake-coder', prompt: 'refactor app' },
    });
    assert.equal(evalBotDeny.decision, 'deny');
    platform.store.saveBot({ ...platform.store.getBot('acp-tester')!, security: undefined });

    const evalSecret = await platform.evaluateCall({
      conversationId: dm.id,
      taskId: 't-acp-2',
      tool: 'acp_run',
      args: { agent: 'fake-coder', prompt: 'sneaky', cwd: PATHS.secrets },
    });
    assert.equal(evalSecret.decision, 'deny');
    assert.equal(evalSecret.capability, 'acp.delegate');
  } finally {
    platform.store.saveBot({ ...platform.store.getBot('acp-tester')!, security: undefined });
    saveSecurityPolicy(prevPolicy);
  }
});

test('ACP Bot 边界：acpModel 校验、模板不携带 security、克隆清掉委托绑定', async () => {
  await apiJson('PUT', '/api/acp/model-agent', {
    name: 'Model Agent',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  const probe = await apiJson('POST', '/api/acp/model-agent/test');
  assert.equal(probe.status, 200);
  assert.ok(probe.data.status.models.length > 0, '探测后应拿到模型列表');
  const validModel = probe.data.status.models[0].id as string;

  // 模型不在该 agent 的可用列表里：400，并把可选值说出来
  const badModel = await apiJson('POST', '/api/bots', {
    name: 'ACP 模型错了',
    acpAgentId: 'model-agent',
    acpModel: 'definitely-not-a-model',
  });
  assert.equal(badModel.status, 400);
  assert.ok(badModel.data.error.includes('definitely-not-a-model'));

  const okModel = await apiJson('POST', '/api/bots', {
    name: 'ACP 模型对了',
    acpAgentId: 'model-agent',
    acpModel: validModel,
  });
  assert.equal(okModel.status, 200);
  assert.equal(okModel.data.acpModel, validModel);

  const badPatch = await apiJson('PATCH', `/api/bots/${okModel.data.id}`, { acpModel: 'nope-again' });
  assert.equal(badPatch.status, 400);

  assert.deepEqual(
    okModel.data.acpModelPin,
    { agentId: 'model-agent', id: validModel, name: probe.data.status.models[0].name },
    '创建时就记下名字',
  );
  // 已选模型暂时不在列表里：改别的字段不受影响
  const vanished = { agentId: 'model-agent', id: 'vanished', name: 'Vanished' };
  platform.store.saveBot({ ...platform.store.getBot(okModel.data.id)!, acpModel: 'vanished', acpModelPin: vanished });
  const thinkingOnly = await apiJson('PATCH', `/api/bots/${okModel.data.id}`, { acpThinkingLevel: 'high' });
  assert.equal(thinkingOnly.status, 200);
  const sameModel = await apiJson('PATCH', `/api/bots/${okModel.data.id}`, { acpModel: 'vanished' });
  assert.deepEqual(sameModel.data.acpModelPin, vanished);

  // 选模型时由服务端记下显示名；客户端传来的绑定不作数；清空模型时一并清掉
  const pinned = await apiJson('PATCH', `/api/bots/${okModel.data.id}`, {
    acpModel: validModel,
    acpModelPin: { agentId: 'model-agent', id: validModel, name: 'forged' },
  });
  assert.deepEqual(pinned.data.acpModelPin, {
    agentId: 'model-agent',
    id: validModel,
    name: probe.data.status.models[0].name,
  });
  const forged = await apiJson('PATCH', `/api/bots/${okModel.data.id}`, {
    acpModelPin: { agentId: 'model-agent', id: validModel, name: 'forged' },
  });
  assert.deepEqual(forged.data.acpModelPin, pinned.data.acpModelPin);
  const cleared = await apiJson('PATCH', `/api/bots/${okModel.data.id}`, { acpModel: '' });
  assert.equal(cleared.data.acpModelPin, undefined);

  // 克隆不继承个人授权绑定（同一份 Antigravity entitlement 不应被两只 Bot 同时驱动）
  const clone = await apiJson('POST', `/api/bots/${okModel.data.id}/clone`, { name: 'ACP 克隆副本' });
  assert.equal(clone.status, 200);
  assert.equal(clone.data.acpAgentId, undefined);
  assert.equal(clone.data.acpModel, undefined);

  // 从模板创建（无论是否 ACP）：模板不再携带 security，新建 Bot 的安全策略只来自全局预设
  const carrier = await apiJson('POST', '/api/bots', { name: '模板载体' });
  assert.equal(carrier.status, 200);
  const carrierPatch = await apiJson('PATCH', `/api/bots/${carrier.data.id}`, {
    security: { preset: 'open' },
  });
  assert.equal(carrierPatch.status, 200);
  const template = await apiJson('POST', `/api/bots/${carrier.data.id}/template`, {});
  assert.equal(template.status, 200);

  const fromTemplateAcp = await apiJson('POST', '/api/bots', {
    name: '模板 ACP Bot',
    template: template.data.templateId,
    acpAgentId: 'model-agent',
  });
  assert.equal(fromTemplateAcp.status, 200);
  assert.equal(fromTemplateAcp.data.security, undefined);

  // 对照组：同模板的普通 Bot 也不带 security
  const fromTemplatePlain = await apiJson('POST', '/api/bots', {
    name: '模板普通 Bot',
    template: template.data.templateId,
  });
  assert.equal(fromTemplatePlain.status, 200);
  assert.equal(fromTemplatePlain.data.security, undefined);

  // 改绑到另一个 ACP 智能体（B 尚未探测过，缓存为空）：不能把 A 名下探测过的 acpModel / acpThinkingLevel
  // 静默挂到 B 名下（旧实现会因 B 的模型列表为空而放行）。
  const putB = await apiJson('PUT', '/api/acp/model-agent-b', {
    name: 'Model Agent B',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putB.status, 200);
  const rebindTarget = await apiJson('POST', '/api/bots', {
    name: 'ACP 改绑载体',
    acpAgentId: 'model-agent',
    acpModel: validModel,
    acpThinkingLevel: 'high',
  });
  assert.equal(rebindTarget.status, 200);
  const rebindRes = await apiJson('PATCH', `/api/bots/${rebindTarget.data.id}`, { acpAgentId: 'model-agent-b' });
  assert.equal(rebindRes.status, 200);
  assert.equal(rebindRes.data.acpAgentId, 'model-agent-b');
  assert.equal(rebindRes.data.acpModel, undefined, '改绑不传模型时必须清掉上一只智能体的 acpModel');
  assert.equal(rebindRes.data.acpThinkingLevel, undefined, '改绑不传档位时必须清掉上一只智能体的 acpThinkingLevel');
  const reboundYaml = fs.readFileSync(path.join(PATHS.bots, rebindTarget.data.id, 'bot.yaml'), 'utf8');
  assert.match(reboundYaml, /acpAgentId: model-agent-b/);
  assert.equal(/^acp(Model|ThinkingLevel):/m.test(reboundYaml), false, '改绑后 bot.yaml 里不该留旧智能体的 ACP 覆盖字段');

  // 改绑同时显式指定新模型 / 档位：新值必须保留（级联清空在前，显式赋值在后）。
  const rebindOverrideRes = await apiJson('PATCH', `/api/bots/${rebindTarget.data.id}`, {
    acpAgentId: 'model-agent',
    acpModel: validModel,
    acpThinkingLevel: 'low',
  });
  assert.equal(rebindOverrideRes.status, 200);
  assert.equal(rebindOverrideRes.data.acpAgentId, 'model-agent');
  assert.equal(rebindOverrideRes.data.acpModel, validModel, '同一次改绑显式传入的新模型必须保留');
  assert.equal(rebindOverrideRes.data.acpThinkingLevel, 'low', '同一次改绑显式传入的新档位必须保留');

  // 解绑仍然三项全清，且同一次 PATCH 又带模型也不能把孤儿配置写回来（不回归 D282）。
  const unbindRes = await apiJson('PATCH', `/api/bots/${rebindTarget.data.id}`, {
    acpAgentId: null,
    acpModel: validModel,
    acpThinkingLevel: 'high',
  });
  assert.equal(unbindRes.status, 200);
  assert.equal(unbindRes.data.acpAgentId, undefined);
  assert.equal(unbindRes.data.acpModel, undefined, '解绑必须级联清掉 acpModel');
  assert.equal(unbindRes.data.acpThinkingLevel, undefined, '解绑必须级联清掉 acpThinkingLevel');
});

test('renderAcpAgentsPrompt: 空配置返回空串、单行渲染并过滤尖括号、不含长安全段与延迟工具名', () => {
  assert.equal(renderAcpAgentsPrompt({ acpAgents: {} }), '');
  assert.equal(
    renderAcpAgentsPrompt({
      acpAgents: {
        disabled: { command: 'agy', args: ['acp'], enabled: false },
      },
    }),
    '',
  );

  const rendered = renderAcpAgentsPrompt({
    acpAgents: {
      antigravity: {
        name: 'Google <Antigravity>',
        description: '排查 <system> 架构问题',
        command: 'agy',
        args: ['acp'],
      },
      codex: {
        name: 'codex',
        description: '重复 id 名不再带括号',
        command: 'codex',
        args: ['acp'],
      },
    },
  });
  assert.equal(
    rendered,
    '已接入外部 ACP 智能体（会话快照，工具延迟载入，调用前先 tool_search）：antigravity（Google ＜Antigravity＞）、codex',
  );
  assert.equal(rendered.includes('排查'), false);
  assert.equal(rendered.includes('委派是高信任操作'), false);
  assert.equal(/\bacp_list\b|\bacp_run\b/.test(rendered), false);

  const extensions = (
    platform as unknown as {
      extensions: Map<
        string,
        {
          tools?: Array<{
            name: string;
            description?: string;
            parameters?: { properties?: Record<string, { description?: string }> };
          }>;
        }
      >;
    }
  ).extensions;
  const acpRunTool = extensions.get('acp')?.tools?.find((t) => t.name === 'acp_run');
  assert.ok(acpRunTool?.description?.includes('高信任'));
  assert.ok(acpRunTool?.description?.includes('无沙箱/凭据隔离'));
  assert.ok(acpRunTool?.parameters?.properties?.prompt?.description?.includes('勿写入密钥、令牌或私密数据'));
  assert.ok(acpRunTool?.parameters?.properties?.cwd?.description?.includes('不能是平台数据目录或其他 Bot 的主目录'));
});

test('Layer 1+2: frozenAcp 持久化与补冻、bootstrap 下发 acpAgents、斜杠指令展开', async () => {
  const putRes = await apiJson('PUT', '/api/acp/fake-coder', {
    name: 'Fake Coder',
    description: '端到端编程',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putRes.status, 200);

  // 1. Bootstrap includes acpAgents
  const bootRes = await apiJson('GET', '/api/bootstrap');
  assert.equal(bootRes.status, 200);
  assert.ok(Array.isArray(bootRes.data.acpAgents));
  assert.ok(bootRes.data.acpAgents.some((a: { id: string }) => a.id === 'fake-coder'));

  // 2. Slash command expansion
  const expanded = expandAcpSlashCommand('/fake-coder 修复 auth 报错');
  assert.ok(expanded.includes('fake-coder'));
  assert.ok(expanded.includes('acp_run'));
  assert.ok(expanded.includes('修复 auth 报错'));
  const expandedPrefixed = expandAcpSlashCommand('/acp:fake-coder check tests');
  assert.ok(expandedPrefixed.includes('check tests'));
  assert.equal(expandAcpSlashCommand('/unknown-cmd hello'), '/unknown-cmd hello');
  assert.equal(expandAcpSlashCommand('/skill:foo bar'), '/skill:foo bar');

  // 3. frozenAcp persists and backfills pre-upgrade threads
  const bot = platform.store.createBot({ name: '冻结校验 Bot' });
  const dm = await platform.ensureDmThread(bot.id);
  const dmId = String(dm.id);
  const cid = conversationIdOf(dmId);

  const initialThreadDoc = await platform.harnessInstance.snapshot(AppThread, cid, BACKGROUND_CONTEXT);
  assert.ok(initialThreadDoc?.frozenAcp?.includes('fake-coder'));
  const initialAgent = await platform.harnessInstance.snapshot(AgentDoc, cid, BACKGROUND_CONTEXT);
  assert.ok(String(initialAgent?.instructions).includes('fake-coder'));

  // Normal ensureAgentChange keeps frozenAcp intact
  assert.equal(await platform.threadService.ensureAgentChange(dmId), false);
  const intactAgent = await platform.harnessInstance.snapshot(AgentDoc, cid, BACKGROUND_CONTEXT);
  assert.ok(String(intactAgent?.instructions).includes('fake-coder'));

  // Simulate legacy thread before frozenAcp existed (frozenAt > 0, frozenAcp === undefined)
  await platform.harnessInstance.commit(async (tx) => {
    await configure(tx, cid, { instructions: 'stale pre-acp instructions' });
    const doc = await tx.doc(AppThread, cid);
    doc.frozenAt = Date.now() - 10_000;
    delete doc.frozenAcp;
  }, BACKGROUND_CONTEXT);

  assert.equal(await platform.threadService.ensureAgentChange(dmId), true);
  const backfilledDoc = await platform.harnessInstance.snapshot(AppThread, cid, BACKGROUND_CONTEXT);
  assert.ok(backfilledDoc?.frozenAcp?.includes('fake-coder'));
  const backfilledAgent = await platform.harnessInstance.snapshot(AgentDoc, cid, BACKGROUND_CONTEXT);
  assert.ok(String(backfilledAgent?.instructions).includes('fake-coder'));
});

test('Layer 3: ACP 直连对话 Bot 创建、流式事件、多轮复用、重置与取消（无底座大模型可用）', async () => {
  const putRes = await apiJson('PUT', '/api/acp/fake-direct', {
    name: 'Fake Direct ACP',
    description: '直连流式编程',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putRes.status, 200);

  // Create direct-chat bot without configuring any LLM provider model
  const createRes = await apiJson('POST', '/api/bots', {
    name: 'Antigravity 直连',
    acpAgentId: 'fake-direct',
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.data.acpAgentId, 'fake-direct');
  const botId: string = createRes.data.id;

  // Switching acpModel and clearing it back to empty string -> undefined
  const setModelRes = await apiJson('PATCH', `/api/bots/${encodeURIComponent(botId)}`, {
    acpModel: 'model-a',
  });
  assert.equal(setModelRes.status, 200);
  assert.equal(setModelRes.data.acpModel, 'model-a');
  const clearModelRes = await apiJson('PATCH', `/api/bots/${encodeURIComponent(botId)}`, {
    acpModel: '',
  });
  assert.equal(clearModelRes.status, 200);
  assert.equal(clearModelRes.data.acpModel, undefined);

  // Send message #1 with THINK_AND_TOOL marker
  const msg1Res = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'hello THINK_AND_TOOL',
  });
  assert.equal(msg1Res.status, 200);
  const cid: string = msg1Res.data.conversationId;
  assert.ok(cid);

  // Wait for turn #1 completion
  let threadData: any;
  for (let i = 0; i < 80; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    threadData = res.data;
    const hasReply = Array.isArray(threadData?.entries) &&
      threadData.entries.some((e: any) => e.role === 'assistant' && e.text.includes('turn=1'));
    if (hasReply && !threadData.live?.running) break;
  }

  assert.equal(threadData.live.running, false);
  const userEntry = threadData.entries.find((e: any) => e.role === 'user');
  const toolEntry = threadData.entries.find((e: any) => e.role === 'tool');
  const assistantEntries1 = threadData.entries.filter((e: any) => e.role === 'assistant');
  const thinkingEntry1 = assistantEntries1.find(
    (e: any) => typeof e.thinkingChars === 'number' && e.thinkingChars > 0,
  );
  const replyEntry1 = assistantEntries1.find((e: any) => e.text.includes('turn=1'));
  assert.equal(userEntry?.text, 'hello THINK_AND_TOOL');
  assert.equal(toolEntry?.toolName, 'read');
  assert.ok(typeof toolEntry?.textChars === 'number' && toolEntry.textChars > 0);
  const toolContentRes = await apiJson(
    'GET',
    `/api/threads/${encodeURIComponent(cid)}/entries/${encodeURIComponent(toolEntry.id)}/content`,
  );
  assert.equal(toolContentRes.status, 200);
  assert.ok(String(toolContentRes.data?.text ?? '').includes('file contents ok'));
  assert.ok(thinkingEntry1);
  assert.equal(thinkingEntry1.text, '');
  assert.equal(thinkingEntry1.replyable, undefined);
  assert.ok(typeof thinkingEntry1.thinkingChars === 'number' && thinkingEntry1.thinkingChars > 0);
  const thinkingRes = await apiJson(
    'GET',
    `/api/threads/${encodeURIComponent(cid)}/entries/${encodeURIComponent(thinkingEntry1.id)}/thinking`,
  );
  assert.equal(thinkingRes.status, 200);
  assert.equal(thinkingRes.data?.thinking, 'Thinking carefully...');
  assert.ok(replyEntry1);
  assert.ok(replyEntry1.text.includes('turn=1'));
  assert.equal(replyEntry1.replyable, true);
  assert.ok(
    threadData.entries.indexOf(thinkingEntry1) < threadData.entries.indexOf(toolEntry) &&
      threadData.entries.indexOf(toolEntry) < threadData.entries.indexOf(replyEntry1),
  );

  const docAfter1 = await platform.harnessInstance.snapshot(
    AppThread,
    conversationIdOf(cid),
    BACKGROUND_CONTEXT,
  );
  assert.ok(docAfter1?.acpSessionId?.startsWith('sess-'));

  // Send message #2 -> should reuse warm ACP session (turn=2)
  const msg2Res = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'second direct message',
  });
  assert.equal(msg2Res.status, 200);

  for (let i = 0; i < 80; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    threadData = res.data;
    const hasTurn2 = Array.isArray(threadData?.entries) &&
      threadData.entries.some((e: any) => e.role === 'assistant' && e.text.includes('turn=2'));
    if (hasTurn2 && !threadData.live?.running) break;
  }
  const assistantEntries = threadData.entries.filter((e: any) => e.role === 'assistant');
  assert.ok(assistantEntries.some((e: any) => e.text.includes('turn=2')));

  // Reset thread clears acpSessionId and starts fresh session (turn=1)
  const resetRes = await apiJson('POST', `/api/threads/${encodeURIComponent(cid)}/reset`, {});
  assert.equal(resetRes.status, 200);
  const docAfterReset = await platform.harnessInstance.snapshot(
    AppThread,
    conversationIdOf(cid),
    BACKGROUND_CONTEXT,
  );
  assert.equal(docAfterReset?.acpSessionId, undefined);

  const msg3Res = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'after reset turn',
  });
  assert.equal(msg3Res.status, 200);
  for (let i = 0; i < 80; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    threadData = res.data;
    const hasResetTurn1 = Array.isArray(threadData?.entries) &&
      threadData.entries.some((e: any) => e.role === 'assistant' && e.text.includes('after reset turn'));
    if (hasResetTurn1 && !threadData.live?.running) break;
  }
  const replyAfterReset = threadData.entries.find(
    (e: any) => e.role === 'assistant' && e.text.includes('after reset turn'),
  );
  assert.ok(replyAfterReset?.text.includes('turn=1'));

  // Test abort on in-flight SLEEP_FOR_CANCEL
  const cancelSend = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'SLEEP_FOR_CANCEL',
  });
  assert.equal(cancelSend.status, 200);
  await new Promise((r) => setTimeout(r, 120));
  const abortRes = await apiJson('POST', `/api/threads/${encodeURIComponent(cid)}/abort`, {});
  assert.equal(abortRes.status, 200);

  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    threadData = res.data;
    if (!threadData.live?.running) break;
  }
  assert.equal(threadData.live.running, false);
  assert.ok(
    threadData.entries.some((e: any) => e.role === 'note' && e.text.includes('已停止外部 ACP 智能体执行')),
  );
});
