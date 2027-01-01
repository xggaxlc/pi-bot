/**
 * Images of a Feishu message, before the submission: what is stored of an event, the download rules (count, size,
 * type by content, three tries, total time), no second download after a retry or a restart, and the SDK adapter
 * against a local fake. Nothing leaves the machine.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import sharp from 'sharp';
import { APP_ID, CREDS, SECRET_CANARY, TOKEN_CANARY, assertNoCanaries, captureConsole, credsLookup, sendJson, startFakeFeishu } from './helpers/fake-feishu-lark.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-feishu-image-in-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_TEST = '1';
after(() => fs.rmSync(data, { recursive: true, force: true }));

const { installKernelModuleHooks, registerKernelPluginRoot } = await import('../src/kernel/host/module-hooks.js');
installKernelModuleHooks();
registerKernelPluginRoot(path.resolve('kernel-plugins/feishu'));
const { KernelUploadsService } = await import('../src/kernel/services/uploads-service.js');
const F = await import('../kernel-plugins/feishu/server/db.js');
const { createFeishuSchema } = await import('../kernel-plugins/feishu/server/schema.js');
const { noopLogger } = await import('../kernel-plugins/feishu/server/types.js');
const { botUploadsDir } = await import('../src/config.js');
const { MAX_IMAGE_INPUT_BYTES } = await import('../src/media/inbound-attachments.js');
const { intakeOf } = await import('../kernel-plugins/feishu/server/inbound.js');
const { createLarkPlatformWith } = await import('../kernel-plugins/feishu/server/lark-platform.js');
const { FEISHU_LIMITS } = await import('../kernel-plugins/feishu/server/limits.js');
const { FEISHU_IMAGE_LIMITS, FEISHU_IMAGE_SCOPE_WARNING, FeishuImageTooLarge, prepareImages } = await import('../kernel-plugins/feishu/server/media-in.js');
const { FeishuScopeMissing } = await import('../kernel-plugins/feishu/server/transport.js');
type Transport = import('../kernel-plugins/feishu/server/transport.js').FeishuTransport;
type Hooks = import('../kernel-plugins/feishu/server/hooks.js').FeishuHookContext;
type Inbound = import('../kernel-plugins/feishu/server/transport.js').FeishuInboundMessage;

const uploads = new KernelUploadsService();

const picture = (format: 'png' | 'jpeg' | 'webp' | 'gif', size = 8) =>
  sharp({ create: { width: size, height: size, channels: 3, background: { r: 200, g: 30, b: 30 } } })[format]().toBuffer();
const PNG = await picture('png');
const JPEG = await picture('jpeg');
const WEBP = await picture('webp');
const GIF = await picture('gif');

type Answer = Buffer | Error | (() => Promise<Buffer> | Buffer);
let bots = 0;
/** One bound bot with its own upload directory, and a transport that answers per image key. */
function world(limits: Record<string, unknown> = {}) {
  const db = new DatabaseSync(':memory:');
  createFeishuSchema(db);
  const botId = `img${++bots}`;
  F.insertFeishuBinding(db, { botId, appId: `cli_${botId}`, botOpenId: 'ou_bot', expectedOwnerOpenId: 'ou_owner', now: 1 });
  F.activateFeishuBinding(db, botId, { openId: 'ou_owner', name: '甲' }, { id: 'oc_1', name: '群' }, 1);
  const answers = new Map<string, Answer[]>();
  const calls: Array<{ appId: string; messageId: string; fileKey: string; maxBytes: number }> = [];
  const state = { stopping: false, attached: true };
  const transport = {
    downloadImage: async (input: (typeof calls)[number]) => {
      calls.push(input);
      const list = answers.get(input.fileKey) ?? [];
      const next = list.length > 1 ? list.shift()! : list[0];
      if (next === undefined) throw new Error('fake image api failure');
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? await next() : next;
    },
  } as unknown as Transport;
  const ctx = (): Hooks => ({
    db,
    store: { getBot: () => ({ id: botId }) as never },
    uploads,
    media: { metadata: async () => ({}) },
    log: noopLogger,
    limits: { ...FEISHU_LIMITS, imageRetryMs: [1, 1], ...limits } as never,
    now: () => Date.now(),
    transport: () => (state.attached ? transport : undefined),
    stopping: () => state.stopping,
    bindingFor: (row) => {
      const b = F.getFeishuBinding(db, row.botId);
      return b && b.status === 'active' && b.epoch === row.epoch && b.chatId === row.chatId ? b : undefined;
    },
  });
  let n = 0;
  const message = (keys: string[]) => {
    const messageId = `om_${++n}`;
    F.insertFeishuMessage(db, { botId, messageId, chatId: 'oc_1', epoch: F.getFeishuBinding(db, botId)!.epoch, senderOpenId: 'ou_owner', body: '看图', imageKeys: keys, now: 1 });
    return messageId;
  };
  const row = (messageId: string) => F.getFeishuMessage(db, botId, messageId)!;
  const files = () => (fs.existsSync(botUploadsDir(botId)) ? fs.readdirSync(botUploadsDir(botId)).filter((name) => !name.startsWith('.')).sort() : []);
  const set = (key: string, ...list: Answer[]) => answers.set(key, list);
  const run = (messageId: string) => prepareImages(ctx(), row(messageId));
  const keysCalled = () => calls.map((c) => c.fileKey);
  return { db, botId, state, calls, keysCalled, ctx, message, row, files, set, run };
}

