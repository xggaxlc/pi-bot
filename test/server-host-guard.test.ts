// G-1a / D185：Host 白名单闸门（DNS rebinding）。地址一律用文档保留地址（RFC 5737 / RFC 3849 / example 域）。
//
// 这一组用例的分工：**正控**要证明「默认集合真的含本机 FQDN，不只是 IP + localhost」——最容易被写成只测 IP，
// 那样把默认集合改回「只 IP + localhost」也照样绿。所以既有「跑测试这台机器的真实 FQDN」，也有「注入一个带
// 域名的 hostname」那一支（不依赖机器有没有配域名）。**反控**是 `Host: evil.example.com` → 421，且响应体
// 里能照着做（放行清单 + 环境变量名 + 示例）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-host-guard-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
// 额外白名单走真实的环境变量路径：一项大写（比较要忽略大小写）、一项非法（含空格，应被忽略）、一项带端口。
process.env.PI_BOT_ALLOWED_HOSTS = 'Bot-Host.example.ts.net, not a host, 192.0.2.10:3999';

const { app, platform } = await import('../src/server.js');
const {
  HOST_GUARD_EXEMPT_PATHS,
  defaultAllowedHosts,
  hostGuard,
  isHostAllowed,
  normalizeHostToken,
  parseAllowedHosts,
  resolveDefaultAllowedHosts,
  resolveSystemFqdn,
} = await import('../src/routes/host-guard.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const HOSTNAME = os.hostname().toLowerCase();
/** 本机 FQDN；这台机器没配域名时是 `null`（那时「名字」就是短名，与 `os.hostname()` 同一个）。 */
const FQDN = resolveSystemFqdn(os.hostname());

function get(pathname: string, host?: string) {
  return app.request(`http://pi-bot.test${pathname}`, { headers: host === undefined ? {} : { host } });
}

test('默认集合自动包含本机 hostname 与它的 FQDN（不是只有 IP + localhost）', () => {
  const defaults = defaultAllowedHosts();
  console.log(`  os.hostname=${HOSTNAME} FQDN=${FQDN ?? 'null（系统没解析出域名，短名即名字）'} 默认=${defaults.join(',')}`);
  assert.ok(defaults.includes(HOSTNAME), `默认集合缺短名 ${HOSTNAME}：${defaults.join(',')}`);
  assert.ok(defaults.includes('localhost'), '默认集合缺 localhost');
  assert.ok(defaults.includes(`${HOSTNAME.split('.')[0]}.local`), '默认集合缺 mDNS 名 <短名>.local');
  if (FQDN) {
    assert.ok(defaults.includes(FQDN), `默认集合缺 FQDN ${FQDN}：${defaults.join(',')}`);
  }
  // 注入一个带域名的 hostname：FQDN 这一支与「跑测试那台机器配没配域名」无关。
  assert.deepEqual(
    resolveDefaultAllowedHosts({ hostname: 'bot-host', fqdn: 'bot-host.example.ts.net' }).sort(),
    ['bot-host', 'bot-host.example.ts.net', 'bot-host.local', 'localhost'],
  );
  // 系统解析不出域名时只用短名，不抛。
  assert.deepEqual(resolveDefaultAllowedHosts({ hostname: 'bot-host', fqdn: null }).sort(), [
    'bot-host',
    'bot-host.local',
    'localhost',
  ]);
});

test('正控：与本机 FQDN 一致的 Host 放行（默认集合真的含 FQDN）', async () => {
  // 这台机器没有域名时 FQDN 就是短名，两种名字都要能过 —— 断言的是「默认集合里的名字都能用」。
  const names = new Set([HOSTNAME, `${HOSTNAME.split('.')[0]}.local`, 'localhost']);
  if (FQDN) names.add(FQDN);
  for (const name of names) {
    const res = await get('/api/bootstrap', `${name}:3210`);
    assert.equal(res.status, 200, `${name}:3210 /api/bootstrap → ${res.status}`);
  }
});

test('正控：注入带域名的 FQDN，Host 与它一致就放行、别的域名 421（不依赖机器的 DNS）', async () => {
  const defaults = resolveDefaultAllowedHosts({ hostname: 'bot-host', fqdn: 'bot-host.example.ts.net' });
  const mini = new Hono();
  mini.use('*', hostGuard({ defaults, allowedHosts: [] }));
  mini.get('/', (c) => c.text('ok'));
  const hit = (host: string) => mini.request('http://target.test/', { headers: { host } });

  for (const host of ['bot-host.example.ts.net:3210', 'BOT-HOST.Example.TS.net', 'bot-host.example.ts.net.']) {
    assert.equal((await hit(host)).status, 200, host);
  }
  assert.equal((await hit('bot-host.example.ts.net.evil.example')).status, 421);
  assert.equal((await hit('evil.example.com')).status, 421);
});

test('反控：Host: evil.example.com → 421，响应体能照着做（清单 + 环境变量名 + 示例 + 域名那句）', async () => {
  const res = await get('/api/bootstrap', 'evil.example.com');
  assert.equal(res.status, 421);
  const body = (await res.json()) as { code: string; host: string; allowedHosts: string[]; hint: string };
  assert.equal(body.code, 'host_not_allowed');
  assert.equal(body.host, 'evil.example.com');
  assert.ok(body.allowedHosts.includes(HOSTNAME), `放行清单里应有本机名：${body.allowedHosts.join(',')}`);
  assert.ok(body.allowedHosts.includes('localhost'));
  assert.match(body.hint, /当前允许：/);
  assert.match(body.hint, /PI_BOT_ALLOWED_HOSTS/);
  assert.match(body.hint, /PI_BOT_ALLOWED_HOSTS=bot\.example\.ts\.net/, '要给一个能直接抄的示例');
  assert.match(body.hint, /如果你是用域名访问，把域名加进 PI_BOT_ALLOWED_HOSTS 后重启/);
});

test('大小写与端口：HOST 头忽略大小写、`:端口` 不参与比较（名字来自 PI_BOT_ALLOWED_HOSTS 与本机）', async () => {
  for (const host of ['BOT-HOST.EXAMPLE.TS.NET', 'bot-host.example.ts.net:3210', 'BOT-HOST.example.ts.net:8443']) {
    assert.equal((await get('/api/bootstrap', host)).status, 200, host);
  }
  for (const host of [HOSTNAME.toUpperCase(), `${HOSTNAME}:3210`, `${HOSTNAME.toUpperCase()}:3210`]) {
    assert.equal((await get('/api/bootstrap', host)).status, 200, host);
  }
});

test('PI_BOT_ALLOWED_HOSTS 生效；IP 字面量不需要登记', async () => {
  assert.equal((await get('/api/bootstrap', 'bot-host.example.ts.net:3210')).status, 200);
  assert.deepEqual(parseAllowedHosts(' a.example , B.example:3210 , not a host '), ['a.example', 'b.example']);
  // IP 直连一律放行（含 IPv6、带端口、不在白名单里的 IP）
  for (const host of ['192.0.2.10:3210', '100.64.0.1:3210', '[2001:db8::1]:3210']) {
    assert.equal((await get('/api/bootstrap', host)).status, 200, host);
  }
  // 名字类不登记就不认，包括「看起来像 IP 的域名」
  assert.equal((await get('/api/bootstrap', '11.22.33.44.example.com')).status, 421);
});

test('/health 与 /healthz 豁免（升级探活 / 外部监控的 Host 不可控）', async () => {
  assert.deepEqual([...HOST_GUARD_EXEMPT_PATHS], ['/health', '/healthz']);
  for (const pathname of ['/health', '/healthz']) {
    assert.equal((await get(pathname, 'evil.example.com')).status, 200, pathname);
    assert.equal((await get(pathname, '10.0.0.9:3210')).status, 200, pathname);
  }
});

test('静态资源与写请求同样过闸（不是只挡 GET /api）', async () => {
  assert.equal((await get('/', 'evil.example.com')).status, 421);
  assert.equal((await get('/assets/index-abc.js', 'evil.example.com')).status, 421);
  const write = await app.request('http://pi-bot.test/api/bots', {
    method: 'POST',
    headers: { host: 'evil.example.com', origin: 'http://evil.example.com', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Rebind' }),
  });
  assert.equal(write.status, 421);
  // 恶意 Host 的请求没有到路由：Bot 没建成。
  assert.equal(platform.store.listBots().some((bot) => bot.name === 'Rebind'), false);
});

test('没有 Host 头时放行（进程内 app.request() / HTTP/1.0；rebinding 造不出这种请求）', async () => {
  assert.equal((await app.request('http://pi-bot.test/api/bootstrap')).status, 200);
});

test('规范化细节：去端口 / 去末尾点 / IPv6 方括号；带路径、userinfo 的一律不认', () => {
  assert.equal(normalizeHostToken('HOST.Example.COM:3210'), 'host.example.com');
  assert.equal(normalizeHostToken('bot-host.example.ts.net.'), 'bot-host.example.ts.net');
  assert.equal(normalizeHostToken('[2001:DB8::1]:3210'), '[2001:db8::1]');
  for (const junk of ['evil.example.com/path', 'user@evil.example.com', 'evil.example.com?x=1', '  ', 'a b']) {
    assert.equal(normalizeHostToken(junk), null, junk);
  }
  const allowed = new Set(['bot-host.example.ts.net']);
  assert.equal(isHostAllowed('192.0.2.10:3210', allowed), true);
  assert.equal(isHostAllowed('[2001:db8::1]', allowed), true);
  assert.equal(isHostAllowed('BOT-HOST.example.ts.net:3210', allowed), true);
  assert.equal(isHostAllowed('evil.example.com', allowed), false);
  assert.equal(isHostAllowed('11.22.33.44.example.com', allowed), false);
});
