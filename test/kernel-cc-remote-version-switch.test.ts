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
import { CC_REMOTE_VERSION } from '../kernel-plugins/cc-remote/shared/constants.js';
import type {
  CcRemoteStatusResponse,
  InstallJobPhase,
} from '../kernel-plugins/cc-remote/shared/types.js';
import { getCopy } from '../kernel-plugins/cc-remote/client/i18n.js';
import {
  buildConfigPayloadForDraft,
  buildSavedManagedDraft,
  buildSwitchConfirmContent,
  compareCcRemoteVersions,
  deriveVersionBannerState,
  extractSwitchFailureReason,
  isConfigVersionSwitch,
  isVersionNewer,
} from '../kernel-plugins/cc-remote/client/versionState.js';
import { h, importWeb, webRoot } from './helpers/web.js';

const testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-cc-switch-ux-')));
const homeDir = path.join(testRoot, 'home');
fs.mkdirSync(homeDir, { recursive: true });

const prevEnv = {
  HOME: process.env.HOME,
  PI_BOT_DATA: process.env.PI_BOT_DATA,
  PI_BOT_PORT: process.env.PI_BOT_PORT,
  PI_MODELS_PATH: process.env.PI_MODELS_PATH,
  PI_ACP_CONFIG_PATH: process.env.PI_ACP_CONFIG_PATH,
};
const baseDataDir = path.join(testRoot, 'base-data');
fs.mkdirSync(baseDataDir, { recursive: true });
process.env.HOME = homeDir;
process.env.PI_BOT_DATA = baseDataDir;
delete process.env.PI_BOT_PORT;
delete process.env.PI_MODELS_PATH;
process.env.PI_ACP_CONFIG_PATH = path.join(baseDataDir, 'acp.json');

const { loadAcpConfig, saveAcpConfig } = await import('../src/domain/acp-config.js');
const { listAcpAgentsStatus, removeAcpAgent, upsertAcpAgent } = await import('../src/runtime/acp-manager.js');
const { getAcpAgentConfigRevision } = await import('../src/runtime/acp/agent-command-runner.js');
const { CcRemoteService } = await import('../kernel-plugins/cc-remote/server/service.js');
const { createCcRemoteApi } = await import('../kernel-plugins/cc-remote/server/routes.js');

const PINNED = CC_REMOTE_VERSION;
const OLD = 'v0.2.0-beansmile.2';
const NEWER = 'v9.9.9-beansmile.1';
const PLATFORM = {
  os: 'linux',
  arch: 'x64',
  translatedFromRosetta: false,
  supported: true,
  assetName: 'cc-remote-linux-x64',
  binaryName: 'cc-remote',
};
const ASSETS = {
  'linux-x64': {
    os: 'linux' as const,
    arch: 'x64' as const,
    assetName: 'cc-remote-linux-x64',
    binaryName: 'cc-remote',
    sha256: crypto.createHash('sha256').update('fake-binary').digest('hex'),
    expectedBytes: 11,
  },
};

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const i18n = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');
const { installPlatformModules } = await importWeb<any>('plugins/platformModules');

test.after(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(testRoot, { recursive: true, force: true });
});

function fakeInstalled(
  version: string,
  inUseByAgent: boolean,
  healthy = true,
  binaryPath = `/opt/cc-bin/${version}/cc-remote`,
) {
  return {
    version,
    os: 'linux',
    arch: 'x64',
    assetName: 'cc-remote-linux-x64',
    binaryName: 'cc-remote',
    sha256: 'a'.repeat(64),
    sizeBytes: 1024,
    installedAt: 1_700_000_000_000,
    binaryPath,
    exists: healthy,
    executable: healthy,
    platformMismatch: false,
    inUseByAgent,
  };
}

function makeStatus(
  opts: {
    pinnedVersion?: string;
    oldVersion?: string;
    activeKind?: 'old' | 'pinned' | 'custom' | 'none';
    pinnedInstalled?: boolean;
    extraOldInstalled?: boolean;
    pinnedHealthy?: boolean;
    hasSsh?: boolean;
    host?: string;
    phase?: InstallJobPhase;
    commandPrefix?: string;
  } = {},
): CcRemoteStatusResponse {
  const pinnedVersion = opts.pinnedVersion ?? PINNED;
  const oldVersion = opts.oldVersion ?? OLD;
  const activeKind = opts.activeKind ?? 'old';
  const pinnedInstalled = opts.pinnedInstalled ?? true;
  const pinnedHealthy = opts.pinnedHealthy ?? true;
  const hasSsh = opts.hasSsh ?? false;
  const host = opts.host ?? 'devbox';
  const prefix = opts.commandPrefix ?? '/opt/cc-bin';

  const pinnedBin = fakeInstalled(pinnedVersion, activeKind === 'pinned', pinnedHealthy, `${prefix}/${pinnedVersion}/cc-remote`);
  const oldBin = fakeInstalled(oldVersion, activeKind === 'old', true, `${prefix}/${oldVersion}/cc-remote`);

  const installed = pinnedInstalled ? pinnedBin : null;
  const installedVersions = [
    ...(pinnedInstalled ? [pinnedBin] : []),
    ...(activeKind === 'old' || opts.extraOldInstalled ? [oldBin] : []),
  ];

  const agent =
    activeKind === 'none'
      ? null
      : {
          id: 'cc-remote',
          name: 'Existing Remote',
          command:
            activeKind === 'custom'
              ? '/usr/local/bin/my-cc-remote'
              : activeKind === 'pinned'
                ? pinnedBin.binaryPath
                : oldBin.binaryPath,
          args: ['--host', host, '--extra'],
          envKeys: hasSsh ? ['CC_REMOTE_SSH'] : [],
          permissionMode: 'follow_policy',
          timeoutSec: 300,
          enabled: true,
          connected: false,
          authenticated: 'unknown' as const,
          needsAuth: false,
          parsedHost: host,
          otherArgs: ['--extra'],
          hasSshCommand: hasSsh,
          source: (activeKind === 'custom' ? 'custom' : 'managed') as 'custom' | 'managed',
          ...(activeKind === 'old'
            ? { activeVersion: oldVersion }
            : activeKind === 'pinned'
              ? { activeVersion: pinnedVersion }
              : {}),
        };

  return {
    pluginVersion: '0.1.0',
    pinnedVersion,
    releaseUrl: `https://example.invalid/${pinnedVersion}`,
    platform: PLATFORM,
    installed,
    installedVersions,
    installJob: {
      phase: opts.phase ?? 'idle',
      version: pinnedVersion,
      bytesDownloaded: 0,
      cancelable: false,
    },
    agent,
    warnings: [],
    authLoginCmdHint: `${installed?.binaryPath ?? 'cc-remote'} --host ${host} --cli auth login`,
  };
}