test('what is stored of an event: images go to the bot, files and other types are still refused', () => {
  const base: Inbound = { messageId: 'om', chatId: 'oc', chatType: 'group', senderType: 'user', senderOpenId: 'ou', mentionedBot: true, text: '', attachments: 0, unsupported: false };
  const onlyImage = intakeOf({ ...base, attachments: 2, imageKeys: ['a', 'b'] }, false);
  assert.deepEqual([onlyImage.preset, onlyImage.body, onlyImage.imageKeys], [undefined, '', ['a', 'b']], 'images alone reach the bot');
  assert.equal(intakeOf({ ...base, attachments: 1, imageKeys: ['a'] }, true).preset, undefined, 'also as the message that binds the group');
  assert.equal(intakeOf({ ...base, attachments: 1 }, false).preset, 'unsupported', 'a file alone');
  const audio = intakeOf({ ...base, unsupported: true, imageKeys: ['a'], attachments: 1 }, false);
  assert.deepEqual([audio.preset, audio.imageKeys], ['unsupported', undefined], 'audio, video, cards');
  assert.equal(intakeOf(base, false).preset, 'empty');
  assert.equal(intakeOf(base, true).preset, 'bound');
  const text = intakeOf({ ...base, text: '看图', attachments: 2, imageKeys: ['a', 'b'] }, false);
  assert.deepEqual([text.preset, text.body], [undefined, '看图'], 'nothing is said about images that will be fetched');
  const mixed = intakeOf({ ...base, text: '看图', attachments: 3, imageKeys: ['a'] }, false);
  assert.equal(mixed.body, '看图\n（另附文件等 2 个，暂时看不到）', 'only what is not an image is counted as unread');
  assert.equal(intakeOf({ ...base, attachments: 2, imageKeys: ['a'] }, false).body, '（另附文件等 1 个，暂时看不到）');
});

