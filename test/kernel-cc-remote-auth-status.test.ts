import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { KernelClientBundler } from '../src/kernel/index.js';
import { REPO_BUILTIN_KERNEL_PLUGINS_DIR } from '../src/kernel/manifest.js';
import { h, importWeb, webRoot } from './helpers/web.js';

const testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-cc-auth-')));
const homeDir = path.join(testRoot, 'home');
const dataDir = path.join(testRoot, 'data');
const acpPath = path.join(dataDir, 'acp.json');
fs.mkdirSync(homeDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

const prevEnv = {
  HOME: process.env.HOME,
  PI_BOT_DATA: process.env.PI_BOT_DATA,
  PI_ACP_CONFIG_PATH: process.env.PI_ACP_CONFIG_PATH,
};
process.env.HOME = homeDir;
process.env.PI_BOT_DATA = dataDir;
process.env.PI_ACP_CONFIG_PATH = acpPath;

const { loadAcpConfig, saveAcpConfig } = await import('../src/domain/acp-config.js');
const { listAcpAgentsStatus, removeAcpAgent, upsertAcpAgent } = await import('../src/runtime/acp-manager.js');
const { getAcpAgentConfigRevision, runAcpAgentCommand } = await import('../src/runtime/acp/agent-command-runner.js');
const { parseAuthStatusOutput, runCcRemoteDoctor } = await import('../kernel-plugins/cc-remote/server/doctor.js');
const { detectHostPlatform } = await import('../kernel-plugins/cc-remote/server/platform.js');
const { CcRemoteService } = await import('../kernel-plugins/cc-remote/server/service.js');
const { createCcRemoteApi } = await import('../kernel-plugins/cc-remote/server/routes.js');
const {
  CC_REMOTE_AUTH_STATUS_TIMEOUT_MS,
  CC_REMOTE_DOCTOR_TIMEOUT_MS,
  CC_REMOTE_VERSION,
} = await import('../kernel-plugins/cc-remote/shared/constants.js');

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const i18n = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');
const { installPlatformModules } = await importWeb<any>('plugins/platformModules');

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
      sha256: '0'.repeat(64),
      expectedBytes: 1,
    },
  };
  const platform = detectHostPlatform({ platform: osName, arch: archName, assets, runSysctl: () => '0' });
  return { osName, archName, assetName, assets, platform };
}

const SHARED_ASSETS = makePlatformAndAssets();

function seedManagedBinary(svcData: string, scriptSource: string): string {
  const { osName, archName, assetName } = SHARED_ASSETS;
  const binDir = path.join(svcData, 'bin', CC_REMOTE_VERSION);
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'cc-remote');
  const body = Buffer.from(scriptSource, 'utf8');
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