function makeDoctor(host: string, ok = true, category = 'ok', output = '') {
  return {
    ok,
    category: ok ? 'ok' : category,
    exitCode: ok ? 0 : 1,
    timedOut: false,
    commandSummary: `cc-remote --host ${host} doctor`,
    output: output || (ok ? 'doctor ok' : 'doctor failed'),
    authLoginHint: `cc-remote --host ${host} --cli auth login`,
    durationMs: 12,
    ...(ok ? { authStatus: 'logged_in' as const } : {}),
  };
}

function seedManagedBinary(pluginDataDir: string, version: string): string {
  const binDir = path.join(pluginDataDir, 'bin', version);
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'cc-remote');
  const body = Buffer.from(`#!/bin/sh\necho fake ${version}\n`, 'utf8');
  fs.writeFileSync(binPath, body, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  fs.writeFileSync(
    path.join(binDir, 'install.json'),
    JSON.stringify({
      version,
      os: PLATFORM.os,
      arch: PLATFORM.arch,
      assetName: PLATFORM.assetName,
      binaryName: 'cc-remote',
      sha256: crypto.createHash('sha256').update(body).digest('hex'),
      sizeBytes: body.byteLength,
      installedAt: Date.now(),
    }),
  );
  return binPath;
}

interface ServiceCaseOptions {
  seedAgent?: boolean;
  agentCommand?: string;
  host?: string;
  env?: Record<string, string>;
  extraArgs?: string[];
  seedOld?: boolean;
  seedPinned?: boolean;
  runCommandImpl?: (input: any) => Promise<any>;
}

function setupServiceCase(opts: ServiceCaseOptions = {}) {
  const dir = fs.mkdtempSync(path.join(testRoot, 'svc-case-'));
  const acpPath = path.join(dir, 'acp.json');
  const pluginDataDir = path.join(dir, 'plugin-data', 'cc-remote');
  process.env.PI_ACP_CONFIG_PATH = acpPath;

  const oldBinPath = path.join(pluginDataDir, 'bin', OLD, 'cc-remote');
  const pinnedBinPath = path.join(pluginDataDir, 'bin', PINNED, 'cc-remote');
  if (opts.seedOld !== false) seedManagedBinary(pluginDataDir, OLD);
  if (opts.seedPinned !== false) seedManagedBinary(pluginDataDir, PINNED);

  if (opts.seedAgent !== false) {
    const host = opts.host ?? 'devbox';
    saveAcpConfig(
      {
        acpAgents: {
          'cc-remote': {
            name: 'Existing Remote',
            command: opts.agentCommand ?? oldBinPath,
            args: ['--host', host, ...(opts.extraArgs ?? ['--extra'])],
            ...(opts.env ? { env: opts.env } : {}),
            permissionMode: 'workspace_edits',
            enabled: true,
          },
        },
      },
      acpPath,
    );
  }

  const doctorCalls: any[] = [];
  const runCommandImpl = opts.runCommandImpl ?? (async (input: any) => {
    doctorCalls.push(input);
    if (Array.isArray(input.args) && input.args.includes('auth')) {
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: '{"loggedIn":true}',
        stderr: '',
        durationMs: 2,
      };
    }
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: 'doctor ok',
      stderr: '',
      durationMs: 5,
    };
  });

  const service = new CcRemoteService({
    dataDir: pluginDataDir,
    pluginVersion: '0.1.0',
    platform: PLATFORM,
    assets: ASSETS,
    doctorTimeoutMs: 5_000,
    authStatusTimeoutMs: 2_000,
    acp: {
      getAgent: (id: string) => listAcpAgentsStatus(acpPath).find((a) => a.id === id),
      getAgentRevision: (id: string) => getAcpAgentConfigRevision(id),
      upsertAgent: (params: { id: string; input: any }) => upsertAcpAgent(params.id, params.input, acpPath),
      removeAgent: async (params: { id: string }) => {
        const deleted = await removeAcpAgent(params.id, acpPath);
        return { ok: true as const, deleted };
      },
      runAgentCommand: (input: any) => runCommandImpl(input),
    },
  });

  const app = new Hono();
  app.route('/api/p/cc-remote', createCcRemoteApi(service));

  return { dir, acpPath, pluginDataDir, oldBinPath, pinnedBinPath, service, app, doctorCalls };
}

function installFetchMock(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
  return () => {
    globalThis.fetch = orig;
  };
}

function mountServiceTab(app: Hono) {
  return installFetchMock(async (url, init) => {
    if (url.endsWith('/api/p/cc-remote/status')) {
      return app.request('http://localhost/api/p/cc-remote/status', { method: 'GET' });
    }
    if (url.endsWith('/api/p/cc-remote/config') && init?.method === 'PUT') {
      return app.request('http://localhost/api/p/cc-remote/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: String(init.body ?? '{}'),
      });
    }
    throw new Error(`unexpected fetch in test: ${init?.method ?? 'GET'} ${url}`);
  });
}

