import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KernelClientBundler } from '../src/kernel/index.js';
import { REPO_BUILTIN_KERNEL_PLUGINS_DIR } from '../src/kernel/manifest.js';
import { CC_REMOTE_VERSION } from '../kernel-plugins/cc-remote/shared/constants.js';
import { h, importWeb, webRoot } from './helpers/web.js';

const testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-cc-draft-')));
const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const i18n = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');
const { installPlatformModules } = await importWeb<any>('plugins/platformModules');

function collectText(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (node.children) return node.children.map(collectText).join('');
  return '';
}

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStatus(
  host: string,
  opts?: {
    source?: 'managed' | 'custom';
    command?: string;
    hasSshCommand?: boolean;
    installJob?: {
      phase: 'idle' | 'downloading' | 'verifying' | 'installing' | 'done' | 'error' | 'cancelled';
      version: string;
      bytesDownloaded: number;
      totalBytes?: number;
      cancelable: boolean;
    };
  },
) {
  const source = opts?.source ?? 'managed';
  const command = opts?.command ?? '/opt/cc-remote/cc-remote';
  const hasSshCommand = opts?.hasSshCommand ?? false;
  return {
    pluginVersion: '0.1.0',
    pinnedVersion: CC_REMOTE_VERSION,
    releaseUrl: `https://github.com/beansmile/cc-remote/releases/tag/${CC_REMOTE_VERSION}`,
    platform: {
      os: 'linux',
      arch: 'x64',
      translatedFromRosetta: false,
      supported: true,
      assetName: 'cc-remote-linux-x64',
    },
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
      inUseByAgent: source === 'managed',
    },
    installedVersions: [],
    installJob: opts?.installJob ?? { phase: 'idle', version: CC_REMOTE_VERSION, bytesDownloaded: 0, cancelable: false },
    agent: {
      id: 'cc-remote',
      name: 'cc-remote',
      command,
      args: ['--host', host],
      envKeys: hasSshCommand ? ['CC_REMOTE_SSH'] : [],
      permissionMode: 'follow_policy',
      timeoutSec: 300,
      enabled: true,
      connected: false,
      authenticated: 'unknown',
      needsAuth: false,
      parsedHost: host,
      otherArgs: [],
      hasSshCommand,
      source,
    },
    warnings: [],
    authLoginCmdHint: `${command} --host ${host} --cli auth login`,
  };
}

