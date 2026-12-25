/**
 * Feishu step 1c without HTTP: scan sessions, credentials, connections, the trash, a copied data directory.
 * Feishu is the fake of `helpers/feishu-connect.ts`; the clock is injected, nothing waits for wall time to pass.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { newApp, SECRET, until } from './helpers/feishu-connect.js';
import { connected, data, HERE, nothingLeft, plainChinese, refusal, secretFile, world } from './helpers/feishu-world.js';

const { getFeishuBinding, insertFeishuBinding, listFeishuCandidates } = await import('../src/db/feishu.js');
const { readFeishuSecret, writeFeishuSecret } = await import('../src/domain/feishu-secrets.js');
const { collectAllSecretValuesForRedaction } = await import('../src/domain/secrets.js');
const { FEISHU_LINK_TEXT } = await import('../src/runtime/feishu/link.js');
const { FEISHU_REGISTER_TEXT } = await import('../src/runtime/feishu/registration.js');

const mode = (file: string) => fs.statSync(file).mode & 0o777;

test('scan: success writes credentials, binding and connection, also when nobody polls', async () => {
  const w = world();
  const botId = w.bot();
  const started = await w.registrations.start(botId);
  assert.match(started.url, /^https:\/\/feishu\.test\//);
  assert.deepEqual(w.registrations.status(botId, started.sessionId), { status: 'pending' });
  assert.deepEqual(w.registrations.pending(botId), started);
  assert.equal(getFeishuBinding(w.db, botId), undefined);
  const app = w.fake.scans[0]!.confirm();
  // The page was closed: nothing asks for the status, the platform finishes on its own.
  await until(() => w.fake.open().length === 1, 'connection');
  const binding = getFeishuBinding(w.db, botId)!;
  assert.deepEqual([binding.appId, binding.botOpenId, binding.expectedOwnerOpenId, binding.status], [app.appId, 'ou_bot_0000', app.ownerOpenId, 'waiting_group']);
  // The person who scanned is in the binding row now; the file holds the credentials and where they are enabled.
  assert.deepEqual(readFeishuSecret(botId), { appId: app.appId, appSecret: app.appSecret, enabledOn: HERE });
  assert.equal(mode(secretFile(botId)), 0o600);
  assert.equal(mode(path.dirname(secretFile(botId))), 0o700);
  assert.deepEqual(fs.readdirSync(path.dirname(secretFile(botId))).filter((f) => f.endsWith('.tmp')), []);
  assert.deepEqual(w.registrations.status(botId, started.sessionId), { status: 'success' });
  assert.equal(w.registrations.pending(botId), undefined);
  const state = w.link.state(botId);
  assert.deepEqual(state, { binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] } });
  assert.equal(w.fake.open()[0]!.appId, app.appId);
});

test('scan: a scan without open_id leaves the owner unknown', async () => {
  const w = world();
  const botId = w.bot();
  await connected(w, botId, newApp(''));
  assert.equal(w.link.state(botId).binding?.ownerKnown, false);
});

for (const [kind, status, text] of [
  ['expired', 'expired', FEISHU_REGISTER_TEXT.expired],
  ['denied', 'denied', FEISHU_REGISTER_TEXT.denied],
  ['failed', 'error', FEISHU_REGISTER_TEXT.failed],
] as const) {
  test(`scan: ${kind} is reported in plain words and leaves nothing behind`, async () => {
    const w = world();
    const botId = w.bot();
    const started = await w.registrations.start(botId);
    w.fake.scans[0]!.fail(kind);
    await until(() => w.registrations.status(botId, started.sessionId)?.status !== 'pending', 'ended');
    assert.deepEqual(w.registrations.status(botId, started.sessionId), { status, message: text });
    assert.equal(w.registrations.pending(botId), undefined);
    plainChinese(text);
    assert.equal(getFeishuBinding(w.db, botId), undefined);
    assert.equal(fs.existsSync(secretFile(botId)), false);
    assert.equal(w.fake.connections.length, 0);
    // Scanning again is a new session.
    const again = await w.registrations.start(botId);
    assert.notEqual(again.sessionId, started.sessionId);
  });
}

test('scan: no link (network down) refuses the start; the injected clock expires a silent session', async () => {
  const w = world();
  const botId = w.bot();
  w.fake.giveUrl = false;
  const error = await refusal(() => w.registrations.start(botId));
  assert.deepEqual([error.status, error.message], [502, FEISHU_REGISTER_TEXT.noUrl]);
  assert.equal(w.fake.scans[0]!.signal.aborted, true);
  w.fake.giveUrl = true;
  const started = await w.registrations.start(botId);
  w.clock.at = started.expiresAt + 29_000;
  assert.equal(w.registrations.status(botId, started.sessionId)?.status, 'pending');
  assert.deepEqual(w.registrations.pending(botId), started);
  w.clock.at = started.expiresAt + 31_000;
  assert.equal(w.registrations.pending(botId), undefined);
  assert.deepEqual(w.registrations.status(botId, started.sessionId), { status: 'expired', message: FEISHU_REGISTER_TEXT.expired });
  assert.equal(w.fake.scans[1]!.signal.aborted, true);
  // Finished sessions are forgotten after a while.
  w.clock.at += 10 * 60_000 + 1;
  assert.equal(w.registrations.status(botId, started.sessionId), undefined);
});

test('scan: asking again while one runs returns the same session; a bound bot is refused', async () => {
  const w = world();
  const botId = w.bot();
  const [a, b] = await Promise.all([w.registrations.start(botId), w.registrations.start(botId)]);
  const c = await w.registrations.start(botId);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.equal(w.fake.scans.length, 1);
  assert.equal(w.fake.scans[0]!.signal.aborted, false);
  w.fake.scans[0]!.confirm();
  await until(() => w.fake.open().length === 1, 'connection');
  const error = await refusal(() => w.registrations.start(botId));
  assert.deepEqual([error.status, error.message], [409, FEISHU_REGISTER_TEXT.alreadyBound]);
  assert.equal(w.fake.scans.length, 1);
});

test('scan: cancel after success changes nothing', async () => {
  const w = world();
  const botId = w.bot();
  const { started, app } = await connected(w, botId);
  assert.equal(w.registrations.cancel(botId, started.sessionId), true);
  assert.deepEqual(w.registrations.status(botId, started.sessionId), { status: 'success' });
  assert.equal(getFeishuBinding(w.db, botId)?.appId, app.appId);
  assert.equal(readFeishuSecret(botId)?.appId, app.appId);
  assert.equal(w.fake.open().length, 1);
});

test('scan: cancel stops it; an app confirmed at that very moment is kept and reused without a new scan', async () => {
  const w = world();
  const botId = w.bot();
  w.fake.ignoreAbort = true;
  const started = await w.registrations.start(botId);
  assert.equal(w.registrations.cancel(botId, started.sessionId), true);
  assert.equal(w.fake.scans[0]!.signal.aborted, true);
  assert.deepEqual(w.registrations.status(botId, started.sessionId), { status: 'error', message: FEISHU_REGISTER_TEXT.cancelled });
  assert.equal(w.registrations.pending(botId), undefined);
  const app = w.fake.scans[0]!.confirm();
  await until(() => readFeishuSecret(botId) !== undefined, 'credentials kept');
  assert.equal(getFeishuBinding(w.db, botId), undefined);
  assert.equal(w.fake.connections.length, 0);
  assert.deepEqual(w.link.state(botId), { binding: null });
  // The next attempt finishes with that app.
  const again = await w.registrations.start(botId);
  assert.equal(w.fake.scans.length, 1);
  assert.equal(again.url, '');
  assert.deepEqual(w.registrations.status(botId, again.sessionId), { status: 'success' });
  assert.deepEqual([getFeishuBinding(w.db, botId)?.appId, getFeishuBinding(w.db, botId)?.expectedOwnerOpenId], [app.appId, app.ownerOpenId]);
  await until(() => w.fake.open().length === 1, 'connection');
});

test('scan: cancel while the setup is finishing wins as long as the binding is not written', async () => {
  const w = world();
  const botId = w.bot();
  let open!: () => void;
  w.fake.botInfoGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const started = await w.registrations.start(botId);
  const app = w.fake.scans[0]!.confirm();
  await until(() => w.fake.botInfoCalls.length === 1, 'identifying');
  assert.equal(w.registrations.cancel(botId, started.sessionId), true);
  open();
  await until(() => readFeishuSecret(botId) !== undefined, 'credentials kept');
  assert.equal(getFeishuBinding(w.db, botId), undefined);
  assert.equal(readFeishuSecret(botId)?.appId, app.appId);
  assert.equal(w.registrations.status(botId, started.sessionId)?.status, 'error');
  assert.equal(w.fake.connections.length, 0);
});

test('steps: the bot is identified after a hiccup; when Feishu stays unreachable the app is kept for a retry', async () => {
  const w = world();
  const once = w.bot();
  w.fake.botInfoFailures = 1;
  await connected(w, once);
  assert.equal(w.fake.botInfoCalls.length, 2);

  const botId = w.bot();
  w.fake.botInfoFailures = 3;
  const started = await w.registrations.start(botId);
  const app = w.fake.scans.at(-1)!.confirm();
  await until(() => w.registrations.status(botId, started.sessionId)?.status === 'error', 'gave up');
  assert.deepEqual(w.registrations.status(botId, started.sessionId), { status: 'error', message: FEISHU_REGISTER_TEXT.unreachableAfterScan });
  plainChinese(FEISHU_REGISTER_TEXT.unreachableAfterScan);
  assert.equal(getFeishuBinding(w.db, botId), undefined);
  assert.deepEqual(readFeishuSecret(botId), app);
  assert.equal(mode(secretFile(botId)), 0o600);
  // Retry: same app, no scan.
  const scans = w.fake.scans.length;
  const again = await w.registrations.start(botId);
  assert.equal(w.fake.scans.length, scans);
  assert.equal(w.registrations.status(botId, again.sessionId)?.status, 'success');
  assert.equal(getFeishuBinding(w.db, botId)?.appId, app.appId);
});

test('steps: a kept app that still does not work gives way to a new scan, and the page says an app was left over', async () => {
  const w = world();
  const botId = w.bot();
  const old = newApp();
  writeFeishuSecret(botId, old);
  w.fake.botInfoFailures = 1;
  const started = await w.registrations.start(botId);
  assert.match(started.url, /^https:/);
  assert.equal(w.fake.scans.length, 1);
  const app = w.fake.scans[0]!.confirm();
  await until(() => w.registrations.status(botId, started.sessionId)?.status === 'success', 'success');
  assert.equal(getFeishuBinding(w.db, botId)?.appId, app.appId);
  assert.equal(readFeishuSecret(botId)?.appId, app.appId);
  assert.equal(w.link.state(botId).binding?.lastError, FEISHU_LINK_TEXT.spareApp);
  assert.equal(w.registrations.status(botId, started.sessionId)?.message, FEISHU_LINK_TEXT.spareApp);
  plainChinese(FEISHU_LINK_TEXT.spareApp);
  w.clock.at += 31 * 60_000;
  assert.equal(w.link.state(botId).binding?.lastError, undefined);
});

test('scan: an old session that succeeds late neither replaces the newer binding nor disappears silently', async () => {
  const w = world();
  const botId = w.bot();
  w.fake.ignoreAbort = true;
  const first = await w.registrations.start(botId);
  w.registrations.cancel(botId, first.sessionId);
  const second = await w.registrations.start(botId);
  assert.notEqual(second.sessionId, first.sessionId);
  const app = w.fake.scans[1]!.confirm();
  await until(() => w.registrations.status(botId, second.sessionId)?.status === 'success', 'second done');
  w.fake.scans[0]!.confirm();
  await until(() => w.link.state(botId).binding?.lastError !== undefined, 'note');
  assert.equal(getFeishuBinding(w.db, botId)?.appId, app.appId);
  assert.equal(readFeishuSecret(botId)?.appId, app.appId);
  assert.equal(w.link.state(botId).binding?.lastError, FEISHU_LINK_TEXT.spareApp);
  assert.equal(w.fake.open().length, 1);
  assert.equal(w.fake.open()[0]!.appId, app.appId);
});

test('steps: a failing write leaves no binding; an app another bot holds is refused before writing', async () => {
  const w = world();
  // The credentials cannot be written: nothing at all is left.
  const noFile = w.bot();
  fs.mkdirSync(secretFile(noFile), { recursive: true });
  const a = await w.registrations.start(noFile);
  w.fake.scans[0]!.confirm();
  await until(() => w.registrations.status(noFile, a.sessionId)?.status === 'error', 'write failed');
  assert.equal(w.registrations.status(noFile, a.sessionId)?.message, FEISHU_REGISTER_TEXT.notSaved);
  assert.equal(getFeishuBinding(w.db, noFile), undefined);
  assert.equal(w.fake.connections.length, 0);
  fs.rmSync(secretFile(noFile), { recursive: true });

  // The app already belongs to another bot: refused in words that name it, before anything is written. That bot
  // keeps its binding, credentials and connection, and nothing is kept here for the next attempt.
  const owner = w.bot('Owner Bot');
  const { app } = await connected(w, owner);
  const ownerConnection = w.fake.open()[0]!;
  const ownerBinding = getFeishuBinding(w.db, owner);
  const ownerSecret = readFeishuSecret(owner);
  const noRow = w.bot('Other Bot');
  const b = await w.registrations.start(noRow);
  w.fake.scans.at(-1)!.confirm({ ...app });
  await until(() => w.registrations.status(noRow, b.sessionId)?.status === 'error', 'app taken');
  const takenMessage = w.registrations.status(noRow, b.sessionId)!.message!;
  assert.match(takenMessage, /「Owner Bot」/);
  assert.match(takenMessage, /解绑/);
  plainChinese(takenMessage);
  assert.equal(getFeishuBinding(w.db, noRow), undefined);
  assert.equal(fs.existsSync(secretFile(noRow)), false);
  assert.equal(w.fake.open().length, 1);
  assert.equal(ownerConnection.closed, false);
  assert.equal(w.fake.open()[0]!.appId, app.appId);
  assert.deepEqual(getFeishuBinding(w.db, owner), ownerBinding);
  assert.deepEqual(readFeishuSecret(owner), ownerSecret);
  // The refused bot can scan again and pick another app.
  const again = await w.registrations.start(noRow);
  assert.match(again.url, /^https:/);
  const otherApp = w.fake.scans.at(-1)!.confirm();
  await until(() => w.registrations.status(noRow, again.sessionId)?.status === 'success', 'other app bound');
  assert.equal(getFeishuBinding(w.db, noRow)?.appId, otherApp.appId);
  assert.equal(w.fake.open().length, 2);
  plainChinese(FEISHU_REGISTER_TEXT.notSaved);
  plainChinese(FEISHU_REGISTER_TEXT.unreachableAfterScan);

  // An app id the SDK would silently never connect is refused with a readable message.
  const bad = w.bot();
  const c = await w.registrations.start(bad);
  w.fake.scans.at(-1)!.confirm({ appId: 'cli_short', appSecret: SECRET });
  await until(() => w.registrations.status(bad, c.sessionId)?.status === 'error', 'bad app');
  assert.equal(w.registrations.status(bad, c.sessionId)?.message, FEISHU_REGISTER_TEXT.badApp);
  assert.equal(fs.existsSync(secretFile(bad)), false);
});

test('scan: an app held by another bot is never kept when the scan was cancelled after confirming', async () => {
  const w = world();
  const owner = w.bot('Owner Bot');
  const { app } = await connected(w, owner);
  const other = w.bot('Other Bot');
  w.fake.ignoreAbort = true;
  const started = await w.registrations.start(other);
  assert.equal(w.registrations.cancel(other, started.sessionId), true);
  w.fake.scans.at(-1)!.confirm({ ...app });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(w.registrations.status(other, started.sessionId), { status: 'error', message: FEISHU_REGISTER_TEXT.cancelled });
  assert.equal(getFeishuBinding(w.db, other), undefined);
  assert.equal(fs.existsSync(secretFile(other)), false);
  assert.equal(w.fake.open().length, 1);
  assert.equal(w.fake.open()[0]!.appId, app.appId);
  // The next attempt starts a real scan rather than picking it up, and can choose another app.
  const scansBefore = w.fake.scans.length;
  const again = await w.registrations.start(other);
  assert.match(again.url, /^https:/);
  assert.equal(w.fake.scans.length, scansBefore + 1);
  const otherApp = w.fake.scans.at(-1)!.confirm();
  await until(() => w.registrations.status(other, again.sessionId)?.status === 'success', 'other bound');
  assert.equal(getFeishuBinding(w.db, other)?.appId, otherApp.appId);
});

test('scan: kept credentials for an app another bot holds are not reused for a later attempt', async () => {
  const w = world();
  const owner = w.bot('Owner Bot');
  const { app } = await connected(w, owner);
  const other = w.bot('Other Bot');
  writeFeishuSecret(other, { appId: app.appId, appSecret: app.appSecret });
  const botInfoCalls = w.fake.botInfoCalls.length;
  const started = await w.registrations.start(other);
  assert.match(started.url, /^https:/);
  assert.equal(w.fake.scans.length, 2);
  assert.equal(w.fake.botInfoCalls.length, botInfoCalls, 'must not identify or retry the taken app');
  const otherApp = w.fake.scans.at(-1)!.confirm();
  await until(() => w.registrations.status(other, started.sessionId)?.status === 'success', 'other bound');
  assert.equal(getFeishuBinding(w.db, other)?.appId, otherApp.appId);
  assert.equal(readFeishuSecret(other)?.appId, otherApp.appId);
});

test('scan: a concurrent claim is refused by the UNIQUE constraint with the same words and nothing kept', async () => {
  const w = world();
  const owner = w.bot('Owner Bot');
  const { app } = await connected(w, owner);
  const other = w.bot('Other Bot');
  const realTakenBy = w.link.takenBy.bind(w.link);
  let checks = 0;
  // Let the early check and adopt's pre-check miss the binding, as if another bot wrote it between them.
  w.link.takenBy = (appId: string, botId: string) => {
    checks += 1;
    return checks <= 2 ? undefined : realTakenBy(appId, botId);
  };
  try {
    const started = await w.registrations.start(other);
    w.fake.scans.at(-1)!.confirm({ ...app });
    await until(() => w.registrations.status(other, started.sessionId)?.status === 'error', 'unique refused');
    const message = w.registrations.status(other, started.sessionId)!.message!;
    assert.match(message, /「Owner Bot」/);
    plainChinese(message);
    assert.equal(getFeishuBinding(w.db, other), undefined);
    assert.equal(fs.existsSync(secretFile(other)), false);
    assert.equal(getFeishuBinding(w.db, owner)?.appId, app.appId);
    assert.equal(readFeishuSecret(owner)?.appId, app.appId);
    assert.equal(w.fake.open().length, 1);
    // A later scan picks another app and works.
    const next = await w.registrations.start(other);
    assert.match(next.url, /^https:/);
    const otherApp = w.fake.scans.at(-1)!.confirm();
    await until(() => w.registrations.status(other, next.sessionId)?.status === 'success', 'other bound');
    assert.equal(getFeishuBinding(w.db, other)?.appId, otherApp.appId);
  } finally {
    w.link.takenBy = realTakenBy;
  }
});

test('scan: an app held by a bot in the recycle bin says so (it still holds the binding)', async () => {
  const w = world();
  const trashed = w.bot('Trash Bot');
  const { app } = await connected(w, trashed);
  w.alive.delete(trashed);
  const dir = path.join(data, 'trash', `${trashed}--2026-01-01T00-00-00-000Z`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bot.yaml'), 'name: 回收站里那个\n');
  try {
    const other = w.bot('Other Bot');
    const started = await w.registrations.start(other);
    w.fake.scans.at(-1)!.confirm({ ...app });
    await until(() => w.registrations.status(other, started.sessionId)?.status === 'error', 'trashed taken');
    const message = w.registrations.status(other, started.sessionId)!.message!;
    assert.match(message, /回收站/);
    assert.match(message, /回收站里那个/);
    plainChinese(message);
    assert.equal(getFeishuBinding(w.db, other), undefined);
    assert.equal(fs.existsSync(secretFile(other)), false);
    assert.equal(getFeishuBinding(w.db, trashed)?.appId, app.appId);
    assert.equal(readFeishuSecret(trashed)?.appId, app.appId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scan: after unbinding, the same app can be scanned onto another bot and back', async () => {
  const w = world();
  const a = w.bot('A');
  const { app } = await connected(w, a);
  await w.link.unbind(a);
  nothingLeft(w, a);
  const b = w.bot('B');
  const onB = await w.registrations.start(b);
  w.fake.scans.at(-1)!.confirm({ ...app });
  await until(() => w.registrations.status(b, onB.sessionId)?.status === 'success', 'b bound');
  assert.equal(getFeishuBinding(w.db, b)?.appId, app.appId);
  assert.deepEqual(w.fake.open().map((c) => c.appId), [app.appId]);
  await w.link.unbind(b);
  nothingLeft(w, b);
  const back = await w.registrations.start(a);
  w.fake.scans.at(-1)!.confirm({ ...app });
  await until(() => w.registrations.status(a, back.sessionId)?.status === 'success', 'a bound again');
  assert.equal(getFeishuBinding(w.db, a)?.appId, app.appId);
  assert.equal(readFeishuSecret(a)?.appId, app.appId);
});

test('sessions: bound to their bot, limited in number', async () => {
  const w = world({ limits: { maxSessions: 2 } });
  const [a, b, c] = [w.bot(), w.bot(), w.bot()];
  const sa = await w.registrations.start(a);
  const sb = await w.registrations.start(b);
  assert.equal(w.registrations.status(b, sa.sessionId), undefined);
  assert.equal(w.registrations.cancel(b, sa.sessionId), false);
  assert.equal(w.registrations.status(a, sa.sessionId)?.status, 'pending');
  const full = await refusal(() => w.registrations.start(c));
  assert.deepEqual([full.status, full.message], [429, FEISHU_REGISTER_TEXT.tooMany]);
  // A finished session makes room.
  w.registrations.cancel(b, sb.sessionId);
  const sc = await w.registrations.start(c);
  assert.equal(w.registrations.status(c, sc.sessionId)?.status, 'pending');
  assert.equal(w.registrations.status(b, sb.sessionId), undefined);
});

test('restart: sessions are gone, the binding is shown and connected again; shutdown closes everything', async () => {
  const w = world();
  const botId = w.bot();
  const { started, app } = await connected(w, botId);
  const pendingBot = w.bot();
  const pending = await w.registrations.start(pendingBot);
  w.registrations.stop();
  await w.link.stop();
  assert.equal(w.fake.open().length, 0);
  assert.equal(w.fake.scans.at(-1)!.signal.aborted, true);
  // No event gets through a closed connection.
  await assert.rejects(w.fake.connections[0]!.deliver({}));

  const next = w.boot();
  assert.equal(next.link.adapterRequested, false);
  next.link.start();
  await until(() => next.link.state(botId).binding?.connection === 'connected', 'reconnected');
  assert.equal(w.fake.open().length, 1);
  assert.equal(w.fake.open()[0]!.appId, app.appId);
  assert.equal(next.registrations.status(botId, started.sessionId), undefined);
  assert.equal(next.registrations.status(pendingBot, pending.sessionId), undefined);
  assert.deepEqual(next.link.state(pendingBot), { binding: null });
  await next.link.stop();
});

test('boot: without any binding the adapter is not loaded', async () => {
  const w = world();
  w.bot();
  w.link.start();
  w.link.reconcile();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(w.fake.loads, 0);
  assert.equal(w.link.adapterRequested, false);
});

test('test mode: without an injected platform nothing is loaded and nothing connects', async () => {
  const w = world();
  const botId = w.bot();
  const app = newApp();
  writeFeishuSecret(botId, { ...app, enabledOn: HERE });
  insertFeishuBinding(w.db, { botId, appId: app.appId, botOpenId: 'ou_bot_0000', expectedOwnerOpenId: '', now: w.clock.at });
  const real = w.boot({ load: null });
  real.link.start();
  await real.link.sync(botId);
  assert.equal(real.link.adapterRequested, false);
  assert.deepEqual(real.link.state(botId).binding, {
    status: 'waiting_group', ownerKnown: false, connection: 'disconnected', lastError: FEISHU_LINK_TEXT.testMode, candidates: [],
  });
  const other = w.bot();
  const error = await refusal(() => real.registrations.start(other));
  assert.deepEqual([error.status, error.message], [503, FEISHU_LINK_TEXT.testMode]);
  assert.equal(w.fake.loads, 0);
});

test('connection: events are stored before they are acknowledged; a failure reaches Feishu', async () => {
  const w = world();
  const botId = w.bot();
  await connected(w, botId);
  const connection = w.fake.open()[0]!;
  await connection.deliver({ messageId: 'om_stranger', senderOpenId: 'ou_stranger_9999', text: '我是谁' });
  assert.deepEqual(listFeishuCandidates(w.db, botId, 0).map((c) => c.messageId), ['om_stranger']);
  const view = w.link.state(botId).binding!.candidates[0]!;
  assert.deepEqual([view.senderIdTail, view.preview], ['9999', '我是谁']);
  assert.ok(!JSON.stringify(w.link.state(botId)).includes('ou_stranger'));
  w.service.onMessage = async () => {
    throw new Error('disk full');
  };
  await assert.rejects(connection.deliver({ messageId: 'om_lost' }), /disk full/);
});

test('connection: a start that fails is retried; an app id the SDK would ignore is reported', async () => {
  const w = world();
  const botId = w.bot();
  w.fake.connectFailures = 1;
  const started = await w.registrations.start(botId);
  w.fake.scans[0]!.confirm();
  await until(() => w.registrations.status(botId, started.sessionId)?.status === 'success', 'success');
  await until(() => w.link.state(botId).binding?.connection === 'connected', 'retried');
  assert.equal(w.fake.open().length, 1);

  const bad = w.bot();
  writeFeishuSecret(bad, { appId: 'cli_XYZ', appSecret: SECRET, enabledOn: HERE });
  insertFeishuBinding(w.db, { botId: bad, appId: 'cli_XYZ', botOpenId: 'ou_bot_0000', expectedOwnerOpenId: '', now: w.clock.at });
  await w.link.sync(bad);
  assert.deepEqual([w.link.state(bad).binding?.connection, w.link.state(bad).binding?.lastError], ['disconnected', FEISHU_LINK_TEXT.badAppId]);
  plainChinese(FEISHU_LINK_TEXT.badAppId);
  assert.equal(w.fake.open().length, 1);
});

test('connection: a passing problem is only reported; when the SDK gives up, the connection is built again', async () => {
  const w = world();
  const botId = w.bot();
  const { app } = await connected(w, botId);
  const first = w.fake.open()[0]!;
  // The SDK is reconnecting by itself: say so, do nothing.
  first.events.onState('disconnected', { terminal: false, code: 1000040343 });
  assert.deepEqual([w.link.state(botId).binding?.connection, w.link.state(botId).binding?.lastError], ['disconnected', FEISHU_LINK_TEXT.retrying]);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(w.fake.connections.length, 1);
  first.events.onState('connected');
  assert.deepEqual([w.link.state(botId).binding?.connection, w.link.state(botId).binding?.lastError], ['connected', undefined]);

  // The SDK gave up: readable message, then the old connection is closed and a new one made, never two at once.
  first.events.onState('disconnected', { terminal: true, code: 1000040350 });
  first.events.onState('disconnected', { terminal: true });
  assert.equal(w.link.state(botId).binding?.lastError, FEISHU_LINK_TEXT.gaveUp);
  plainChinese(FEISHU_LINK_TEXT.gaveUp);
  plainChinese(FEISHU_LINK_TEXT.retrying);
  assert.equal(w.fake.connections.length, 1);
  await until(() => w.fake.connections.length === 2, 'rebuilt');
  assert.equal(first.closed, true);
  assert.deepEqual(w.fake.open().map((c) => c.appId), [app.appId]);
  assert.deepEqual([w.link.state(botId).binding?.connection, w.link.state(botId).binding?.lastError], ['connected', undefined]);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(w.fake.connections.length, 2);
  await w.link.stop();
});

test('unbind and purge: connection closed, rows and credentials gone', async () => {
  const w = world();
  const [a, b] = [w.bot(), w.bot()];
  await connected(w, a);
  await connected(w, b);
  await w.link.unbind(a);
  assert.deepEqual(w.fake.open().map((c) => c.appId), [getFeishuBinding(w.db, b)!.appId]);
  assert.equal(getFeishuBinding(w.db, a), undefined);
  assert.equal(fs.existsSync(secretFile(a)), false);
  assert.deepEqual(w.link.state(a), { binding: null });
  // Scanning afterwards starts from nothing.
  const again = await w.registrations.start(a);
  assert.match(again.url, /^https:/);

  w.alive.delete(b);
  w.link.forgetBot(b);
  await until(() => w.fake.open().length === 0, 'closed');
  assert.equal(getFeishuBinding(w.db, b), undefined);
  assert.equal(fs.existsSync(secretFile(b)), false);
});

test('trash: a deleted bot keeps binding and credentials but is disconnected; restoring reconnects', async () => {
  const w = world();
  const botId = w.bot();
  const { app } = await connected(w, botId);
  w.link.start();
  w.alive.delete(botId);
  w.link.reconcile();
  await until(() => w.fake.open().length === 0, 'disconnected');
  assert.equal(getFeishuBinding(w.db, botId)?.appId, app.appId);
  assert.equal(readFeishuSecret(botId)?.appId, app.appId);
  // Nothing can be sent for it either.
  assert.equal(w.fake.deps!.credentials(app.appId), undefined);
  w.alive.add(botId);
  w.link.reconcile();
  await until(() => w.fake.open().length === 1, 'reconnected');
  assert.equal(w.link.state(botId).binding?.connection, 'connected');
  assert.deepEqual(w.fake.deps!.credentials(app.appId), { appId: app.appId, appSecret: app.appSecret });
  await w.link.stop();
});

test('trash: an event for a deleted bot is refused, and the connection closes only after the handler returned', async () => {
  const w = world();
  const botId = w.bot();
  await connected(w, botId);
  const connection = w.fake.open()[0]!;
  // Deleted, and nobody told the link yet. `close()` waits for running handlers, as the SDK adapter does: a handler
  // that awaited it would wait for itself and this test would time out.
  w.alive.delete(botId);
  await assert.rejects(connection.deliver({ messageId: 'om_trashed', senderOpenId: 'ou_stranger_9999' }));
  assert.deepEqual(listFeishuCandidates(w.db, botId, 0), []);
  await until(() => connection.closed, 'closed after the handler');
  assert.equal(w.fake.open().length, 0);
});

test('copied data directory: not connected until enabled here', async () => {
  const w = world();
  const botId = w.bot();
  await connected(w, botId);
  await w.link.stop();
  for (const here of [{ hostname: 'host-b', dataDir: data }, { hostname: 'host-a', dataDir: path.join(data, 'copy') }]) {
    const copy = w.boot({ here });
    copy.link.start();
    await copy.link.sync(botId);
    assert.equal(w.fake.open().length, 0);
    const blocked = copy.link.state(botId).binding!;
    assert.deepEqual([blocked.connection, blocked.lastError], ['blocked_other_instance', FEISHU_LINK_TEXT.otherInstance]);
    plainChinese(FEISHU_LINK_TEXT.otherInstance);
    await copy.link.enable(botId);
    assert.equal(copy.link.state(botId).binding?.connection, 'connected');
    assert.equal(copy.link.state(botId).binding?.lastError, undefined);
    assert.deepEqual(readFeishuSecret(botId)?.enabledOn, here);
    await copy.link.stop();
    // A restart at the same place needs no second confirmation.
    const same = w.boot({ here });
    same.link.start();
    await until(() => same.link.state(botId).binding?.connection === 'connected', 'connected after restart');
    await same.link.stop();
  }
  const missing = await refusal(() => w.boot().link.enable(w.bot()));
  assert.deepEqual([missing.status, missing.message], [404, FEISHU_LINK_TEXT.notBound]);
});

test('enable: a suspended binding resumes only once the group is readable again', async () => {
  const w = world();
  const botId = w.bot();
  const { app } = await connected(w, botId);
  const connection = w.fake.open()[0]!;
  // The expected owner binds a group; the confirmation waits to be sent.
  await connection.deliver({ messageId: 'om_bind', senderOpenId: app.ownerOpenId!, chatId: 'oc_home' });
  assert.equal(getFeishuBinding(w.db, botId)?.status, 'active');
  await connection.events.onGroupLost('oc_other', 'bot_removed');
  assert.equal(getFeishuBinding(w.db, botId)?.status, 'active');
  await connection.events.onGroupLost('oc_home', 'bot_removed');
  assert.equal(w.link.state(botId).binding?.status, 'suspended');
  plainChinese(w.link.state(botId).binding!.lastError!);

  w.fake.chats.set('oc_home', 'error');
  const away = await refusal(() => w.link.enable(botId));
  assert.deepEqual([away.status, away.message], [409, FEISHU_LINK_TEXT.groupNotBack]);
  plainChinese(FEISHU_LINK_TEXT.groupNotBack);
  assert.equal(getFeishuBinding(w.db, botId)?.status, 'suspended');
  w.fake.chats.set('oc_home', { external: true, chatStatus: 'normal' });
  assert.equal((await refusal(() => w.link.enable(botId))).status, 409);
  assert.equal(getFeishuBinding(w.db, botId)?.status, 'suspended');

  w.fake.chats.delete('oc_home');
  await w.link.enable(botId);
  const binding = getFeishuBinding(w.db, botId)!;
  assert.deepEqual([binding.status, binding.chatId, binding.ownerOpenId, binding.lastError], ['active', 'oc_home', app.ownerOpenId, '']);
  assert.equal(w.fake.open().length, 1);
  // A suspended binding can also move to another group.
  await connection.events.onGroupLost('oc_home', 'chat_disbanded');
  assert.equal(await w.service.rebind(botId, false), true);
  assert.equal(w.link.state(botId).binding?.status, 'waiting_group');
  await w.service.stop();
});

test('secrets: never in what the web gets or in a refusal', async () => {
  const w = world();
  const botId = w.bot();
  const { started, app } = await connected(w, botId);
  const seen = JSON.stringify([started, w.registrations.status(botId, started.sessionId), w.link.state(botId), await refusal(() => w.registrations.start(botId))]);
  assert.ok(!seen.includes(SECRET) && !seen.includes(app.appId) && !seen.includes(app.ownerOpenId!), seen);
});

// ---------------------------------------------------------------- review round: unbind, purge and a scan at the same time

/** A scan whose user has confirmed and which is now identifying the bot; `release()` lets it go on. */
async function finishing(w: ReturnType<typeof world>, botId: string) {
  let release!: () => void;
  w.fake.botInfoGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = w.fake.botInfoCalls.length;
  const started = await w.registrations.start(botId);
  const app = w.fake.scans.at(-1)!.confirm();
  await until(() => w.fake.botInfoCalls.length === calls + 1, 'identifying');
  return {
    started,
    app,
    release: async () => {
      release();
      w.fake.botInfoGate = undefined;
      await until(() => w.registrations.status(botId, started.sessionId)?.status !== 'pending', 'scan ended');
      await new Promise((r) => setTimeout(r, 20));
    },
  };
}

