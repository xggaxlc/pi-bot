import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';

const testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-cc-preflight-')));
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

const {
  loadAcpConfig,
  saveAcpConfig,
} = await import('../src/domain/acp-config.js');
const {
  listAcpAgentsStatus,
  removeAcpAgent,
  upsertAcpAgent,
} = await import('../src/runtime/acp-manager.js');
const {
  getAcpAgentConfigRevision,
  runAcpAgentCommand,
} = await import('../src/runtime/acp/agent-command-runner.js');
const { detectHostPlatform } = await import('../kernel-plugins/cc-remote/server/platform.js');
const { CcRemoteInstaller } = await import('../kernel-plugins/cc-remote/server/installer.js');
const { CcRemoteService } = await import('../kernel-plugins/cc-remote/server/service.js');
const { createCcRemoteApi } = await import('../kernel-plugins/cc-remote/server/routes.js');
const { CC_REMOTE_VERSION } = await import('../kernel-plugins/cc-remote/shared/constants.js');

const NEW_PAYLOAD = Buffer.from('#!/bin/sh\necho new-version\n', 'utf8');
const NEW_SHA = crypto.createHash('sha256').update(NEW_PAYLOAD).digest('hex');

function makePlatformAndAssets() {
  const osName: 'linux' | 'darwin' = process.platform === 'darwin' ? 'darwin' : 'linux';
  const archName: 'x64' | 'arm64' = process.arch === 'arm64' ? 'arm64' : 'x64';
  const assetName = `cc-remote-${osName}-${archName}`;
  const assets = {
    [`${osName}-${archName}`]: {
      os: osName,
      arch: archName,
      assetName,
      binaryName: 'cc-remote',
      sha256: NEW_SHA,
      expectedBytes: NEW_PAYLOAD.byteLength,
    },
  };
  const platform = detectHostPlatform({ platform: osName, arch: archName, assets, runSysctl: () => '0' });
  return { osName, archName, assetName, assets, platform };
}

const SHARED_ASSETS = makePlatformAndAssets();

function seedManagedBinary(svcData: string, scriptSource?: string): string {
  const { osName, archName, assetName } = SHARED_ASSETS;
  const binDir = path.join(svcData, 'bin', CC_REMOTE_VERSION);
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'cc-remote');
  const body = Buffer.from(scriptSource ?? '#!/bin/sh\necho ok\n', 'utf8');
  fs.writeFileSync(binPath, body, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  fs.writeFileSync(
    path.join(binDir, 'install.json'),
    JSON.stringify({
      version: CC_REMOTE_VERSION,
      os: osName,
      arch: archName,
      assetName,
      binaryName: 'cc-remote',
      sha256: crypto.createHash('sha256').update(body).digest('hex'),
      sizeBytes: body.byteLength,
      installedAt: Date.now(),
    }),
  );
  return binPath;
}

function makeProbeScript(ctrlPath: string): string {
  return [
    'const fs = process.getBuiltinModule("node:fs");',
    'const ctrl = JSON.parse(fs.readFileSync(' + JSON.stringify(ctrlPath) + ', "utf8"));',
    'const info = {',
    '  ssh: process.env.CC_REMOTE_SSH ?? null,',
    '  custom: process.env.CUSTOM_KEEP ?? null,',
    '  secret: process.env.SECRET_SAVED ?? null,',
    '  short: process.env.SHORT_ENV ?? null,',
    '  platformInject: process.env.PI_BOT_INJECT ?? null,',
    '  cwd: process.cwd(),',
    '  args: process.argv.slice(2),',
    '};',
    'if (info.args.includes("doctor") && ctrl.dumpPath) fs.writeFileSync(ctrl.dumpPath, JSON.stringify(info));',
    'if (info.args.includes("auth") && ctrl.authDumpPath) fs.writeFileSync(ctrl.authDumpPath, JSON.stringify(info));',
    'process.stdout.write("doctor: CC_REMOTE_SSH=" + (info.ssh ?? "") + " CUSTOM_KEEP=" + (info.custom ?? "") + " SHORT_ENV=" + (info.short ?? "") + "\\n");',
    'process.stderr.write("secret line SECRET_SAVED=" + (info.secret ?? "") + "\\n");',
    'const fail = ctrl.failSsh || (ctrl.requireSsh !== undefined && info.ssh !== ctrl.requireSsh);',
    'const done = () => {',
    '  if (fail) process.stderr.write("ssh: connect to host example port 22: Connection refused\\n");',
    '  process.exit(fail ? 1 : 0);',
    '};',
    'if (ctrl.sleepMs) setTimeout(done, ctrl.sleepMs); else done();',
    '',
  ].join('\n');
}

