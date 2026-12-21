import assert from 'node:assert/strict';
import test, { after } from 'node:test';

/**
 * G-9 `web_fetch` 内网防护。全程不联网：DNS 用注入的 resolver，连接用注入的 transport。
 * 真实链路里 `lookup` 由 `net.connect` 调用，所以假 transport 也走同一个 lookup，能验证
 * 「解析结果就是连接目标，不存在第二次解析」这件事。
 */
import zlib from 'node:zlib';

const { createGuardedLookup, decodeBody, guardedFetch, isBlockedHostname, isBlockedIp, ipLiteralOf } = await import('../src/security/net-guard.js');
type LookupAddress = { address: string; family: number };
type HopResponse = { status: number; location?: string; contentType: string; body: string };

const DNS: Record<string, LookupAddress[]> = {
  'example.com': [{ address: '93.184.215.14', family: 4 }],
  'www.example.com': [{ address: '93.184.215.14', family: 4 }],
  'cdn.example.com': [{ address: '2606:4700::1111', family: 6 }],
  'fc.example.com': [{ address: '93.184.215.14', family: 4 }],
  'to-private.test': [{ address: '127.0.0.1', family: 4 }],
  'to-metadata.test': [{ address: '169.254.169.254', family: 4 }],
  'mixed.test': [
    { address: '93.184.215.14', family: 4 },
    { address: '10.0.0.7', family: 4 },
  ],
  'v6-private.test': [{ address: '::ffff:127.0.0.1', family: 6 }],
};

/** 注入的解析器：查表，不碰真实 DNS。 */
const resolver = (hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses?: LookupAddress[]) => void) => {
  const addresses = DNS[hostname];
  if (!addresses) {
    const error: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
    error.code = 'ENOTFOUND';
    return callback(error);
  }
  return callback(null, addresses);
};

const ROUTES: Record<string, Partial<HopResponse>> = {
  'https://example.com/': { status: 200, contentType: 'text/html', body: '<html><body>hello</body></html>' },
  'https://example.com/plain': { status: 200, contentType: 'text/plain', body: 'plain text' },
  'https://example.com:8443/': { status: 200, contentType: 'text/plain', body: 'high port' },
  'https://example.com/broken': { status: 500, body: 'boom' },
  'https://example.com/no-location': { status: 302 },
  'https://example.com/redirect-relative': { status: 302, location: '/plain' },
  'https://example.com/to-loopback': { status: 302, location: 'http://127.0.0.1/' },
  'https://example.com/to-metadata': { status: 302, location: 'http://169.254.169.254/latest/meta-data/' },
  'https://example.com/to-v6-loopback': { status: 302, location: 'http://[::1]/' },
  'https://example.com/to-mapped': { status: 302, location: 'http://[::ffff:127.0.0.1]/' },
  'https://example.com/to-local-name': { status: 302, location: 'http://localhost/' },
  'https://example.com/to-dns-private': { status: 302, location: 'https://to-private.test/' },
  'https://example.com/to-public': { status: 301, location: 'https://www.example.com/page' },
  'https://www.example.com/page': { status: 200, contentType: 'text/plain', body: 'final page' },
  'https://cdn.example.com/': { status: 200, contentType: 'text/plain', body: 'v6 ok' },
  'https://fc.example.com/': { status: 200, contentType: 'text/plain', body: 'not a private name' },
};

for (let index = 1; index <= 7; index += 1) {
  // 每个 hop 都有自己的公网地址：跳数限制不能因为解析失败而“通过”。
  DNS[`hop${index}.test`] = [{ address: '93.184.215.14', family: 4 }];
  ROUTES[`https://hop${index}.test/`] = { status: 302, location: index < 7 ? `https://hop${index + 1}.test/` : undefined };
}
ROUTES['https://hop7.test/'] = { status: 302, location: 'https://example.com/' };

const lookup = createGuardedLookup(resolver);