test('unbind while a scan is finishing: nothing is kept, and a new scan right after is a real one', async () => {
  const w = world();
  const botId = w.bot();
  const scan = await finishing(w, botId);
  await w.link.unbind(botId);
  await scan.release();
  nothingLeft(w, botId);
  assert.equal(w.registrations.status(botId, scan.started.sessionId)?.status, 'error');
  // Not reused without a scan, and not held back either.
  const again = await w.registrations.start(botId);
  assert.match(again.url, /^https:/);
  assert.equal(w.fake.scans.length, 2);
  const app = w.fake.scans[1]!.confirm();
  await until(() => w.fake.open().length === 1, 'connected');
  assert.equal(getFeishuBinding(w.db, botId)?.appId, app.appId);
  await w.link.stop();
});

test('purge while a scan is finishing: binding, credentials and connection are not rebuilt', async () => {
  const w = world();
  const botId = w.bot();
  const scan = await finishing(w, botId);
  // As in the real purge, the bot still exists when its data is deleted.
  w.link.forgetBot(botId);
  await scan.release();
  nothingLeft(w, botId);
});

test('unbind: a scan that completes while the unbind is waiting writes nothing, and none can start meanwhile', async () => {
  const w = world();
  const botId = w.bot();
  const scan = await finishing(w, botId);
  let reached = false;
  let letGo!: () => void;
  const waiting = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const unbind = w.service.unbind.bind(w.service);
  w.service.unbind = async (id: string) => {
    await unbind(id);
    reached = true;
    await waiting;
  };
  const unbinding = w.link.unbind(botId);
  await until(() => reached, 'unbind is waiting');
  await scan.release();
  const refused = await refusal(() => w.registrations.start(botId));
  assert.deepEqual([refused.status, refused.message], [409, FEISHU_REGISTER_TEXT.unbinding]);
  plainChinese(FEISHU_REGISTER_TEXT.unbinding);
  letGo();
  await unbinding;
  nothingLeft(w, botId);
});

