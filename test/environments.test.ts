import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory for this test suite adhering to PI_BOT_TEST=1 isolation
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-environments-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const {
  validateEnvironmentConfig,
  loadEnvironments,
  saveEnvironments,
  getEnvironment,
  upsertEnvironment,
  deleteEnvironment,
  listEnvironments,
  expandHome,
  detectDefaultIdentityFile,
  parseLocalSshConfig,
} = await import('../src/domain/environments.js');
const { EnvironmentsPool } = await import('../src/runtime/environments-pool.js');
const { renderRemoteEnvironmentsPrompt } = await import('../src/runtime/threads.js');
const { resolveRemoteEnvironment } = await import('../src/plugins/remote-tools.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('validateEnvironmentConfig: validates valid and default remote environments', () => {
  // Valid minimal remote configuration
  assert.doesNotThrow(() =>
    validateEnvironmentConfig({
      id: 'server-01',
      name: 'Production Server',
      description: 'Main production application server',
      host: '192.168.1.50',
      user: 'deploy',
      cwd: '/var/www/app',
    }),
  );

  // Valid configuration with port and description
  assert.doesNotThrow(() =>
    validateEnvironmentConfig({
      id: 'dev-box',
      name: 'Dev Box',
      description: 'Dev machine',
      host: 'dev.internal',
      port: 2222,
      user: 'ubuntu',
      cwd: '/home/ubuntu/workspace',
    }),
  );
});

test('validateEnvironmentConfig: rejects invalid environment fields', () => {
  // Non-object
  assert.throws(() => validateEnvironmentConfig(null), /配置必须是一个对象/);
  assert.throws(() => validateEnvironmentConfig('string'), /配置必须是一个对象/);

  // Invalid ID
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'Invalid_ID!',
        name: 'Bad ID',
        host: '1.2.3.4',
        user: 'root',
        cwd: '/root',
      }),
    /环境 ID 格式不合法/,
  );
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: '-server',
        name: 'Bad ID',
        host: '1.2.3.4',
        user: 'root',
        cwd: '/root',
      }),
    /环境 ID 格式不合法/,
  );
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'a'.repeat(64),
        name: 'Too Long ID',
        host: '1.2.3.4',
        user: 'root',
        cwd: '/root',
      }),
    /环境 ID 格式不合法/,
  );

  // Missing or empty name
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'valid-id',
        name: '   ',
        host: '1.2.3.4',
        user: 'root',
        cwd: '/root',
      }),
    /环境名称 \(name\) 不能为空/,
  );

  // Missing host
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'valid-id',
        name: 'My Server',
        host: '   ',
        user: 'root',
        cwd: '/root',
      }),
    /主机地址 \(host\) 不能为空/,
  );

  // Invalid port
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'valid-id',
        name: 'My Server',
        host: '1.2.3.4',
        port: 0,
        user: 'root',
        cwd: '/root',
      }),
    /端口号 \(port\) 必须是 1 到 65535 之间的整数/,
  );
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'valid-id',
        name: 'My Server',
        host: '1.2.3.4',
        port: 70000,
        user: 'root',
        cwd: '/root',
      }),
    /端口号 \(port\) 必须是 1 到 65535 之间的整数/,
  );
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'valid-id',
        name: 'My Server',
        host: '1.2.3.4',
        port: 22.5,
        user: 'root',
        cwd: '/root',
      }),
    /端口号 \(port\) 必须是 1 到 65535 之间的整数/,
  );

  // Missing user
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'valid-id',
        name: 'My Server',
        host: '1.2.3.4',
        user: '  ',
        cwd: '/root',
      }),
    /用户名 \(user\) 不能为空/,
  );

  // Invalid cwd (relative path)
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'valid-id',
        name: 'My Server',
        host: '1.2.3.4',
        user: 'root',
        cwd: 'relative/path',
      }),
    /工作目录 \(cwd\) 必须是绝对路径/,
  );

  // Non-existent identityFile
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'valid-id',
        name: 'My Server',
        host: '1.2.3.4',
        user: 'root',
        cwd: '/root',
        identityFile: '/path/to/non_existent_key_file_987654',
      }),
    /私钥文件不存在/,
  );

  // identityFile pointing to directory
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'valid-id',
        name: 'My Server',
        host: '1.2.3.4',
        user: 'root',
        cwd: '/root',
        identityFile: data,
      }),
    /私钥文件不是普通文件/,
  );
});