function makeDoctor(host: string, ok = true) {
  return {
    ok,
    category: ok ? 'ok' : 'ssh_failed',
    exitCode: ok ? 0 : 1,
    timedOut: false,
    commandSummary: `/opt/cc-remote/cc-remote --host ${host} doctor`,
    output: ok ? `doctor ok for ${host}` : `ssh failed for ${host}`,
    authLoginHint: `/opt/cc-remote/cc-remote --host ${host} --cli auth login`,
    durationMs: 42,
    ...(ok ? { authStatus: 'logged_in' as const } : {}),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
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

function findButton(tree: any, label: string) {
  const btn = tree.root.findAllByType('button').find((b: any) => collectText(b) === label);
  assert.ok(btn, `expected button "${label}"`);
  return btn;
}

function hostInput(tree: any) {
  return tree.root.findByProps({ id: 'cc-remote-host' });
}

function sshInput(tree: any) {
  return tree.root.findByProps({ id: 'cc-remote-ssh-cmd' });
}

async function triggerSaveAndConfirm(tree: any) {
  const saveBtn = tree.root.findByProps({ 'data-testid': 'cc-remote-save-btn' });
  await act(async () => {
    saveBtn.props.onClick();
  });
  const dialog = tree.root.find(
    (n: any) => n.props?.open === true && n.props?.confirmText === '开始检查并保存' && typeof n.props?.onConfirm === 'function',
  );
  await act(async () => {
    dialog.props.onConfirm();
  });
  await flushUi();
}

test('CcRemoteTab: delayed save locks inputs, preserves concurrent edits, and marks doctor target stale', async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  const putDeferred = makeDeferred<Response>();
  const putBodies: Array<Record<string, unknown>> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/status')) return jsonResponse(makeStatus('alpha'));
    if (url.endsWith('/config')) {
      putBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return putDeferred.promise;
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  let tree: any;
  await act(async () => {
    tree = create(h(CcRemoteTab));
  });
  await flushUi();

  assert.equal(hostInput(tree).props.value, 'alpha');

  // Start save for alpha and hold response.
  await triggerSaveAndConfirm(tree);
  assert.equal(putBodies.length, 1);
  assert.equal(putBodies[0]?.host, 'alpha');

  // Form controls and Refresh button must be disabled while save is in flight.
  assert.equal(hostInput(tree).props.disabled, true);
  assert.equal(sshInput(tree).props.disabled, true);
  assert.equal(findButton(tree, '刷新').props.disabled, true);
  const radios = tree.root.findAllByProps({ role: 'radio' });
  assert.equal(radios.length, 2);
  for (const r of radios) assert.equal(r.props.disabled, true);

  // Even if onChange fires programmatically during save, new input must not be silently wiped.
  await act(async () => {
    hostInput(tree).props.onChange({ target: { value: 'gamma' } });
    sshInput(tree).props.onChange({ target: { value: 'ssh -p 2222' } });
  });
  assert.equal(hostInput(tree).props.value, 'gamma');
  assert.equal(sshInput(tree).props.value, 'ssh -p 2222');

  // Resolve save with alpha on the server.
  await act(async () => {
    putDeferred.resolve(
      jsonResponse({
        ok: true,
        status: makeStatus('alpha'),
        doctor: makeDoctor('alpha', true),
      }),
    );
  });
  await flushUi();

  // Engine status shows alpha, while new unsaved edits (gamma + SSH cmd) are preserved and flagged.
  assert.match(collectText(tree.root.findByProps({ 'data-testid': 'cc-remote-section-engine' })), /alpha/);
  assert.equal(hostInput(tree).props.value, 'gamma');
  assert.equal(sshInput(tree).props.value, 'ssh -p 2222');
  assert.equal(hostInput(tree).props.disabled, false);
  const warnNotice = tree.root.findAllByProps({ role: 'status' }).find((n: any) =>
    String(n.props.className).includes('pibot-cc-remote-alert-warn') && collectText(n).includes('alpha'),
  );
  assert.ok(warnNotice, 'expected warning notice clarifying alpha was saved and new edits were kept');
  assert.match(collectText(warnNotice), /尚未保存/);

  // Doctor result identifies alpha and explicitly warns it is stale for gamma / unsaved SSH edit.
  const targetText = collectText(tree.root.findByProps({ 'data-testid': 'cc-remote-doctor-target' }));
  assert.match(targetText, /alpha/);
  const staleBanner = tree.root.findByProps({ 'data-testid': 'cc-remote-doctor-stale' });
  assert.match(collectText(staleBanner), /alpha/);
  assert.match(collectText(staleBanner), /不一致/);

  await act(async () => {
    tree.unmount();
  });
});

test('CcRemoteTab: normal save clears submitted sshCommand without false stale warning; subsequent edit flags stale', async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  const putBodies: Array<Record<string, unknown>> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/status')) return jsonResponse(makeStatus('alpha'));
    if (url.endsWith('/config')) {
      putBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({
        ok: true,
        status: makeStatus('alpha', { hasSshCommand: true }),
        doctor: makeDoctor('alpha', true),
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  let tree: any;
  await act(async () => {
    tree = create(h(CcRemoteTab));
  });
  await flushUi();

  await act(async () => {
    sshInput(tree).props.onChange({ target: { value: 'ssh -p 2222' } });
  });
  await triggerSaveAndConfirm(tree);

  assert.equal(putBodies[0]?.sshCommandAction, 'set');
  assert.equal(putBodies[0]?.sshCommand, 'ssh -p 2222');
  assert.equal(sshInput(tree).props.value, '');
  assert.equal(tree.root.findAllByProps({ 'data-testid': 'cc-remote-doctor-stale' }).length, 0);
  const okNotice = tree.root.findAllByProps({ role: 'status' }).find((n: any) =>
    String(n.props.className).includes('pibot-cc-remote-alert-ok'),
  );
  assert.ok(okNotice, 'expected success notice after clean save');

  await act(async () => {
    hostInput(tree).props.onChange({ target: { value: 'gamma' } });
  });
  assert.equal(tree.root.findAllByProps({ 'data-testid': 'cc-remote-doctor-stale' }).length, 1);

  await act(async () => {
    tree.unmount();
  });
});

test('CcRemoteTab: 409 conflict then manual Refresh syncs unmodified draft and avoids overwriting beta', async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  let serverStatus = makeStatus('alpha');
  let failNextSaveWith409 = true;
  const putBodies: Array<Record<string, unknown>> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/status')) return jsonResponse(serverStatus);
    if (url.endsWith('/config')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      putBodies.push(body);
      if (failNextSaveWith409) {
        failNextSaveWith409 = false;
        serverStatus = makeStatus('beta', {
          source: 'custom',
          command: '/usr/local/bin/cc-remote-beta',
          hasSshCommand: true,
        });
        return jsonResponse(
          { ok: false, code: 'config_changed', error: '配置已被修改，请刷新后重试。' },
          409,
        );
      }
      serverStatus = makeStatus(String(body.host), {
        source: body.source,
        command: body.customCommand ?? '/opt/cc-remote/cc-remote',
        hasSshCommand: true,
      });
      return jsonResponse({
        ok: true,
        status: serverStatus,
        doctor: makeDoctor(String(body.host), true),
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  let tree: any;
  await act(async () => {
    tree = create(h(CcRemoteTab));
  });
  await flushUi();

  // First save hits 409 because remote changed alpha -> beta.
  await triggerSaveAndConfirm(tree);
  assert.equal(putBodies[0]?.host, 'alpha');
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length > 0, true);

  // Click manual Refresh -> both Engine status and unedited form must sync to beta, and 409 alert clears.
  await act(async () => {
    findButton(tree, '刷新').props.onClick();
  });
  await flushUi();

  assert.match(collectText(tree.root.findByProps({ 'data-testid': 'cc-remote-section-engine' })), /beta/);
  assert.equal(hostInput(tree).props.value, 'beta');
  assert.equal(tree.root.findByProps({ id: 'cc-remote-custom-path' }).props.value, '/usr/local/bin/cc-remote-beta');
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0, 'expected 409 error alert to clear after clean manual refresh');

  // Re-saving submits beta instead of overwriting beta back to alpha.
  await triggerSaveAndConfirm(tree);
  assert.equal(putBodies.length, 2);
  assert.equal(putBodies[1]?.host, 'beta');
  assert.equal(putBodies[1]?.source, 'custom');
  assert.equal(putBodies[1]?.customCommand, '/usr/local/bin/cc-remote-beta');
  assert.equal(putBodies[1]?.sshCommandAction, 'keep');
  assert.ok(
    tree.root.findAllByProps({ role: 'status' }).some((n: any) =>
      String(n.props.className).includes('pibot-cc-remote-alert-ok'),
    ),
    'expected green success notice after save',
  );

  // Clean manual refresh must not wipe out a fresh success notice.
  await act(async () => {
    findButton(tree, '刷新').props.onClick();
  });
  await flushUi();
  assert.ok(
    tree.root.findAllByProps({ role: 'status' }).some((n: any) =>
      String(n.props.className).includes('pibot-cc-remote-alert-ok'),
    ),
    'expected clean manual refresh to preserve fresh success notice',
  );

  await act(async () => {
    tree.unmount();
  });
});

test('CcRemoteTab: manual Refresh syncs unmodified fields while preserving dirty edits without silent loss', async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('en');

  let serverStatus = makeStatus('alpha');
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.endsWith('/status')) return jsonResponse(serverStatus);
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  let tree: any;
  await act(async () => {
    tree = create(h(CcRemoteTab));
  });
  await flushUi();

  // Case 1: edit only SSH command; server updates host alpha -> beta.
  await act(async () => {
    sshInput(tree).props.onChange({ target: { value: 'ssh -p 2200' } });
  });
  serverStatus = makeStatus('beta');
  await act(async () => {
    findButton(tree, 'Refresh').props.onClick();
  });
  await flushUi();

  assert.equal(hostInput(tree).props.value, 'beta');
  assert.equal(sshInput(tree).props.value, 'ssh -p 2200');
  const keptNotice1 = tree.root.findAllByProps({ role: 'status' }).find((n: any) =>
    String(n.props.className).includes('pibot-cc-remote-alert-warn'),
  );
  assert.ok(keptNotice1, 'expected warning notice when local SSH edit is preserved');

  // Case 2: edit host beta -> local-gamma; server updates beta -> delta.
  await act(async () => {
    hostInput(tree).props.onChange({ target: { value: 'local-gamma' } });
  });
  serverStatus = makeStatus('delta');
  await act(async () => {
    findButton(tree, 'Refresh').props.onClick();
  });
  await flushUi();

  assert.match(collectText(tree.root.findByProps({ 'data-testid': 'cc-remote-section-engine' })), /delta/);
  assert.equal(hostInput(tree).props.value, 'local-gamma');
  assert.equal(sshInput(tree).props.value, 'ssh -p 2200');

  await act(async () => {
    tree.unmount();
  });
});

test('CcRemoteTab: ignores out-of-order status responses and flags stale doctor if edited mid-check', async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  let statusCall = 0;
  const refresh1 = makeDeferred<Response>();
  const doctorDeferred = makeDeferred<Response>();
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.endsWith('/status')) {
      statusCall += 1;
      if (statusCall === 1) return jsonResponse(makeStatus('alpha'));
      if (statusCall === 2) return refresh1.promise;
      return jsonResponse(makeStatus('fresh-host'));
    }
    if (url.endsWith('/doctor')) return doctorDeferred.promise;
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  let tree: any;
  await act(async () => {
    tree = create(h(CcRemoteTab));
  });
  await flushUi();

  // Trigger slow refresh #1, then fast refresh #2, then resolve #1 last.
  await act(async () => {
    findButton(tree, '刷新').props.onClick();
  });
  await act(async () => {
    findButton(tree, '刷新').props.onClick();
  });
  await flushUi();
  assert.equal(hostInput(tree).props.value, 'fresh-host');

  await act(async () => {
    refresh1.resolve(jsonResponse(makeStatus('stale-host')));
  });
  await flushUi();
  assert.equal(hostInput(tree).props.value, 'fresh-host');
  assert.match(collectText(tree.root.findByProps({ 'data-testid': 'cc-remote-section-engine' })), /fresh-host/);

  // Doctor started for fresh-host locks inputs; programmatic edit marks result stale once resolved.
  await act(async () => {
    findButton(tree, '运行自检').props.onClick();
  });
  assert.equal(hostInput(tree).props.disabled, true);
  await act(async () => {
    hostInput(tree).props.onChange({ target: { value: 'other-host' } });
  });
  await act(async () => {
    doctorDeferred.resolve(jsonResponse({ ok: true, doctor: makeDoctor('fresh-host', true) }));
  });
  await flushUi();

  assert.equal(hostInput(tree).props.value, 'other-host');
  assert.match(collectText(tree.root.findByProps({ 'data-testid': 'cc-remote-doctor-target' })), /fresh-host/);
  assert.equal(tree.root.findAllByProps({ 'data-testid': 'cc-remote-doctor-stale' }).length, 1);

  await act(async () => {
    tree.unmount();
  });
});

