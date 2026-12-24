/**
 * The Feishu routes on the real app: login, write guard, sessions bound to their bot, the trash, and that no
 * response or log line carries credentials. Feishu is the fake of `helpers/feishu-connect.ts`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fakeFeishu, SECRET, until } from './helpers/feishu-connect.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-feishu-routes-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_TEST = '1';
process.env.PI_BOT_PASSWORD = 'feishu-routes-password';

// Everything the process prints, to prove that no secret reaches a log.
let printed = '';
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    printed += String(chunk);
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof stream.write;
}

const { app, platform, maintenance } = await import('../src/server.js');
const { listTrash, pruneTrash } = await import('../src/domain/trash.js');
const { buildBotExport } = await import('../src/runtime/bot-export.js');
const { buildTransferBundle } = await import('../src/runtime/bot-transfer-export.js');
const { getFeishuBinding } = await import('../src/db/feishu.js');
const { readFeishuSecret } = await import('../src/domain/feishu-secrets.js');
const { FEISHU_LINK_TEXT } = await import('../src/runtime/feishu/link.js');
const { FEISHU_REGISTER_TEXT } = await import('../src/runtime/feishu/registration.js');
const db = platform.db.db;
const fake = fakeFeishu();
after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

let cookie = '';
const bodies: string[] = [];
async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(`http://localhost${url}`, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  bodies.push(text);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, json };
}
const anonymous = { cookie: '' };
const newBot = (name: string) => platform.store.createBot({ name, model: { provider: 'fake', modelId: 'fake-1' } } as never).id;
const secretFile = (botId: string) => path.join(data, 'secrets', '_feishu', `${botId}.json`);

test('login is required for every route', async () => {
  const botId = newBot('Anon');
  const routes: Array<[string, string]> = [
    ['GET', `/api/bots/${botId}/feishu`],
    ['POST', `/api/bots/${botId}/feishu/register`],
    ['GET', `/api/bots/${botId}/feishu/register/x`],
    ['DELETE', `/api/bots/${botId}/feishu/register/x`],
    ['POST', `/api/bots/${botId}/feishu/candidates/om_x/confirm`],
    ['DELETE', `/api/bots/${botId}/feishu/candidates/om_x`],
    ['POST', `/api/bots/${botId}/feishu/rebind`],
    ['POST', `/api/bots/${botId}/feishu/enable`],
    ['DELETE', `/api/bots/${botId}/feishu`],
  ];
  for (const [method, url] of routes) {
    const res = await app.request(`http://localhost${url}`, { method, headers: anonymous });
    assert.equal(res.status, 401, `${method} ${url}`);
  }
  const res = await app.request('http://localhost/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: process.env.PI_BOT_PASSWORD }),
  });
  assert.equal(res.status, 200);
  cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await call('GET', `/api/bots/${botId}/feishu`)).status, 200);
  // A page of another origin cannot write, even with the cookie.
  assert.equal((await call('POST', `/api/bots/${botId}/feishu/register`, undefined, { origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await call('DELETE', `/api/bots/${botId}/feishu`, undefined, { origin: 'https://elsewhere.example' })).status, 403);
});

test('test mode: the platform itself loads no adapter and connects nothing', async () => {
  const botId = newBot('Quiet');
  assert.equal(platform.feishuLink.adapterRequested, false);
  assert.deepEqual((await call('GET', `/api/bots/${botId}/feishu`)).json, { binding: null });
  const refused = await call('POST', `/api/bots/${botId}/feishu/register`);
  assert.deepEqual([refused.status, refused.json], [503, { error: FEISHU_LINK_TEXT.testMode }]);
  assert.equal(platform.feishuLink.adapterRequested, false);
  assert.deepEqual([(await call('GET', '/api/bots/nope/feishu')).status, (await call('GET', '/api/bots/..%2Fx/feishu')).status], [404, 400]);
  // From here on the tests use the fake platform.
  (platform.feishuLink as unknown as { loader: unknown }).loader = fake.load;
});

test('scan, candidates, rebind, unbind through the routes', async () => {
  const [a, b] = [newBot('Alpha'), newBot('Beta')];
  const start = await call('POST', `/api/bots/${a}/feishu/register`);
  assert.equal(start.status, 200);
  assert.deepEqual(Object.keys(start.json).sort(), ['expiresAt', 'sessionId', 'url']);
  const sid: string = start.json.sessionId;
  assert.deepEqual((await call('POST', `/api/bots/${a}/feishu/register`)).json, start.json);
  assert.deepEqual((await call('GET', `/api/bots/${a}/feishu/register/${sid}`)).json, { status: 'pending' });
  // A reopened page finds the running scan in the state; another bot does not see it.
  assert.deepEqual((await call('GET', `/api/bots/${a}/feishu`)).json, { binding: null, registerSession: start.json });
  assert.deepEqual((await call('GET', `/api/bots/${b}/feishu`)).json, { binding: null });

  // The session id belongs to its bot.
  assert.equal((await call('GET', `/api/bots/${b}/feishu/register/${sid}`)).status, 404);
  assert.equal((await call('DELETE', `/api/bots/${b}/feishu/register/${sid}`)).status, 404);
  assert.equal((await call('GET', `/api/bots/${a}/feishu/register/unknown`)).status, 404);
  assert.equal(fake.scans[0]!.signal.aborted, false);

  const scanned = fake.scans[0]!.confirm({ appId: 'cli_00000000000000aa', appSecret: `${SECRET}-routes`, ownerOpenId: 'ou_owner_abcd1234' });
  await until(() => fake.open().length === 1, 'connected');
  assert.deepEqual((await call('GET', `/api/bots/${a}/feishu/register/${sid}`)).json, { status: 'success' });
  // Cancelling after success does not roll back; scanning again is refused.
  assert.deepEqual((await call('DELETE', `/api/bots/${a}/feishu/register/${sid}`)).json, { ok: true });
  const again = await call('POST', `/api/bots/${a}/feishu/register`);
  assert.deepEqual([again.status, again.json], [409, { error: FEISHU_REGISTER_TEXT.alreadyBound }]);
  assert.deepEqual((await call('GET', `/api/bots/${a}/feishu`)).json, {
    binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] },
  });

  // Somebody else mentions the bot: a candidate, shown with the tail of the id only.
  const connection = fake.open()[0]!;
  await connection.deliver({ messageId: 'om_c1', senderOpenId: 'ou_stranger_9876', chatId: 'oc_team', text: '在吗' });
  await connection.deliver({ messageId: 'om_c2', senderOpenId: 'ou_other_5555', chatId: 'oc_team', text: '我也来' });
  const waiting = (await call('GET', `/api/bots/${a}/feishu`)).json.binding;
  assert.deepEqual(waiting.candidates.map((c: { messageId: string; senderIdTail: string }) => [c.messageId, c.senderIdTail]).sort(), [['om_c1', '9876'], ['om_c2', '5555']]);
  const rejected = await call('DELETE', `/api/bots/${a}/feishu/candidates/om_c2`);
  assert.deepEqual(rejected.json.binding.candidates.map((c: { messageId: string }) => c.messageId), ['om_c1']);
  assert.equal((await call('POST', `/api/bots/${a}/feishu/candidates/om_gone/confirm`)).status, 404);
  assert.equal((await call('POST', `/api/bots/${b}/feishu/candidates/om_c1/confirm`)).status, 404);
  const confirmed = await call('POST', `/api/bots/${a}/feishu/candidates/om_c1/confirm`);
  assert.equal(confirmed.status, 200);
  assert.deepEqual(
    [confirmed.json.binding.status, confirmed.json.binding.chatName, confirmed.json.binding.ownerName, confirmed.json.binding.candidates],
    ['active', '群oc_team', '甲', []],
  );
  await until(() => fake.sent.length === 1, 'confirmation sent to the group');

  // Suspended (the bot left the group): changing the group is allowed, and so is changing the owner.
  await connection.events.onGroupLost('oc_team', 'bot_removed');
  const suspended = (await call('GET', `/api/bots/${a}/feishu`)).json.binding;
  assert.equal(suspended.status, 'suspended');
  assert.match(suspended.lastError, /移出/);
  fake.chats.set('oc_team', 'error');
  const notBack = await call('POST', `/api/bots/${a}/feishu/enable`);
  assert.deepEqual([notBack.status, notBack.json], [409, { error: FEISHU_LINK_TEXT.groupNotBack }]);
  fake.chats.delete('oc_team');
  assert.equal((await call('POST', `/api/bots/${a}/feishu/enable`)).json.binding.status, 'active');
  await connection.events.onGroupLost('oc_team', 'bot_removed');
  const regroup = await call('POST', `/api/bots/${a}/feishu/rebind`, { changeOwner: false });
  assert.deepEqual([regroup.json.binding.status, regroup.json.binding.ownerKnown], ['waiting_group', true]);
  const reowner = await call('POST', `/api/bots/${a}/feishu/rebind`, { changeOwner: true });
  assert.equal(reowner.status, 409, 'an outdated page cannot change the owner while a group is awaited');
  assert.match(reowner.json.error, /不能换主人/);
  assert.equal((await call('GET', `/api/bots/${a}/feishu`)).json.binding.ownerKnown, true);
  await connection.deliver({ messageId: 'om_c3', senderOpenId: 'ou_stranger_9876', chatId: 'oc_team', text: '回来了' });
  assert.equal((await call('GET', `/api/bots/${a}/feishu`)).json.binding.status, 'active');
  const changed = await call('POST', `/api/bots/${a}/feishu/rebind`, { changeOwner: true });
  assert.deepEqual([changed.json.binding.status, changed.json.binding.ownerKnown], ['waiting_group', false]);
  assert.equal((await call('POST', `/api/bots/${b}/feishu/rebind`, { changeOwner: false })).status, 404);
  assert.equal((await call('POST', `/api/bots/${b}/feishu/enable`)).status, 404);

  // Unbind: connection closed, rows and credentials gone; unbinding twice is fine.
  assert.equal(readFeishuSecret(a)?.appId, scanned.appId);
  assert.deepEqual((await call('DELETE', `/api/bots/${a}/feishu`)).json, { ok: true });
  assert.equal(fake.open().length, 0);
  assert.equal(getFeishuBinding(db, a), undefined);
  assert.equal(fs.existsSync(secretFile(a)), false);
  assert.deepEqual((await call('DELETE', `/api/bots/${a}/feishu`)).json, { ok: true });
  assert.deepEqual((await call('GET', `/api/bots/${a}/feishu`)).json, { binding: null });
});

test('trash: deleting disconnects and keeps the binding, restoring reconnects, purging removes everything', async () => {
  const botId = newBot('Trashy');
  await call('POST', `/api/bots/${botId}/feishu/register`);
  fake.scans.at(-1)!.confirm({ appId: 'cli_00000000000000bb', appSecret: `${SECRET}-trash`, ownerOpenId: 'ou_owner_abcd1234' });
  await until(() => fake.open().length === 1, 'connected');

  assert.equal((await call('DELETE', `/api/bots/${botId}`)).status, 200);
  await until(() => fake.open().length === 0, 'disconnected in the trash');
  assert.equal(getFeishuBinding(db, botId)?.appId, 'cli_00000000000000bb');
  assert.equal(fs.existsSync(secretFile(botId)), true);
  assert.equal((await call('GET', `/api/bots/${botId}/feishu`)).status, 404);
  assert.equal((await call('POST', `/api/bots/${botId}/feishu/enable`)).status, 404);

  const entry = (await call('GET', '/api/trash')).json.entries.find((e: { botId: string }) => e.botId === botId);
  assert.equal((await call('POST', `/api/trash/${entry.dirname}/restore`)).status, 200);
  await until(() => fake.open().length === 1, 'reconnected after restore');
  assert.equal((await call('GET', `/api/bots/${botId}/feishu`)).json.binding.connection, 'connected');

  assert.equal((await call('DELETE', `/api/bots/${botId}?purgeConversations=1`)).status, 200);
  await until(() => fake.open().length === 0, 'disconnected after purge');
  assert.equal(getFeishuBinding(db, botId), undefined);
  assert.equal(fs.existsSync(secretFile(botId)), false);
});

test('a cancelled scan is no longer part of the state, and its link is never logged or stored', async () => {
  const botId = newBot('Cancel');
  const start = await call('POST', `/api/bots/${botId}/feishu/register`);
  assert.deepEqual((await call('GET', `/api/bots/${botId}/feishu`)).json.registerSession, start.json);
  assert.deepEqual((await call('DELETE', `/api/bots/${botId}/feishu/register/${start.json.sessionId}`)).json, { ok: true });
  assert.deepEqual((await call('GET', `/api/bots/${botId}/feishu`)).json, { binding: null });
  assert.equal((await call('GET', `/api/bots/${botId}/feishu/register/${start.json.sessionId}`)).json.status, 'error');
  assert.ok(!printed.includes('feishu.test/scan'), 'the scan link was logged');
  const dump = db.prepare("SELECT group_concat(sql, ' ') AS s FROM sqlite_master").get() as { s: string };
  assert.ok(!/url/i.test(dump.s.split('feishu_').slice(1).join(' ')), 'a feishu table has a url column');
});

const retention = (platform as unknown as { retention: { applyTrashRetention(entries: unknown[]): Promise<{ purged: number }> } }).retention;
const bind = async (botId: string, appId: string) => {
  await call('POST', `/api/bots/${botId}/feishu/register`);
  fake.scans.at(-1)!.confirm({ appId, appSecret: `${SECRET}-${appId}`, ownerOpenId: 'ou_owner_abcd1234' });
  await until(() => getFeishuBinding(db, botId)?.appId === appId && fake.open().some((c) => c.appId === appId), 'bound and connected');
};

test('trash expiry removes the Feishu data, but not that of a bot of the same id that exists again', async () => {
  const gone = newBot('Expired');
  await bind(gone, 'cli_00000000000000c1');
  assert.equal((await call('DELETE', `/api/bots/${gone}`)).status, 200);
  await until(() => !fake.open().some((c) => c.appId === 'cli_00000000000000c1'), 'disconnected');
  assert.equal(fs.existsSync(secretFile(gone)), true);
  const expired = listTrash().filter((e) => e.botId === gone).map((e) => ({ ...e, deletedAt: Date.now() + 1000 }));
  assert.equal(expired.length, 1);
  assert.equal((await retention.applyTrashRetention(expired)).purged, 1);
  assert.equal(getFeishuBinding(db, gone), undefined);
  assert.equal(fs.existsSync(secretFile(gone)), false);
  // The id is free once the trash entry itself is gone; a bot created then starts from nothing.
  const create = () => platform.store.createBot({ id: gone, name: 'Expired again', model: { provider: 'fake', modelId: 'fake-1' } } as never);
  assert.throws(create, /回收站/);
  pruneTrash({ now: () => Date.now() + 365 * 24 * 60 * 60_000, filter: (e) => e.botId === gone });
  create();
  assert.deepEqual((await call('GET', `/api/bots/${gone}/feishu`)).json, { binding: null });

  const back = newBot('Back');
  await bind(back, 'cli_00000000000000c2');
  assert.equal((await call('DELETE', `/api/bots/${back}`)).status, 200);
  const entry = listTrash().find((e) => e.botId === back)!;
  assert.equal((await call('POST', `/api/trash/${entry.dirname}/restore`)).status, 200);
  await until(() => fake.open().some((c) => c.appId === 'cli_00000000000000c2'), 'reconnected');
  // The old trash entry runs out although the bot is in use again: its data stays.
  assert.equal((await retention.applyTrashRetention([{ ...entry, deletedAt: Date.now() + 1000 }])).purged, 0);
  assert.equal(getFeishuBinding(db, back)?.appId, 'cli_00000000000000c2');
  assert.equal(fs.existsSync(secretFile(back)), true);
  assert.equal((await call('GET', `/api/bots/${back}/feishu`)).json.binding.connection, 'connected');
});

test('exports and the daily backup carry no app secret', async () => {
  const botId = newBot('Exported');
  await bind(botId, 'cli_00000000000000d1');
  const secret = `${SECRET}-cli_00000000000000d1`;
  assert.ok(fs.readFileSync(secretFile(botId), 'utf8').includes(secret));
  const bot = platform.store.getBot(botId)!;
  const exported = await buildBotExport({ bot, db, harness: platform.harnessInstance });
  const bundle = await buildTransferBundle({ bots: [bot], db, harness: platform.harnessInstance });
  for (const file of [...exported.files, ...bundle.files]) {
    assert.ok(!Buffer.from(file.data).includes(SECRET), `${file.path} carries the app secret`);
  }
  assert.equal((await call('GET', `/api/bots/${botId}/export`)).status, 200);
  await maintenance.runOnce({ force: true });
  // Everything under the data directory except `secrets/` itself: databases, their backups, the bots archive.
  const offenders: string[] = [];
  let scanned = 0;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (file !== path.join(data, 'secrets')) walk(file);
      } else if (entry.isFile()) {
        scanned += 1;
        if (fs.readFileSync(file).includes(SECRET)) offenders.push(path.relative(data, file));
      }
    }
  };
  walk(data);
  assert.deepEqual(offenders, []);
  assert.ok(scanned > 3);
  assert.ok(fs.readdirSync(data, { recursive: true }).some((name) => /bots-.*\.tar$/.test(String(name))), 'no bots archive was written');
});

test('no response and no log line carries a secret, an app id or a full open_id', () => {
  const all = bodies.join('\n');
  for (const needle of [SECRET, 'cli_00000000000000', 'ou_owner_abcd1234', 'ou_stranger_9876', 'ou_bot_0000']) {
    assert.ok(!all.includes(needle), `response contains ${needle}`);
  }
  assert.ok(!printed.includes(SECRET), 'a log line contains the secret');
  for (const body of bodies) {
    const error = (() => {
      try {
        return (JSON.parse(body) as { error?: unknown }).error;
      } catch {
        return undefined;
      }
    })();
    if (typeof error === 'string') assert.match(error, /[\u4e00-\u9fa5]/);
  }
});
