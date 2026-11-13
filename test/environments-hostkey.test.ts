import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// 主机密钥默认不自动信任（R-b / D138）：全部用 mock，绝不发起真实 SSH 连接（AGENTS.md §3.5）。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-hostkey-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { hostKeyFingerprintsFromLines, parseHostKeyFingerprints, getEnvironment, upsertEnvironment } = await import(
  '../src/domain/environments.js'
);
const { EnvironmentsPool, HostKeyConfirmationRequiredError } = await import('../src/runtime/environments-pool.js');
const { HostKeyChangedError, HostKeyUnknownError } = await import('@earendil-works/pi-env');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const knownHostsPath = path.join(data, 'ssh', 'known_hosts');

/** known_hosts 当前内容；文件不存在时返回空串，便于逐字比对「有没有被写过」。 */
function knownHostsContent(): string {
  return fs.existsSync(knownHostsPath) ? fs.readFileSync(knownHostsPath, 'utf8') : '';
}

// 一份结构真实的 ssh-ed25519 公钥（4+11 字节类型头 + 32 字节密钥），指纹可独立算出。
const ED25519_KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIORAYh6uT9wOO5Qpc5Q2Hay3rVP3ijeek015DDnv2Ohj';

function keyLine(alias: string, key: string = ED25519_KEY): string {
  return `${alias} ssh-ed25519 ${key}`;
}