test('DomainEnvironments: expands ~/ in identityFile correctly', () => {
  const expanded = expandHome('~/.ssh/id_ed25519');
  assert.equal(expanded, path.join(os.homedir(), '.ssh', 'id_ed25519'));

  const normal = expandHome('/etc/hosts');
  assert.equal(normal, '/etc/hosts');
});

test('DomainEnvironments: persistence, atomic write, 0o600 permissions, and CRUD', () => {
  // Create a real temporary identity file for testing
  const tempKeyFile = path.join(data, 'test_id_rsa');
  fs.writeFileSync(tempKeyFile, 'dummy private key', { mode: 0o600 });

  const envConfig = {
    id: 'test-box',
    name: 'Test Machine',
    description: 'Unit test sandbox machine',
    host: '10.0.0.99',
    port: 2222,
    user: 'testuser',
    cwd: '/data/app',
    identityFile: tempKeyFile,
  };

  const saved = upsertEnvironment(envConfig);
  assert.equal(saved.id, 'test-box');
  assert.equal(saved.port, 2222);

  // Check file exists and permissions
  const envYamlPath = path.join(data, 'environments.yaml');
  assert.ok(fs.existsSync(envYamlPath));
  const stat = fs.statSync(envYamlPath);
  // On unix-like systems, check 0o600 (owner rw only, 0o600 is 384 decimal)
  if (process.platform !== 'win32') {
    assert.equal(stat.mode & 0o777, 0o600);
  }

  // Load and verify
  const loaded = getEnvironment('test-box');
  assert.ok(loaded);
  assert.equal(loaded.name, 'Test Machine');
  assert.equal(loaded.host, '10.0.0.99');
  assert.equal(loaded.identityFile, tempKeyFile);

  const list = listEnvironments();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'test-box');

  // Delete
  assert.equal(deleteEnvironment('test-box'), true);
  assert.equal(getEnvironment('test-box'), undefined);
  assert.equal(deleteEnvironment('test-box'), false);
  assert.equal(listEnvironments().length, 0);
});

test('EnvironmentsPool: constructs isolated known_hosts and alias', () => {
  const pool = new EnvironmentsPool(data);
  const target = pool.buildSshTarget({
    id: 'alpha-box',
    name: 'Alpha',
    description: 'Alpha box',
    host: 'alpha.domain',
    port: 2200,
    user: 'admin',
    cwd: '/srv/alpha',
  });

  assert.equal(target.host, 'alpha.domain');
  assert.equal(target.port, 2200);
  assert.equal(target.user, 'admin');
  assert.equal(target.hostKeyAlias, 'pi-env-alpha-box');
  assert.equal(target.knownHostsFile, path.join(data, 'ssh', 'known_hosts'));

  // closeConnection safely handles unknown
  assert.doesNotThrow(() => pool.closeConnection('non-existent'));
  assert.doesNotThrow(() => pool.closeAll());
});

