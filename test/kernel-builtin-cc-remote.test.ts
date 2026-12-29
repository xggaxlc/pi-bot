import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-builtin-cc-remote-'));
const homeDir = path.join(testRoot, 'home');
const dataDir = path.join(testRoot, 'data');
const acpPath = path.join(dataDir, 'acp.json');
fs.mkdirSync(homeDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

const prevEnv = {
  HOME: process.env.HOME,
  PI_BOT_DATA: process.env.PI_BOT_DATA,
  PI_BOT_PORT: process.env.PI_BOT_PORT,
  PI_MODELS_PATH: process.env.PI_MODELS_PATH,
  PI_ACP_CONFIG_PATH: process.env.PI_ACP_CONFIG_PATH,
};
process.env.HOME = homeDir;
process.env.PI_BOT_DATA = dataDir;
delete process.env.PI_BOT_PORT;
delete process.env.PI_MODELS_PATH;
process.env.PI_ACP_CONFIG_PATH = acpPath;

const { PluginKernel, builtinKernelPluginsDir } = await import('../src/kernel/index.js');
const {
  AcpConfigValidationError,
  findBotsBoundToAcpAgent,
  formatBoundAcpBotsError,
  isValidAcpAgentId,
  loadAcpConfig,
  saveAcpConfig,
} = await import('../src/domain/acp-config.js');
const { listAcpAgentsStatus, removeAcpAgent, upsertAcpAgent } = await import('../src/runtime/acp-manager.js');
const { getAcpAgentConfigRevision, runAcpAgentCommand } = await import('../src/runtime/acp/agent-command-runner.js');
const { discoverPluginDataTargets } = await import('../src/cli/upgrade-backup.js');
const { detectHostPlatform } = await import('../kernel-plugins/cc-remote/server/platform.js');
const { CcRemoteInstaller } = await import('../kernel-plugins/cc-remote/server/installer.js');
const { CcRemoteService } = await import('../kernel-plugins/cc-remote/server/service.js');
const { createCcRemoteApi } = await import('../kernel-plugins/cc-remote/server/routes.js');
const { redactOutput } = await import('../kernel-plugins/cc-remote/server/sanitize.js');

const TEST_PAYLOAD = Buffer.from('#!/bin/sh\necho "fake cc-remote v0.2.1"\n', 'utf8');
const TEST_SHA256 = crypto.createHash('sha256').update(TEST_PAYLOAD).digest('hex');

function sha256Of(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function listTmpFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTmpFiles(full));
    else if (entry.name.endsWith('.tmp')) out.push(full);
  }
  return out;
}

interface FakeDoctorPlan {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  spawnError?: NodeJS.ErrnoException;
  hang?: boolean;
}

function createTestAcpBinding(bots: Array<{ id: string; name: string; acpAgentId?: string }>) {
  return {
    getAgent: (id: string) => listAcpAgentsStatus(acpPath).find((a) => a.id === id),
    getAgentRevision: (id: string) => getAcpAgentConfigRevision(id),
    runAgentCommand: (input: any) => runAcpAgentCommand(input),
    upsertAgent: (id: string, input: any) => {
      if (!isValidAcpAgentId(id)) {
        throw new AcpConfigValidationError('invalid agent id');
      }
      return upsertAcpAgent(id, input, acpPath);
    },
    removeAgent: async (id: string) => {
      const bound = findBotsBoundToAcpAgent(bots, id);
      if (bound.length > 0) {
        return {
          ok: false as const,
          code: 'bound_by_bots' as const,
          error: formatBoundAcpBotsError(id, bound),
          bots: bound,
        };
      }
      const deleted = await removeAcpAgent(id, acpPath);
      return { ok: true as const, deleted };
    },
  };
}

function makeTestAssets(osName: 'linux' | 'darwin', archName: 'x64' | 'arm64', sha256 = TEST_SHA256) {
  const assetName = `cc-remote-${osName}-${archName}`;
  return {
    [`${osName}-${archName}`]: {
      os: osName,
      arch: archName,
      assetName,
      binaryName: 'cc-remote',
      sha256,
      expectedBytes: TEST_PAYLOAD.byteLength,
    },
  };
}