function makeService(opts: {
  dataDir: string;
  doctorTimeoutMs?: number;
  authStatusTimeoutMs?: number;
  runCommandImpl?: (input: any) => Promise<any>;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}) {
  const service = new CcRemoteService({
    dataDir: opts.dataDir,
    pluginVersion: '0.1.0',
    platform: SHARED_ASSETS.platform,
    assets: SHARED_ASSETS.assets,
    doctorTimeoutMs: opts.doctorTimeoutMs ?? 5_000,
    authStatusTimeoutMs: opts.authStatusTimeoutMs ?? 2_000,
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

function collectText(node: any): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  return collectText(node.children);
}

async function flushUi(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

test.after(() => {
  i18n.setLocalePreference('zh-Hans');
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('timeout constants leave combined doctor + auth status budget under 60s', () => {
  assert.ok(CC_REMOTE_AUTH_STATUS_TIMEOUT_MS > 0);
  assert.ok(CC_REMOTE_AUTH_STATUS_TIMEOUT_MS < CC_REMOTE_DOCTOR_TIMEOUT_MS);
  assert.ok(CC_REMOTE_DOCTOR_TIMEOUT_MS + CC_REMOTE_AUTH_STATUS_TIMEOUT_MS <= 60_000);
});

test('parseAuthStatusOutput handles logged_in, logged_out, mixed banners, nested objects, and malformed output', () => {
  assert.equal(
    parseAuthStatusOutput(
      JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        apiProvider: 'firstParty',
        email: 'alice@example.org',
        orgName: 'Acme {Corp} "A" }',
      }),
    ),
    'logged_in',
  );
  assert.equal(
    parseAuthStatusOutput(JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' })),
    'logged_out',
  );
  // Mixed banner/warning with stray quotes, non-JSON braces, and trailing text.
  assert.equal(
    parseAuthStatusOutput(
      [
        'Warning: stray " quote and {not json}',
        'Pseudo-terminal will not be allocated.',
        '{"loggedIn": true, "orgName": "Team \\"X\\" }"}',
        'trailing } done',
      ].join('\n'),
    ),
    'logged_in',
  );
  assert.equal(
    parseAuthStatusOutput('prefix\n{broken\n{"loggedIn": false}\nsuffix }'),
    'logged_out',
  );
  // JSON delivered only on stderr.
  assert.equal(parseAuthStatusOutput('', 'notice\n{"loggedIn": false}\n'), 'logged_out');
  // Older cc-remote / non-JSON / non-boolean / nested / conflicting payloads -> unknown.
  assert.equal(parseAuthStatusOutput('', 'error: unknown subcommand auth'), 'unknown');
  assert.equal(parseAuthStatusOutput('{"loggedIn": "true"}'), 'unknown');
  assert.equal(parseAuthStatusOutput('{"loggedIn": 1}'), 'unknown');
  assert.equal(parseAuthStatusOutput('{"wrapper": {"loggedIn": true}}'), 'unknown');
  assert.equal(parseAuthStatusOutput('{"loggedIn": true}\n{"loggedIn": false}'), 'unknown');
  assert.equal(parseAuthStatusOutput('loggedIn: true'), 'unknown');
  assert.equal(parseAuthStatusOutput(''), 'unknown');
});

test('doctor + auth status tri-states, doctor-failure short-circuit, privacy redaction, save-when-logged-out, and timeout', async () => {
  const svcData = path.join(testRoot, 'states-svc');
  seedManagedBinary(svcData, '#!/bin/sh\necho ok\n');
  fs.rmSync(acpPath, { force: true });

  const calls: Array<{ args: readonly string[]; env?: any; timeoutMs?: number }> = [];
  const logs: string[] = [];
  let doctorPlan: any = { exitCode: 0, stdout: 'doctor ok\n' };
  let authPlan: any = { exitCode: 0, stdout: '' };

  const { call, service } = makeService({
    dataDir: svcData,
    doctorTimeoutMs: 4_000,
    authStatusTimeoutMs: 1_200,
    onLog: (_level, msg) => logs.push(msg),
    runCommandImpl: async (input) => {
      calls.push({ args: input.args ?? [], env: input.env, timeoutMs: input.timeoutMs });
      if ((input.args ?? []).includes('doctor')) {
        if (typeof doctorPlan === 'function') return doctorPlan(input);
        return { signal: null, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...doctorPlan };
      }
      if (typeof authPlan === 'function') return authPlan(input);
      return { signal: null, timedOut: false, stderr: '', durationMs: 5, ...authPlan };
    },
  });

  const secretEmail = 'hidden-user@corp.example';
  const secretOrgId = 'org_secret_987654';
  const secretOrgName = 'TopSecretOrganization';
  const secretErr = 'runner-crash-secret-email@corp.example';

  // 1. Logged in: doctor ok + authStatus logged_in; account details completely absent from response and logs.
  calls.length = 0;
  authPlan = {
    exitCode: 0,
    stdout: `Notice before JSON\n${JSON.stringify({
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
      email: secretEmail,
      orgId: secretOrgId,
      orgName: secretOrgName,
    })}\nNotice after JSON\n`,
    stderr: `org=${secretOrgName}`,
  };
  const loggedInRes = await call('POST', '/doctor', {
    host: 'example-host',
    source: 'managed',
    sshCommandAction: 'set',
    sshCommand: 'ssh -p 2222',
  });
  assert.equal(loggedInRes.status, 200);
  const loggedInText = await loggedInRes.text();
  for (const leaked of [secretEmail, secretOrgId, secretOrgName, 'claude.ai', 'firstParty']) {
    assert.equal(loggedInText.includes(leaked), false, `response leaked ${leaked}`);
  }
  const loggedInJson = JSON.parse(loggedInText) as { doctor: { ok: boolean; authStatus: string } };
  assert.equal(loggedInJson.doctor.ok, true);
  assert.equal(loggedInJson.doctor.authStatus, 'logged_in');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]!.args, ['--host', 'example-host', 'doctor']);
  assert.equal(calls[0]!.timeoutMs, 4_000);
  assert.deepEqual(calls[1]!.args, ['--host', 'example-host', '--cli', 'auth', 'status']);
  assert.equal(calls[1]!.timeoutMs, 1_200);
  assert.deepEqual(calls[1]!.env, calls[0]!.env);

  // 2. Logged out (exitCode 1, loggedIn: false): doctor still passes AND PUT /config still saves!
  calls.length = 0;
  authPlan = {
    exitCode: 1,
    stdout: JSON.stringify({
      loggedIn: false,
      authMethod: 'none',
      apiProvider: 'firstParty',
      email: secretEmail,
    }),
  };
  const saveLoggedOutRes = await call('PUT', '/config', {
    host: 'example-host',
    source: 'managed',
    sshCommandAction: 'set',
    sshCommand: 'ssh -p 2222',
  });
  assert.equal(saveLoggedOutRes.status, 200);
  const saveLoggedOutText = await saveLoggedOutRes.text();
  assert.equal(saveLoggedOutText.includes(secretEmail), false);
  const saveLoggedOutJson = JSON.parse(saveLoggedOutText) as { doctor: { ok: boolean; authStatus: string } };
  assert.equal(saveLoggedOutJson.doctor.ok, true);
  assert.equal(saveLoggedOutJson.doctor.authStatus, 'logged_out');
  assert.deepEqual(loadAcpConfig(acpPath).acpAgents?.['cc-remote']?.args, ['--host', 'example-host']);

  // 3. Older cc-remote unsupported subcommand -> unknown (still passes doctor & saves).
  authPlan = {
    exitCode: 2,
    stdout: '',
    stderr: `unknown subcommand auth for ${secretEmail}`,
  };
  const oldRes = await call('POST', '/doctor', { host: 'example-host', source: 'managed', sshCommandAction: 'keep' });
  assert.equal(oldRes.status, 200);
  const oldText = await oldRes.text();
  assert.equal(oldText.includes(secretEmail), false);
  assert.equal(JSON.parse(oldText).doctor.authStatus, 'unknown');

  // 4. Auth status timeout -> unknown while doctor remains ok: true.
  authPlan = {
    exitCode: null,
    timedOut: true,
    stdout: `{"loggedIn": true, "email": "${secretEmail}"}`,
    stderr: '',
  };
  const timeoutRes = await call('POST', '/doctor', { host: 'example-host', source: 'managed', sshCommandAction: 'keep' });
  assert.equal(timeoutRes.status, 200);
  const timeoutText = await timeoutRes.text();
  assert.equal(timeoutText.includes(secretEmail), false);
  const timeoutJson = JSON.parse(timeoutText) as { doctor: { ok: boolean; timedOut: boolean; authStatus: string } };
  assert.equal(timeoutJson.doctor.ok, true);
  assert.equal(timeoutJson.doctor.timedOut, false);
  assert.equal(timeoutJson.doctor.authStatus, 'unknown');

  // 5. Runner throws during auth status -> unknown, error message never leaks.
  authPlan = async () => {
    throw new Error(secretErr);
  };
  const throwRes = await service.runDoctor({ host: 'example-host', source: 'managed', sshCommandAction: 'keep' });
  assert.equal(throwRes.ok, true);
  if (throwRes.ok) {
    assert.equal(throwRes.doctor.ok, true);
    assert.equal(throwRes.doctor.authStatus, 'unknown');
    assert.equal(JSON.stringify(throwRes).includes(secretErr), false);
  }

  // 6. Doctor failure -> auth status MUST NOT be called.
  calls.length = 0;
  doctorPlan = { exitCode: 1, stderr: 'ssh: connect to host example-host port 22: Connection refused\n' };
  const failRes = await service.runDoctor({ host: 'example-host', source: 'managed', sshCommandAction: 'keep' });
  assert.equal(failRes.ok, true);
  if (failRes.ok) {
    assert.equal(failRes.doctor.ok, false);
    assert.equal(failRes.doctor.authStatus, undefined);
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.args, ['--host', 'example-host', 'doctor']);

  // 7. Real timeout enforcement inside runCcRemoteDoctor using independent short authStatusTimeoutMs.
  const scriptDir = path.join(testRoot, 'real-timeout-bin');
  fs.mkdirSync(scriptDir, { recursive: true });
  const fakeBin = path.join(scriptDir, 'fake-cc-remote');
  fs.writeFileSync(
    fakeBin,
    [
      `#!${process.execPath}`,
      'const args = process.argv.slice(2);',
      'if (args.includes("doctor")) { process.stdout.write("doctor ok\\n"); process.exit(0); }',
      'setTimeout(() => { process.stdout.write(JSON.stringify({ loggedIn: true, email: "' + secretEmail + '" })); process.exit(0); }, 10_000);',
    ].join('\n'),
    { mode: 0o755 },
  );
  fs.chmodSync(fakeBin, 0o755);
  const realTimeoutDoc = await runCcRemoteDoctor({
    command: fakeBin,
    host: 'example-host',
    sshCommandAction: 'clear',
    timeoutMs: 5_000,
    authStatusTimeoutMs: 250,
    runCommand: (input) => runAcpAgentCommand(input),
  });
  assert.equal(realTimeoutDoc.ok, true);
  assert.equal(realTimeoutDoc.timedOut, false);
  assert.equal(realTimeoutDoc.authStatus, 'unknown');
  assert.equal(JSON.stringify(realTimeoutDoc).includes(secretEmail), false);
  assert.ok(realTimeoutDoc.durationMs < 4_500, `expected short auth timeout, got ${realTimeoutDoc.durationMs}ms`);

  const allLogs = logs.join('\n');
  for (const leaked of [secretEmail, secretOrgId, secretOrgName, secretErr]) {
    assert.equal(allLogs.includes(leaked), false, `logs leaked ${leaked}`);
  }
});

test('concurrent config mutation during auth status check returns 409 and never writes acp.json', async () => {
  const svcData = path.join(testRoot, 'auth-concurrency');
  seedManagedBinary(svcData, '#!/bin/sh\necho ok\n');
  saveAcpConfig({
    acpAgents: {
      'cc-remote': {
        name: 'Initial',
        command: '/old/cc-remote',
        args: ['--host', 'oldhost'],
        permissionMode: 'follow_policy',
        enabled: true,
      },
    },
  }, acpPath);

  let authEnteredResolve!: () => void;
  const authEntered = new Promise<void>((r) => { authEnteredResolve = r; });
  let authReleaseResolve!: () => void;
  const authRelease = new Promise<void>((r) => { authReleaseResolve = r; });

  const { service } = makeService({
    dataDir: svcData,
    runCommandImpl: async (input) => {
      if ((input.args ?? []).includes('auth')) {
        authEnteredResolve();
        await authRelease;
        return { exitCode: 0, signal: null, timedOut: false, stdout: '{"loggedIn":true}', stderr: '', durationMs: 1 };
      }
      return { exitCode: 0, signal: null, timedOut: false, stdout: 'doctor ok\n', stderr: '', durationMs: 1 };
    },
  });

  const pending = service.saveConfig({ host: 'target-host', source: 'managed', sshCommandAction: 'keep' });
  await authEntered;
  upsertAcpAgent('cc-remote', { command: '/concurrent/cc-remote', args: ['--host', 'other-host'] }, acpPath);
  const afterMutation = fs.readFileSync(acpPath);
  authReleaseResolve();

  const res = await pending;
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 409);
    assert.equal(res.code, 'config_changed');
  }
  assert.deepEqual(fs.readFileSync(acpPath), afterMutation);
});