for (const killed of ['before the rows are deleted', 'after the rows are deleted'] as const) {
  test(`unbind killed ${killed}: after the restart the app is never reused without a scan`, async () => {
    const w = world();
    const botId = w.bot();
    await connected(w, botId);
    const unbind = w.service.unbind.bind(w.service);
    w.service.unbind = async (id: string) => {
      if (killed === 'after the rows are deleted') await unbind(id);
      throw new Error('killed');
    };
    await assert.rejects(w.link.unbind(botId), /killed/);
    await w.link.stop();

    const next = w.boot();
    next.link.start();
    await next.link.sync(botId);
    assert.equal(w.fake.open().length, 0);
    if (getFeishuBinding(w.db, botId)) {
      // Half-way: the page says the credentials are missing; unbinding again finishes the job.
      assert.equal(next.link.state(botId).binding?.lastError, FEISHU_LINK_TEXT.noCredentials);
      assert.equal((await refusal(() => next.registrations.start(botId))).status, 409);
      await next.link.unbind(botId);
    }
    assert.equal(fs.existsSync(secretFile(botId)), false);
    const scans = w.fake.scans.length;
    const again = await next.registrations.start(botId);
    assert.equal(w.fake.scans.length, scans + 1);
    assert.match(again.url, /^https:/);
  });
}