let cachedCcRemoteTab: any;
async function loadCcRemoteTab() {
  if (cachedCcRemoteTab) return cachedCcRemoteTab;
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
  cachedCcRemoteTab = mod.CcRemoteTab;
  return cachedCcRemoteTab;
}

async function mountTab(CcRemoteTab: any, nodeMock?: (el: any) => any) {
  let tree: any;
  await act(async () => {
    tree = create(h(CcRemoteTab), nodeMock ? { createNodeMock: nodeMock } : undefined);
  });
  await flushUi();
  return tree;
}

async function unmountTab(tree: any) {
  if (!tree) return;
  await act(async () => {
    tree.unmount();
  });
}

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

function textOf(value: any): string {
  if (value == null || typeof value === 'boolean') return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(textOf).join('');
  if (value.props && value.props.children !== undefined) return textOf(value.props.children);
  if (value.children) return textOf(value.children);
  return '';
}

function hasTestIdInElement(element: any, testId: string): boolean {
  if (element == null || typeof element !== 'object') return false;
  if (Array.isArray(element)) return element.some((child) => hasTestIdInElement(child, testId));
  if (element.props?.['data-testid'] === testId) return true;
  return hasTestIdInElement(element.props?.children, testId);
}

function bannerNode(tree: any) {
  return tree.root.findByProps({ 'data-testid': 'cc-remote-version-banner' });
}

function bannerState(tree: any): string {
  return String(bannerNode(tree).props['data-state']);
}

function switchConfirmDialog(tree: any) {
  const copy = getCopy('zh-Hans');
  return tree.root.findAll(
    (n: any) => n.props?.confirmText === copy.switchConfirmBtn && typeof n.props?.onConfirm === 'function',
  )[0];
}

function saveConfirmDialog(tree: any) {
  const copy = getCopy('zh-Hans');
  return tree.root.findAll(
    (n: any) => n.props?.confirmText === copy.saveConfirmBtn && typeof n.props?.onConfirm === 'function',
  )[0];
}

function hostInput(tree: any) {
  return tree.root.findByProps({ id: 'cc-remote-host' });
}

function sshInput(tree: any) {
  return tree.root.findByProps({ id: 'cc-remote-ssh-cmd' });
}