function makeService(opts: {
  dataDir: string;
  runCommandImpl?: (input: any) => Promise<any>;
  fetchFn?: any;
  doctorTimeoutMs?: number;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}) {
  const service = new CcRemoteService({
    dataDir: opts.dataDir,
    pluginVersion: '0.1.0',
    platform: SHARED_ASSETS.platform,
    assets: SHARED_ASSETS.assets,
    doctorTimeoutMs: opts.doctorTimeoutMs ?? 5_000,
    ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
    ...(opts.onLog ? { onLog: opts.onLog } : {}),
    acp: {
      getAgent: (id: string) => listAcpAgentsStatus(acpPath).find((a) => a.id === id),
      getAgentRevision: (id: string) => getAcpAgentConfigRevision(id),
      upsertAgent: (params: { id: string; input: any }) => upsertAcpAgent(params.id, params.input, acpPath),
      removeAgent: async (params: { id: string }) => {
        const deleted = await removeAcpAgent(params.id, acpPath);
        return { ok: true as const, deleted };
      },
      runAgentCommand: (input: any) =>
        opts.runCommandImpl ? opts.runCommandImpl(input) : runAcpAgentCommand(input),
    },
  });
  const app = new Hono();
  app.route('/api/p/cc-remote', createCcRemoteApi(service));
  const call = (method: string, pathSuffix: string, body?: unknown) =>
    app.request(`http://localhost/api/p/cc-remote${pathSuffix}`, {
      method,
      ...(body !== undefined
        ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    });
  return { service, app, call };
}

function seedAgentConfig(extra?: Record<string, unknown>) {
  saveAcpConfig({
    acpAgents: {
      'cc-remote': {
        name: 'Existing Remote',
        command: '/old/cc-remote',
        args: ['--host', 'oldhost', '--extra'],
        permissionMode: 'workspace_edits',
        enabled: true,
        ...extra,
      },
    },
  }, acpPath);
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

test.after(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('cc-remote keep/set/clear doctor uses real saved env and overrides; redacts values; no keep note', async () => {
  const dir = path.join(testRoot, 'env-parity');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const ctrlPath = path.join(dir, 'ctrl.json');
  fs.writeFileSync(ctrlPath, '{}');
  const script = `#!${process.execPath}\n${makeProbeScript(ctrlPath)}`;
  const binPath = seedManagedBinary(path.join(dir, 'svc-data'), script);

  const savedSsh = 'ssh -p 2222 -i /tmp/cc-id_ed25519 deploy@jumpbox';
  const savedCustom = 'custom-secret-keep-abcdef123';
  const savedSecret = 'saved-secret-token-987654321';
  seedAgentConfig({
    cwd: workDir,
    env: {
      CC_REMOTE_SSH: savedSsh,
      CUSTOM_KEEP: savedCustom,
      SECRET_SAVED: savedSecret,
      SHORT_ENV: '1',
      PI_BOT_INJECT: 'platform-injected-must-not-pass',
    },
  });

  const logs: string[] = [];
  const { call } = makeService({
    dataDir: path.join(dir, 'svc-data'),
    onLog: (_level, msg) => logs.push(msg),
  });
  const dumpPath = path.join(dir, 'dump.json');
  const authDumpPath = path.join(dir, 'auth-dump.json');
  fs.writeFileSync(ctrlPath, JSON.stringify({ dumpPath, authDumpPath, requireSsh: savedSsh }));

  // 1. Standalone doctor with keep must replay saved CC_REMOTE_SSH (script fails unless exact match).
  const docKeepRes = await call('POST', '/doctor', { host: 'newhost', source: 'managed', sshCommandAction: 'keep' });
  assert.equal(docKeepRes.status, 200);
  const docKeepText = await docKeepRes.text();
  const docKeep = JSON.parse(docKeepText) as { doctor: { ok: boolean; output: string } };
  assert.equal(docKeep.doctor.ok, true, `keep doctor should pass with replayed env: ${docKeep.doctor.output}`);
  const docDump = JSON.parse(fs.readFileSync(dumpPath, 'utf8')) as Record<string, unknown>;
  assert.equal(docDump.ssh, savedSsh);
  assert.equal(docDump.custom, savedCustom);

  // 2. Pre-save doctor with keep: exact same env, redacted values, preserved config fields.
  const keepRes = await call('PUT', '/config', { host: 'newhost', source: 'managed', sshCommandAction: 'keep' });
  assert.equal(keepRes.status, 200);
  const keepText = await keepRes.text();
  for (const secret of [savedSsh, savedCustom, savedSecret, 'platform-injected-must-not-pass']) {
    assert.equal(docKeepText.includes(secret), false, `standalone doctor leaked ${secret}`);
    assert.equal(keepText.includes(secret), false, `save response leaked ${secret}`);
  }
  const keepJson = JSON.parse(keepText) as { doctor: { ok: boolean; output: string } };
  assert.equal(keepJson.doctor.ok, true);
  assert.equal('sshCommandKeepNote' in keepJson.doctor, false);
  assert.equal(keepJson.doctor.output.includes('[已脱敏]'), true);
  assert.equal(keepJson.doctor.output.includes('SHORT_ENV=1'), true, 'short value "1" must not mangle output');

  const keepDump = JSON.parse(fs.readFileSync(dumpPath, 'utf8')) as Record<string, unknown>;
  assert.equal(keepDump.ssh, savedSsh);
  assert.equal(keepDump.custom, savedCustom);
  assert.equal(keepDump.secret, savedSecret);
  assert.equal(keepDump.short, '1');
  assert.equal(keepDump.platformInject, null, 'platform-only env key must be filtered even from agent env');
  assert.deepEqual(keepDump.args, ['--host', 'newhost', 'doctor']);
  const keepAuthDump = JSON.parse(fs.readFileSync(authDumpPath, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(keepAuthDump.args, ['--host', 'newhost', '--cli', 'auth', 'status']);
  assert.equal(keepAuthDump.ssh, savedSsh);
  assert.equal(keepAuthDump.custom, savedCustom);
  assert.equal(fs.realpathSync(String(keepDump.cwd)), fs.realpathSync(workDir), 'doctor cwd matches engine cwd');

  const afterKeep = loadAcpConfig(acpPath).acpAgents?.['cc-remote'];
  assert.ok(afterKeep);
  assert.equal(afterKeep.command, binPath);
  assert.deepEqual(afterKeep.args, ['--host', 'newhost', '--extra']);
  assert.equal(afterKeep.env?.CC_REMOTE_SSH, savedSsh);
  assert.equal(afterKeep.env?.CUSTOM_KEEP, savedCustom);
  assert.equal(afterKeep.permissionMode, 'workspace_edits');

  // 3. set: overrides CC_REMOTE_SSH for both doctor child and saved config; other env kept.
  const newSsh = 'ssh -p 3333 -J jump2 newuser@target2';
  fs.writeFileSync(ctrlPath, JSON.stringify({ dumpPath, authDumpPath, requireSsh: newSsh }));
  const setRes = await call('PUT', '/config', {
    host: 'sethost',
    source: 'managed',
    sshCommandAction: 'set',
    sshCommand: newSsh,
  });
  assert.equal(setRes.status, 200);
  const setText = await setRes.text();
  for (const secret of [newSsh, savedSsh, savedCustom, savedSecret]) {
    assert.equal(setText.includes(secret), false, `set response leaked ${secret}`);
  }
  const setDump = JSON.parse(fs.readFileSync(dumpPath, 'utf8')) as Record<string, unknown>;
  assert.equal(setDump.ssh, newSsh);
  assert.equal(setDump.custom, savedCustom);
  const setAuthDump = JSON.parse(fs.readFileSync(authDumpPath, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(setAuthDump.args, ['--host', 'sethost', '--cli', 'auth', 'status']);
  assert.equal(setAuthDump.ssh, newSsh);
  assert.equal(setAuthDump.custom, savedCustom);
  assert.equal(loadAcpConfig(acpPath).acpAgents?.['cc-remote']?.env?.CC_REMOTE_SSH, newSsh);

  // 4. clear: CC_REMOTE_SSH unset in child and removed from acp.json; other env preserved.
  fs.writeFileSync(ctrlPath, JSON.stringify({ dumpPath, authDumpPath }));
  const clearRes = await call('PUT', '/config', { host: 'clearhost', source: 'managed', sshCommandAction: 'clear' });
  assert.equal(clearRes.status, 200);
  await clearRes.json();
  const clearDump = JSON.parse(fs.readFileSync(dumpPath, 'utf8')) as Record<string, unknown>;
  assert.equal(clearDump.ssh, null);
  assert.equal(clearDump.custom, savedCustom);
  const clearAuthDump = JSON.parse(fs.readFileSync(authDumpPath, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(clearAuthDump.args, ['--host', 'clearhost', '--cli', 'auth', 'status']);
  assert.equal(clearAuthDump.ssh, null);
  assert.equal(clearAuthDump.custom, savedCustom);
  const afterClear = loadAcpConfig(acpPath).acpAgents?.['cc-remote'];
  assert.ok(afterClear?.env);
  assert.equal('CC_REMOTE_SSH' in afterClear.env, false);
  assert.equal(afterClear.env.CUSTOM_KEEP, savedCustom);

  const allLogs = logs.join('\n');
  for (const secret of [savedSsh, newSsh, savedCustom, savedSecret]) {
    assert.equal(allLogs.includes(secret), false, `logs leaked ${secret}`);
  }
});

async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function removeAgentFromFileSync(id: string): void {
  const cfg = loadAcpConfig(acpPath);
  if (cfg.acpAgents) delete cfg.acpAgents[id];
  saveAcpConfig(cfg, acpPath);
}

test('concurrent engine changes during doctor return 409 and never write acp.json', async (t) => {
  const dir = path.join(testRoot, 'concurrency-409');
  const svcData = path.join(dir, 'svc-data');
  seedManagedBinary(svcData);

  function setupGatedService() {
    let enteredResolve!: () => void;
    const entered = new Promise<void>((r) => { enteredResolve = r; });
    let releaseResolve!: () => void;
    const release = new Promise<void>((r) => { releaseResolve = r; });
    let gated = true;
    const made = makeService({
      dataDir: svcData,
      runCommandImpl: async (input) => {
        if (gated) {
          gated = false;
          enteredResolve();
          await release;
        }
        return runAcpAgentCommand(input);
      },
    });
    return {
      service: made.service,
      releaseNow: () => releaseResolve(),
      async runWithMutation(mutate: () => void) {
        const pending = made.service.saveConfig({ host: 'desired-host', source: 'managed', sshCommandAction: 'keep' });
        await withDeadline(entered, 5_000, 'doctor start');
        mutate();
        const afterMutation = fs.existsSync(acpPath) ? fs.readFileSync(acpPath) : null;
        releaseResolve();
        const res = await withDeadline(pending, 10_000, 'saveConfig settle');
        return { afterMutation, res };
      },
    };
  }

  await t.test('args/name modified during doctor -> 409, bytes unchanged from post-mutation', async () => {
    seedAgentConfig({ env: { CC_REMOTE_SSH: 'ssh -p 2222', TOKEN: 'aaaa-token-111' } });
    const ctx = setupGatedService();
    const { afterMutation, res } = await ctx.runWithMutation(() => {
      const cfg = loadAcpConfig(acpPath);
      cfg.acpAgents!['cc-remote']!.args = ['--host', 'other', '--concurrent-flag'];
      cfg.acpAgents!['cc-remote']!.name = 'Concurrent Name';
      saveAcpConfig(cfg, acpPath);
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 409);
      assert.equal(res.code, 'config_changed');
      assert.match(res.error, /刷新/);
    }
    assert.deepEqual(fs.readFileSync(acpPath), afterMutation);
    assert.equal(loadAcpConfig(acpPath).acpAgents?.['cc-remote']?.name, 'Concurrent Name');
  });

  await t.test('env value only changed (same keys and byte length) -> 409', async () => {
    seedAgentConfig({ env: { CC_REMOTE_SSH: 'ssh -p 2222', TOKEN: 'aaaa-token-111' } });
    const beforeLen = fs.readFileSync(acpPath).byteLength;
    const ctx = setupGatedService();
    const { afterMutation, res } = await ctx.runWithMutation(() => {
      const cfg = loadAcpConfig(acpPath);
      cfg.acpAgents!['cc-remote']!.env!.TOKEN = 'bbbb-token-222';
      saveAcpConfig(cfg, acpPath);
    });
    assert.equal(afterMutation?.byteLength, beforeLen, 'env-only mutation kept identical file length');
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 409);
    assert.deepEqual(fs.readFileSync(acpPath), afterMutation);
    assert.equal(loadAcpConfig(acpPath).acpAgents?.['cc-remote']?.env?.TOKEN, 'bbbb-token-222');
  });

  await t.test('engine deleted during doctor -> 409, entry not resurrected', async () => {
    seedAgentConfig({ env: { CC_REMOTE_SSH: 'ssh -p 2222' } });
    saveAcpConfig({
      acpAgents: {
        ...loadAcpConfig(acpPath).acpAgents,
        'other-agent': { command: '/bin/true' },
      },
    }, acpPath);
    const ctx = setupGatedService();
    const { afterMutation, res } = await ctx.runWithMutation(() => {
      removeAgentFromFileSync('cc-remote');
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 409);
    assert.deepEqual(fs.readFileSync(acpPath), afterMutation);
    assert.equal(loadAcpConfig(acpPath).acpAgents?.['cc-remote'], undefined);
    assert.ok(loadAcpConfig(acpPath).acpAgents?.['other-agent']);
  });

  await t.test('whole acp.json deleted during doctor -> 409, file not recreated', async () => {
    seedAgentConfig();
    const ctx = setupGatedService();
    const { res } = await ctx.runWithMutation(() => {
      fs.rmSync(acpPath, { force: true });
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 409);
    assert.equal(fs.existsSync(acpPath), false);
  });

  await t.test('engine created during doctor when absent -> 409, defaults not clobbered', async () => {
    saveAcpConfig({ acpAgents: {} }, acpPath);
    const ctx = setupGatedService();
    const { afterMutation, res } = await ctx.runWithMutation(() => {
      upsertAcpAgent('cc-remote', {
        command: '/concurrent/cc-remote',
        args: ['--host', 'concurrent'],
        name: 'Concurrent Entry',
        permissionMode: 'ask',
      }, acpPath);
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 409);
    assert.deepEqual(fs.readFileSync(acpPath), afterMutation);
    const created = loadAcpConfig(acpPath).acpAgents?.['cc-remote'];
    assert.equal(created?.name, 'Concurrent Entry');
    assert.equal(created?.permissionMode, 'ask');
  });

  await t.test('control: unchanged config across doctor saves normally (lock released after 409s)', async () => {
    seedAgentConfig();
    const ctx = setupGatedService();
    const p = ctx.service.saveConfig({ host: 'stable-host', source: 'managed', sshCommandAction: 'keep' });
    ctx.releaseNow();
    const res = await withDeadline(p, 10_000, 'control save');
    assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res));
    const saved = loadAcpConfig(acpPath).acpAgents?.['cc-remote'];
    assert.deepEqual(saved?.args, ['--host', 'stable-host', '--extra']);
  });
});

test('single-flight save and mutual exclusion with install/delete/remove; lock released on failure', async () => {
  const dir = path.join(testRoot, 'save-mutual-exclusion');
  const svcData = path.join(dir, 'svc-data');
  const binPath = seedManagedBinary(svcData);
  seedAgentConfig();

  let enteredResolve!: () => void;
  const entered = new Promise<void>((r) => { enteredResolve = r; });
  let releaseResolve!: () => void;
  const release = new Promise<void>((r) => { releaseResolve = r; });
  let doctorCalls = 0;
  const { service, call } = makeService({
    dataDir: svcData,
    runCommandImpl: async (_input) => {
      doctorCalls += 1;
      if (doctorCalls === 1) {
        enteredResolve();
        await release;
      }
      return { exitCode: 0, signal: null, timedOut: false, stdout: 'ok\n', stderr: '', durationMs: 1 };
    },
  });

  const firstReq = call('PUT', '/config', { host: 'first-host', source: 'managed' });
  await withDeadline(entered, 5_000, 'first save doctor');

  const secondSave = await call('PUT', '/config', { host: 'second-host', source: 'managed' });
  assert.equal(secondSave.status, 409);
  assert.equal((await secondSave.json() as any).code, 'save_in_progress');

  const installRes = await call('POST', '/install');
  assert.equal(installRes.status, 409);
  assert.equal((await installRes.json() as any).code, 'save_in_progress');
  assert.equal(service.installer.isInstalling(), false);

  const binDelRes = await call('DELETE', '/binary');
  assert.equal(binDelRes.status, 409);
  assert.equal((await binDelRes.json() as any).code, 'save_in_progress');
  assert.equal(fs.existsSync(binPath), true);

  const agentDelRes = await call('DELETE', '/agent');
  assert.equal(agentDelRes.status, 409);
  assert.equal((await agentDelRes.json() as any).code, 'save_in_progress');
  assert.ok(loadAcpConfig(acpPath).acpAgents?.['cc-remote']);

  assert.equal(doctorCalls, 1, 'concurrent save must be refused before running a second doctor');
  releaseResolve();
  const firstRes = await withDeadline(firstReq, 10_000, 'first save response');
  assert.equal(firstRes.status, 200);
  assert.deepEqual(loadAcpConfig(acpPath).acpAgents?.['cc-remote']?.args, ['--host', 'first-host', '--extra']);

  // Reverse direction: active install blocks save with 409 and no doctor run.
  const hangingFetch = async (_url: unknown, init?: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener('abort', () => {
          try { controller.error(new Error('download aborted')); } catch { /* already errored */ }
        });
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-length': String(NEW_PAYLOAD.byteLength) },
    });
  };
  const beforeInstallBlock = fs.readFileSync(acpPath);
  const docCallsBefore = doctorCalls;
  const installingSvc = makeService({ dataDir: path.join(dir, 'install-blocks-save'), fetchFn: hangingFetch });
  seedManagedBinary(path.join(dir, 'install-blocks-save'));
  assert.equal(installingSvc.service.startInstall().ok, true);
  assert.equal(installingSvc.service.installer.isInstalling(), true);
  const blockedSave = await installingSvc.call('PUT', '/config', { host: 'while-installing', source: 'managed' });
  assert.equal(blockedSave.status, 409);
  assert.equal((await blockedSave.json() as any).code, 'install_in_progress');
  assert.equal(doctorCalls, docCallsBefore);
  assert.deepEqual(fs.readFileSync(acpPath), beforeInstallBlock);
  assert.equal(installingSvc.service.cancelInstall().cancelled, true);
  await withDeadline(installingSvc.service.installer.waitForIdle(), 5_000, 'cancel hanging install');
  assert.equal(installingSvc.service.installer.isInstalling(), false);

  // Doctor failure (422) and timeout release the save lock for the next save.
  const ctrlDir = path.join(dir, 'failure-releases-lock');
  fs.mkdirSync(ctrlDir, { recursive: true });
  const ctrlPath = path.join(ctrlDir, 'ctrl.json');
  fs.writeFileSync(ctrlPath, JSON.stringify({ failSsh: true }));
  seedManagedBinary(ctrlDir, `#!${process.execPath}\n${makeProbeScript(ctrlPath)}`);
  // Same service instance (lock lives on the instance): 3s doctor timeout leaves room for Node cold start
  // under load; outer withDeadline budgets exceed inner timeouts + runner kill grace (2s) so inner timeouts fire first.
  const failSvc = makeService({ dataDir: ctrlDir, doctorTimeoutMs: 3_000 });
  const beforeFailBytes = fs.readFileSync(acpPath);
  const failSave = await failSvc.service.saveConfig({ host: 'willfail', source: 'managed' });
  assert.equal(failSave.ok, false);
  if (!failSave.ok) {
    assert.equal(failSave.status, 422);
    assert.equal(failSave.code, 'doctor_ssh_failed');
  }
  assert.deepEqual(fs.readFileSync(acpPath), beforeFailBytes);

  fs.writeFileSync(ctrlPath, JSON.stringify({ sleepMs: 30_000 }));
  const timeoutSave = await withDeadline(
    failSvc.service.saveConfig({ host: 'willtimeout', source: 'managed' }),
    15_000,
    'timeout save',
  );
  assert.equal(timeoutSave.ok, false);
  if (!timeoutSave.ok) {
    assert.equal(timeoutSave.status, 422);
    assert.equal(timeoutSave.code, 'doctor_timeout');
  }
  assert.deepEqual(fs.readFileSync(acpPath), beforeFailBytes);

  fs.writeFileSync(ctrlPath, JSON.stringify({}));
  const afterFail = await withDeadline(
    failSvc.service.saveConfig({ host: 'recovered', source: 'managed' }),
    20_000,
    'post-failure save',
  );
  assert.equal(afterFail.ok, true, afterFail.ok ? '' : JSON.stringify(afterFail));
});

test('installer cancel during closeWriteStream cancels cleanly; non-cancelable cancel returns false', async () => {
  const instData = path.join(testRoot, 'installer-close-cancel');
  const oldPayload = Buffer.from('#!/bin/sh\necho old-binary\n', 'utf8');
  const oldSha = crypto.createHash('sha256').update(oldPayload).digest('hex');
  const binDir = path.join(instData, 'bin', CC_REMOTE_VERSION);
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'cc-remote');
  fs.writeFileSync(binPath, oldPayload, { mode: 0o755 });
  fs.writeFileSync(
    path.join(binDir, 'install.json'),
    JSON.stringify({
      version: CC_REMOTE_VERSION,
      os: SHARED_ASSETS.osName,
      arch: SHARED_ASSETS.archName,
      assetName: SHARED_ASSETS.assetName,
      binaryName: 'cc-remote',
      sha256: oldSha,
      sizeBytes: oldPayload.byteLength,
      installedAt: Date.now(),
    }),
  );

  const okFetch = async () => new Response(new Uint8Array(NEW_PAYLOAD), {
    status: 200,
    headers: { 'content-length': String(NEW_PAYLOAD.byteLength) },
  });
  const installer = new CcRemoteInstaller({
    dataDir: instData,
    platform: SHARED_ASSETS.platform,
    baseUrl: 'https://example.invalid',
    assets: SHARED_ASSETS.assets,
    fetchFn: okFetch,
    downloadTimeoutMs: 15_000,
  });

  // Intercept fs.createWriteStream so stream.end() waits on a test gate inside closeWriteStream.
  const originalCreateWriteStream = fs.createWriteStream.bind(fs);
  let endReachedResolve!: () => void;
  const endReached = new Promise<void>((r) => { endReachedResolve = r; });
  let allowEndResolve!: () => void;
  const allowEnd = new Promise<void>((r) => { allowEndResolve = r; });

  (fs as any).createWriteStream = (filePath: any, options: any) => {
    const stream = originalCreateWriteStream(filePath, options);
    if (typeof filePath === 'string' && filePath.includes('.download.') && filePath.endsWith('.tmp')) {
      const origEnd = stream.end.bind(stream);
      (stream as any).end = (...args: any[]) => {
        endReachedResolve();
        void allowEnd.then(() => origEnd(...args)).catch(() => {});
        return stream;
      };
    }
    return stream;
  };

  try {
    assert.equal(installer.startInstall().ok, true);
    await withDeadline(endReached, 5_000, 'stream.end interception');
    const cancel = installer.cancelInstall();
    assert.equal(cancel.cancelled, true, 'cancel during closeWriteStream is still accepted');
    allowEndResolve();
    await withDeadline(installer.waitForIdle(), 10_000, 'installer idle after close-stage cancel');
  } finally {
    (fs as any).createWriteStream = originalCreateWriteStream;
    allowEndResolve();
    await installer.waitForIdle();
  }

  assert.equal(installer.getJobState().phase, 'cancelled');
  assert.equal(
    crypto.createHash('sha256').update(fs.readFileSync(binPath)).digest('hex'),
    oldSha,
    'old binary must not be replaced by cancelled install',
  );
  assert.deepEqual(listTmpFiles(instData), []);
  assert.equal(installer.cancelInstall().cancelled, false);

  // Once non-cancelable (verifying/installing/installed), cancelInstall reports cancelled:false.
  let lateCancel: { cancelled: boolean } | undefined;
  const lateInstaller: CcRemoteInstaller = new CcRemoteInstaller({
    dataDir: instData,
    platform: SHARED_ASSETS.platform,
    baseUrl: 'https://example.invalid',
    assets: SHARED_ASSETS.assets,
    fetchFn: okFetch,
    downloadTimeoutMs: 15_000,
    onLog: (_level, msg) => {
      if (msg.startsWith('installed ') && !lateCancel) {
        lateCancel = lateInstaller.cancelInstall();
      }
    },
  });
  assert.equal(lateInstaller.startInstall().ok, true);
  await withDeadline(lateInstaller.waitForIdle(), 10_000, 'late install idle');
  assert.ok(lateCancel, 'onLog installed hook should have run');
  assert.equal(lateCancel!.cancelled, false);
  assert.equal(lateInstaller.getJobState().phase, 'installed');
  assert.equal(lateInstaller.cancelInstall().cancelled, false);
});

test('real host runner maps missing binary to binary_missing without touching acp.json', async () => {
  const dir = path.join(testRoot, 'real-enoent');
  const svcData = path.join(dir, 'svc-data');
  fs.mkdirSync(svcData, { recursive: true });
  seedAgentConfig();
  const before = fs.readFileSync(acpPath);
  const { service } = makeService({ dataDir: svcData });
  const missing = path.join(dir, 'definitely-missing-cc-remote');
  const res = await service.saveConfig({ host: 'h', source: 'custom', customCommand: missing });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 422);
    assert.equal(res.code, 'doctor_binary_missing');
  }
  assert.deepEqual(fs.readFileSync(acpPath), before);
});
