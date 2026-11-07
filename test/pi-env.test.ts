import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

// Isolated temporary data directory for this test suite adhering to PI_BOT_TEST=1 isolation
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-pi-env-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { validateExecutionConfig } = await import('../src/domain/store.js');
const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('validateExecutionConfig: validates local and valid ssh config', () => {
  // Undefined or local transport passes
  assert.doesNotThrow(() => validateExecutionConfig(undefined));
  assert.doesNotThrow(() => validateExecutionConfig({ transport: 'local' }));

  // Valid SSH configuration
  assert.doesNotThrow(() =>
    validateExecutionConfig({
      transport: 'ssh',
      ssh: {
        host: '192.168.1.100',
        port: 22,
        user: 'root',
        cwd: '/var/www/project',
      },
    }),
  );
});

test('validateExecutionConfig: rejects invalid ssh config', () => {
  // Missing ssh block
  assert.throws(
    () => validateExecutionConfig({ transport: 'ssh' }),
    /配置了 SSH 运行环境，但缺少 SSH 连接参数/,
  );

  // Missing host
  assert.throws(
    () =>
      validateExecutionConfig({
        transport: 'ssh',
        ssh: { host: '   ', cwd: '/var/www' },
      }),
    /SSH 主机地址 \(host\) 不能为空/,
  );

  // Missing or non-absolute cwd
  assert.throws(
    () =>
      validateExecutionConfig({
        transport: 'ssh',
        ssh: { host: 'example.com', cwd: 'relative/path' },
      }),
    /远端工作目录 \(cwd\) 必须是绝对路径/,
  );

  // Invalid port
  assert.throws(
    () =>
      validateExecutionConfig({
        transport: 'ssh',
        ssh: { host: 'example.com', cwd: '/workspace', port: 0 },
      }),
    /SSH 端口号必须是 1 到 65535 之间的整数/,
  );

  assert.throws(
    () =>
      validateExecutionConfig({
        transport: 'ssh',
        ssh: { host: 'example.com', cwd: '/workspace', port: 70000 },
      }),
    /SSH 端口号必须是 1 到 65535 之间的整数/,
  );

  // Non-existent identity file
  assert.throws(
    () =>
      validateExecutionConfig({
        transport: 'ssh',
        ssh: {
          host: 'example.com',
          cwd: '/workspace',
          identityFile: '/path/to/non_existent_key_12345',
        },
      }),
    /私钥文件不存在/,
  );
});

test('DomainStore: persists and retrieves execution config', () => {
  const botId = 'bot-env-test';
  const created = platform.store.saveBot({
    id: botId,
    name: 'Env Test Bot',
    title: 'Testing pi-env',
    avatar: { shape: 'squircle', color: '#10b981' },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    execution: {
      transport: 'ssh',
      ssh: {
        host: 'my-remote-box',
        port: 2222,
        user: 'ubuntu',
        cwd: '/home/ubuntu/app',
      },
    },
  });

  assert.equal(created.execution?.transport, 'ssh');
  assert.equal(created.execution?.ssh?.host, 'my-remote-box');
  assert.equal(created.execution?.ssh?.port, 2222);

  const loaded = platform.store.requireBot(botId);
  assert.ok(loaded.execution);
  assert.equal(loaded.execution.transport, 'ssh');
  assert.equal(loaded.execution.ssh?.host, 'my-remote-box');
  assert.equal(loaded.execution.ssh?.cwd, '/home/ubuntu/app');
});

test('Platform: buildSshTarget constructs isolated known_hosts and alias', () => {
  const bot = platform.store.requireBot('bot-env-test');
  const target = platform.buildSshTarget(bot);

  assert.equal(target.host, 'my-remote-box');
  assert.equal(target.port, 2222);
  assert.equal(target.user, 'ubuntu');
  assert.equal(target.hostKeyAlias, `pi-env-${bot.id}`);
  assert.equal(target.knownHostsFile, path.join(data, 'ssh', 'known_hosts'));
});