/** 记录每一次实际发起的请求。假 transport 先过 lookup，再返回路由里的响应。 */
function recorder(extra: Record<string, Partial<HopResponse>> = {}) {
  const routes = { ...ROUTES, ...extra };
  const seen: string[] = [];
  const request = async (url: URL, context: { lookup: typeof lookup }): Promise<HopResponse> => {
    seen.push(url.href);
    // 真实链路里连接前一定会解析；字面量 IP 不解析（`net.connect` 的行为），这里保持一致。
    if (!ipLiteralOf(url.hostname)) {
      await new Promise<void>((resolve, reject) => {
        context.lookup(url.hostname, {} as never, (error: Error | null) => (error ? reject(error) : resolve()));
      });
    }
    const route = routes[url.href];
    if (!route) throw new Error(`unexpected request: ${url.href}`);
    return { status: route.status ?? 200, location: route.location, contentType: route.contentType ?? 'text/html', body: route.body ?? '' };
  };
  return { request, seen };
}

const run = (target: string, extra?: Record<string, Partial<HopResponse>>, options: Record<string, unknown> = {}) => {
  const { request, seen } = recorder(extra);
  return { seen, result: guardedFetch(target, { lookup, request, ...options } as never) };
};

after(() => {
  delete process.env.PI_BOT_ALLOW_PRIVATE_FETCH;
});