test.after(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('darwin Rosetta detection maps x64 to arm64 when sysctl.proc_translated is 1', () => {
  const rosetta = detectHostPlatform({
    platform: 'darwin',
    arch: 'x64',
    runSysctl: () => '1\n',
  });
  assert.equal(rosetta.os, 'darwin');
  assert.equal(rosetta.arch, 'arm64');
  assert.equal(rosetta.translatedFromRosetta, true);
  assert.equal(rosetta.assetName, 'cc-remote-darwin-arm64');

  const nativeIntel = detectHostPlatform({
    platform: 'darwin',
    arch: 'x64',
    runSysctl: () => '0\n',
  });
  assert.equal(nativeIntel.arch, 'x64');
  assert.equal(nativeIntel.translatedFromRosetta, false);
  assert.equal(nativeIntel.assetName, 'cc-remote-darwin-x64');
});

test('built-in cc-remote plugin: default disabled, enable does not download or write acp.json, survives reload/disable, client bundle compiles', async (t) => {
  const kRoot = path.join(testRoot, 'kernel-instance');
  fs.mkdirSync(kRoot, { recursive: true });
  const kernel = new PluginKernel({
    builtinPluginsDir: builtinKernelPluginsDir(),
    pluginsDir: path.join(kRoot, 'user-plugins'),
    dataDir: path.join(kRoot, 'plugin-data'),
    dbFile: path.join(kRoot, 'kernel-plugins.db'),
  });
  kernel.acp.bindAgents(createTestAcpBinding([]));
  t.after(async () => {
    await kernel.stop();
  });

  await kernel.start();

  const discovered = kernel.getPlugin('cc-remote');
  assert.ok(discovered, 'cc-remote built-in plugin must be discovered');
  assert.equal(discovered.enabled, false, 'defaultEnabled: false must keep cc-remote disabled on first discovery');
  assert.equal(discovered.status, 'disabled');
  assert.equal(fs.existsSync(acpPath), false);

  await kernel.updatePluginState('cc-remote', { enabled: true });
  assert.equal(kernel.getPlugin('cc-remote')?.status, 'active');
  assert.equal(fs.existsSync(acpPath), false, 'enabling must not write acp.json');
  assert.equal(
    fs.existsSync(path.join(kRoot, 'plugin-data', 'cc-remote', 'bin')),
    false,
    'enabling must not download binary',
  );

  // Client bundle builds cleanly.
  const bundle = await kernel.getClientBundle('cc-remote');
  assert.ok(bundle && bundle.code.length > 100, 'cc-remote client bundle must compile');

  // Seed acp.json entry; disabling and reloading must leave it untouched.
  saveAcpConfig({
    acpAgents: {
      'cc-remote': {
        name: 'My Remote',
        command: '/usr/local/bin/cc-remote',
        args: ['--host', 'devbox'],
        permissionMode: 'workspace_edits',
        enabled: true,
      },
    },
  }, acpPath);

  await kernel.reloadPlugin('cc-remote');
  await kernel.updatePluginState('cc-remote', { enabled: false });
  assert.equal(loadAcpConfig(acpPath).acpAgents?.['cc-remote']?.name, 'My Remote');
  assert.equal(loadAcpConfig(acpPath).acpAgents?.['cc-remote']?.enabled, true);
});

test('installer: success, hash mismatch, interrupted stream, cancel, concurrent guard leave old binary intact and zero .tmp leftovers', async (t) => {
  const instData = path.join(testRoot, 'installer-data');
  fs.mkdirSync(instData, { recursive: true });
  const osName: 'linux' | 'darwin' = process.platform === 'darwin' ? 'darwin' : 'linux';
  const archName: 'x64' | 'arm64' = process.arch === 'arm64' ? 'arm64' : 'x64';
  const assets = makeTestAssets(osName, archName);
  const platform = detectHostPlatform({ platform: osName, arch: archName, assets, runSysctl: () => '0' });

  let mode: 'ok' | 'bad_hash' | 'interrupt' | 'slow' = 'ok';
  let slowChunkGate: (() => void) | undefined;
  const server = http.createServer((req, res) => {
    if (mode === 'ok') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': TEST_PAYLOAD.byteLength });
      res.end(TEST_PAYLOAD);
      return;
    }
    if (mode === 'bad_hash') {
      const bad = Buffer.from('corrupted binary bytes!');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bad.byteLength });
      res.end(bad);
      return;
    }
    if (mode === 'interrupt') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 1024 });
      res.write('partial-bytes');
      setTimeout(() => req.socket.destroy(), 20);
      return;
    }
    // slow mode for cancel + concurrency
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': TEST_PAYLOAD.byteLength });
    res.write(TEST_PAYLOAD.subarray(0, 10));
    const timer = setTimeout(() => {
      if (!res.destroyed) res.end(TEST_PAYLOAD.subarray(10));
    }, 5_000);
    slowChunkGate = () => {
      clearTimeout(timer);
      if (!res.destroyed) res.end(TEST_PAYLOAD.subarray(10));
    };
    res.on('close', () => clearTimeout(timer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const installer = new CcRemoteInstaller({
    dataDir: instData,
    platform,
    baseUrl,
    assets,
    downloadTimeoutMs: 10_000,
  });

  // 1. Happy path install
  const okStart = installer.startInstall();
  assert.equal(okStart.ok, true);
  await installer.waitForIdle();
  assert.equal(installer.getJobState().phase, 'installed');
  const installed = installer.getPinnedInstalled();
  assert.ok(installed);
  assert.equal(installed.exists, true);
  assert.equal(installed.executable, true);
  assert.equal(installed.sha256, TEST_SHA256);
  assert.equal(sha256Of(installed.binaryPath), TEST_SHA256);
  assert.deepEqual(listTmpFiles(instData), []);

  // Verify plugin-data/cc-remote/bin/** is NOT picked up by daily/upgrade backup discovery.
  const backupDataRoot = path.join(testRoot, 'backup-check');
  fs.mkdirSync(path.join(backupDataRoot, 'plugin-data', 'cc-remote', 'bin', 'v0.2.1-beansmile.2'), { recursive: true });
  fs.writeFileSync(path.join(backupDataRoot, 'plugin-data', 'cc-remote', 'bin', 'v0.2.1-beansmile.2', 'cc-remote'), TEST_PAYLOAD);
  fs.writeFileSync(path.join(backupDataRoot, 'plugin-data', 'cc-remote', 'bin', 'v0.2.1-beansmile.2', 'install.json'), '{}');
  assert.deepEqual(discoverPluginDataTargets(backupDataRoot), []);

  // 2. Hash mismatch preserves previous binary and leaves no .tmp files
  mode = 'bad_hash';
  assert.equal(installer.startInstall().ok, true);
  await installer.waitForIdle();
  assert.equal(installer.getJobState().phase, 'error');
  assert.match(installer.getJobState().error ?? '', /SHA-256/);
  assert.equal(sha256Of(installed.binaryPath), TEST_SHA256);
  assert.deepEqual(listTmpFiles(instData), []);

  // 3. Interrupted stream preserves previous binary and leaves no .tmp files
  mode = 'interrupt';
  assert.equal(installer.startInstall().ok, true);
  await installer.waitForIdle();
  assert.equal(installer.getJobState().phase, 'error');
  assert.equal(sha256Of(installed.binaryPath), TEST_SHA256);
  assert.deepEqual(listTmpFiles(instData), []);

  // 4. Concurrent install refused while active; cancel cleans temp file & keeps old binary
  mode = 'slow';
  const slow1 = installer.startInstall();
  assert.equal(slow1.ok, true);
  const slow2 = installer.startInstall();
  assert.equal(slow2.ok, false);
  if (!slow2.ok) assert.equal(slow2.code, 'already_installing');
  const cancelled = installer.cancelInstall();
  assert.equal(cancelled.cancelled, true);
  await installer.waitForIdle();
  slowChunkGate?.();
  assert.equal(installer.getJobState().phase, 'cancelled');
  assert.equal(sha256Of(installed.binaryPath), TEST_SHA256);
  assert.deepEqual(listTmpFiles(instData), []);
});

