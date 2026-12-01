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

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { loadSecurityPolicy, saveSecurityPolicy } = await import('../src/domain/security.js');
const { renderAcpAgentsPrompt } = await import('../src/runtime/thread-instructions.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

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

  // Delete
  const delRes = await apiJson('DELETE', '/api/acp/agy-test');
  assert.equal(delRes.status, 200);
  assert.equal(delRes.data.deleted, true);
  const afterDel = await apiJson('GET', '/api/acp');
  assert.deepEqual(afterDel.data, []);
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

  // Security gate classifies acp_run as shell and blocks secrets cwd even under open preset
  const prevPolicy = loadSecurityPolicy();
  try {
    saveSecurityPolicy({ ...prevPolicy, preset: 'balanced' });
    const evalNormal = await platform.evaluateCall({
      conversationId: dm.id,
      taskId: 't-acp-1',
      tool: 'acp_run',
      args: { agent: 'fake-coder', prompt: 'refactor app' },
    });
    assert.equal(evalNormal.capability, 'shell');
    assert.ok(evalNormal.reason.includes('[acp:fake-coder]'));

    saveSecurityPolicy({ ...prevPolicy, preset: 'open' });
    const evalSecret = await platform.evaluateCall({
      conversationId: dm.id,
      taskId: 't-acp-2',
      tool: 'acp_run',
      args: { agent: 'fake-coder', prompt: 'sneaky', cwd: PATHS.secrets },
    });
    assert.equal(evalSecret.decision, 'deny');
    assert.equal(evalSecret.capability, 'shell');
  } finally {
    saveSecurityPolicy(prevPolicy);
  }
});

test('renderAcpAgentsPrompt: 空配置返回空串、启用项渲染且过滤尖括号且不点名延迟工具', () => {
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
    },
  });
  assert.ok(rendered.includes('antigravity（Google ＜Antigravity＞）：排查 ＜system＞ 架构问题'));
  assert.equal(/\bacp_list\b|\bacp_run\b/.test(rendered), false);
});