test('shutdown is not kept waiting by the retries after a scan', async () => {
  const w = world({ limits: { finishRetryMs: [3_000, 3_000] } });
  const botId = w.bot();
  w.fake.botInfoFailures = 5;
  await w.registrations.start(botId);
  const app = w.fake.scans[0]!.confirm();
  await until(() => w.fake.botInfoCalls.length === 1, 'first attempt failed');
  const before = Date.now();
  w.registrations.stop();
  // The app exists, so its credentials are kept for the next start: at once, not after the wait.
  await until(() => readFeishuSecret(botId) !== undefined, 'kept at once', 500);
  assert.ok(Date.now() - before < 500);
  assert.equal(readFeishuSecret(botId)?.appId, app.appId);
  assert.equal(w.fake.botInfoCalls.length, 1);
});

test('connection: an upper-case app id is valid', async () => {
  const w = world();
  const botId = w.bot();
  await connected(w, botId, { appId: 'cli_0123456789ABCDEF', appSecret: `${SECRET}-upper` });
  assert.equal(w.fake.open()[0]!.appId, 'cli_0123456789ABCDEF');
  await w.link.stop();
});

test('connection: a start that fails says why, and the message goes once connected', async () => {
  const w = world();
  const botId = w.bot();
  const { app } = await connected(w, botId);
  await w.link.stop();

  // Feishu cannot be reached.
  w.fake.connectFailures = 1;
  const slow = w.boot({ retryMs: [200] });
  slow.link.start();
  // Not `sync()`: that would be a second attempt. Only the one from `start()` has failed here.
  await until(() => w.fake.connectFailures === 0, 'first attempt failed');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([slow.link.state(botId).binding?.connection, slow.link.state(botId).binding?.lastError], ['disconnected', FEISHU_LINK_TEXT.retrying]);
  await until(() => slow.link.state(botId).binding?.connection === 'connected', 'retried');
  assert.equal(slow.link.state(botId).binding?.lastError, undefined);
  await slow.link.stop();

  // The adapter itself cannot be loaded.
  let broken = true;
  let tried = 0;
  const flaky = w.boot({
    retryMs: [200],
    load: async (deps) => {
      tried += 1;
      if (broken) throw new Error('Cannot find module lark-platform.js');
      return await w.fake.load(deps);
    },
  });
  flaky.link.start();
  await until(() => tried === 1, 'first load failed');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([flaky.link.state(botId).binding?.connection, flaky.link.state(botId).binding?.lastError], ['disconnected', FEISHU_LINK_TEXT.adapterFailed]);
  plainChinese(FEISHU_LINK_TEXT.adapterFailed);
  broken = false;
  await until(() => flaky.link.state(botId).binding?.connection === 'connected', 'loaded');
  assert.equal(flaky.link.state(botId).binding?.lastError, undefined);
  assert.equal(w.fake.open()[0]!.appId, app.appId);
  await flaky.link.stop();
});

