import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import WebSocket from 'ws';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-tunnels-'));
process.env.PI_BOT_DATA = dataDir;

const { BrowserExtTokenStore } = await import('../src/runtime/browser-ext-tokens.js');
const {
  BrowserExtTunnelManager,
  allocateBrowserExtTunnelPort,
  buildBrowserExtTunnelSshArgs,
} = await import('../src/runtime/browser-ext-tunnels.js');
const { BrowserExtRelay } = await import('../src/runtime/browser-ext-relay.js');
const { registerBrowserExt } = await import('../src/routes/browser-ext.js');
const { Hono } = await import('hono');
const { saveEnvironments } = await import('../src/domain/environments.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const environment = {
  id: 'mac-local',
  name: 'Mac 本机',
  description: '',
  host: '127.0.0.1',
  port: 2222,
  user: 'duwei',
  identityFile: '~/.ssh/id_test',
  cwd: '/tmp',
  enabled: true,
};

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

interface FakeSsh {
  script: string;
  argv: string;
  pids: string;
  terms: string;
}

function writeFakeSsh(
  dir: string,
  options: { exitCode?: number; stayAlive?: boolean; successLine?: boolean } = {},
): FakeSsh {
  const script = path.join(dir, `fake-ssh-${Math.random().toString(36).slice(2)}.sh`);
  const argv = path.join(dir, 'argv.log');
  const pids = path.join(dir, 'pids.log');
  const terms = path.join(dir, 'term.log');
  const body = [
    '#!/bin/sh',
    'port=""',
    'prev=""',
    'for a in "$@"; do',
    '  if [ "$prev" = "-R" ]; then port="$a"; fi',
    '  prev="$a"',
    'done',
    `printf '%s\\n' "$@" >> ${shellQuote(argv)}`,
    `echo "$$ $port" >> ${shellQuote(pids)}`,
    ...(options.successLine === false ? [] : ['echo "debug1: remote forward success for: $port" >&2']),
    ...(options.exitCode != null
      ? [`exit ${options.exitCode}`]
      : options.stayAlive === false
        ? ['exit 0']
        : [
            `trap 'echo "$$" >> ${shellQuote(terms)}; exit 0' TERM INT`,
            'while :; do sleep 1; done',
          ]),
    '',
  ].join('\n');
  fs.writeFileSync(script, body, { encoding: 'utf8', mode: 0o755 });
  return { script, argv, pids, terms };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('waitFor timeout');
}