test('the type is read from the content', () => {
  assert.deepEqual([PNG, JPEG, WEBP, GIF].map((b) => uploads.detectImageMime(b)?.mime), ['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  for (const not of ['<html><body>x</body></html>', '%PDF-1.7 ...', 'MZ\u0090\u0000', '', 'GIF']) assert.equal(uploads.detectImageMime(Buffer.from(not, 'latin1')), undefined, not);
});

test('one image and several: stored once each in the upload directory of the bot, typed by content', async () => {
  const w = world();
  w.set('k_png', PNG);
  const one = w.message(['k_png']);
  assert.equal(await w.run(one), 'done');
  const [saved] = w.row(one).savedImages;
  assert.deepEqual([saved!.key, saved!.mime, saved!.name], ['k_png', 'image/png', '图片1.png']);
  assert.match(saved!.storedName!, /^feishu-[0-9a-f]{20}\.png$/);
  assert.equal(fs.statSync(path.join(botUploadsDir(w.botId), saved!.storedName!)).size, saved!.bytes);
  assert.deepEqual(w.calls, [{ appId: `cli_${w.botId}`, messageId: one, fileKey: 'k_png', maxBytes: MAX_IMAGE_INPUT_BYTES }]);
  assert.equal(MAX_IMAGE_INPUT_BYTES, 20 * 1024 * 1024);

  w.set('k_jpg', JPEG);
  w.set('k_webp', WEBP);
  const many = w.message(['k_jpg', 'k_png', 'k_webp', 'k_png']);
  assert.equal(await w.run(many), 'done');
  assert.deepEqual(w.row(many).savedImages.map((i) => [i.key, i.mime, i.name]), [
    ['k_jpg', 'image/jpeg', '图片1.jpg'], ['k_png', 'image/png', '图片2.png'], ['k_webp', 'image/webp', '图片3.webp'],
  ]);
  assert.deepEqual(w.keysCalled(), ['k_png', 'k_jpg', 'k_png', 'k_webp'], 'a key named twice in one message is fetched once');
  assert.equal(w.files().length, 4);
  assert.equal(w.row(many).status, 'received', 'the row is left for the submission');

  const none = w.message([]);
  assert.equal(await w.run(none), 'done');
  assert.equal(w.calls.length, 4);
});

test('at most eight images per message: the rest is given up without a call', async () => {
  const w = world();
  const keys = Array.from({ length: 10 }, (_, i) => `k${i}`);
  for (const key of keys) w.set(key, PNG);
  const id = w.message(keys);
  assert.equal(await w.run(id), 'done');
  assert.deepEqual(w.keysCalled(), keys.slice(0, 8));
  const saved = w.row(id).savedImages;
  assert.deepEqual(saved.map((i) => Boolean(i.storedName)), [...Array(8).fill(true), false, false]);
  assert.equal(w.files().length, 8);
});

test('too large, a disguised type and an empty file are given up at once and leave no file', async () => {
  const w = world();
  w.set('big', new FeishuImageTooLarge());
  w.set('ignored_limit', Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_INPUT_BYTES)]));
  w.set('html', Buffer.from('<html><script>alert(1)</script></html>'));
  w.set('fake_png', Buffer.concat([PNG.subarray(0, 8), Buffer.from('not a picture at all')]));
  w.set('empty', Buffer.alloc(0));
  w.set('good', PNG);
  const id = w.message(['big', 'ignored_limit', 'html', 'fake_png', 'empty', 'good']);
  assert.equal(await w.run(id), 'done');
  assert.deepEqual(w.keysCalled(), ['big', 'ignored_limit', 'html', 'fake_png', 'empty', 'good'], 'none of them is tried again');
  assert.deepEqual(w.row(id).savedImages.map((i) => [i.key, Boolean(i.storedName)]), [
    ['big', false], ['ignored_limit', false], ['html', false], ['fake_png', false], ['empty', false], ['good', true],
  ]);
  assert.equal(w.files().length, 1);
});

test('a failing download is tried three times; the others are kept and the missing ones counted', async () => {
  const w = world();
  w.set('ok', PNG);
  w.set('flaky', new Error('fake 500'), new Error('fake 500'), JPEG);
  const id = w.message(['ok', 'broken', 'flaky']);
  assert.equal(await w.run(id), 'done');
  assert.deepEqual(w.keysCalled(), ['ok', 'broken', 'broken', 'broken', 'flaky', 'flaky', 'flaky']);
  const saved = w.row(id).savedImages;
  assert.deepEqual(saved.map((i) => [i.key, i.mime]), [['ok', 'image/png'], ['broken', undefined], ['flaky', 'image/jpeg']]);
  assert.equal(saved.length - saved.filter((i) => i.storedName).length, 1, 'what the bot is told is missing');
  assert.equal(FEISHU_IMAGE_LIMITS.imageTries, 3);
  assert.equal(FEISHU_IMAGE_LIMITS.imageTotalMs, 30_000);
});