test('enable: nothing is recorded until every check passed', async () => {
  const w = world();
  const botId = w.bot();
  const { app } = await connected(w, botId);
  await w.fake.open()[0]!.deliver({ messageId: 'om_bind2', senderOpenId: app.ownerOpenId!, chatId: 'oc_home' });
  await w.fake.open()[0]!.events.onGroupLost('oc_home', 'bot_removed');
  await w.link.stop();
  await w.service.stop();

  // The data directory was copied, and the bot is not back in its group.
  const copy = w.boot({ here: { hostname: 'host-c', dataDir: data } });
  copy.link.start();
  await copy.link.sync(botId);
  w.fake.chats.set('oc_home', 'error');
  assert.equal((await refusal(() => copy.link.enable(botId))).message, FEISHU_LINK_TEXT.groupNotBack);
  assert.deepEqual(readFeishuSecret(botId)?.enabledOn, HERE);
  assert.deepEqual([copy.link.state(botId).binding?.status, copy.link.state(botId).binding?.connection], ['suspended', 'blocked_other_instance']);
  assert.equal(w.fake.open().length, 0);
  // Back in the group: the check reads it with this app's credentials although it is not enabled here yet.
  w.fake.chats.delete('oc_home');
  assert.equal(w.fake.deps!.credentials(app.appId), undefined);
  await copy.link.enable(botId);
  assert.deepEqual(readFeishuSecret(botId)?.enabledOn, { hostname: 'host-c', dataDir: data });
  assert.deepEqual([copy.link.state(botId).binding?.status, copy.link.state(botId).binding?.connection], ['active', 'connected']);
  await copy.link.stop();
});

test('redaction: the app secret is among the values masked in tool output, the app id is not', async () => {
  const w = world();
  const botId = w.bot();
  const { app } = await connected(w, botId);
  const values = collectAllSecretValuesForRedaction();
  assert.ok(values.includes(app.appSecret));
  assert.ok(!values.includes(app.appId));
  assert.ok(!values.includes(HERE.hostname) && !values.includes(HERE.dataDir));
  await w.link.stop();
});