test('地址判定：私网/回环/链路本地/组播/保留段/元数据全部命中（含 IPv6 与 IPv4-mapped）', () => {
  const blocked = [
    // IPv4
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '127.0.0.1', '127.255.0.1',
    '100.64.0.1', '100.127.255.254', '169.254.1.1', '169.254.169.254', '172.16.0.1', '172.31.255.254',
    '192.0.0.1', '192.0.2.5', '192.168.1.1', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.1.2.3', '240.0.0.1', '255.255.255.255',
    // IPv6
    '::', '::1', 'fd00::1', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1',
    '64:ff9b::a00:1', // NAT64 前缀
  ];
  for (const address of blocked) assert.equal(isBlockedIp(address), true, `${address} 必须被拒绝`);

  const allowed = ['93.184.215.14', '8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '2001:4860:4860::8888'];
  for (const address of allowed) assert.equal(isBlockedIp(address), false, `${address} 是公网地址，必须放行`);
  // 不是 IP 的形状交回主机名规则，这里不能误判成私网。
  assert.equal(isBlockedIp('example.com'), false);
});

test('主机名判定：localhost/*.localhost/*.local/*.internal，末尾的点也算', () => {
  for (const host of ['localhost', 'LOCALHOST', 'localhost.', 'api.localhost', 'printer.local', 'db.internal']) {
    assert.equal(isBlockedHostname(host), true, `${host} 必须被拒绝`);
  }
  for (const host of ['example.com', 'fc.example.com', 'internal.example.com', 'localhost.example.com']) {
    assert.equal(isBlockedHostname(host), false, `${host} 是公网名字`);
  }
});

test('字面量内网地址全部拒绝，且一次请求都不发', async () => {
  const targets = [
    'http://127.0.0.1/',
    'http://localhost/',
    'http://10.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'http://100.64.0.1/',
    'http://[fd00::1]/',
    // WHATWG URL 会把十进制/十六进制/短写法规范化成点分十进制
    'http://2130706433/',
    'http://0x7f000001/',
    'http://127.1/',
  ];
  for (const target of targets) {
    const { result, seen } = run(target);
    const fetched = await result;
    assert.equal(fetched.ok, false, `${target} 必须被拒绝`);
    assert.equal((fetched as { kind: string }).kind, 'private', `${target} 应判为内网`);
    assert.ok((fetched as { message: string }).message.includes('拒绝抓取内网地址'), fetched.message);
    assert.equal(seen.length, 0, `${target} 不应该发出任何请求`);
  }
});

test('域名解析到内网被拦；任一地址是内网就整次拒绝', async () => {
  const privateName = await run('https://to-private.test/').result;
  assert.equal(privateName.ok, false);
  assert.equal((privateName as { kind: string }).kind, 'private');
  assert.ok((privateName as { message: string }).message.includes('拒绝抓取内网地址 to-private.test'));

  const metadata = await run('https://to-metadata.test/').result;
  assert.equal((metadata as { kind: string }).kind, 'private');

  // 一条 A 记录是公网、一条是 10/8：不挑公网那条去连，整次拒绝。
  const mixed = await run('https://mixed.test/').result;
  assert.equal((mixed as { kind: string }).kind, 'private');
  assert.ok((mixed as { message: string }).message.includes('10.0.0.7'));

  const mapped = await run('https://v6-private.test/').result;
  assert.equal((mapped as { kind: string }).kind, 'private');
});

test('公网地址放行：普通站、非 80/443 端口、IPv6 公网、以及 fc.example.com 这种名字', async () => {
  const plain = await run('https://example.com/plain').result;
  assert.equal(plain.ok, true);
  assert.equal((plain as { body: string }).body, 'plain text');

  const highPort = await run('https://example.com:8443/').result;
  assert.equal(highPort.ok, true, '非 80/443 端口不能因为端口号被拒');

  const v6 = await run('https://cdn.example.com/').result;
  assert.equal(v6.ok, true, 'IPv6 公网地址必须能过');

  // 旧实现的 startsWith('fc') 会把这种公网名字误判成内网（回归）。
  const fcName = await run('https://fc.example.com/').result;
  assert.equal(fcName.ok, true);
});

test('重定向到内网被拦（302 → 127.0.0.1 / 元数据 / ::1 / localhost / 解析到内网的域名）', async () => {
  // 字面量内网地址在发请求之前就被判掉，所以只会有第一跳那一行。
  for (const target of [
    'https://example.com/to-loopback',
    'https://example.com/to-metadata',
    'https://example.com/to-v6-loopback',
    'https://example.com/to-mapped',
    'https://example.com/to-local-name',
  ]) {
    const { result, seen } = run(target);
    const fetched = await result;
    assert.equal(fetched.ok, false, `${target} 的第二跳必须被拦`);
    assert.equal((fetched as { kind: string }).kind, 'private', `${target} 应判为内网`);
    assert.equal(seen.length, 1, `${target} 只能发出第一跳，不能真的去连内网`);
  }

  // 域名解析到内网：连接前的那次 lookup 失败，连接不会建立。
  const { result, seen } = run('https://example.com/to-dns-private');
  const fetched = await result;
  assert.equal(fetched.ok, false);
  assert.equal((fetched as { kind: string }).kind, 'private');
  assert.deepEqual(seen, ['https://example.com/to-dns-private', 'https://to-private.test/']);
  assert.ok((fetched as { message: string }).message.includes('拒绝抓取内网地址 to-private.test'));
});

test('公网到公网的重定向照常跟随，返回最后一跳的正文', async () => {
  const { result, seen } = run('https://example.com/to-public');
  const fetched = await result;
  assert.equal(fetched.ok, true);
  assert.equal((fetched as { body: string }).body, 'final page');
  assert.equal((fetched as { url: string }).url, 'https://www.example.com/page');
  assert.equal((fetched as { hops: number }).hops, 1);
  assert.deepEqual(seen, ['https://example.com/to-public', 'https://www.example.com/page']);
});

test('相对 Location 按当前 URL 解析', async () => {
  const fetched = await run('https://example.com/redirect-relative').result;
  assert.equal(fetched.ok, true);
  assert.equal((fetched as { body: string }).body, 'plain text');
});

test('没有 Location 的 3xx、超过 5 跳、4xx/5xx 都是失败，且不返回重定向正文', async () => {
  const noLocation = await run('https://example.com/no-location').result;
  assert.equal(noLocation.ok, false);
  assert.ok((noLocation as { message: string }).message.includes('重定向缺少 Location'));

  const tooMany = await run('https://hop1.test/').result;
  assert.equal(tooMany.ok, false);
  assert.ok((tooMany as { message: string }).message.includes('重定向超过 5 跳'));

  const broken = await run('https://example.com/broken').result;
  assert.equal(broken.ok, false);
  assert.equal((broken as { kind: string }).kind, 'http');
  assert.equal((broken as { message: string }).message, 'HTTP 500');
});

test('PI_BOT_ALLOW_PRIVATE_FETCH=1 是显式留的口子：整段跳过检查', async () => {
  process.env.PI_BOT_ALLOW_PRIVATE_FETCH = '1';
  try {
    const { result } = run('http://127.0.0.1/', { 'http://127.0.0.1/': { status: 200, contentType: 'text/plain', body: 'local' } });
    const fetched = await result;
    assert.equal(fetched.ok, true, '环境变量打开时本机服务应当可抓');
    assert.equal((fetched as { body: string }).body, 'local');

    const viaOption = await guardedFetch('http://localhost/', {
      lookup,
      allowPrivate: true,
      request: async (url) => ({ status: 200, location: undefined, contentType: 'text/plain', body: `local:${url.port}` }),
    });
    assert.equal(viaOption.ok, true);
  } finally {
    delete process.env.PI_BOT_ALLOW_PRIVATE_FETCH;
  }
});

test('createGuardedLookup: 单次解析、全部地址都要过、把解析结果交回连接层', async () => {
  let calls = 0;
  const counted = createGuardedLookup((hostname, _options, callback) => {
    calls += 1;
    resolver(hostname, _options, callback);
  });

  const address = await new Promise<{ address: string; family: number }>((resolve, reject) => {
    (counted as unknown as (h: string, o: unknown, cb: (e: Error | null, a?: string, f?: number) => void) => void)(
      'example.com',
      {},
      (error, resolvedAddress, family) => (error ? reject(error) : resolve({ address: resolvedAddress as string, family: family as number })),
    );
  });
  assert.deepEqual(address, { address: '93.184.215.14', family: 4 });
  assert.equal(calls, 1, '一次 lookup 只能解析一次');

  const blocked = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
    (counted as unknown as (h: string, o: unknown, cb: (e: NodeJS.ErrnoException | null) => void) => void)('to-private.test', {}, (error) => resolve(error));
  });
  assert.ok(blocked);
  assert.equal(blocked?.code, 'EPRIVATEADDRESS');
  assert.ok(blocked?.message.includes('127.0.0.1'));
});