test('all images of one message share one time limit; what is left over is given up', async () => {
  const w = world({ imageTotalMs: 150 });
  w.set('hang', () => new Promise<Buffer>(() => {}));
  w.set('late', PNG);
  const id = w.message(['hang', 'late']);
  const started = Date.now();
  assert.equal(await w.run(id), 'done');
  assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
  assert.deepEqual(w.keysCalled(), ['hang'], 'no call after the time is up');
  assert.deepEqual(w.row(id).savedImages, [{ key: 'hang' }, { key: 'late' }]);
  assert.equal(w.files().length, 0);
});

test('a retry or a restart goes on where it stopped: nothing is fetched or stored twice', async () => {
  const w = world();
  w.set('a', PNG);
  w.set('b', () => {
    w.state.stopping = true; // the platform is told to stop while the second image is on its way
    throw new Error('socket closed');
  });
  const id = w.message(['a', 'b']);
  assert.equal(await w.run(id), 'later');
  assert.deepEqual(w.row(id).savedImages.map((i) => i.key), ['a'], 'decided images are on the row at once');
  assert.deepEqual(w.keysCalled(), ['a', 'b']);

  w.state.stopping = false;
  w.set('b', JPEG);
  assert.equal(await w.run(id), 'done');
  assert.deepEqual(w.keysCalled(), ['a', 'b', 'b'], 'the first image is not fetched again');
  assert.equal(w.files().length, 2);
  const before = w.row(id).savedImages;

  assert.equal(await w.run(id), 'done');
  assert.equal(w.calls.length, 3, 'a finished message costs no call');
  assert.deepEqual(w.row(id).savedImages, before);

  // Killed after the file was written and before the row learned of it: the file is replaced, not doubled.
  w.db.prepare("UPDATE feishu_messages SET saved_images = '[]' WHERE message_id = ?").run(id);
  w.set('a', PNG);
  assert.equal(await w.run(id), 'done');
  assert.deepEqual(w.row(id).savedImages.map((i) => i.storedName), before.map((i) => i.storedName));
  assert.equal(w.files().length, 2);
});

test('without a connection, or while stopping, the message waits and nothing is written', async () => {
  const w = world();
  w.set('a', PNG);
  const id = w.message(['a']);
  w.state.attached = false;
  assert.equal(await w.run(id), 'later');
  w.state.attached = true;
  w.state.stopping = true;
  assert.equal(await w.run(id), 'later');
  assert.deepEqual([w.calls.length, w.row(id).savedImages, w.files()], [0, [], []]);
});

test('unbound, rebound or dropped during a download: nothing is written and no file stays', async () => {
  for (const how of ['suspend', 'rebind', 'dropped'] as const) {
    const w = world();
    const id = w.message(['a', 'b']);
    w.set('a', () => {
      if (how === 'suspend') F.suspendFeishuBinding(w.db, w.botId, 'oc_1', '', 2);
      if (how === 'rebind') F.startFeishuRebind(w.db, w.botId, true, 2);
      if (how === 'dropped') F.updateFeishuMessage(w.db, w.row(id), { status: 'received' }, { status: 'dropped' });
      return PNG;
    });
    w.set('b', PNG);
    assert.equal(await w.run(id), 'done', how);
    assert.deepEqual(w.keysCalled(), ['a'], `${how}: the next image is not asked for`);
    assert.deepEqual(w.row(id).savedImages, [], how);
    assert.deepEqual(w.files(), [], how);
  }
  // Gone while a failed download waits for its next try: no further call under the old app.
  const w = world({ imageRetryMs: [30, 30] });
  const id = w.message(['a']);
  w.set('a', () => {
    F.suspendFeishuBinding(w.db, w.botId, 'oc_1', '', 2);
    throw new Error('fake 500');
  });
  assert.equal(await w.run(id), 'done');
  assert.deepEqual([w.calls.length, w.row(id).savedImages, w.files()], [1, [], []]);
});