function saveButton(tree: any) {
  return tree.root.findByProps({ 'data-testid': 'cc-remote-save-btn' });
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test('deriveVersionBannerState classifies required version states from status payload', () => {
  const notInstalled = deriveVersionBannerState(
    makeStatus({ activeKind: 'none', pinnedInstalled: false }),
  );
  assert.equal(notInstalled.kind, 'not_installed');
  assert.equal(notInstalled.canSwitch, false);

  const needsSwitch = deriveVersionBannerState(makeStatus({ activeKind: 'old', pinnedInstalled: true }));
  assert.equal(needsSwitch.kind, 'needs_switch');
  assert.equal(needsSwitch.activeVersion, OLD);
  assert.equal(needsSwitch.pinnedVersion, PINNED);
  assert.equal(needsSwitch.canSwitch, true);

  const badSavedHost = deriveVersionBannerState(
    makeStatus({ activeKind: 'old', pinnedInstalled: true, host: '' }),
  );
  assert.equal(badSavedHost.kind, 'needs_switch');
  assert.equal(badSavedHost.canSwitch, false);

  const upToDate = deriveVersionBannerState(makeStatus({ activeKind: 'pinned', pinnedInstalled: true }));
  assert.equal(upToDate.kind, 'up_to_date');
  assert.equal(upToDate.activeVersion, PINNED);

  const custom = deriveVersionBannerState(makeStatus({ activeKind: 'custom', pinnedInstalled: true }));
  assert.equal(custom.kind, 'custom');
  assert.equal(custom.customPath, '/usr/local/bin/my-cc-remote');

  const unconfigured = deriveVersionBannerState(
    makeStatus({ activeKind: 'none', pinnedInstalled: true }),
  );
  assert.equal(unconfigured.kind, 'unconfigured');

  const updateAvailable = deriveVersionBannerState(
    makeStatus({ pinnedVersion: NEWER, activeKind: 'old', pinnedInstalled: false }),
  );
  assert.equal(updateAvailable.kind, 'update_available');
  assert.equal(updateAvailable.pinnedVersion, NEWER);
  assert.equal(updateAvailable.activeVersion, OLD);
  assert.equal(updateAvailable.pinnedIsNewer, true);
});

test('version comparison, config-switch detection, payload builder, confirm and failure formatting helpers', () => {
  assert.ok(isVersionNewer('v0.2.1-beansmile.3', 'v0.2.1-beansmile.2'));
  assert.ok(isVersionNewer('v0.2.1-beansmile.10', 'v0.2.1-beansmile.3'));
  assert.ok(!isVersionNewer('v0.2.1-beansmile.3', 'v0.2.1-beansmile.3'));
  assert.ok(!isVersionNewer('v0.2.1-beansmile.3', 'v0.2.2'));
  assert.equal(compareCcRemoteVersions('v1.2.3', '1.2.3'), 0);

  const needsStatus = makeStatus({ activeKind: 'old', pinnedInstalled: true, hasSsh: true });
  const upToDateStatus = makeStatus({ activeKind: 'pinned', pinnedInstalled: true });
  const cleanDraft = buildSavedManagedDraft(needsStatus);
  assert.equal(isConfigVersionSwitch(needsStatus, cleanDraft), true, 'managed save on old version switches version');
  assert.equal(isConfigVersionSwitch(upToDateStatus, cleanDraft), false, 'same pinned binary save is config-only');
  assert.equal(
    isConfigVersionSwitch(upToDateStatus, { ...cleanDraft, host: 'another-host', sshCommand: 'ssh -p 2222' }),
    false,
  );
  assert.equal(
    isConfigVersionSwitch(upToDateStatus, { ...cleanDraft, source: 'custom', customCommand: '/usr/bin/cc-remote' }),
    true,
  );

  const payload = buildConfigPayloadForDraft(buildSavedManagedDraft(needsStatus), true);
  assert.deepEqual(payload, { host: 'devbox', source: 'managed', sshCommandAction: 'keep' });
  assert.deepEqual(buildConfigPayloadForDraft(cleanDraft, false), {
    host: 'devbox',
    source: 'managed',
    sshCommandAction: 'clear',
  });

  const confirm = buildSwitchConfirmContent({
    activeVersion: OLD,
    pinnedVersion: PINNED,
    host: 'devbox',
    hasExistingSsh: true,
    draftDirty: true,
    copy: getCopy('zh-Hans'),
  });
  assert.ok(confirm.title.includes(OLD) && confirm.title.includes(PINNED));
  assert.ok(confirm.body.includes(`从 ${OLD} 切换到 ${PINNED}`));
  assert.ok(confirm.body.includes('关闭该引擎正在运行的会话'));
  assert.ok(confirm.body.includes('devbox'));
  assert.ok(confirm.dirtyWarning?.includes('不会保存') && confirm.dirtyWarning.includes('不会清空'));

  const doctorReason = extractSwitchFailureReason(
    {
      message: '自检未通过，未修改现有引擎配置。',
      body: {
        error: '自检未通过，未修改现有引擎配置。',
        doctor: {
          ...makeDoctor('devbox', false, 'ssh_failed', 'ssh: connect to host devbox port 22: Connection refused\n'),
          category: 'ssh_failed',
        },
      },
    },
    getCopy('zh-Hans'),
  );
  assert.ok(doctorReason.includes('SSH 连接失败'));
  assert.ok(doctorReason.includes('Connection refused'));
  assert.ok(!doctorReason.endsWith('。') && !doctorReason.endsWith('.'));
});

test('extractSwitchFailureReason skips cc-remote version/host trailer lines and uses the last real error line', () => {
  const copy = getCopy('zh-Hans');
  const reasonFor = (category: string, output: string) =>
    extractSwitchFailureReason(
      {
        message: '自检未通过，未修改现有引擎配置。',
        body: {
          error: '自检未通过，未修改现有引擎配置。',
          doctor: {
            ...makeDoctor('nosuch-host.invalid', false, category, output),
            category,
          },
        },
      },
      copy,
    );

  const sampleA =
    'cc-remote 0.2.1-beansmile.3 (claude-agent-acp 0.117.1)\n' +
    'host: nosuch-host.invalid via ssh -o ControlMaster=auto -o ControlPath=/tmp/cc-remote-1000-%C -o ControlPersist=10m -o ServerAliveInterval=15 -o ServerAliveCountMax=3\n' +
    'ssh: Could not resolve hostname nosuch-host.invalid: Name or service not known\r\n' +
    'cc-remote: could not run claude on nosuch-host.invalid';
  const reasonA = reasonFor('ssh_failed', sampleA);
  assert.ok(reasonA.includes('Could not resolve hostname nosuch-host.invalid'), `got: ${reasonA}`);
  assert.ok(!reasonA.includes('claude-agent-acp'), `must not surface version line: ${reasonA}`);
  assert.ok(!reasonA.includes('could not run claude'), `must not surface cc-remote trailer: ${reasonA}`);

  const sampleB = [
    'cc-remote 0.2.1-beansmile.3 (claude-agent-acp 0.117.1)',
    'host: nobody@example-host via ssh -o ControlMaster=auto',
    '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
    '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
    '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
    'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!',
    'Host key verification failed.',
    'cc-remote: could not run claude on nobody@example-host',
  ].join('\n');
  const reasonB = reasonFor('ssh_failed', sampleB);
  assert.ok(reasonB.includes('Host key verification failed'), `got: ${reasonB}`);
  assert.ok(!reasonB.includes('claude-agent-acp'), `must not surface version line: ${reasonB}`);
  assert.ok(!reasonB.includes('@@@') && !reasonB.includes('NASTY'), `must use last line only: ${reasonB}`);

  const bannerOnly = [
    'cc-remote 0.2.1-beansmile.3 (claude-agent-acp 0.117.1)',
    'host: nosuch-host.invalid via ssh -o ControlMaster=auto -o ControlPath=/tmp/cc-remote-1000-%C',
  ].join('\n');
  const fallbackReason = reasonFor('ssh_failed', bannerOnly);
  assert.equal(fallbackReason, copy.doctorCategories.ssh_failed);
  assert.ok(!fallbackReason.includes('0.2.1') && !fallbackReason.includes('claude-agent-acp'));

  const bannerAndTrailer = `${bannerOnly}\ncc-remote: could not run claude on nosuch-host.invalid`;
  assert.equal(reasonFor('ssh_failed', bannerAndTrailer), copy.doctorCategories.ssh_failed);
});

test('three locale copies (zh-Hans, zh-Hant, en) stay in sync and preserve placeholders', () => {
  const locales = ['zh-Hans', 'zh-Hant', 'en'] as const;
  const base = getCopy('zh-Hans') as unknown as Record<string, unknown>;
  const baseKeys = Object.keys(base).sort();
  const placeholders = (s: string) => [...s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

  for (const loc of locales) {
    const copy = getCopy(loc) as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(copy).sort(), baseKeys, `${loc} keys must match`);
    for (const key of baseKeys) {
      const value = copy[key];
      if (typeof base[key] === 'string') {
        assert.equal(typeof value, 'string', `${loc}.${key} must be string`);
        assert.ok((value as string).trim().length > 0, `${loc}.${key} non-empty`);
        assert.deepEqual(
          placeholders(value as string),
          placeholders(base[key] as string),
          `${loc}.${key} placeholders must match zh-Hans`,
        );
      } else {
        assert.deepEqual(Object.keys(value as object).sort(), Object.keys(base[key] as object).sort());
      }
    }
  }

  const zh = getCopy('zh-Hans');
  assert.equal(zh.bannerNeedsSwitchTitle, '正在使用 {active}，新版 {pinned} 已安装，还没切换');
  assert.equal(zh.bannerUpToDateTitle, '正在使用 {version}（最新）');
  assert.equal(zh.bannerSwitchBtn, '切换到 {pinned}');
});

test('CcRemoteTab top banner renders all six states and update-available install never auto-switches', { timeout: 60_000 }, async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  let currentStatus = makeStatus({ activeKind: 'none', pinnedInstalled: false });
  let configPutCount = 0;
  let installPostCount = 0;
  const restoreFetch = installFetchMock(async (url, init) => {
    if (url.endsWith('/status')) {
      return new Response(JSON.stringify(currentStatus), { status: 200 });
    }
    if (url.endsWith('/install') && init?.method === 'POST') {
      installPostCount += 1;
      currentStatus = {
        ...currentStatus,
        installJob: {
          phase: 'downloading',
          version: currentStatus.pinnedVersion,
          bytesDownloaded: 10,
          totalBytes: 100,
          cancelable: true,
        },
      };
      return new Response(JSON.stringify({ ok: true, job: currentStatus.installJob }), { status: 202 });
    }
    if (url.endsWith('/config')) {
      configPutCount += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  t.after(() => restoreFetch());

  // 未安装
  const tree1 = await mountTab(CcRemoteTab);
  assert.equal(bannerState(tree1), 'not_installed');
  assert.ok(textOf(bannerNode(tree1)).includes('尚未安装 cc-remote'));
  assert.ok(tree1.root.findByProps({ 'data-testid': 'cc-remote-banner-install-btn' }));
  assert.equal(tree1.root.findAllByProps({ 'data-testid': 'cc-remote-banner-switch-btn' }).length, 0);
  await unmountTab(tree1);

  // 已装未切换
  currentStatus = makeStatus({ activeKind: 'old', pinnedInstalled: true });
  const tree2 = await mountTab(CcRemoteTab);
  assert.equal(bannerState(tree2), 'needs_switch');
  assert.ok(textOf(bannerNode(tree2)).includes(`正在使用 ${OLD}，新版 ${PINNED} 已安装，还没切换`));
  const switchBtn2 = tree2.root.findByProps({ 'data-testid': 'cc-remote-banner-switch-btn' });
  assert.equal(textOf(switchBtn2), `切换到 ${PINNED}`);
  await unmountTab(tree2);

  // 已是最新
  currentStatus = makeStatus({ activeKind: 'pinned', pinnedInstalled: true });
  const tree3 = await mountTab(CcRemoteTab);
  assert.equal(bannerState(tree3), 'up_to_date');
  assert.ok(textOf(bannerNode(tree3)).includes(`正在使用 ${PINNED}（最新）`));
  assert.equal(tree3.root.findAllByProps({ 'data-testid': 'cc-remote-banner-switch-btn' }).length, 0);
  assert.equal(tree3.root.findAllByProps({ 'data-testid': 'cc-remote-banner-install-btn' }).length, 0);
  await unmountTab(tree3);

  // 自定义路径
  currentStatus = makeStatus({ activeKind: 'custom', pinnedInstalled: true });
  const tree4 = await mountTab(CcRemoteTab);
  assert.equal(bannerState(tree4), 'custom');
  assert.ok(textOf(bannerNode(tree4)).includes('正在使用自定义路径：/usr/local/bin/my-cc-remote'));
  assert.equal(tree4.root.findAllByProps({ 'data-testid': 'cc-remote-banner-switch-btn' }).length, 0);
  await unmountTab(tree4);

  // 尚未配置引擎
  currentStatus = makeStatus({ activeKind: 'none', pinnedInstalled: true });
  const focused: string[] = [];
  const tree5 = await mountTab(CcRemoteTab, (el) => {
    if (el.props?.id === 'cc-remote-host') {
      return {
        focus: () => focused.push('focus'),
        scrollIntoView: () => focused.push('scroll'),
      };
    }
    return {};
  });
  assert.equal(bannerState(tree5), 'unconfigured');
  assert.ok(textOf(bannerNode(tree5)).includes('还没配置引擎'));
  await act(async () => {
    tree5.root.findByProps({ 'data-testid': 'cc-remote-banner-host-btn' }).props.onClick();
  });
  assert.ok(focused.includes('focus') && focused.includes('scroll'));
  await unmountTab(tree5);

  // 有新版可安装 → 安装后变成「还没切换」，不自动切换
  currentStatus = makeStatus({
    pinnedVersion: NEWER,
    activeKind: 'old',
    oldVersion: OLD,
    pinnedInstalled: false,
  });
  const tree6 = await mountTab(CcRemoteTab);
  assert.equal(bannerState(tree6), 'update_available');
  assert.ok(textOf(bannerNode(tree6)).includes(`正在使用 ${OLD}，有新版 ${NEWER} 可安装`));
  const installBtn = tree6.root.findByProps({ 'data-testid': 'cc-remote-banner-install-btn' });
  assert.equal(textOf(installBtn), '安装');

  await act(async () => {
    installBtn.props.onClick();
  });
  await flushUi();
  assert.equal(installPostCount, 1);
  assert.equal(configPutCount, 0);

  currentStatus = {
    ...makeStatus({ pinnedVersion: NEWER, activeKind: 'old', oldVersion: OLD, pinnedInstalled: true }),
    installJob: {
      phase: 'installed',
      version: NEWER,
      bytesDownloaded: 100,
      totalBytes: 100,
      cancelable: false,
    },
  };
  await act(async () => {
    await new Promise((r) => setTimeout(r, 700));
  });
  await flushUi();

  assert.equal(bannerState(tree6), 'needs_switch', 'after install finishes banner must become needs_switch');
  assert.ok(textOf(bannerNode(tree6)).includes(`正在使用 ${OLD}，新版 ${NEWER} 已安装，还没切换`));
  assert.equal(configPutCount, 0, 'install completion must not auto-switch engine config');
  await unmountTab(tree6);
});

test('CcRemoteTab banner switches copy cleanly in zh-Hant and en', { timeout: 60_000 }, async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  const status = makeStatus({ activeKind: 'old', pinnedInstalled: true });
  const restoreFetch = installFetchMock(() => new Response(JSON.stringify(status), { status: 200 }));
  t.after(() => restoreFetch());

  i18n.setLocalePreference('zh-Hant');
  t.after(() => i18n.setLocalePreference('zh-Hans'));
  const tree = await mountTab(CcRemoteTab);
  t.after(() => unmountTab(tree));

  assert.ok(textOf(bannerNode(tree)).includes(`正在使用 ${OLD}，新版 ${PINNED} 已安裝，還沒切換`));
  assert.equal(textOf(tree.root.findByProps({ 'data-testid': 'cc-remote-banner-switch-btn' })), `切換到 ${PINNED}`);

  await act(async () => {
    i18n.setLocalePreference('en');
  });
  await flushUi();
  assert.ok(textOf(bannerNode(tree)).includes(`Using ${OLD}; new version ${PINNED} is installed and not switched yet`));
  assert.equal(textOf(tree.root.findByProps({ 'data-testid': 'cc-remote-banner-switch-btn' })), `Switch to ${PINNED}`);
});

test('quick switch: confirm dialog, switching progress, success banner, saved config reuse and reload from acp.json', { timeout: 60_000 }, async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  const gate = makeDeferred<void>();
  const caseCtx = setupServiceCase({
    host: 'saved-host',
    env: { CC_REMOTE_SSH: 'ssh -p 2200', CUSTOM_KEEP: 'keep-me' },
    runCommandImpl: async (input: any) => {
      caseCtx.doctorCalls.push(input);
      if (input.args.includes('auth')) {
        return { exitCode: 0, signal: null, timedOut: false, stdout: '{"loggedIn":true}', stderr: '', durationMs: 1 };
      }
      await gate.promise;
      return { exitCode: 0, signal: null, timedOut: false, stdout: 'doctor ok', stderr: '', durationMs: 10 };
    },
  });
  const restoreFetch = mountServiceTab(caseCtx.app);
  t.after(() => restoreFetch());

  const beforeBytes = fs.readFileSync(caseCtx.acpPath, 'utf8');
  const tree = await mountTab(CcRemoteTab);
  t.after(() => unmountTab(tree));

  assert.equal(bannerState(tree), 'needs_switch');
  assert.ok(textOf(bannerNode(tree)).includes(`正在使用 ${OLD}，新版 ${PINNED} 已安装，还没切换`));

  await act(async () => {
    tree.root.findByProps({ 'data-testid': 'cc-remote-banner-switch-btn' }).props.onClick();
  });

  const dialog = switchConfirmDialog(tree);
  assert.equal(dialog.props.open, true);
  assert.ok(textOf(dialog.props.title).includes(`从 ${OLD} 切换到 ${PINNED}`));
  const descText = textOf(dialog.props.description);
  assert.ok(descText.includes(`从 ${OLD} 切换到 ${PINNED}`));
  assert.ok(descText.includes('saved-host'));
  assert.ok(descText.includes('关闭该引擎正在运行的会话'));
  assert.equal(hasTestIdInElement(dialog.props.description, 'cc-remote-switch-dirty-warn'), false);

  let confirmPromise: Promise<void> = Promise.resolve();
  await act(async () => {
    confirmPromise = Promise.resolve(dialog.props.onConfirm());
    await Promise.resolve();
  });
  await flushUi();

  assert.equal(dialog.props.open, false, 'confirm dialog closes so top banner progress stays visible');
  const switchingNode = tree.root.findByProps({ 'data-testid': 'cc-remote-switching' });
  assert.ok(textOf(switchingNode).includes(`正在自检并切换到 ${PINNED}`));
  assert.equal(tree.root.findByProps({ 'data-testid': 'cc-remote-banner-switch-btn' }).props.disabled, true);
  assert.equal(fs.readFileSync(caseCtx.acpPath, 'utf8'), beforeBytes, 'acp.json must not change before doctor passes');

  await act(async () => {
    gate.resolve();
    await confirmPromise;
  });
  await flushUi();

  assert.equal(bannerState(tree), 'up_to_date');
  assert.ok(textOf(bannerNode(tree)).includes(`正在使用 ${PINNED}（最新）`));
  assert.equal(tree.root.findAllByProps({ 'data-testid': 'cc-remote-switch-error' }).length, 0);
  assert.equal(tree.root.findAllByProps({ 'data-testid': 'cc-remote-switching' }).length, 0);

  const savedCfg = loadAcpConfig(caseCtx.acpPath).acpAgents?.['cc-remote'] as any;
  assert.equal(savedCfg.command, caseCtx.pinnedBinPath);
  assert.equal(savedCfg.name, 'Existing Remote');
  assert.equal(savedCfg.permissionMode, 'workspace_edits');
  assert.ok(savedCfg.args.includes('--extra'));
  assert.deepEqual(
    savedCfg.args.slice(savedCfg.args.indexOf('--host'), savedCfg.args.indexOf('--host') + 2),
    ['--host', 'saved-host'],
  );
  assert.equal(savedCfg.env.CC_REMOTE_SSH, 'ssh -p 2200');
  assert.equal(savedCfg.env.CUSTOM_KEEP, 'keep-me');

  const doctorRun = caseCtx.doctorCalls.find((c) => c.args.includes('doctor'));
  assert.ok(doctorRun, 'doctor must run during quick switch');
  assert.equal(doctorRun.command, caseCtx.pinnedBinPath);
  assert.deepEqual(doctorRun.args.slice(0, 2), ['--host', 'saved-host']);
  assert.equal(doctorRun.env?.unset, undefined, 'keep action must not unset CC_REMOTE_SSH');

  await unmountTab(tree);
  const reloaded = await mountTab(CcRemoteTab);
  assert.equal(bannerState(reloaded), 'up_to_date');
  assert.ok(textOf(bannerNode(reloaded)).includes(`正在使用 ${PINNED}（最新）`));
  await unmountTab(reloaded);
});

test('quick switch failure: shows concrete reason + 仍在使用 vX, leaves acp.json untouched, survives reload', { timeout: 60_000 }, async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  const caseCtx = setupServiceCase({
    host: 'nosuch-host.invalid',
    env: { CC_REMOTE_SSH: 'ssh -p 2200' },
    runCommandImpl: async (input: any) => {
      caseCtx.doctorCalls.push(input);
      return {
        exitCode: 255,
        signal: null,
        timedOut: false,
        stdout:
          'cc-remote 0.2.1-beansmile.3 (claude-agent-acp 0.117.1)\n' +
          'host: nosuch-host.invalid via ssh -o ControlMaster=auto -o ControlPath=/tmp/cc-remote-1000-%C -o ControlPersist=10m -o ServerAliveInterval=15 -o ServerAliveCountMax=3\n',
        stderr:
          'ssh: Could not resolve hostname nosuch-host.invalid: Name or service not known\r\n' +
          'cc-remote: could not run claude on nosuch-host.invalid\n',
        durationMs: 8,
      };
    },
  });
  const restoreFetch = mountServiceTab(caseCtx.app);
  t.after(() => restoreFetch());

  const beforeBytes = fs.readFileSync(caseCtx.acpPath, 'utf8');
  const tree = await mountTab(CcRemoteTab);
  t.after(() => unmountTab(tree));

  await act(async () => {
    tree.root.findByProps({ 'data-testid': 'cc-remote-banner-switch-btn' }).props.onClick();
  });
  const dialog = switchConfirmDialog(tree);
  await act(async () => {
    await dialog.props.onConfirm();
  });
  await flushUi();

  assert.equal(bannerState(tree), 'needs_switch', 'engine still on old version after failed switch');
  assert.ok(textOf(bannerNode(tree)).includes(`正在使用 ${OLD}`));
  const errNode = tree.root.findByProps({ 'data-testid': 'cc-remote-switch-error' });
  const errText = textOf(errNode);
  assert.ok(errText.includes('切换失败'), `unexpected error text: ${errText}`);
  assert.ok(errText.includes('SSH 连接失败'), `expected doctor category reason, got: ${errText}`);
  assert.ok(
    errText.includes('Could not resolve hostname nosuch-host.invalid'),
    `expected output detail, got: ${errText}`,
  );
  assert.ok(!errText.includes('claude-agent-acp'), `must not show version line in banner: ${errText}`);
  assert.ok(errText.includes(`仍在使用 ${OLD}`), `expected 仍在使用 ${OLD}, got: ${errText}`);
  assert.ok(!errText.includes('。。'), `double period in error text: ${errText}`);
  assert.equal(tree.root.findAllByProps({ 'data-testid': 'cc-remote-switching' }).length, 0);
  assert.equal(fs.readFileSync(caseCtx.acpPath, 'utf8'), beforeBytes, 'failed doctor must not modify acp.json');

  await unmountTab(tree);
  const reloaded = await mountTab(CcRemoteTab);
  assert.equal(bannerState(reloaded), 'needs_switch');
  assert.ok(textOf(bannerNode(reloaded)).includes(`正在使用 ${OLD}，新版 ${PINNED} 已安装，还没切换`));
  await unmountTab(reloaded);
});