test('HTTP Routes: /api/environments CRUD and masking', async () => {
  // 1. Initial list should be empty
  const listRes = await app.request('/api/environments');
  assert.equal(listRes.status, 200);
  const initialList = await listRes.json();
  assert.deepEqual(initialList, []);

  // 2. PUT with invalid payload returns 400
  const badPutRes = await app.request('/api/environments/my-cluster-node', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Bad Node',
      host: 'cluster.lan',
      user: 'root',
      cwd: 'not-an-absolute-path',
    }),
  });
  assert.equal(badPutRes.status, 400);
  const badPutData = await badPutRes.json();
  assert.match(badPutData.error, /工作目录 \(cwd\) 必须是绝对路径/);

  // 3. PUT with valid payload creates environment (masked response)
  const goodPutRes = await app.request('/api/environments/my-cluster-node', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Cluster Node 1',
      description: 'Primary node',
      host: 'node1.cluster.lan',
      port: 22,
      user: 'ops',
      cwd: '/opt/cluster',
    }),
  });
  assert.equal(goodPutRes.status, 200);
  const created = await goodPutRes.json();
  assert.equal(created.id, 'my-cluster-node');
  assert.equal(created.name, 'Cluster Node 1');
  assert.equal(created.hasIdentityFile, false);
  assert.equal(created.identityFile, undefined); // Masked!

  // 4. GET list returns masked item
  const listAfterRes = await app.request('/api/environments');
  assert.equal(listAfterRes.status, 200);
  const listData = await listAfterRes.json();
  assert.equal(listData.length, 1);
  assert.equal(listData[0].id, 'my-cluster-node');
  assert.equal(listData[0].hasIdentityFile, false);
  assert.equal(listData[0].identityFile, undefined);

  // 5. DELETE unknown returns 404
  const notFoundDelete = await app.request('/api/environments/non-existent-env-id', {
    method: 'DELETE',
  });
  assert.equal(notFoundDelete.status, 404);

  // 6. DELETE existing returns 200
  const deleteRes = await app.request('/api/environments/my-cluster-node', {
    method: 'DELETE',
  });
  assert.equal(deleteRes.status, 200);
  const deleteData = await deleteRes.json();
  assert.equal(deleteData.ok, true);

  // Confirm deleted
  const finalListRes = await app.request('/api/environments');
  const finalList = await finalListRes.json();
  assert.deepEqual(finalList, []);
});

test('HTTP Routes: scan, accept, forget, and probe endpoints handle errors and 404/400/409', async () => {
  // 404 for unknown environment
  const notFoundScan = await app.request('/api/environments/ghost-machine/scan', { method: 'POST' });
  assert.equal(notFoundScan.status, 404);

  const notFoundAccept = await app.request('/api/environments/ghost-machine/accept', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lines: ['some-line'] }),
  });
  assert.equal(notFoundAccept.status, 404);

  const notFoundForget = await app.request('/api/environments/ghost-machine/forget', { method: 'POST' });
  assert.equal(notFoundForget.status, 404);

  const notFoundProbe = await app.request('/api/environments/ghost-machine/probe', { method: 'POST' });
  assert.equal(notFoundProbe.status, 404);

  // Create an environment for testing endpoint validation
  upsertEnvironment({
    id: 'unreachable-box',
    name: 'Unreachable Box',
    description: 'Sandbox for network errors',
    host: 'unreachable.example.internal',
    port: 22,
    user: 'nobody',
    cwd: '/tmp',
  });

  // accept with empty or invalid lines returns 400 invalid_lines
  const badAcceptRes = await app.request('/api/environments/unreachable-box/accept', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(badAcceptRes.status, 400);
  const badAcceptData = await badAcceptRes.json();
  assert.equal(badAcceptData.code, 'invalid_lines');

  // forget on reachable or unreachable returns 200 ok
  const forgetRes = await app.request('/api/environments/unreachable-box/forget', {
    method: 'POST',
  });
  assert.equal(forgetRes.status, 200);
  const forgetData = await forgetRes.json();
  assert.equal(forgetData.ok, true);

  // probe on unreachable host returns 400 or 409 (not 200 or 500)
  const probeRes = await app.request('/api/environments/unreachable-box/probe', {
    method: 'POST',
  });
  assert.ok(probeRes.status === 400 || probeRes.status === 409);
  const probeData = await probeRes.json();
  assert.ok(probeData.error);
});