test('a missing permission is shown on the settings page and taken back once images arrive again', async () => {
  const w = world();
  w.set('a', new FeishuScopeMissing('im:message:readonly'));
  w.set('b', PNG);
  const first = w.message(['a', 'b', 'c']);
  assert.equal(await w.run(first), 'done');
  assert.deepEqual(w.keysCalled(), ['a'], 'neither a retry nor the other images: the answer would be the same');
  assert.deepEqual(w.row(first).savedImages, [{ key: 'a' }, { key: 'b' }, { key: 'c' }]);
  const warning = F.getFeishuBinding(w.db, w.botId)!.warnings.images!;
  assert.equal(warning, FEISHU_IMAGE_SCOPE_WARNING);
  assert.match(warning, /im:message:readonly/);
  assert.match(warning, /权限/);

  const second = w.message(['b']);
  assert.equal(await w.run(second), 'done');
  assert.equal(w.row(second).savedImages[0]!.mime, 'image/png');
  assert.deepEqual(F.getFeishuBinding(w.db, w.botId)!.warnings, {});
});

// ---------------------------------------------------------------- the SDK adapter

const RESOURCE = '/open-apis/im/v1/messages/om_src/resources/img_key?type=image';
const ask = (platform: ReturnType<typeof createLarkPlatformWith>, maxBytes = 1024 * 1024) =>
  platform.downloadImage({ appId: APP_ID, messageId: 'om_src', fileKey: 'img_key', maxBytes });
const failure = async (work: Promise<unknown>) => {
  const error = await work.then(() => undefined, (e: unknown) => e);
  assert.ok(error instanceof Error, 'the download was expected to fail');
  assertNoCanaries(error, 'download error');
  assert.doesNotMatch(error.message, /om_src|img_key/);
  return error;
};

test('lark download: im.messageResource.get with type image, the bytes as they came', async () => {
  const source = fs.readFileSync('kernel-plugins/feishu/server/lark-download.ts', 'utf8');
  assert.doesNotMatch(source, /^\s*import\s+(?!type\b).*@larksuiteoapi\/node-sdk/m, 'must not statically import the SDK');
  const cap = captureConsole();
  const fake = await startFakeFeishu((_req, res) => {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) });
    res.end(PNG);
  });
  try {
    const platform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: fake.baseUrl, httpTimeoutMs: 500 });
    const got = await ask(platform);
    assert.ok(got.equals(PNG));
    const request = fake.requests.at(-1)!;
    assert.deepEqual([request.method, request.url], ['GET', RESOURCE]);
    assert.equal(request.headers.authorization, `Bearer ${TOKEN_CANARY}`);
    assert.equal((await ask(platform)).length, PNG.length);
    assert.equal(fake.tokenRequests.length, 1, 'the token is cached');
    await failure(createLarkPlatformWith({ credentials: () => undefined }, { apiDomain: fake.baseUrl }).downloadImage({ appId: APP_ID, messageId: 'om_src', fileKey: 'img_key', maxBytes: 1 }));
    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
    await fake.close();
  }
});