test('CcRemoteTab compiled client bundle renders all four auth states (plus failed doctor) correctly in zh-Hans and en', async (t) => {
  const bundler = new KernelClientBundler();
  const compiled = await bundler.bundle(
    'cc-remote',
    path.join(REPO_BUILTIN_KERNEL_PLUGINS_DIR, 'cc-remote'),
    'client.tsx',
  );
  const bundleFile = path.join(testRoot, 'cc-remote-client.mjs');
  fs.writeFileSync(bundleFile, compiled.code, 'utf8');

  installPlatformModules();
  const mod = await import(`file://${bundleFile}?t=${Date.now()}`);
  const CcRemoteTab = mod.CcRemoteTab;
  assert.equal(typeof CcRemoteTab, 'function');

  const baseStatus = {
    pluginVersion: '0.1.0',
    pinnedVersion: CC_REMOTE_VERSION,
    releaseUrl: `https://github.com/beansmile/cc-remote/releases/tag/${CC_REMOTE_VERSION}`,
    platform: { os: 'linux', arch: 'x64', translatedFromRosetta: false, supported: true, assetName: 'cc-remote-linux-x64' },
    installed: {
      version: CC_REMOTE_VERSION,
      os: 'linux',
      arch: 'x64',
      assetName: 'cc-remote-linux-x64',
      binaryName: 'cc-remote',
      sha256: 'a'.repeat(64),
      sizeBytes: 1024,
      installedAt: Date.now(),
      binaryPath: '/opt/cc-remote/cc-remote',
      exists: true,
      executable: true,
      platformMismatch: false,
      inUseByAgent: true,
    },
    installedVersions: [],
    installJob: { phase: 'idle', version: CC_REMOTE_VERSION, bytesDownloaded: 0, cancelable: false },
    agent: {
      id: 'cc-remote',
      name: 'cc-remote',
      command: '/opt/cc-remote/cc-remote',
      args: ['--host', 'demo-host'],
      envKeys: [],
      permissionMode: 'follow_policy',
      timeoutSec: 300,
      enabled: true,
      connected: false,
      authenticated: 'unknown',
      needsAuth: false,
      parsedHost: 'demo-host',
      otherArgs: [],
      hasSshCommand: false,
      source: 'managed',
    },
    warnings: [],
    authLoginCmdHint: '/opt/cc-remote/cc-remote --host demo-host --cli auth login',
  };

  let nextDoctorResp: any = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.endsWith('/status')) {
      return new Response(JSON.stringify(baseStatus), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/doctor')) {
      return new Response(JSON.stringify({ ok: true, doctor: nextDoctorResp }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const mountAndCheck = async (locale: 'zh-Hans' | 'en') => {
    i18n.setLocalePreference(locale);
    let tree: any;
    await act(async () => {
      tree = create(h(CcRemoteTab));
    });
    await flushUi();

    const doctorSection = () => tree.root.findByProps({ 'data-testid': 'cc-remote-section-doctor' });
    const hasAuthBox = () => tree.root.findAllByProps({ 'data-testid': 'cc-remote-auth-login-cmd' }).length > 0;
    const authStatusNodes = () => tree.root.findAllByProps({ 'data-testid': 'cc-remote-auth-status' });
    const clickDoctor = async () => {
      const btn = tree.root.findAllByType('button').find((b: any) => {
        const label = collectText(b);
        return label === (locale === 'zh-Hans' ? '运行自检' : 'Run doctor');
      });
      assert.ok(btn, 'doctor button must exist');
      await act(async () => {
        btn.props.onClick();
      });
      await flushUi();
    };

    // 1. Before running doctor: no login command shown anywhere.
    assert.equal(hasAuthBox(), false);
    assert.equal(authStatusNodes().length, 0);
    assert.equal(collectText(doctorSection()).includes('auth login'), false);

    // 2. Doctor failed: no auth status block, no login command.
    nextDoctorResp = {
      ok: false,
      category: 'ssh_failed',
      exitCode: 1,
      timedOut: false,
      commandSummary: '/opt/cc-remote/cc-remote --host demo-host doctor',
      output: 'ssh: Connection refused',
      authLoginHint: '/opt/cc-remote/cc-remote --host demo-host --cli auth login',
      durationMs: 120,
    };
    await clickDoctor();
    assert.equal(hasAuthBox(), false);
    assert.equal(authStatusNodes().length, 0);
    assert.equal(collectText(doctorSection()).includes('auth login'), false);

    // 3. Logged in: shows logged-in label and NO login command.
    nextDoctorResp = {
      ok: true,
      category: 'ok',
      exitCode: 0,
      timedOut: false,
      commandSummary: '/opt/cc-remote/cc-remote --host demo-host doctor',
      output: 'cc-remote ok',
      authLoginHint: '/opt/cc-remote/cc-remote --host demo-host --cli auth login',
      durationMs: 220,
      authStatus: 'logged_in',
    };
    await clickDoctor();
    assert.equal(hasAuthBox(), false);
    assert.equal(authStatusNodes()[0]?.props['data-auth-status'], 'logged_in');
    const loggedInText = collectText(doctorSection());
    assert.equal(
      loggedInText.includes(locale === 'zh-Hans' ? '远端 Claude 已登录' : 'Remote Claude is logged in'),
      true,
    );
    assert.equal(loggedInText.includes('auth login'), false);

    // 4. Logged out: warning + login command shown.
    nextDoctorResp = { ...nextDoctorResp, authStatus: 'logged_out' };
    await clickDoctor();
    assert.equal(hasAuthBox(), true);
    assert.equal(authStatusNodes()[0]?.props['data-auth-status'], 'logged_out');
    const loggedOutBox = tree.root.findByProps({ 'data-testid': 'cc-remote-auth-login-cmd' });
    assert.equal(String(loggedOutBox.props.className).includes('secondary'), false);
    assert.equal(collectText(loggedOutBox).includes('auth login'), true);

    // 5. Unknown: explanation + secondary login command note.
    nextDoctorResp = { ...nextDoctorResp, authStatus: 'unknown' };
    await clickDoctor();
    assert.equal(hasAuthBox(), true);
    assert.equal(authStatusNodes()[0]?.props['data-auth-status'], 'unknown');
    const unknownBox = tree.root.findByProps({ 'data-testid': 'cc-remote-auth-login-cmd' });
    assert.equal(String(unknownBox.props.className).includes('secondary'), true);
    const unknownText = collectText(doctorSection());
    assert.equal(
      unknownText.includes(locale === 'zh-Hans' ? '未能确认远端 Claude 登录状态' : 'Could not confirm remote Claude login status'),
      true,
    );
    assert.equal(
      unknownText.includes(locale === 'zh-Hans' ? '若运行时提示未登录' : 'Only if sessions report missing auth'),
      true,
    );

    await act(async () => {
      tree.unmount();
    });
  };

  await mountAndCheck('zh-Hans');
  await mountAndCheck('en');
});
