/**
 * Images of a Feishu message, end to end, for the native engine and for ACP: one and several, images alone, a failing
 * one, a kill and an unbind during the download, the missing permission, and what the web shows.
 * Feishu is a local fake; nothing leaves the machine.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { answered, bot, feishu, host, kinds, model, of, placed, row, sleep, told, until, world, type Host, type Kind, type World } from './helpers/feishu-e2e.js';

const picture = (format: 'png' | 'jpeg') =>
  sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 30, g: 30, b: 200 } } })[format]().toBuffer();
const PNG = (await picture('png')).toString('base64');
const JPEG = (await picture('jpeg')).toString('base64');

/** The fake model takes images, as a real one would have to. */
function seeing(w: World): World {
  const file = path.join(w.home, '.pi/agent/models.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.providers.fake.models[0].input = ['text', 'image'];
  fs.writeFileSync(file, JSON.stringify(config));
  return w;
}
const send = (h: Host, b: string, id: string, text: string, keys: string[], extra: Record<string, unknown> = {}) =>
  h.call('event', { botId: b, ev: { messageId: `om_${id}`, text, attachments: keys.length, ...(keys.length > 0 ? { imageKeys: keys } : {}), ...extra } });
const stored = async (h: Host, id: string): Promise<Array<{ key: string; storedName?: string }>> => JSON.parse((await row(h, id))?.saved_images ?? '[]');
const uploads = (w: World, b: string) => {
  const dir = path.join(w.data, 'bots', b, 'uploads');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.startsWith('feishu-')) : [];
};
const downloads = async (h: Host): Promise<string[]> => (await h.call('imageCalls')).downloads;
/** What the engine was given for message `id`: the text, and how the images came along. */
function given(kind: Kind, id: string, images: number) {
  if (kind === 'native') {
    assert.equal(model.images.at(-1), images, `images in the model call: ${model.images}`);
    return model.lastUserTexts.at(-1)!;
  }
  const text = of(id)[0]!.markdown;
  const paths = [...text.matchAll(/^- (\/.*\/uploads\/feishu-[0-9a-f]{20}\.\w+)$/gm)].map((m) => m[1]!);
  assert.equal(paths.length, images, text);
  for (const file of paths) assert.ok(fs.statSync(file).size > 0, file);
  if (images > 0) assert.match(text, /附件本地路径：\n- \//);
  return text;
}

for (const kind of kinds) {
  test(`${kind}: text with two images, then an image alone; files alone are still refused; the web shows the images`, async () => {
    const w = seeing(world());
    const h = await host(w);
    const b = await bot(h, w, kind);
    await h.call('image', { key: 'img_a', data: PNG });
    await h.call('image', { key: 'img_b', data: JPEG });

    assert.equal(await send(h, b, 'p1', '看图 MSG-p1', ['img_a', 'img_b']), 'accepted');
    await until(() => of('p1').length > 0, 'p1');
    answered('p1');
    const text = given(kind, 'p1', 2);
    assert.match(text, /看图 MSG-p1/);
    assert.doesNotMatch(text, /没有取到|暂时看不到/);
    const saved = await stored(h, 'p1');
    assert.deepEqual(saved.map((i) => [i.key, /^feishu-[0-9a-f]{20}\.(png|jpg)$/.test(i.storedName ?? '')]), [['img_a', true], ['img_b', true]]);
    assert.deepEqual(await downloads(h), ['img_a', 'img_b']);

    // The web: the message carries the images as attachments, and their links open.
    const entry = (await h.call('entries', { botId: b })).find((e: { kind: string; data?: { messageId?: string } }) => e.kind === 'app.feishu-message' && e.data?.messageId === 'om_p1');
    const links: Array<{ name: string; kind: string; url: string }> = entry.data.attachments;
    assert.deepEqual(links.map((l) => [l.kind, l.name]), [['image', '图片1.png'], ['image', '图片2.jpg']]);
    for (const link of links) {
      assert.ok(link.url.startsWith(`/api/bots/${b}/uploads/feishu-`), link.url);
      assert.equal((await h.call('api', { method: 'GET', url: link.url })).status, 200);
    }
    const thread = await h.call('api', { method: 'GET', url: `/api/threads/${await h.call('dm', { botId: b })}` });
    assert.ok(JSON.stringify(thread.data).includes(links[0]!.url), 'the thread view names the image');

    assert.equal(await send(h, b, 'p2', '', ['img_a']), 'accepted');
    await until(() => of('p2').length > 0, 'p2');
    assert.equal(of('p2').length, 1);
    assert.doesNotMatch(of('p2')[0]!.markdown, /暂时只能看文字/);
    given(kind, 'p2', 1);
    assert.equal((await stored(h, 'p2')).filter((i) => i.storedName).length, 1);

    assert.equal(await send(h, b, 'p3', '', [], { attachments: 1 }), 'accepted');
    assert.equal(await send(h, b, 'p4', '', [], { unsupported: true }), 'accepted');
    await until(() => of('p3').length > 0 && of('p4').length > 0, 'presets');
    told('p3', /^暂时只能看文字和图片，文件和音视频还不支持。$/);
    told('p4', /^暂时只能看文字和图片，文件和音视频还不支持。$/);
    assert.deepEqual(await downloads(h), ['img_a', 'img_b', 'img_a'], 'nothing is fetched for a refused message');
    assert.equal(uploads(w, b).length, 3);
    await h.stop();
  });

  test(`${kind}: an image that keeps failing is tried three times; the text runs and says how many are missing`, async () => {
    const w = seeing(world());
    const h = await host(w);
    const b = await bot(h, w, kind);
    await h.call('limits', { imageRetryMs: [5, 5] });
    await h.call('image', { key: 'img_a', data: PNG });
    await send(h, b, 'q1', '两张 MSG-q1', ['img_a', 'img_gone']);
    await until(() => of('q1').length > 0, 'q1');
    answered('q1');
    assert.match(given(kind, 'q1', 1), /（平台提示：有 1 张图片没有取到。）/);
    assert.deepEqual(await downloads(h), ['img_a', 'img_gone', 'img_gone', 'img_gone']);
    assert.deepEqual((await stored(h, 'q1')).map((i) => Boolean(i.storedName)), [true, false]);

    await send(h, b, 'q2', '', ['img_gone']);
    await until(() => of('q2').length > 0, 'q2');
    assert.match(given(kind, 'q2', 0), /有 1 张图片没有取到/, 'images alone, none of them fetched: the bot is still asked');
    await h.stop();
  });

  test(`${kind}: killed during a download, the restart fetches only what is missing and stores nothing twice`, async () => {
    const w = seeing(world());
    let h = await host(w);
    const b = await bot(h, w, kind);
    await h.call('limits', { imageRetryMs: [20_000] });
    await h.call('image', { key: 'img_a', data: PNG });
    await send(h, b, 'r1', '重启 MSG-r1', ['img_a', 'img_c']);
    // The first image is stored, the second failed once and waits for its next try.
    await until(async () => (await stored(h, 'r1')).length === 1 && (await downloads(h)).length === 2, 'first image stored');
    assert.equal((await row(h, 'r1')).status, 'received');
    await h.kill();
    assert.equal(feishu.raw.length, 0);

    h = await host(w, { HOLD_BOOT: '1' });
    await h.call('image', { key: 'img_a', data: PNG });
    await h.call('image', { key: 'img_c', data: JPEG });
    await h.call('boot');
    await until(() => of('r1').length > 0, 'r1 after the restart');
    answered('r1');
    assert.deepEqual(await downloads(h), ['img_c'], 'the stored image is not fetched again');
    assert.equal((await stored(h, 'r1')).filter((i) => i.storedName).length, 2);
    assert.equal(uploads(w, b).length, 2);
    assert.doesNotMatch(given(kind, 'r1', 2), /没有取到/);
    await h.stop();
  });

  test(`${kind}: unbound during a download, nothing runs and nothing more is fetched`, async () => {
    const w = seeing(world());
    const h = await host(w);
    const b = await bot(h, w, kind);
    await h.call('limits', { imageRetryMs: [400] });
    await h.call('image', { key: 'img_a', data: PNG });
    await send(h, b, 'u1', '解绑 MSG-u1', ['img_a', 'img_c']);
    await until(async () => (await downloads(h)).length === 2, 'second image failed once');
    await h.call('unbind', { botId: b });
    await sleep(1_200);
    assert.deepEqual(await downloads(h), ['img_a', 'img_c'], 'no further try under the old app');
    assert.equal((await h.call('rows')).length, 0);
    assert.equal(feishu.raw.length, 0);
    assert.equal(await placed(h, b, 'u1'), false);
    if (kind === 'native') assert.deepEqual(model.calls, []);
    await h.stop();
  });
}

test('a missing permission: the text runs, the settings page says which permission, and takes it back afterwards', async () => {
  const w = seeing(world());
  const h = await host(w);
  const b = await bot(h, w, 'native');
  // This host has no app credentials, which the settings API reports before anything else; the stored warning is
  // what it shows otherwise (`link.ts`).
  const lastError = async (): Promise<string> => JSON.parse((await h.call('binding', { botId: b })).warnings).images ?? '';
  await h.call('image', { key: 'img_s', data: 'scope' });
  await h.call('image', { key: 'img_a', data: PNG });
  await send(h, b, 's1', '权限 MSG-s1', ['img_s', 'img_a']);
  await until(() => of('s1').length > 0, 's1');
  answered('s1');
  assert.match(given('native', 's1', 0), /有 2 张图片没有取到/);
  assert.deepEqual(await downloads(h), ['img_s'], 'one refusal is enough for the whole message');
  assert.match(await lastError(), /im:message:readonly/);
  assert.match(await lastError(), /图片/);

  await send(h, b, 's2', '恢复 MSG-s2', ['img_a']);
  await until(() => of('s2').length > 0, 's2');
  given('native', 's2', 1);
  assert.equal(await lastError(), '');
  await h.stop();
});