test('config, doctor gate, field preservation, env clearing, malicious host rejection, bound-bot removal, binary delete guard, and health warnings', async () => {
  const svcData = path.join(testRoot, 'service-data');
  fs.mkdirSync(svcData, { recursive: true });
  const osName: 'linux' | 'darwin' = process.platform === 'darwin' ? 'darwin' : 'linux';
  const archName: 'x64' | 'arm64' = process.arch === 'arm64' ? 'arm64' : 'x64';
  const assets = makeTestAssets(osName, archName);
  const platform = detectHostPlatform({ platform: osName, arch: archName, assets, runSysctl: () => '0' });

  // Place a valid managed binary directly so we can test doctor/config/health independently.
  const binDir = path.join(svcData, 'bin', 'v0.2.1-beansmile.2');
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'cc-remote');
  fs.writeFileSync(binPath, TEST_PAYLOAD, { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, 'install.json'),
    JSON.stringify({
      version: 'v0.2.1-beansmile.2',
      os: osName,
      arch: archName,
      assetName: `cc-remote-${osName}-${archName}`,
      binaryName: 'cc-remote',
      sha256: TEST_SHA256,
      sizeBytes: TEST_PAYLOAD.byteLength,
      installedAt: Date.now(),
    }),
  );

  // Reset acp.json
  fs.rmSync(acpPath, { force: true });

  const bots: Array<{ id: string; name: string; acpAgentId?: string }> = [];
  let spawnCalls = 0;
  let lastRunInput: any;
  let lastSpawnArgs: readonly string[] | undefined;
  const allSpawnArgs: Array<readonly string[]> = [];
  let nextDoctor: FakeDoctorPlan = { stdout: 'cc-remote 0.2.1\nok\n', exitCode: 0 };

  const binding = createTestAcpBinding(bots);
  const service = new CcRemoteService({
    dataDir: svcData,
    pluginVersion: '0.1.0',
    acp: {
      getAgent: (id) => binding.getAgent(id),
      getAgentRevision: (id) => binding.getAgentRevision(id),
      upsertAgent: (params) => binding.upsertAgent(params.id, params.input),
      removeAgent: (params) => binding.removeAgent(params.id),
      runAgentCommand: async (input) => {
        spawnCalls += 1;
        const args = input.args ?? [];
        allSpawnArgs.push(args);
        if (args.includes('doctor')) lastSpawnArgs = args;
        lastRunInput = input;
        if (nextDoctor.spawnError) {
          return {
            exitCode: null,
            signal: null,
            timedOut: false,
            spawnError: { code: nextDoctor.spawnError.code, message: nextDoctor.spawnError.message },
            stdout: '',
            stderr: '',
            durationMs: 1,
          };
        }
        if (nextDoctor.hang) {
          return { exitCode: null, signal: null, timedOut: true, stdout: '', stderr: '', durationMs: 50 };
        }
        return {
          exitCode: nextDoctor.exitCode ?? 0,
          signal: null,
          timedOut: false,
          stdout: nextDoctor.stdout ?? '',
          stderr: nextDoctor.stderr ?? '',
          durationMs: 1,
        };
      },
    },
    platform,
    assets,
    doctorTimeoutMs: 250,
  });
  const api = new Hono();
  api.route('/api/p/cc-remote', createCcRemoteApi(service));

  // 1. Malicious host values rejected with 400 and never spawned.
  for (const badHost of ['-oProxyCommand=id', 'dev box', 'host\nid', 'host\r\nid', ' devbox', '']) {
    const res = await api.request('http://localhost/api/p/cc-remote/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: badHost, source: 'managed' }),
    });
    assert.equal(res.status, 400, `expected 400 for host=${JSON.stringify(badHost)}`);
  }
  assert.equal(spawnCalls, 0);

  // 2. Doctor failure leaves acp.json completely unchanged (non-existent here).
  nextDoctor = { stderr: 'ssh: connect to host bad port 22: Connection refused\n', exitCode: 1 };
  const failCreate = await api.request('http://localhost/api/p/cc-remote/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: 'devbox', source: 'managed' }),
  });
  assert.equal(failCreate.status, 422);
  const failJson = (await failCreate.json()) as { doctor: { category: string } };
  assert.equal(failJson.doctor.category, 'ssh_failed');
  assert.equal(fs.existsSync(acpPath), false);

  // 3. Doctor success creates cc-remote with follow_policy and CC_REMOTE_SSH.
  nextDoctor = {
    stdout: 'cc-remote 0.2.1\nBearer sk-ant-secret1234567890abcdef\nok\n',
    exitCode: 0,
  };
  const okCreate = await api.request('http://localhost/api/p/cc-remote/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      host: 'devbox',
      source: 'managed',
      sshCommandAction: 'set',
      sshCommand: 'ssh -p 2222',
    }),
  });
  assert.equal(okCreate.status, 200);
  const okJson = (await okCreate.json()) as { doctor: { output: string }; agent: { envKeys: string[] } };
  assert.equal(okJson.doctor.output.includes('sk-ant-secret1234567890abcdef'), false, 'doctor output must be redacted');
  assert.equal(okJson.doctor.output.includes('[已脱敏]'), true);
  assert.deepEqual(lastSpawnArgs, ['--host', 'devbox', 'doctor']);
  assert.deepEqual(allSpawnArgs.slice(-2), [['--host', 'devbox', 'doctor'], ['--host', 'devbox', '--cli', 'auth', 'status']]);
  assert.equal(lastRunInput?.env?.set?.CC_REMOTE_SSH, 'ssh -p 2222');

  const createdCfg = loadAcpConfig(acpPath).acpAgents?.['cc-remote'];
  assert.ok(createdCfg);
  assert.equal(createdCfg.command, binPath);
  assert.deepEqual(createdCfg.args, ['--host', 'devbox']);
  assert.equal(createdCfg.permissionMode, 'follow_policy');
  assert.equal(createdCfg.env?.CC_REMOTE_SSH, 'ssh -p 2222');

  // 4. Deleting managed binary while acp.json points to it is refused (409).
  const delInUse = await api.request('http://localhost/api/p/cc-remote/binary', { method: 'DELETE' });
  assert.equal(delInUse.status, 409);

  // 5. Updating existing entry preserves ALL unrelated fields, other args, and other env keys.
  saveAcpConfig({
    acpAgents: {
      'cc-remote': {
        name: 'Custom CC Remote Name',
        description: 'My custom remote desc',
        command: '/old/path/cc-remote',
        args: ['--host', 'devbox', '--extra-flag', 'val'],
        env: { CC_REMOTE_SSH: 'ssh -p 2222', CUSTOM_KEEP: 'keep-me' },
        cwd: '/tmp/custom-cwd',
        defaultModel: 'claude-sonnet-4',
        defaultThinkingLevel: 'high',
        permissionMode: 'workspace_edits',
        timeoutSec: 900,
        enabled: false,
      },
    },
  }, acpPath);
  const snapshotBeforeFail = fs.readFileSync(acpPath, 'utf8');

  // Doctor failure on existing entry must leave acp.json byte-for-byte unchanged.
  nextDoctor = { stderr: 'cc-remote: remote claude is older than 2.1.248. Run `claude update`', exitCode: 1 };
  const failUpdate = await api.request('http://localhost/api/p/cc-remote/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: 'newhost', source: 'managed', sshCommandAction: 'keep' }),
  });
  assert.equal(failUpdate.status, 422);
  assert.equal((await failUpdate.json() as any).doctor.category, 'claude_outdated');
  assert.equal(fs.readFileSync(acpPath, 'utf8'), snapshotBeforeFail);

  // Doctor success with sshCommandAction: 'keep' preserves CC_REMOTE_SSH and all retained fields.
  nextDoctor = { stdout: 'ok\n', exitCode: 0 };
  const keepUpdate = await api.request('http://localhost/api/p/cc-remote/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: 'newhost', source: 'managed', sshCommandAction: 'keep' }),
  });
  assert.equal(keepUpdate.status, 200);
  const keepJson = (await keepUpdate.json()) as { doctor: Record<string, unknown> };
  assert.equal('sshCommandKeepNote' in keepJson.doctor, false);
  let after = loadAcpConfig(acpPath).acpAgents?.['cc-remote'];
  assert.ok(after);
  assert.equal(after.name, 'Custom CC Remote Name');
  assert.equal(after.description, 'My custom remote desc');
  assert.equal(after.command, binPath);
  assert.deepEqual(after.args, ['--host', 'newhost', '--extra-flag', 'val']);
  assert.equal(after.env?.CC_REMOTE_SSH, 'ssh -p 2222');
  assert.equal(after.env?.CUSTOM_KEEP, 'keep-me');
  assert.equal(after.cwd, '/tmp/custom-cwd');
  assert.equal(after.defaultModel, 'claude-sonnet-4');
  assert.equal(after.defaultThinkingLevel, 'high');
  assert.equal(after.permissionMode, 'workspace_edits');
  assert.equal(after.timeoutSec, 900);
  assert.equal(after.enabled, false);

  // Clearing sshCommand truly deletes CC_REMOTE_SSH while keeping CUSTOM_KEEP and other fields.
  const clearUpdate = await api.request('http://localhost/api/p/cc-remote/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: 'newhost2', source: 'managed', sshCommandAction: 'clear' }),
  });
  assert.equal(clearUpdate.status, 200);
  after = loadAcpConfig(acpPath).acpAgents?.['cc-remote'];
  assert.ok(after);
  assert.equal('CC_REMOTE_SSH' in (after.env ?? {}), false, 'CC_REMOTE_SSH must be deleted');
  assert.equal(after.env?.CUSTOM_KEEP, 'keep-me');
  assert.deepEqual(after.args, ['--host', 'newhost2', '--extra-flag', 'val']);

  // Doctor classification checks: claude_missing, binary_missing, timeout.
  nextDoctor = { stderr: 'cc-remote: could not run claude on devbox', exitCode: 1 };
  const docClaudeMissing = await service.runDoctor({ host: 'devbox', source: 'managed' });
  assert.equal(docClaudeMissing.ok, true);
  if (docClaudeMissing.ok) assert.equal(docClaudeMissing.doctor.category, 'claude_missing');

  nextDoctor = { spawnError: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) };
  const docMissingBin = await service.runDoctor({ host: 'devbox', source: 'custom', customCommand: '/nonexistent/cc-remote' });
  assert.equal(docMissingBin.ok, true);
  if (docMissingBin.ok) assert.equal(docMissingBin.doctor.category, 'binary_missing');

  nextDoctor = { hang: true };
  const docTimeout = await service.runDoctor({ host: 'devbox', source: 'managed' });
  assert.equal(docTimeout.ok, true);
  if (docTimeout.ok) {
    assert.equal(docTimeout.doctor.timedOut, true);
    assert.equal(docTimeout.doctor.category, 'timeout');
  }

  // 6. Removing engine refused when bound by a Bot; succeeds once unbound.
  bots.push({ id: 'bot-a', name: '远程编码员', acpAgentId: 'cc-remote' });
  const removeBlocked = await api.request('http://localhost/api/p/cc-remote/agent', { method: 'DELETE' });
  assert.equal(removeBlocked.status, 409);
  const removeBlockedJson = (await removeBlocked.json()) as { error: string; bots: Array<{ id: string; name: string }> };
  assert.equal(removeBlockedJson.error.includes('远程编码员'), true);
  assert.deepEqual(removeBlockedJson.bots, [{ id: 'bot-a', name: '远程编码员' }]);

  bots.length = 0;
  const removeOk = await api.request('http://localhost/api/p/cc-remote/agent', { method: 'DELETE' });
  assert.equal(removeOk.status, 200);
  assert.equal(loadAcpConfig(acpPath).acpAgents?.['cc-remote'], undefined);

  // Now deleting installed binary succeeds.
  const delBinOk = await api.request('http://localhost/api/p/cc-remote/binary', { method: 'DELETE' });
  assert.equal(delBinOk.status, 200);
  assert.equal(fs.existsSync(binPath), false);

  // 7. Health warnings: arch mismatch and missing path.
  const mismatchBinDir = path.join(svcData, 'bin', 'v0.2.1-beansmile.2');
  fs.mkdirSync(mismatchBinDir, { recursive: true });
  const mismatchBin = path.join(mismatchBinDir, 'cc-remote');
  fs.writeFileSync(mismatchBin, TEST_PAYLOAD, { mode: 0o755 });
  fs.writeFileSync(
    path.join(mismatchBinDir, 'install.json'),
    JSON.stringify({
      version: 'v0.2.1-beansmile.2',
      os: osName,
      arch: archName === 'arm64' ? 'x64' : 'arm64',
      assetName: 'cc-remote-other',
      binaryName: 'cc-remote',
      sha256: TEST_SHA256,
      sizeBytes: TEST_PAYLOAD.byteLength,
      installedAt: Date.now(),
    }),
  );
  saveAcpConfig({
    acpAgents: {
      'cc-remote': { command: '/missing/cc-remote', args: ['--host', 'devbox'] },
    },
  }, acpPath);
  const statusRes = await api.request('http://localhost/api/p/cc-remote/status');
  const statusJson = (await statusRes.json()) as { warnings: Array<{ code: string }> };
  const codes = new Set(statusJson.warnings.map((w) => w.code));
  assert.equal(codes.has('managed_arch_mismatch'), true);
  assert.equal(codes.has('agent_path_missing'), true);

  // Extra redaction smoke check.
  const redacted = redactOutput('url https://alice:hunter2@host/x?token=abc123\npassword=topsecret');
  assert.equal(redacted.includes('hunter2'), false);
  assert.equal(redacted.includes('abc123'), false);
  assert.equal(redacted.includes('topsecret'), false);
});