test('Platform: closeSshConnection handles non-existent and cleanup safely', () => {
  assert.doesNotThrow(() => platform.closeSshConnection('non-existent-bot'));
});

test('HTTP Routes: /api/bots/:id/execution routes parameter and existence validation', async () => {
  // 404 for unknown bot
  const notFoundRes = await app.request('/api/bots/unknown-bot-id/execution/scan', {
    method: 'POST',
  });
  assert.equal(notFoundRes.status, 404);

  // 400 for accept without lines
  const acceptRes = await app.request('/api/bots/bot-env-test/execution/accept', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(acceptRes.status, 400);
  const acceptData = await acceptRes.json();
  assert.equal(acceptData.code, 'invalid_lines');

  // forget returns 200 ok
  const forgetRes = await app.request('/api/bots/bot-env-test/execution/forget', {
    method: 'POST',
  });
  assert.equal(forgetRes.status, 200);
  const forgetData = await forgetRes.json();
  assert.equal(forgetData.ok, true);
});

test('HTTP Routes: PATCH /api/bots/:id updates and validates execution config', async () => {
  // Reject invalid cwd (relative path)
  const badPatchRes = await app.request('/api/bots/bot-env-test', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      execution: {
        transport: 'ssh',
        ssh: {
          host: '10.0.0.1',
          cwd: 'not-absolute-path',
        },
      },
    }),
  });
  assert.equal(badPatchRes.status, 400);
  const badData = await badPatchRes.json();
  assert.match(badData.error, /远端工作目录 \(cwd\) 必须是绝对路径/);

  // Accept valid execution config
  const goodPatchRes = await app.request('/api/bots/bot-env-test', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      execution: {
        transport: 'ssh',
        ssh: {
          host: '10.0.0.1',
          port: 22,
          cwd: '/var/app/deploy',
        },
      },
    }),
  });
  assert.equal(goodPatchRes.status, 200);
  const goodData = await goodPatchRes.json();
  assert.equal(goodData.execution.transport, 'ssh');
  assert.equal(goodData.execution.ssh.host, '10.0.0.1');
  assert.equal(goodData.execution.ssh.cwd, '/var/app/deploy');

  // Detach / Switch back to local
  const resetRes = await app.request('/api/bots/bot-env-test', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      execution: { transport: 'local' },
    }),
  });
  assert.equal(resetRes.status, 200);
  const resetData = await resetRes.json();
  assert.equal(resetData.execution.transport, 'local');
});

test('HTTP Routes: probe returns 409 host_key_unknown or 400 when host uncontactable/untrusted', async () => {
  const probeRes = await app.request('/api/bots/bot-env-test/execution/probe', {
    method: 'POST',
  });
  // Since my-remote-box cannot be connected to without real ssh, it should return 400 or 409 (not 200 or 500)
  assert.ok(probeRes.status === 400 || probeRes.status === 409);
  const data = await probeRes.json();
  assert.ok(data.error);
});

test('HTTP Routes: deleting bot cleans up ssh connection safely', async () => {
  const deleteRes = await app.request('/api/bots/bot-env-test', {
    method: 'DELETE',
  });
  assert.equal(deleteRes.status, 200);
  const data = await deleteRes.json();
  assert.equal(data.ok, true);
  assert.equal(platform.store.getBot('bot-env-test'), undefined);
});

test('No silent fallbacks: ssh transport without ssh block throws loudly', () => {
  const invalidBot = {
    id: 'broken-ssh-bot',
    name: 'Broken SSH Bot',
    title: 'Broken',
    avatar: { shape: 'squircle' as const, color: '#10b981' },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    execution: { transport: 'ssh' as const },
  };

  assert.throws(
    () => validateExecutionConfig(invalidBot.execution),
    /配置了 SSH 运行环境，但缺少 SSH 连接参数/,
  );
});