test('无效 URL 与内联凭据之外的非 http(s) 协议都拒绝', async () => {
  const notAUrl = await guardedFetch('not a url', { lookup, request: recorder().request });
  assert.equal(notAUrl.ok, false);
  assert.equal((notAUrl as { message: string }).message, 'invalid url');

  const fileUrl = await guardedFetch('file:///etc/passwd', { lookup, request: recorder().request });
  assert.equal(fileUrl.ok, false);
  assert.ok((fileUrl as { message: string }).message.includes('http:// or https://'));
});

// ------------------------------------------------------------------ 真实 transport（本机 socket，不碰外网）
test('真实链路：node:http 的 lookup 选项把解析结果钉在连接上，重定向/gzip/5xx 都按预期走', async () => {
  const http = await import('node:http');
  const zlib = await import('node:zlib');

  const server = http.createServer((request, response) => {
    if (request.url === '/gzip') {
      const body = zlib.gzipSync('compressed page');
      response.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      response.end(body);
      return;
    }
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/final' });
      response.end('redirect body must not reach the model');
      return;
    }
    if (request.url === '/final') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html><body>final</body></html>');
      return;
    }
    if (request.url === '/host') {
      // 连接用的是 lookup 交回的地址，Host 头仍是原主机名（TLS SNI 同理）。
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(String(request.headers.host));
      return;
    }
    response.writeHead(500);
    response.end('boom');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  // lookup 被调用几次就说明解析了几次。每个用例换一个主机名：Node 的 agent 默认 keep-alive，
  // 同一 origin 会复用已校验的 socket，就不再解析（这正是我们要的：复用的是判过的地址）。
  let lookups = 0;
  const resolveToLoopback = (hostname: string, _options: unknown, callback: (e: Error | null, a?: unknown) => void) => {
    lookups += 1;
    callback(null, [{ address: '127.0.0.1', family: 4 }]);
  };
  const pinned = createGuardedLookup(resolveToLoopback, { allowPrivate: true });

  try {
    const allowed = { lookup: pinned, allowPrivate: true };

    const plain = await guardedFetch(`http://plain.test:${port}/host`, allowed);
    assert.equal(plain.ok, true);
    assert.equal((plain as { body: string }).body, `plain.test:${port}`);
    assert.equal(lookups, 1, '一次请求只解析一次');

    const redirected = await guardedFetch(`http://redir.test:${port}/redirect`, allowed);
    assert.equal(redirected.ok, true);
    assert.ok((redirected as { body: string }).body.includes('final'));
    assert.ok(!(redirected as { body: string }).body.includes('redirect body must not reach the model'));

    const gzipped = await guardedFetch(`http://gzip.test:${port}/gzip`, allowed);
    assert.equal(gzipped.ok, true);
    assert.equal((gzipped as { body: string }).body, 'compressed page');

    const broken = await guardedFetch(`http://broken.test:${port}/missing`, allowed);
    assert.equal(broken.ok, false);
    assert.equal((broken as { message: string }).message, 'HTTP 500');

    // 关掉口子时，同一个目标必须被拒（证明防护在真实链路上生效）。
    const blocked = await guardedFetch(`http://blocked.test:${port}/host`, { lookup: createGuardedLookup(resolveToLoopback) });
    assert.equal(blocked.ok, false);
    assert.equal((blocked as { kind: string }).kind, 'private');
    assert.ok((blocked as { message: string }).message.includes('拒绝抓取内网地址 blocked.test'));

    // 环境变量这道口子对**解析到内网的名字**也要生效：真实 dns.lookup 把 localhost 解到 127.0.0.1。
    process.env.PI_BOT_ALLOW_PRIVATE_FETCH = '1';
    try {
      const viaEnv = await guardedFetch(`http://localhost:${port}/host`);
      assert.equal(viaEnv.ok, true, 'PI_BOT_ALLOW_PRIVATE_FETCH=1 时本机服务应当可抓');
      assert.equal((viaEnv as { body: string }).body, `localhost:${port}`);
    } finally {
      delete process.env.PI_BOT_ALLOW_PRIVATE_FETCH;
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('decodeBody enforces maxOutputLength for gzip, deflate, and brotli without falling back on bombs', async () => {
  const payload = Buffer.alloc(64 * 1024, 0x61);
  const gzipBomb = zlib.gzipSync(payload);
  const deflateBomb = zlib.deflateSync(payload);
  const brotliBomb = zlib.brotliCompressSync(payload);

  assert.throws(() => decodeBody(gzipBomb, 'gzip', 1024), /响应解压后超过/);
  assert.throws(() => decodeBody(deflateBomb, 'deflate', 1024), /响应解压后超过/);
  assert.throws(() => decodeBody(brotliBomb, 'br', 1024), /响应解压后超过/);

  // Valid compressed payloads within limit decode normally.
  assert.equal(decodeBody(zlib.gzipSync(Buffer.from('ok-gz')), 'gzip', 1024), 'ok-gz');
  assert.equal(decodeBody(zlib.deflateSync(Buffer.from('ok-df')), 'deflate', 1024), 'ok-df');
  assert.equal(decodeBody(zlib.brotliCompressSync(Buffer.from('ok-br')), 'br', 1024), 'ok-br');

  // Non-bomb malformed gzip still falls back to raw utf8 text.
  assert.equal(decodeBody(Buffer.from('not-really-gzip'), 'gzip', 1024), 'not-really-gzip');

  // End-to-end via httpHopRequest / guardedFetch returns network error instead of raw bomb bytes.
  const server = (await import('node:http')).default.createServer((request, response) => {
    if (request.url === '/bomb') {
      const big = zlib.gzipSync(Buffer.alloc(5 * 1024 * 1024, 0x41));
      response.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      response.end(big);
      return;
    }
    response.writeHead(404);
    response.end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const resolveToLoopback = (_h: string, _o: unknown, cb: (e: Error | null, a?: unknown) => void) => {
    cb(null, [{ address: '127.0.0.1', family: 4 }]);
  };
  try {
    const res = await guardedFetch(`http://bomb.test:${port}/bomb`, {
      lookup: createGuardedLookup(resolveToLoopback, { allowPrivate: true }),
      allowPrivate: true,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.kind, 'network');
      assert.match(res.message, /响应解压后超过/);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