/** 与 `ssh-keygen -lf` 同形的指纹：base64(sha256(公钥二进制)) 去掉 `=` 填充。 */
function expectedFingerprint(key: string = ED25519_KEY): string {
  const digest = crypto.createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

/** 连接成功的假连接对象（probe 只用到 info() / close()）。 */
function okConnection(version = '0.1.0') {
  return {
    connection: {
      info: async () => ({ version, pid: 4321, cwd: '/home/ubuntu' }),
      close: () => {},
    } as any,
    remote: {
      platform: 'linux' as const,
      arch: 'arm64' as const,
      home: '/home/ubuntu',
      warnings: [],
    },
  };
}

function makeEnv(id: string, host: string) {
  return {
    id,
    name: `Machine ${id}`,
    description: '',
    host,
    port: 22,
    user: 'ubuntu',
    cwd: '/home/ubuntu',
  };
}

test('指纹换算：known_hosts 行 -> SHA256 指纹与算法，解析 ssh-keygen 输出同形', () => {
  const [fp] = hostKeyFingerprintsFromLines([keyLine('pi-env-alpha')]);
  assert.ok(fp);
  assert.equal(fp.fingerprint, expectedFingerprint());
  assert.equal(fp.algorithm, 'ED25519');
  assert.equal(fp.bits, 256);

  // RSA 的位数不从 ASN.1 猜；ecdsa 从曲线名取位数
  const [ecdsa] = hostKeyFingerprintsFromLines(['pi-env-alpha ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAA==']);
  assert.equal(ecdsa.algorithm, 'ECDSA');
  assert.equal(ecdsa.bits, 384);
  const [rsa] = hostKeyFingerprintsFromLines(['pi-env-alpha ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQ==']);
  assert.equal(rsa.algorithm, 'RSA');
  assert.equal(rsa.bits, undefined);

  // 解析不出的行跳过，不抛错
  assert.deepEqual(hostKeyFingerprintsFromLines(['', 'garbage', 'alias-only ssh-ed25519']), []);

  // ssh-keygen -lf 输出 -> 同一形状
  assert.deepEqual(parseHostKeyFingerprints([`256 ${expectedFingerprint()} no comment (ED25519)`]), [
    { algorithm: 'ED25519', fingerprint: expectedFingerprint(), bits: 256 },
  ]);
  assert.deepEqual(parseHostKeyFingerprints(['not a fingerprint line']), []);
});

test('a. 未知主机 probe：返回 host_key_unknown + 指纹，known_hosts 逐字不变', async () => {
  const env = makeEnv('pending-box', 'pending.internal');
  const pool = new EnvironmentsPool(data);
  const scannedLine = keyLine('pi-env-pending-box');

  pool.scanHostKey = async () => ({
    lines: [scannedLine],
    fingerprints: [`256 ${expectedFingerprint()} no comment (ED25519)`],
  });
  pool['doConnectSsh'] = async () => {
    throw new HostKeyUnknownError('The host key of pending.internal is not trusted yet');
  };

  const before = knownHostsContent();
  await assert.rejects(
    async () => await pool.probe(env),
    (err: any) => {
      assert.ok(err instanceof HostKeyConfirmationRequiredError, '必须回结构化的「待确认」错误，而不是自动信任');
      assert.equal(err.envId, 'pending-box');
      assert.deepEqual(err.fingerprints, [{ algorithm: 'ED25519', fingerprint: expectedFingerprint(), bits: 256 }]);
      assert.deepEqual(err.lines, [scannedLine]);
      return true;
    },
  );

  // 没确认就没写：文件内容逐字相同（含「文件根本不存在」这种情形）
  assert.equal(knownHostsContent(), before);
  assert.ok(!knownHostsContent().includes('pi-env-pending-box'));
});

test('a. 指纹无法从 ssh-keygen 输出解析时，从 known_hosts 行本地算（UI 总要拿到指纹）', async () => {
  const env = makeEnv('fallback-box', 'fallback.internal');
  const pool = new EnvironmentsPool(data);
  const scannedLine = keyLine('pi-env-fallback-box');
  pool.scanHostKey = async () => ({ lines: [scannedLine], fingerprints: ['no fingerprint here'] });
  pool['doConnectSsh'] = async () => {
    throw new HostKeyUnknownError('host key not trusted');
  };

  await assert.rejects(
    async () => await pool.probe(env),
    (err: any) => {
      assert.ok(err instanceof HostKeyConfirmationRequiredError);
      assert.deepEqual(err.fingerprints, [{ algorithm: 'ED25519', fingerprint: expectedFingerprint(), bits: 256 }]);
      return true;
    },
  );
});

test('a. HTTP POST /probe：默认 409 host_key_unknown，带指纹与待接受的行，不写 known_hosts', async () => {
  upsertEnvironment(makeEnv('http-pending-box', 'http-pending.internal'));
  const pool = platform.environmentsPool;
  const scannedLine = keyLine('pi-env-http-pending-box');
  const origScan = pool.scanHostKey.bind(pool);
  const origConnect = pool['doConnectSsh'].bind(pool);

  try {
    pool.scanHostKey = async () => ({
      lines: [scannedLine],
      fingerprints: [`256 ${expectedFingerprint()} no comment (ED25519)`],
    });
    pool['doConnectSsh'] = async () => {
      throw new HostKeyUnknownError('host key not trusted');
    };

    const before = knownHostsContent();
    // 完全不传 autoAccept：默认必须走人工确认
    const res = await app.request('/api/environments/http-pending-box/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'host_key_unknown');
    assert.match(body.error, /核对/);
    assert.deepEqual(body.hostKey.lines, [scannedLine]);
    assert.deepEqual(body.hostKey.fingerprints, [
      { algorithm: 'ED25519', fingerprint: expectedFingerprint(), bits: 256 },
    ]);

    assert.equal(knownHostsContent(), before, '未确认前 known_hosts 必须不变');
  } finally {
    pool.scanHostKey = origScan;
    pool['doConnectSsh'] = origConnect;
  }
});

test('b. accept 之后：known_hosts 写入该主机、再 probe 成功、指纹与时间落盘', async () => {
  upsertEnvironment(makeEnv('accept-box', 'accept.internal'));
  const pool = platform.environmentsPool;
  const acceptedLine = keyLine('pi-env-accept-box');

  let acceptBody: any;
  const origScanB = pool.scanHostKey.bind(pool);
  try {
    pool.scanHostKey = async () => ({ lines: [acceptedLine], fingerprints: [] });
    // 1. 用户核对后调 accept（未确认前 known_hosts 里没有这台机器）
    assert.ok(!knownHostsContent().includes('pi-env-accept-box'));
    const acceptRes = await app.request('/api/environments/accept-box/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lines: [acceptedLine] }),
    });
    assert.equal(acceptRes.status, 200);
    acceptBody = await acceptRes.json();
    assert.equal(acceptBody.ok, true);
    assert.deepEqual(acceptBody.hostKey.fingerprints, [
      { algorithm: 'ED25519', fingerprint: expectedFingerprint(), bits: 256 },
    ]);
    assert.ok(!Number.isNaN(Date.parse(acceptBody.hostKey.acceptedAt)), 'acceptedAt 必须是可解析的时间');

    // known_hosts 真的写进去了
    assert.ok(knownHostsContent().includes(acceptedLine));

  } finally {
    pool.scanHostKey = origScanB;
  }

  // 2. 再 probe：主机已在 known_hosts 里，连接直接成功
  const origConnect = pool['doConnectSsh'].bind(pool);
  try {
    pool['doConnectSsh'] = async () => okConnection('1.2.3');
    const probeRes = await app.request('/api/environments/accept-box/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(probeRes.status, 200);
    const probeBody = await probeRes.json();
    assert.equal(probeBody.ok, true);
    assert.equal(probeBody.platform, 'linux');
    assert.equal(probeBody.daemonInfo?.version, '1.2.3');
  } finally {
    pool['doConnectSsh'] = origConnect;
  }

  // 3. 指纹 + 接受时间落在 environments.yaml 里，并通过列表接口暴露给 UI
  assert.equal(getEnvironment('accept-box')?.hostKey?.acceptedAt, acceptBody.hostKey.acceptedAt);
  const listRes = await app.request('/api/environments');
  const list = await listRes.json();
  const listed = list.find((item: any) => item.id === 'accept-box');
  assert.equal(listed.hostKey.acceptedAt, acceptBody.hostKey.acceptedAt);
  assert.equal(listed.hostKey.fingerprints[0].fingerprint, expectedFingerprint());
});

test('c. 已信任主机：直接成功，不扫描也不弹确认', async () => {
  const env = makeEnv('trusted-box', 'trusted.internal');
  const pool = new EnvironmentsPool(data);
  let scans = 0;
  pool.scanHostKey = async () => {
    scans++;
    return { lines: [], fingerprints: [] };
  };
  pool['doConnectSsh'] = async () => okConnection('2.0.0');

  const before = knownHostsContent();
  const result = await pool.probe(env);
  assert.equal(result.platform, 'linux');
  assert.equal(result.daemonInfo?.version, '2.0.0');
  assert.equal(scans, 0, '已信任的主机不该再扫指纹');
  assert.equal(knownHostsContent(), before, '已信任主机不重写 known_hosts');
});

test('d. 主机密钥变化：仍然 409 host_key_changed，绝不自动接受（回归）', async () => {
  upsertEnvironment(makeEnv('changed-box', 'changed.internal'));
  const pool = platform.environmentsPool;
  const origScan = pool.scanHostKey.bind(pool);
  const origConnect = pool['doConnectSsh'].bind(pool);

  try {
    let scans = 0;
    pool.scanHostKey = async () => {
      scans++;
      return { lines: [keyLine('pi-env-changed-box', 'AAAAC3NzaC1lZDI1NTE5AAAAINEWKEY99999999999999999999999999999999999999999')], fingerprints: [] };
    };
    pool['doConnectSsh'] = async () => {
      throw new HostKeyChangedError('The host key of changed.internal changed; remove the old key to continue');
    };

    const before = knownHostsContent();
    const res = await app.request('/api/environments/changed-box/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'host_key_changed');
    assert.match(body.error, /主机密钥已变动/);
    assert.equal(scans, 0, '密钥变化时不应扫描/覆盖');
    assert.equal(knownHostsContent(), before);
  } finally {
    pool.scanHostKey = origScan;
    pool['doConnectSsh'] = origConnect;
  }
});

test('e. D231：probe 显式 autoAccept: true 回 400 auto_accept_unsupported，不连接、不扫描、不写 known_hosts', async () => {
  upsertEnvironment(makeEnv('cli-box', 'cli.internal'));
  const pool = platform.environmentsPool;
  const origScan = pool.scanHostKey.bind(pool);
  const origConnect = pool['doConnectSsh'].bind(pool);
  const cliLine = keyLine('pi-env-cli-box');
  let connects = 0;
  let scans = 0;

  try {
    pool.scanHostKey = async () => {
      scans++;
      return { lines: [cliLine], fingerprints: [`256 ${expectedFingerprint()} (ED25519)`] };
    };
    pool['doConnectSsh'] = async () => {
      connects++;
      if (connects === 1) throw new HostKeyUnknownError('host key not trusted');
      return okConnection('3.0.0');
    };

    const before = knownHostsContent();
    const res = await app.request('/api/environments/cli-box/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoAccept: true }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'auto_accept_unsupported');
    assert.equal(connects, 0, '拒绝发生在连接之前');
    assert.equal(scans, 0);
    assert.equal(knownHostsContent(), before, 'known_hosts 必须不变');
    assert.equal(getEnvironment('cli-box')?.hostKey, undefined, '不能留下“已核对”的指纹记录');

    // autoAccept: false 与不传等价：照常走人工确认（409 + 指纹）
    const manual = await app.request('/api/environments/cli-box/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoAccept: false }),
    });
    assert.equal(manual.status, 409);
    assert.equal((await manual.json()).code, 'host_key_unknown');
    assert.equal(knownHostsContent(), before);
  } finally {
    pool.scanHostKey = origScan;
    pool['doConnectSsh'] = origConnect;
  }
});

test('probe 遇到「指纹读不出来」：仍回 409 host_key_unknown，不写 known_hosts', async () => {
  upsertEnvironment(makeEnv('scan-fail-box', 'scan-fail.internal'));
  const pool = platform.environmentsPool;
  const origScan = pool.scanHostKey.bind(pool);
  const origConnect = pool['doConnectSsh'].bind(pool);

  try {
    pool.scanHostKey = async () => {
      throw new Error('ssh: connect to host scan-fail.internal port 22: Connection refused');
    };
    pool['doConnectSsh'] = async () => {
      throw new HostKeyUnknownError('host key not trusted');
    };

    const before = knownHostsContent();
    const res = await app.request('/api/environments/scan-fail-box/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'host_key_unknown');
    assert.deepEqual(body.hostKey.fingerprints, []);
    assert.deepEqual(body.hostKey.lines, []);
    assert.match(body.error, /读取主机指纹失败/);
    assert.equal(knownHostsContent(), before);
  } finally {
    pool.scanHostKey = origScan;
    pool['doConnectSsh'] = origConnect;
  }
});

async function postAccept(id: string, lines: string[]) {
  return await app.request(`/api/environments/${id}/accept`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lines }),
  });
}

test('G-19. accept 的行与服务端扫描不一致 -> 409 host_key_mismatch，不写 known_hosts / hostKey', async () => {
  upsertEnvironment(makeEnv('mismatch-box', 'mismatch.internal'));
  const pool = platform.environmentsPool;
  const real = keyLine('pi-env-mismatch-box');
  const forged = keyLine('pi-env-mismatch-box', 'AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  const origScan = pool.scanHostKey.bind(pool);
  const before = knownHostsContent();
  try {
    pool.scanHostKey = async () => ({ lines: [real], fingerprints: [] });
    const res = await postAccept('mismatch-box', [forged]);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, 'host_key_mismatch');
    const extra = await postAccept('mismatch-box', [real, forged]);
    assert.equal(extra.status, 409);
  } finally {
    pool.scanHostKey = origScan;
  }
  assert.equal(knownHostsContent(), before);
  assert.equal(getEnvironment('mismatch-box')?.hostKey, undefined);
});

test('G-19. 服务端重扫失败或为空 -> 409 host_key_mismatch，不写 known_hosts', async () => {
  upsertEnvironment(makeEnv('scanfail-box', 'scanfail.internal'));
  const pool = platform.environmentsPool;
  const origScan = pool.scanHostKey.bind(pool);
  const before = knownHostsContent();
  try {
    pool.scanHostKey = async () => {
      throw new Error('connection refused');
    };
    const res = await postAccept('scanfail-box', [keyLine('pi-env-scanfail-box')]);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, 'host_key_mismatch');
    pool.scanHostKey = async () => ({ lines: [], fingerprints: [] });
    const empty = await postAccept('scanfail-box', [keyLine('pi-env-scanfail-box')]);
    assert.equal(empty.status, 409);
  } finally {
    pool.scanHostKey = origScan;
  }
  assert.equal(knownHostsContent(), before);
  assert.equal(getEnvironment('scanfail-box')?.hostKey, undefined);
});

test('G-19. 乱序 / 带空白 / 重复的相同集合可通过，写入的是服务端扫描行', async () => {
  upsertEnvironment(makeEnv('order-box', 'order.internal'));
  const pool = platform.environmentsPool;
  const l1 = keyLine('pi-env-order-box');
  const field = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  const rsaBlob = Buffer.concat([field(Buffer.from('ssh-rsa')), field(Buffer.from([1, 0, 1])), field(Buffer.alloc(32, 7))]);
  const l2 = `pi-env-order-box ssh-rsa ${rsaBlob.toString('base64')}`;
  const origScan = pool.scanHostKey.bind(pool);
  try {
    pool.scanHostKey = async () => ({ lines: [l1, l2], fingerprints: [] });
    const res = await postAccept('order-box', [`  ${l2} `, '', l1, l2]);
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  } finally {
    pool.scanHostKey = origScan;
  }
  const kh = knownHostsContent();
  assert.ok(kh.includes(l1));
  assert.ok(kh.includes(l2));
});