function readLines(file: string): string[] {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('ssh args: loopback -R, batch/keepalive options, host key alias, identity/port and destination', () => {
  const args = buildBrowserExtTunnelSshArgs({
    env: environment,
    remotePort: 9301,
    platformPort: 3214,
    knownHostsFile: '/tmp/known_hosts',
  });
  const joined = args.join(' ');
  assert.match(joined, /-R 127\.0\.0\.1:9301:127\.0\.0\.1:3214/, '必须显式绑定目标侧 loopback');
  assert.equal(args.includes('BatchMode=yes'), true);
  assert.equal(args.includes('ExitOnForwardFailure=yes'), true);
  assert.equal(args.includes('ServerAliveInterval=15'), true);
  assert.equal(args.includes('HostKeyAlias=pi-env-mac-local'), true);
  assert.equal(args.includes('UserKnownHostsFile=/tmp/known_hosts'), true);
  assert.equal(args.includes('-p'), true);
  assert.equal(args.includes('2222'), true);
  assert.equal(args.includes('-i'), true);
  assert.ok(args.some((a) => a.endsWith('/.ssh/id_test')), '身份文件应展开 ~');
  assert.equal(args[args.length - 1], 'duwei@127.0.0.1');
  assert.equal(args.includes('-N'), true);
});

test('port allocation: lowest free, skip platform port, release reuse, exhaustion', () => {
  assert.equal(allocateBrowserExtTunnelPort([], { min: 9300, max: 9302 }, 3214), 9300);
  assert.equal(allocateBrowserExtTunnelPort([9300], { min: 9300, max: 9302 }, 3214), 9301);
  assert.equal(allocateBrowserExtTunnelPort([9300, 9301], { min: 9300, max: 9302 }, 3214), 9302);
  assert.equal(allocateBrowserExtTunnelPort([9300, 9301, 9302], { min: 9300, max: 9302 }, 3214), undefined);
  assert.equal(allocateBrowserExtTunnelPort([], { min: 9300, max: 9301 }, 9300), 9301, '必须跳过平台自身端口');
});

test('manager: enabled remote asset spawns ssh with mapped port and stops only its own child', async () => {
  const dir = fs.mkdtempSync(path.join(dataDir, 'lifecycle-'));
  const fake = writeFakeSsh(dir);
  const store = new BrowserExtTokenStore(path.join(dir, 'tokens.json'));
  const asset = store.createRemoteAsset({ label: '远程一', machineId: 'mac-local' });
  const manager = new BrowserExtTunnelManager({
    tokens: store,
    platformPort: 3214,
    dataDir: dir,
    sshBin: fake.script,
    envLookup: (id) => (id === 'mac-local' ? environment : undefined),
    establishFallbackMs: 100,
    backoffBaseMs: 20,
    backoffMaxMs: 100,
    stopGraceMs: 200,
  });
  try {
    await manager.start();
    await waitFor(() => readLines(fake.argv).length > 0);
    const args = readLines(fake.argv);
    assert.equal(args.includes('-R'), true);
    const rIndex = args.indexOf('-R');
    assert.match(args[rIndex + 1] ?? '', /^127\.0\.0\.1:\d+:127\.0\.0\.1:3214$/);
    const port = store.get(asset.assetId)?.tunnelPort;
    assert.ok(port != null);
    await waitFor(() => manager.statusFor(asset.assetId)?.phase === 'established');
    const pids = readLines(fake.pids);
    const pid = Number(pids[0]?.split(' ')[0]);
    assert.ok(pid > 0 && pidAlive(pid));

    store.setEnabled(asset.assetId, false);
    await manager.stopAsset(asset.assetId);
    await waitFor(() => !pidAlive(pid));
    assert.equal(store.get(asset.assetId)?.tunnelPort, undefined, '停用后必须释放端口');
    assert.equal(manager.statusFor(asset.assetId)?.phase, 'disabled');
    assert.deepEqual(readLines(fake.argv).filter((line) => line.startsWith('-R')), ['-R'], '不得误杀其他进程');
  } finally {
    await manager.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manager: no enabled remote asset -> no spawn, no env lookup', async () => {
  const dir = fs.mkdtempSync(path.join(dataDir, 'idle-'));
  const fake = writeFakeSsh(dir);
  const store = new BrowserExtTokenStore(path.join(dir, 'tokens.json'));
  store.mintAsset('本机资产');
  const disabled = store.createRemoteAsset({ label: '停用远程', machineId: 'mac-local' });
  store.setEnabled(disabled.assetId, false);
  let lookups = 0;
  const manager = new BrowserExtTunnelManager({
    tokens: store,
    platformPort: 3214,
    dataDir: dir,
    sshBin: fake.script,
    envLookup: (id) => {
      lookups += 1;
      return id === 'mac-local' ? environment : undefined;
    },
    establishFallbackMs: 50,
  });
  try {
    await manager.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(readLines(fake.argv), [], '没有启用远程资产时不得启动 ssh');
    assert.equal(lookups, 0, '没有启用远程资产时不得查找/探测机器');
  } finally {
    await manager.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manager: restart restores persisted port; missing machine fails without spawn', async () => {
  const dir = fs.mkdtempSync(path.join(dataDir, 'restart-'));
  const fake = writeFakeSsh(dir);
  const tokensFile = path.join(dir, 'tokens.json');
  const store = new BrowserExtTokenStore(tokensFile);
  const asset = store.createRemoteAsset({ label: '恢复', machineId: 'mac-local' });
  const options = {
    tokens: store,
    platformPort: 3214,
    dataDir: dir,
    sshBin: fake.script,
    envLookup: (id: string) => (id === 'mac-local' ? environment : undefined),
    establishFallbackMs: 50,
    stopGraceMs: 200,
  };
  const first = new BrowserExtTunnelManager(options);
  await first.start();
  await waitFor(() => readLines(fake.pids).length > 0);
  const port = store.get(asset.assetId)?.tunnelPort;
  assert.ok(port != null);
  await first.stop();

  const secondStore = new BrowserExtTokenStore(tokensFile);
  const second = new BrowserExtTunnelManager({
    ...options,
    tokens: secondStore,
    envLookup: () => undefined,
  });
  await second.start();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(readLines(fake.pids).length, 1, '机器不存在时不应启动新进程');
  assert.match(second.statusFor(asset.assetId)?.lastError ?? '', /绑定机器不存在/);
  await second.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('manager: exit retries with backoff and never leaves a timer after stop', async () => {
  const dir = fs.mkdtempSync(path.join(dataDir, 'retry-'));
  const fake = writeFakeSsh(dir, { exitCode: 7, successLine: false });
  const store = new BrowserExtTokenStore(path.join(dir, 'tokens.json'));
  const asset = store.createRemoteAsset({ label: '会退出', machineId: 'mac-local' });
  const manager = new BrowserExtTunnelManager({
    tokens: store,
    platformPort: 3214,
    dataDir: dir,
    sshBin: fake.script,
    envLookup: () => environment,
    establishFallbackMs: 50,
    backoffBaseMs: 20,
    backoffMaxMs: 40,
    stopGraceMs: 100,
  });
  try {
    await manager.start();
    await waitFor(() => readLines(fake.pids).length >= 2, 2000);
    await waitFor(() => manager.statusFor(asset.assetId)?.phase === 'failed', 2000);
    assert.equal(manager.statusFor(asset.assetId)?.phase, 'failed');
    assert.ok((manager.statusFor(asset.assetId)?.attempts ?? 0) >= 1);
  } finally {
    await manager.stop();
    const countAtStop = readLines(fake.pids).length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(readLines(fake.pids).length, countAtStop, 'stop 后不得再重连');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manager: two assets on one machine do not kill each other', async () => {
  const dir = fs.mkdtempSync(path.join(dataDir, 'multi-'));
  const fake = writeFakeSsh(dir);
  const store = new BrowserExtTokenStore(path.join(dir, 'tokens.json'));
  const a = store.createRemoteAsset({ label: 'A', machineId: 'mac-local' });
  const b = store.createRemoteAsset({ label: 'B', machineId: 'mac-local' });
  const manager = new BrowserExtTunnelManager({
    tokens: store,
    platformPort: 3214,
    dataDir: dir,
    sshBin: fake.script,
    envLookup: () => environment,
    establishFallbackMs: 50,
    stopGraceMs: 200,
  });
  const pidFor = (port: number): number | undefined => {
    for (const line of readLines(fake.pids)) {
      const [pid, r] = line.split(' ');
      if (r?.endsWith(`:${port}:127.0.0.1:3214`)) return Number(pid);
    }
    return undefined;
  };
  try {
    await manager.start();
    await waitFor(() => readLines(fake.pids).length === 2);
    const portA = store.get(a.assetId)!.tunnelPort!;
    const portB = store.get(b.assetId)!.tunnelPort!;
    assert.notEqual(portA, portB);
    const pidA = pidFor(portA);
    const pidB = pidFor(portB);
    assert.ok(pidA && pidB);

    store.setEnabled(a.assetId, false);
    await manager.stopAsset(a.assetId);
    await waitFor(() => !pidAlive(pidA));
    assert.equal(pidAlive(pidB), true, '停止 A 不得误杀 B');
  } finally {
    await manager.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('token store: remote pairing binds to prebuilt asset and rejects wrong port/disabled/expired', () => {
  const file = path.join(dataDir, 'pairing.json');
  let now = 1_700_000_000_000;
  const store = new BrowserExtTokenStore(file, () => now);
  const asset = store.createRemoteAsset({ label: '预建', tag: '东京', machineId: 'mac-local' });
  store.setTunnelPort(asset.assetId, 9300);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0]!.pairingState, 'pending');
  assert.equal(store.list()[0]!.machineId, 'mac-local');

  const minted = store.mintPairingForAsset(asset.assetId, 1000)!;
  assert.equal(minted.assetId, asset.assetId);
  assert.equal(store.list().length, 1, '不得另建资产');
  assert.equal(store.list()[0]!.pairingState, 'pairing');
  const wrongPort = store.verify(minted.token, { hostPort: 9301, hostname: '127.0.0.1', remoteAddress: '127.0.0.1' });
  assert.equal(wrongPort.ok, false);
  if (!wrongPort.ok) assert.equal(wrongPort.code, 'port_mismatch');
  assert.equal(store.list()[0]!.pairingState, 'failed');

  const reminted = store.mintPairingForAsset(asset.assetId, 1000)!;
  const ok = store.verify(reminted.token, {
    hostPort: 9300,
    hostname: '127.0.0.1',
    remoteAddress: '127.0.0.1',
  });
  assert.deepEqual(ok, { ok: true, assetId: asset.assetId, label: '预建' });
  assert.equal(store.list()[0]!.pairingState, 'paired');

  const expired = store.mintPairingForAsset(asset.assetId, 100)!;
  now += 500;
  const expiredVerdict = store.verify(expired.token, {
    hostPort: 9300,
    hostname: '127.0.0.1',
    remoteAddress: '127.0.0.1',
  });
  assert.equal(expiredVerdict.ok, false);
  if (!expiredVerdict.ok) assert.equal(expiredVerdict.code, 'expired');
  assert.equal(store.list()[0]!.pairingState, 'failed');

  store.setEnabled(asset.assetId, false);
  const disabled = store.verify(store.mintPairingForAsset(asset.assetId)?.token ?? '', {
    hostPort: 9300,
    hostname: '127.0.0.1',
  });
  assert.equal(disabled.ok, false);
  if (!disabled.ok) assert.equal(disabled.code, 'disabled');
});

test('token store: local pairing still works without any remote context', () => {
  const file = path.join(dataDir, 'local.json');
  const store = new BrowserExtTokenStore(file);
  const local = store.mintPairing('本机浏览器', 1000);
  assert.equal(store.verify(local.token).ok, true);
  assert.equal(store.list()[0]!.machineId, undefined);
});

test('relay: remote token only accepted on its tunnel port; local token unaffected', async () => {
  const tokensFile = path.join(dataDir, 'relay-tunnel.json');
  const relay = new BrowserExtRelay({ tokensFile });
  const store = relay.tokens;
  const asset = store.createRemoteAsset({ label: '隧道资产', machineId: 'mac-local' });
  const server = http.createServer();
  const detach = relay.attach(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  store.setTunnelPort(asset.assetId, port);
  const minted = store.mintPairingForAsset(asset.assetId)!;

  const connect = (wsUrl: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => reject(new Error('connect timeout')), 3000);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve(ws);
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

  const good = await connect(`ws://127.0.0.1:${port}/api/ext/ws?token=${minted.token}`);
  good.close();
  await new Promise((resolve) => setTimeout(resolve, 30));

  const wrong = store.createRemoteAsset({ label: '错端口', machineId: 'mac-local' });
  store.setTunnelPort(wrong.assetId, port + 1);
  const wrongMint = store.mintPairingForAsset(wrong.assetId)!;
  await assert.rejects(
    connect(`ws://127.0.0.1:${port}/api/ext/ws?token=${wrongMint.token}`),
    /403|Unexpected/,
  );

  const local = store.mintPairing('本机', 1000);
  const localWs = await connect(`ws://127.0.0.1:${port}/api/ext/ws?token=${local.token}`);
  localWs.close();
  await detach();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('route: pairing through a tunnel port binds the prebuilt asset instead of creating a new one', async () => {
  const relay = new BrowserExtRelay({ tokensFile: path.join(dataDir, 'route.json') });
  const asset = relay.tokens.createRemoteAsset({ label: '路由预建', machineId: 'mac-local' });
  relay.tokens.setTunnelPort(asset.assetId, 9300);
  const fakeTunnels = {
    assetByHostPort: (port: number | undefined) =>
      port === 9300 ? { assetId: asset.assetId, label: asset.label } : undefined,
    knownAssetByHostPort: () => undefined,
    isTunnelPort: (port: number | undefined) => port === 9300,
  };
  const app = new Hono();
  registerBrowserExt(app, { relay, tunnels: fakeTunnels as never });

  const res = await app.request('/api/ext/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1:9300' },
    body: JSON.stringify({ label: 'ignored' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { assetId: string; token: string; remote?: boolean };
  assert.equal(body.assetId, asset.assetId);
  assert.equal(body.remote, true);
  assert.ok(body.token.startsWith('pbt_'));
  assert.equal(relay.status().assets.length, 1, '不得新增无绑定资产');

  const direct = await app.request('/api/ext/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1:3214' },
    body: JSON.stringify({ label: '本机新增' }),
  });
  assert.equal(direct.status, 200);
  assert.equal(relay.status().assets.length, 2, '非隧道端口保持既有新建行为');
});

test('routes: disable/revoke/delete call tunnel stop and invalidate tokens', async () => {
  const relay = new BrowserExtRelay({ tokensFile: path.join(dataDir, 'route-cleanup.json') });
  const asset = relay.tokens.createRemoteAsset({ label: '清理', machineId: 'mac-local' });
  relay.tokens.setTunnelPort(asset.assetId, 9302);
  const calls: string[] = [];
  const fakeTunnels = {
    statusFor: () => ({ phase: 'established' as const, port: 9302, attempts: 0 }),
    assetByHostPort: () => undefined,
    knownAssetByHostPort: () => undefined,
    isTunnelPort: () => false,
    startAsset: async (assetId: string) => {
      calls.push(`start:${assetId}`);
    },
    stopAsset: async (assetId: string) => {
      calls.push(`stop:${assetId}`);
    },
  };
  const app = new Hono();
  registerBrowserExt(app, { relay, tunnels: fakeTunnels as never });

  const disable = await app.request(`/api/ext/assets/${asset.assetId}/disable`, { method: 'POST' });
  assert.equal(disable.status, 200);
  assert.equal(relay.tokens.get(asset.assetId)?.enabled, false);
  assert.equal(relay.tokens.get(asset.assetId)?.tunnelPort, undefined);
  assert.ok(calls.includes(`stop:${asset.assetId}`));

  const enable = await app.request(`/api/ext/assets/${asset.assetId}/enable`, { method: 'POST' });
  assert.equal(enable.status, 200);
  assert.equal(relay.tokens.get(asset.assetId)?.enabled, true);
  assert.ok(calls.includes(`start:${asset.assetId}`));

  // 重新分配端口后才能签发配对材料；模拟隧道已分配。
  relay.tokens.setTunnelPort(asset.assetId, 9302);
  const pairing = await app.request(`/api/ext/assets/${asset.assetId}/pairing`, { method: 'POST' });
  assert.equal(pairing.status, 200);
  const pairBody = (await pairing.json()) as { token: string; wsUrl: string };
  assert.match(pairBody.wsUrl, /^ws:\/\/127\.0\.0\.1:9302\/api\/ext\/ws$/);

  const revoke = await app.request(`/api/ext/assets/${asset.assetId}/revoke`, { method: 'POST' });
  assert.equal(revoke.status, 200);
  const revoked = relay.tokens.verify(pairBody.token, { hostPort: 9302, hostname: '127.0.0.1' });
  assert.equal(revoked.ok, false);
  if (!revoked.ok) assert.equal(revoked.code, 'revoked');

  const deleted = await app.request(`/api/ext/assets/${asset.assetId}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.equal(relay.tokens.get(asset.assetId, { includeRevoked: true }), undefined);
  const afterDelete = relay.tokens.verify(pairBody.token, { hostPort: 9302, hostname: '127.0.0.1' });
  assert.equal(afterDelete.ok, false);
  if (!afterDelete.ok) assert.equal(afterDelete.code, 'bad_token');
});

test('manager: target port conflict is remembered and reallocated instead of retried forever', async () => {
  const dir = fs.mkdtempSync(path.join(dataDir, 'conflict-'));
  const script = path.join(dir, 'fake-ssh-conflict.sh');
  const pids = path.join(dir, 'pids.log');
  const body = [
    '#!/bin/sh',
    'port=""',
    'prev=""',
    'for a in "$@"; do',
    '  if [ "$prev" = "-R" ]; then port="$a"; fi',
    '  prev="$a"',
    'done',
    `echo "$$ $port" >> ${shellQuote(pids)}`,
    'case "$port" in',
    '  *:9300:*) echo "remote port forwarding failed" >&2; exit 255 ;;',
    '  *) echo "debug1: remote forward success for: $port" >&2; trap "exit 0" TERM INT; while :; do sleep 1; done ;;',
    'esac',
    '',
  ].join('\n');
  fs.writeFileSync(script, body, { encoding: 'utf8', mode: 0o755 });
  const store = new BrowserExtTokenStore(path.join(dir, 'tokens.json'));
  const asset = store.createRemoteAsset({ label: '端口冲突', machineId: 'mac-local' });
  const manager = new BrowserExtTunnelManager({
    tokens: store,
    platformPort: 3214,
    dataDir: dir,
    sshBin: script,
    envLookup: () => environment,
    portRange: { min: 9300, max: 9302 },
    backoffBaseMs: 20,
    backoffMaxMs: 40,
    establishFallbackMs: 50,
    stopGraceMs: 100,
  });
  try {
    await manager.start();
    await waitFor(() => readLines(pids).length >= 2, 2000);
    await waitFor(() => manager.statusFor(asset.assetId)?.phase === 'established');
    const ports = readLines(pids).map((line) => Number(line.split(' ')[1]?.split(':')[1]));
    assert.deepEqual(ports.slice(0, 2), [9300, 9301], '第一次冲突后必须换下一个端口');
    assert.equal(store.get(asset.assetId)?.tunnelPort, 9301);
  } finally {
    await manager.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('route: a disabled/deleted tunnel port never falls back to creating a new local asset', async () => {
  const relay = new BrowserExtRelay({ tokensFile: path.join(dataDir, 'route-inactive.json') });
  const asset = relay.tokens.createRemoteAsset({ label: '已停用', machineId: 'mac-local' });
  relay.tokens.setEnabled(asset.assetId, false);
  relay.tokens.setTunnelPort(asset.assetId, 9305);
  const fakeTunnels = {
    assetByHostPort: () => undefined,
    knownAssetByHostPort: (port: number | undefined) => (port === 9305 ? relay.tokens.get(asset.assetId, { includeRevoked: true }) : undefined),
    isTunnelPort: (port: number | undefined) => port != null && port >= 9300 && port <= 9399,
  };
  const app = new Hono();
  registerBrowserExt(app, { relay, tunnels: fakeTunnels as never });
  const res = await app.request('/api/ext/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1:9305' },
    body: JSON.stringify({ label: '不应新建' }),
  });
  assert.equal(res.status, 409);
  assert.equal(relay.status().assets.length, 1, '不得新建无绑定资产');
  assert.equal(relay.tokens.get(asset.assetId)?.pairingState, 'failed');

  const orphanPort = await app.request('/api/ext/pairing', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1:9306' },
    body: JSON.stringify({ label: '也不应新建' }),
  });
  assert.equal(orphanPort.status, 409, '隧道端口池内的无主端口也不得回退成本机资产');
  assert.equal(relay.status().assets.length, 1);
});

test('manager: environment host change restarts the tunnel with the same port', async () => {
  const dir = fs.mkdtempSync(path.join(dataDir, 'env-change-'));
  const fake = writeFakeSsh(dir);
  const store = new BrowserExtTokenStore(path.join(dir, 'tokens.json'));
  const asset = store.createRemoteAsset({ label: '换机', machineId: 'mac-local' });
  let current = { ...environment };
  const manager = new BrowserExtTunnelManager({
    tokens: store,
    platformPort: 3214,
    dataDir: dir,
    sshBin: fake.script,
    envLookup: () => current,
    establishFallbackMs: 50,
    stopGraceMs: 200,
  });
  try {
    await manager.start();
    await waitFor(() => readLines(fake.pids).length === 1);
    const port = store.get(asset.assetId)?.tunnelPort;
    current = { ...environment, host: '127.0.0.2' };
    await manager.reconcileMachine('mac-local');
    await waitFor(() => readLines(fake.pids).length === 2);
    assert.equal(store.get(asset.assetId)?.tunnelPort, port, '改主机不应换映射端口');
    assert.equal(readLines(fake.argv)[readLines(fake.argv).length - 1], 'duwei@127.0.0.2');
  } finally {
    await manager.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('route: remote browser label defaults to machine name and duplicate machines are rejected', async () => {
  const second = { ...environment, id: 'mac-second', name: 'Mac 第二台', identityFile: undefined };
  const first = { ...environment, identityFile: undefined };
  saveEnvironments({ [first.id]: first, [second.id]: second });
  try {
    const relay = new BrowserExtRelay({ tokensFile: path.join(dataDir, 'route-create.json') });
    const fakeTunnels = {
      startAsset: async () => {},
      stopAsset: async () => {},
      statusFor: () => undefined,
    };
    const app = new Hono();
    registerBrowserExt(app, { relay, tunnels: fakeTunnels as never });

    const create = await app.request('/api/ext/assets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ machineId: environment.id }),
    });
    const createBody = (await create.json()) as { asset?: { label: string }; error?: string };
    assert.equal(create.status, 200, JSON.stringify(createBody));
    assert.equal(createBody.asset?.label, environment.name, '未传 label 时应复用远程机器名');

    const duplicate = await app.request('/api/ext/assets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ machineId: environment.id }),
    });
    assert.equal(duplicate.status, 409);
    const duplicateBody = (await duplicate.json()) as { error: string };
    assert.match(duplicateBody.error, /已添加浏览器/);
    assert.equal(relay.tokens.list().filter((a) => a.machineId === environment.id).length, 1);

    const other = await app.request('/api/ext/assets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ machineId: second.id }),
    });
    assert.equal(other.status, 200, '不同机器仍可各建一个');
  } finally {
    saveEnvironments({});
  }
});