test('parseLocalSshConfig: parses various ssh config formats and filters wildcards', () => {
  const tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ssh-config-test-'));
  const configPath = path.join(tempConfigDir, 'config');

  try {
    // 1. Non-existent file returns [] safely
    const emptyResult = parseLocalSshConfig(path.join(tempConfigDir, 'does-not-exist'));
    assert.deepEqual(emptyResult, []);

    // 2. Complex realistic SSH config with comments, tabs, case-insensitivity, quotes, wildcards
    const configContent = `
# Global configuration comment
ServerAliveInterval 60

Host dev-box
    HostName 10.0.0.1
    User ubuntu
    Port 2222
    IdentityFile ~/.ssh/custom_id_rsa

# Wildcard block should be completely ignored
Host *
    ForwardAgent no
    ServerAliveCountMax 3

Host *.internal-cloud.lan
    User devops

Host node-tab
\tHostName\t10.0.0.2
\tUSER\tadmin
\tPORT\t2202

Host my-quoted-box
    HostName "192.168.1.100"
    IdentityFile "~/.ssh/id_ed25519"
    # Multiple identity files: first wins
    IdentityFile ~/.ssh/second_key

Host fallback-alias-box
    # No HostName, should fallback to alias
    # No User, should fallback to root
    # No Port, should default to 22

Host multi-alias-1 multi-alias-2 *.skip-this
    HostName cluster.local
    User clusteruser
    Port 8022
`;
    fs.writeFileSync(configPath, configContent, 'utf-8');

    const hosts = parseLocalSshConfig(configPath);
    assert.ok(Array.isArray(hosts));
    assert.equal(hosts.length, 6);

    // dev-box
    const devBox = hosts.find((h) => h.alias === 'dev-box');
    assert.ok(devBox);
    assert.equal(devBox.host, '10.0.0.1');
    assert.equal(devBox.user, 'ubuntu');
    assert.equal(devBox.port, 2222);
    assert.equal(devBox.identityFile, '~/.ssh/custom_id_rsa');

    // node-tab
    const nodeTab = hosts.find((h) => h.alias === 'node-tab');
    assert.ok(nodeTab);
    assert.equal(nodeTab.host, '10.0.0.2');
    assert.equal(nodeTab.user, 'admin');
    assert.equal(nodeTab.port, 2202);

    // my-quoted-box
    const quotedBox = hosts.find((h) => h.alias === 'my-quoted-box');
    assert.ok(quotedBox);
    assert.equal(quotedBox.host, '192.168.1.100');
    assert.equal(quotedBox.identityFile, '~/.ssh/id_ed25519');

    // fallback-alias-box
    const fallbackBox = hosts.find((h) => h.alias === 'fallback-alias-box');
    assert.ok(fallbackBox);
    assert.equal(fallbackBox.host, 'fallback-alias-box');
    assert.equal(fallbackBox.user, 'root');
    assert.equal(fallbackBox.port, 22);

    // multi-alias
    const multi1 = hosts.find((h) => h.alias === 'multi-alias-1');
    const multi2 = hosts.find((h) => h.alias === 'multi-alias-2');
    assert.ok(multi1);
    assert.ok(multi2);
    assert.equal(multi1.host, 'cluster.local');
    assert.equal(multi2.host, 'cluster.local');
    assert.equal(multi1.port, 8022);

    // Wildcards should not exist
    assert.equal(hosts.find((h) => h.alias === '*'), undefined);
    assert.equal(hosts.find((h) => h.alias.includes('*')), undefined);
  } finally {
    fs.rmSync(tempConfigDir, { recursive: true, force: true });
  }
});