test('CcRemoteTab: install poll during in-flight manual Refresh does not drop draft sync', async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  const downloadingJob = {
    phase: 'downloading' as const,
    version: CC_REMOTE_VERSION,
    bytesDownloaded: 256,
    totalBytes: 1024,
    cancelable: true,
  };
  let statusCall = 0;
  const manualDeferred = makeDeferred<Response>();
  const pollSeen = makeDeferred<void>();
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.endsWith('/status')) {
      statusCall += 1;
      if (statusCall === 1) return jsonResponse(makeStatus('alpha', { installJob: downloadingJob }));
      if (statusCall === 2) return manualDeferred.promise;
      pollSeen.resolve();
      return jsonResponse(makeStatus('beta', { installJob: downloadingJob }));
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  let tree: any;
  await act(async () => {
    tree = create(h(CcRemoteTab));
  });
  await flushUi();

  assert.equal(hostInput(tree).props.value, 'alpha');

  // Edit SSH locally so we also verify dirty edits survive and trigger keptDirty warning.
  await act(async () => {
    sshInput(tree).props.onChange({ target: { value: 'ssh -p 2201' } });
  });

  // Start manual refresh and hold its response until the 500ms install poll returns beta.
  await act(async () => {
    findButton(tree, '刷新').props.onClick();
  });
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pollSeen.promise,
      new Promise((_, reject) => {
        pollTimer = setTimeout(() => reject(new Error('install poll did not fire in time')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(pollTimer);
  }
  await flushUi();

  // Poll updates engine status to beta without mutating draft.
  assert.match(collectText(tree.root.findByProps({ 'data-testid': 'cc-remote-section-engine' })), /beta/);
  assert.equal(hostInput(tree).props.value, 'alpha');

  // Releasing manual refresh must sync unmodified host to beta while keeping dirty SSH edit + warning.
  await act(async () => {
    manualDeferred.resolve(jsonResponse(makeStatus('beta', { installJob: downloadingJob })));
  });
  await flushUi();

  assert.equal(hostInput(tree).props.value, 'beta');
  assert.equal(sshInput(tree).props.value, 'ssh -p 2201');
  const warnNotice = tree.root.findAllByProps({ role: 'status' }).find((n: any) =>
    String(n.props.className).includes('pibot-cc-remote-alert-warn'),
  );
  assert.ok(warnNotice, 'expected keptDirty warning notice after manual refresh completes behind poll');

  await act(async () => {
    tree.unmount();
  });
});

test('CcRemoteTab: switching language during in-flight manual Refresh does not trigger init or drop draft sync', async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  let statusCall = 0;
  const manualDeferred = makeDeferred<Response>();
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.endsWith('/status')) {
      statusCall += 1;
      if (statusCall === 1) return jsonResponse(makeStatus('alpha'));
      if (statusCall === 2) return manualDeferred.promise;
      return jsonResponse(makeStatus('beta'));
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  let tree: any;
  await act(async () => {
    tree = create(h(CcRemoteTab));
  });
  await flushUi();

  assert.equal(hostInput(tree).props.value, 'alpha');

  await act(async () => {
    sshInput(tree).props.onChange({ target: { value: 'ssh -p 2202' } });
  });

  // Start manual refresh (call #2) and hold it while switching language to English.
  await act(async () => {
    findButton(tree, '刷新').props.onClick();
  });
  const callsBeforeLocaleSwitch = statusCall;

  await act(async () => {
    i18n.setLocalePreference('en');
  });
  await flushUi();

  assert.equal(statusCall, callsBeforeLocaleSwitch, 'language switch must not re-fire init /status request');
  assert.ok(findButton(tree, 'Refresh'), 'expected UI labels to update to English');
  assert.equal(hostInput(tree).props.value, 'alpha');

  // Releasing manual refresh must sync unmodified host to beta, keep dirty SSH edit, and use English notice copy.
  await act(async () => {
    manualDeferred.resolve(jsonResponse(makeStatus('beta')));
  });
  await flushUi();

  assert.equal(hostInput(tree).props.value, 'beta');
  assert.equal(sshInput(tree).props.value, 'ssh -p 2202');
  const warnNotice = tree.root.findAllByProps({ role: 'status' }).find((n: any) =>
    String(n.props.className).includes('pibot-cc-remote-alert-warn'),
  );
  assert.ok(warnNotice, 'expected keptDirty warning notice after manual refresh completes post locale switch');
  assert.match(collectText(warnNotice), /Unsaved local edits were kept/);

  await act(async () => {
    tree.unmount();
  });
});

test('CcRemoteTab: hidden customCommand draft does not flag dirty when source is managed', async (t) => {
  const CcRemoteTab = await loadCcRemoteTab();
  i18n.setLocalePreference('zh-Hans');

  let serverStatus = makeStatus('alpha', { source: 'managed' });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.endsWith('/status')) return jsonResponse(serverStatus);
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  let tree: any;
  await act(async () => {
    tree = create(h(CcRemoteTab));
  });
  await flushUi();

  const radios = () => tree.root.findAllByProps({ role: 'radio' });
  // managed -> custom (type path) -> managed
  await act(async () => {
    radios()[1].props.onClick();
  });
  await act(async () => {
    tree.root.findByProps({ id: 'cc-remote-custom-path' }).props.onChange({
      target: { value: '/tmp/ignored-custom' },
    });
  });
  await act(async () => {
    radios()[0].props.onClick();
  });

  // Server updates host alpha -> beta (still managed); manual Refresh must not report keptDirty.
  serverStatus = makeStatus('beta', { source: 'managed' });
  await act(async () => {
    findButton(tree, '刷新').props.onClick();
  });
  await flushUi();

  assert.equal(hostInput(tree).props.value, 'beta');
  assert.equal(
    tree.root.findAllByProps({ role: 'status' }).some((n: any) =>
      String(n.props.className).includes('pibot-cc-remote-alert-warn'),
    ),
    false,
    'expected no keptDirty warning for hidden customCommand in managed mode',
  );

  // Toggling back to custom confirms the stale hidden value was cleared to baseline.
  await act(async () => {
    radios()[1].props.onClick();
  });
  assert.equal(tree.root.findByProps({ id: 'cc-remote-custom-path' }).props.value, '');

  // Staying on custom with an active edit must still keep it and warn.
  await act(async () => {
    tree.root.findByProps({ id: 'cc-remote-custom-path' }).props.onChange({
      target: { value: '/tmp/active-custom' },
    });
  });
  serverStatus = makeStatus('gamma', { source: 'managed' });
  await act(async () => {
    findButton(tree, '刷新').props.onClick();
  });
  await flushUi();

  assert.equal(hostInput(tree).props.value, 'gamma');
  assert.equal(tree.root.findByProps({ id: 'cc-remote-custom-path' }).props.value, '/tmp/active-custom');
  assert.ok(
    tree.root.findAllByProps({ role: 'status' }).some((n: any) =>
      String(n.props.className).includes('pibot-cc-remote-alert-warn'),
    ),
    'expected keptDirty warning when custom path is edited in custom mode',
  );

  await act(async () => {
    tree.unmount();
  });
});

test.after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});