test('lark download: stops as soon as the image is larger than allowed, by the header or while reading', async () => {
  let mode: 'declared' | 'streamed' | 'empty' = 'declared';
  const seen = { written: 0, closedEarly: false };
  const fake = await startFakeFeishu((_req, res) => {
    if (mode === 'empty') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end();
      return;
    }
    if (mode === 'declared') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(4 * 1024 * 1024) });
      res.write(Buffer.alloc(1024));
      res.on('close', () => { seen.closedEarly = !res.writableEnded; });
      return;
    }
    // No length announced: 64 KB every few milliseconds, 8 MB in all.
    res.writeHead(200, { 'content-type': 'image/png' });
    const chunk = Buffer.alloc(64 * 1024, 1);
    const timer = setInterval(() => {
      seen.written += chunk.length;
      if (seen.written >= 8 * 1024 * 1024) {
        clearInterval(timer);
        res.end();
      } else res.write(chunk);
    }, 2);
    res.on('close', () => {
      clearInterval(timer);
      seen.closedEarly = !res.writableEnded;
    });
  });
  try {
    const platform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: fake.baseUrl, httpTimeoutMs: 2_000 });
    assert.ok((await failure(ask(platform, 100_000))) instanceof FeishuImageTooLarge, 'by the announced length');
    mode = 'streamed';
    seen.closedEarly = false;
    assert.ok((await failure(ask(platform, 200_000))) instanceof FeishuImageTooLarge, 'while reading');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(seen.closedEarly, true, 'the connection was cut');
    assert.ok(seen.written < 4 * 1024 * 1024, `the rest was never read: ${seen.written}`);
    mode = 'empty';
    assert.equal((await ask(platform)).length, 0, 'an empty answer is handed on; the caller refuses it');
  } finally {
    await fake.close();
  }
});

test('lark download: a missing scope is named, other refusals are plain, a stale token is renewed once, a stall ends', async () => {
  const cap = captureConsole();
  let behavior: (req: http.IncomingMessage, res: http.ServerResponse) => void = () => {};
  const fake = await startFakeFeishu((req, res) => behavior(req, res));
  try {
    const platform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: fake.baseUrl, httpTimeoutMs: 150 });

    behavior = (_req, res) => sendJson(res, 400, { code: 99991672, msg: `Access denied. One of the following scopes is required: [im:message, im:message:readonly]. ${SECRET_CANARY}` });
    const scope = await failure(ask(platform));
    assert.ok(scope instanceof FeishuScopeMissing);
    assert.equal(scope.scope, 'im:message:readonly');

    behavior = (_req, res) => sendJson(res, 200, { code: 99991672, msg: 'denied' });
    assert.ok((await failure(ask(platform))) instanceof FeishuScopeMissing, 'also when the refusal comes with HTTP 200');

    behavior = (_req, res) => sendJson(res, 400, { code: 234003, msg: `File not in msg ${CREDS.appSecret}` });
    const refused = await failure(ask(platform));
    assert.ok(!(refused instanceof FeishuScopeMissing) && !(refused instanceof FeishuImageTooLarge));
    assert.match(refused.message, /code 234003/);

    behavior = (_req, res) => {
      res.writeHead(502, { 'content-type': 'text/html' });
      res.end('<html>bad gateway</html>');
    };
    assert.match((await failure(ask(platform))).message, /http 502/);

    let stale = true;
    behavior = (_req, res) => {
      if (stale) {
        stale = false;
        sendJson(res, 400, { code: 99991663, msg: 'token invalid' });
        return;
      }
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(JPEG);
    };
    const tokensBefore = fake.tokenRequests.length;
    assert.ok((await ask(platform)).equals(JPEG));
    assert.equal(fake.tokenRequests.length, tokensBefore + 1, 'a new token was fetched for the second try');
    behavior = (_req, res) => sendJson(res, 400, { code: 99991663, msg: 'token invalid' });
    const requestsBefore = fake.requests.length;
    assert.match((await failure(ask(platform))).message, /code 99991663/);
    assert.equal(fake.requests.length, requestsBefore + 2, 'renewed once, not for ever');

    behavior = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.write(PNG.subarray(0, 10)); // and then nothing
    };
    const started = Date.now();
    assert.match((await failure(ask(platform))).message, /timed out|interrupted/);
    assert.ok(Date.now() - started < 3_000);

    behavior = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': '5000' });
      res.write(PNG.subarray(0, 10));
      setTimeout(() => res.destroy(), 20);
    };
    assert.match((await failure(ask(platform))).message, /interrupted|timed out/);
    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
    await fake.close();
  }
});