test('detectDefaultIdentityFile: detects default keys with ed25519 -> rsa -> ecdsa priority', () => {
  const tempSshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ssh-key-test-'));

  try {
    // 1. Empty directory -> undefined
    assert.equal(detectDefaultIdentityFile(tempSshDir), undefined);

    // 2. Only id_ecdsa exists
    fs.writeFileSync(path.join(tempSshDir, 'id_ecdsa'), 'mock-ecdsa-key');
    assert.equal(detectDefaultIdentityFile(tempSshDir), '~/.ssh/id_ecdsa');

    // 3. id_rsa added -> id_rsa has higher priority than id_ecdsa
    fs.writeFileSync(path.join(tempSshDir, 'id_rsa'), 'mock-rsa-key');
    assert.equal(detectDefaultIdentityFile(tempSshDir), '~/.ssh/id_rsa');

    // 4. id_ed25519 added -> highest priority
    fs.writeFileSync(path.join(tempSshDir, 'id_ed25519'), 'mock-ed25519-key');
    assert.equal(detectDefaultIdentityFile(tempSshDir), '~/.ssh/id_ed25519');

    // 5. If it is a directory instead of file, it should be ignored
    const subDir = path.join(tempSshDir, 'sub-test');
    fs.mkdirSync(subDir);
    fs.mkdirSync(path.join(subDir, 'id_ed25519'));
    assert.equal(detectDefaultIdentityFile(subDir), undefined);
  } finally {
    fs.rmSync(tempSshDir, { recursive: true, force: true });
  }
});

test('RemoteEnvironment enabled status: defaults to true, validates, filters prompt, blocks execution and probe', async () => {
  // 1. Validation of enabled field
  assert.throws(
    () =>
      validateEnvironmentConfig({
        id: 'bad-enabled',
        name: 'Bad Enabled',
        host: '1.2.3.4',
        user: 'root',
        cwd: '/root',
        enabled: 'not-a-boolean' as any,
      }),
    /机器启用状态 \(enabled\) 必须是布尔值/,
  );

  // 2. Upsert defaults enabled to true
  const enabledEnv = upsertEnvironment({
    id: 'active-machine',
    name: 'Active Machine',
    description: 'Running tasks',
    host: '10.0.0.10',
    port: 22,
    user: 'ubuntu',
    cwd: '/home/ubuntu',
  });
  assert.equal(enabledEnv.enabled, true);

  // 3. Upsert with enabled: false
  const disabledEnv = upsertEnvironment({
    id: 'dormant-machine',
    name: 'Dormant Machine',
    description: 'Powered off standby machine',
    host: '10.0.0.20',
    port: 22,
    user: 'root',
    cwd: '/root',
    enabled: false,
  });
  assert.equal(disabledEnv.enabled, false);

  // 4. renderRemoteEnvironmentsPrompt filters out dormant machine
  const prompt = renderRemoteEnvironmentsPrompt({
    'active-machine': enabledEnv,
    'dormant-machine': disabledEnv,
  });
  assert.match(prompt, /active-machine/);
  assert.doesNotMatch(prompt, /dormant-machine/);

  // If all are disabled, prompt returns empty string
  const promptAllDisabled = renderRemoteEnvironmentsPrompt({
    'dormant-machine': disabledEnv,
  });
  assert.equal(promptAllDisabled, '');

  // 5. Execution refusal: resolveRemoteEnvironment throws when disabled
  assert.throws(
    () => resolveRemoteEnvironment('dormant-machine'),
    /远程机器环境 "dormant-machine" 已停用/,
  );

  // 6. Pool getOrCreateConnection throws when disabled
  const pool = new EnvironmentsPool(data);
  assert.throws(
    () => pool.getOrCreateConnection(disabledEnv),
    /远程机器环境 "dormant-machine" 已停用/,
  );

  // 7. HTTP Probe refusal on disabled machine returns 400 environment_disabled
  const disabledProbeRes = await app.request('/api/environments/dormant-machine/probe', {
    method: 'POST',
  });
  assert.equal(disabledProbeRes.status, 400);
  const disabledProbeData = await disabledProbeRes.json();
  assert.equal(disabledProbeData.code, 'environment_disabled');
  assert.match(disabledProbeData.error, /已停用/);
});

test('HTTP Routes: GET /api/environments/ssh-config returns host list and default key', async () => {
  const res = await app.request('/api/environments/ssh-config');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(Array.isArray(data.hosts));
  // defaultIdentityFile can be string or undefined
  if (data.defaultIdentityFile !== undefined) {
    assert.equal(typeof data.defaultIdentityFile, 'string');
    assert.ok(data.defaultIdentityFile.startsWith('~/.ssh/'));
  }
});
