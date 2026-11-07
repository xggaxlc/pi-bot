import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import sharp from 'sharp';

// Isolated temporary data directory for this test suite.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-attachments-sharp-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { AttachmentError, storeAttachments } = await import('../src/attachments.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

test('downsamples image > 2000px down to fit inside 2000x2000 box', async () => {
  // 3000x1500 PNG should downscale to 2000x1000
  const original = await sharp({
    create: {
      width: 3000,
      height: 1500,
      channels: 3,
      background: { r: 255, g: 100, b: 50 },
    },
  }).png().toBuffer();

  const saved = await storeAttachments('bot-test', [
    { name: 'panoramic.png', mime: 'image/png', bytes: original },
  ]);

  assert.equal(saved.length, 1);
  const item = saved[0];
  assert.equal(item.name, 'panoramic.png');
  assert.equal(item.kind, 'image');
  assert.equal(item.mime, 'image/png');
  assert.ok(fs.existsSync(item.path), 'Stored file must exist on disk');

  // Verify the downscaled dimensions on disk
  const onDiskMeta = await sharp(item.path).metadata();
  assert.equal(onDiskMeta.width, 2000);
  assert.equal(onDiskMeta.height, 1000);

  // Inlined base64 data must match stored file
  const onDiskBuffer = fs.readFileSync(item.path);
  assert.equal(item.bytes, onDiskBuffer.length);
  assert.equal(item.data, onDiskBuffer.toString('base64'));
});

test('retains image <= 2000px without forced enlargement or quality distortion', async () => {
  const original = await sharp({
    create: {
      width: 1200,
      height: 800,
      channels: 3,
      background: { r: 50, g: 150, b: 250 },
    },
  }).jpeg().toBuffer();

  const saved = await storeAttachments('bot-test', [
    { name: 'photo.jpg', mime: 'image/jpeg', bytes: original },
  ]);

  assert.equal(saved.length, 1);
  const item = saved[0];
  assert.equal(item.kind, 'image');
  assert.ok(fs.existsSync(item.path));

  const onDiskMeta = await sharp(item.path).metadata();
  assert.equal(onDiskMeta.width, 1200);
  assert.equal(onDiskMeta.height, 800);
});

test('rejects corrupted image file with AttachmentError', async () => {
  const corrupted = Buffer.from('this is not a valid png or jpeg header');

  await assert.rejects(
    async () => {
      await storeAttachments('bot-test', [
        { name: 'corrupted.png', mime: 'image/png', bytes: corrupted },
      ]);
    },
    (err: unknown) => {
      assert.ok(err instanceof AttachmentError);
      assert.match((err as Error).message, /不是一张有效的图片/);
      return true;
    },
  );
});

test('rejects GIF > 2000px per D10 rule (no silent frame dropping)', async () => {
  const bigGif = await sharp({
    create: {
      width: 2400,
      height: 2400,
      channels: 3,
      background: { r: 120, g: 120, b: 120 },
    },
  }).gif().toBuffer();

  await assert.rejects(
    async () => {
      await storeAttachments('bot-test', [
        { name: 'animation.gif', mime: 'image/gif', bytes: bigGif },
      ]);
    },
    (err: unknown) => {
      assert.ok(err instanceof AttachmentError);
      assert.match((err as Error).message, /尺寸超过 2000×2000/);
      return true;
    },
  );
});

test('handles mixed attachments with text and images', async () => {
  const img = await sharp({
    create: {
      width: 400,
      height: 300,
      channels: 3,
      background: { r: 0, g: 255, b: 0 },
    },
  }).webp().toBuffer();
  const txt = Buffer.from('hello attachment world', 'utf-8');

  const saved = await storeAttachments('bot-test', [
    { name: 'sample.webp', mime: 'image/webp', bytes: img },
    { name: 'readme.txt', mime: 'text/plain', bytes: txt },
  ]);

  assert.equal(saved.length, 2);
  assert.equal(saved[0].kind, 'image');
  assert.equal(saved[0].name, 'sample.webp');
  assert.ok(saved[0].data);

  assert.equal(saved[1].kind, 'text');
  assert.equal(saved[1].name, 'readme.txt');
  assert.equal(saved[1].data, undefined);
  assert.equal(fs.readFileSync(saved[1].path, 'utf-8'), 'hello attachment world');
});