test('quick switch with unsaved section-2 edits: cancel saves nothing, confirm neither saves nor drops edits, failure keeps edits', { timeout: 90_000 }, async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  const caseCtx = setupServiceCase({
    host: 'saved-host',
    env: { CC_REMOTE_SSH: 'ssh -p 2200' },
  });

  const putBodies: any[] = [];
  const restoreFetch = installFetchMock(async (url, init) => {
    if (url.endsWith('/api/p/cc-remote/status')) {
      return caseCtx.app.request('http://localhost/api/p/cc-remote/status', { method: 'GET' });
    }
    if (url.endsWith('/api/p/cc-remote/config') && init?.method === 'PUT') {
      putBodies.push(JSON.parse(String(init.body ?? '{}')));
      return caseCtx.app.request('http://localhost/api/p/cc-remote/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: String(init.body ?? '{}'),
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  t.after(() => restoreFetch());

  const tree = await mountTab(CcRemoteTab);
  t.after(() => unmountTab(tree));

  await act(async () => {
    hostInput(tree).props.onChange({ target: { value: 'unsaved-host' } });
    sshInput(tree).props.onChange({ target: { value: 'ssh -p 9999' } });
  });

  await act(async () => {
    tree.root.findByProps({ 'data-testid': 'cc-remote-banner-switch-btn' }).props.onClick();
  });
  let dialog = switchConfirmDialog(tree);
  assert.equal(hasTestIdInElement(dialog.props.description, 'cc-remote-switch-dirty-warn'), true);
  const dirtyText = textOf(dialog.props.description);
  assert.ok(dirtyText.includes('saved-host'), 'dirty warning explains saved host is used');
  assert.ok(dirtyText.includes('不会保存') && dirtyText.includes('不会清空'));

  await act(async () => {
    dialog.props.onOpenChange(false);
  });
  assert.equal(putBodies.length, 0, 'cancel must not send PUT /config');
  assert.equal(hostInput(tree).props.value, 'unsaved-host');
  assert.equal(sshInput(tree).props.value, 'ssh -p 9999');

  await act(async () => {
    tree.root.findByProps({ 'data-testid': 'cc-remote-banner-switch-btn' }).props.onClick();
  });
  dialog = switchConfirmDialog(tree);
  await act(async () => {
    await dialog.props.onConfirm();
  });
  await flushUi();

  assert.equal(putBodies.length, 1);
  assert.deepEqual(putBodies[0], { host: 'saved-host', source: 'managed', sshCommandAction: 'keep' });
  assert.equal(bannerState(tree), 'up_to_date');
  assert.equal(hostInput(tree).props.value, 'unsaved-host', 'unsaved host edit must not be discarded');
  assert.equal(sshInput(tree).props.value, 'ssh -p 9999', 'unsaved SSH edit must not be discarded');

  const savedCfg = loadAcpConfig(caseCtx.acpPath).acpAgents?.['cc-remote'] as any;
  assert.ok(savedCfg.args.includes('saved-host') && !savedCfg.args.includes('unsaved-host'), 'server must keep saved host');
  assert.equal(savedCfg.env.CC_REMOTE_SSH, 'ssh -p 2200', 'server must keep existing CC_REMOTE_SSH');
  await unmountTab(tree);

  const caseFail = setupServiceCase({
    host: 'saved-host',
    env: { CC_REMOTE_SSH: 'ssh -p 2200' },
    runCommandImpl: async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: 'ssh: connect to host saved-host port 22: Connection refused\n',
      durationMs: 5,
    }),
  });
  const restoreFetch2 = installFetchMock(async (url, init) => {
    if (url.endsWith('/api/p/cc-remote/status')) {
      return caseFail.app.request('http://localhost/api/p/cc-remote/status', { method: 'GET' });
    }
    if (url.endsWith('/api/p/cc-remote/config') && init?.method === 'PUT') {
      return caseFail.app.request('http://localhost/api/p/cc-remote/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: String(init.body ?? '{}'),
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  t.after(() => restoreFetch2());

  const treeFail = await mountTab(CcRemoteTab);
  t.after(() => unmountTab(treeFail));
  await act(async () => {
    hostInput(treeFail).props.onChange({ target: { value: 'unsaved-host-2' } });
  });
  await act(async () => {
    treeFail.root.findByProps({ 'data-testid': 'cc-remote-banner-switch-btn' }).props.onClick();
  });
  await act(async () => {
    await switchConfirmDialog(treeFail).props.onConfirm();
  });
  await flushUi();

  assert.ok(treeFail.root.findByProps({ 'data-testid': 'cc-remote-switch-error' }));
  assert.equal(hostInput(treeFail).props.value, 'unsaved-host-2');
  const cfgFail = loadAcpConfig(caseFail.acpPath).acpAgents?.['cc-remote'] as any;
  assert.equal(cfgFail.command, caseFail.oldBinPath);
});

test('Section 2 save wording distinguishes config-only save from version switch', { timeout: 60_000 }, async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  const caseCtx = setupServiceCase({
    host: 'devbox',
  });
  const cfg = loadAcpConfig(caseCtx.acpPath);
  const existingAgent = cfg.acpAgents?.['cc-remote'];
  assert.ok(existingAgent);
  saveAcpConfig(
    {
      acpAgents: {
        ...cfg.acpAgents,
        'cc-remote': { ...existingAgent, command: caseCtx.pinnedBinPath },
      },
    },
    caseCtx.acpPath,
  );

  const restoreFetch = mountServiceTab(caseCtx.app);
  t.after(() => restoreFetch());
  const tree = await mountTab(CcRemoteTab);
  t.after(() => unmountTab(tree));

  assert.equal(bannerState(tree), 'up_to_date');
  assert.equal(textOf(saveButton(tree)), '保存配置');

  await act(async () => {
    hostInput(tree).props.onChange({ target: { value: 'new-host' } });
  });
  assert.equal(textOf(saveButton(tree)), '保存配置');
  await act(async () => {
    saveButton(tree).props.onClick();
  });
  const saveDialog = saveConfirmDialog(tree);
  assert.equal(saveDialog.props.open, true);
  assert.ok(textOf(saveDialog.props.title).includes('保存 cc-remote 连接配置'));
  assert.ok(textOf(saveDialog.props.description).includes('不会更换当前程序版本'));
  await act(async () => {
    await saveDialog.props.onConfirm();
  });
  await flushUi();
  assert.equal(bannerState(tree), 'up_to_date');
  const afterCfg = loadAcpConfig(caseCtx.acpPath).acpAgents?.['cc-remote'] as any;
  assert.equal(afterCfg.command, caseCtx.pinnedBinPath, 'config-only save must keep current version');
  assert.ok(afterCfg.args.includes('new-host'));

  await act(async () => {
    tree.root.findAllByProps({ role: 'radio' }).find((r: any) => r.props['aria-checked'] === false).props.onClick();
  });
  assert.equal(textOf(saveButton(tree)), '保存并切换');
  await act(async () => {
    saveButton(tree).props.onClick();
  });
  assert.ok(textOf(saveConfirmDialog(tree).props.title).includes('切换 cc-remote 配置'));
});

test('service resolves activeVersion from acp.json path even when old dir is gone; custom path never needs_switch', () => {
  const ctx1 = setupServiceCase({ seedOld: false });
  saveAcpConfig(
    {
      acpAgents: {
        'cc-remote': {
          name: 'cc-remote',
          command: ctx1.oldBinPath,
          args: ['--host', 'devbox'],
          permissionMode: 'follow_policy',
          enabled: true,
        },
      },
    },
    ctx1.acpPath,
  );
  const st1 = ctx1.service.getStatus();
  assert.equal(st1.agent?.activeVersion, OLD, 'version derived from acp.json command path even if dir removed');
  assert.equal(deriveVersionBannerState(st1).kind, 'needs_switch');

  const ctx2 = setupServiceCase({ agentCommand: '/usr/local/bin/cc-remote-custom', env: {} });
  const st2 = ctx2.service.getStatus();
  assert.equal(st2.agent?.source, 'custom');
  assert.equal(st2.agent?.activeVersion, undefined);
  assert.equal(deriveVersionBannerState(st2).kind, 'custom');
});
