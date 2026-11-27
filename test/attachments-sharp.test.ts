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

const { AttachmentError, MAX_IMAGE_INPUT_BYTES, storeAttachments } = await import('../src/media/inbound-attachments.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

test('downsamples image > 1568px down to fit inside 1568x1568 box', async () => {
  // 3000x1500 PNG should downscale to 1568x784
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
  assert.equal(onDiskMeta.width, 1568);
  assert.equal(onDiskMeta.height, 784);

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

test('rejects GIF > 1568px per D10 rule (no silent frame dropping)', async () => {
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
      assert.match((err as Error).message, /尺寸超过 1568×1568/);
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

function makeBmp24(width: number, height: number, options: { topDown?: boolean } = {}): Buffer {
  const rowStride = Math.floor((width * 3 + 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const buf = Buffer.alloc(54 + pixelBytes);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(options.topDown ? -height : height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = 54 + y * rowStride + x * 3;
      buf[off] = 200; // B
      buf[off + 1] = 100; // G
      buf[off + 2] = 50; // R
    }
  }
  return buf;
}

function makeBmp32Alpha(width: number, height: number): Buffer {
  const pixelBytes = width * height * 4;
  const buf = Buffer.alloc(54 + pixelBytes);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(32, 28);
  for (let i = 0; i < width * height; i++) {
    const off = 54 + i * 4;
    buf[off] = 10; // B
    buf[off + 1] = 20; // G
    buf[off + 2] = 240; // R
    buf[off + 3] = i % 2 === 0 ? 128 : 255; // A (semi-transparent + opaque)
  }
  return buf;
}

test('transcodes opaque 24-bit BMP (including top-down) to image/jpeg', async () => {
  const bmp = makeBmp24(64, 48, { topDown: true });
  const saved = await storeAttachments('bot-test', [
    { name: 'screen.bmp', mime: 'image/bmp', bytes: bmp },
  ]);

  assert.equal(saved.length, 1);
  const item = saved[0];
  assert.equal(item.kind, 'image');
  assert.equal(item.mime, 'image/jpeg');
  assert.ok(item.storedName.endsWith('.jpg'));
  assert.ok(item.data);

  const meta = await sharp(item.path).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 64);
  assert.equal(meta.height, 48);
});

test('transcodes 32-bit BMP with alpha channel to image/webp', async () => {
  const bmp = makeBmp32Alpha(32, 32);
  const saved = await storeAttachments('bot-test', [
    { name: 'overlay.bmp', mime: 'image/x-ms-bmp', bytes: bmp },
  ]);

  assert.equal(saved.length, 1);
  const item = saved[0];
  assert.equal(item.kind, 'image');
  assert.equal(item.mime, 'image/webp');
  assert.ok(item.storedName.endsWith('.webp'));

  const meta = await sharp(item.path).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.hasAlpha, true);
  assert.equal(meta.width, 32);
  assert.equal(meta.height, 32);
});

test('rejects corrupted BMP with AttachmentError', async () => {
  await assert.rejects(
    () => storeAttachments('bot-test', [{ name: 'bad.bmp', mime: 'image/bmp', bytes: Buffer.from('BM-corrupt') }]),
    (err: unknown) => err instanceof AttachmentError && /不是一张有效的图片/.test(err.message),
  );
});

test('transcodes TIFF opaque -> JPEG and TIFF with alpha -> WebP, downscaling > 1568px', async () => {
  const opaqueTiff = await sharp({
    create: { width: 2400, height: 1200, channels: 3, background: { r: 20, g: 120, b: 220 } },
  }).tiff().toBuffer();

  const alphaRaw = Buffer.alloc(80 * 60 * 4, 200);
  alphaRaw[3] = 128;
  const alphaTiff = await sharp(alphaRaw, { raw: { width: 80, height: 60, channels: 4 } })
    .tiff({ compression: 'lzw' })
    .toBuffer();

  const saved = await storeAttachments('bot-test', [
    { name: 'scan.tiff', mime: 'image/tiff', bytes: opaqueTiff },
    { name: 'stamp.tif', mime: 'application/octet-stream', bytes: alphaTiff },
  ]);

  assert.equal(saved.length, 2);
  assert.equal(saved[0].mime, 'image/jpeg');
  assert.ok(saved[0].storedName.endsWith('.jpg'));
  const scanMeta = await sharp(saved[0].path).metadata();
  assert.equal(scanMeta.width, 1568);
  assert.equal(scanMeta.height, 784);

  assert.equal(saved[1].mime, 'image/webp');
  assert.ok(saved[1].storedName.endsWith('.webp'));
  const stampMeta = await sharp(saved[1].path).metadata();
  assert.equal(stampMeta.hasAlpha, true);
  assert.equal(stampMeta.width, 80);
  assert.equal(stampMeta.height, 60);
});

test('transcodes AVIF when sharp supports heif/avif in this environment', async (t) => {
  if (!sharp.format.heif?.output?.buffer || !sharp.format.heif?.input?.buffer) {
    t.skip('sharp heif/avif not supported in this build');
    return;
  }
  const avifBytes = await sharp({
    create: { width: 120, height: 90, channels: 3, background: { r: 180, g: 90, b: 40 } },
  }).avif().toBuffer();

  const saved = await storeAttachments('bot-test', [
    { name: 'photo.avif', mime: 'image/avif', bytes: avifBytes },
  ]);

  assert.equal(saved.length, 1);
  assert.equal(saved[0].mime, 'image/jpeg');
  assert.ok(saved[0].storedName.endsWith('.jpg'));
  const meta = await sharp(saved[0].path).metadata();
  assert.equal(meta.width, 120);
  assert.equal(meta.height, 90);
});

test('applies EXIF orientation before checking 1568px bounds', async () => {
  // 2400x1200 with EXIF orientation 6 (rotated 90deg CW -> effective 1200x2400 -> downscales to 784x1568)
  const rotated = await sharp({
    create: { width: 2400, height: 1200, channels: 3, background: { r: 30, g: 60, b: 90 } },
  }).withMetadata({ orientation: 6 }).jpeg().toBuffer();

  const saved = await storeAttachments('bot-test', [
    { name: 'portrait.jpg', mime: 'image/jpeg', bytes: rotated },
  ]);

  assert.equal(saved.length, 1);
  const meta = await sharp(saved[0].path).metadata();
  assert.equal(meta.width, 784);
  assert.equal(meta.height, 1568);
});

test('image pre-compression limit is 20MB and rejects oversized input cleanly', async () => {
  assert.equal(MAX_IMAGE_INPUT_BYTES, 20 * 1024 * 1024);
  const png = await sharp({
    create: { width: 40, height: 40, channels: 3, background: { r: 10, g: 20, b: 30 } },
  }).png().toBuffer();

  await assert.rejects(
    () =>
      storeAttachments(
        'bot-test',
        [{ name: 'huge.png', mime: 'image/png', bytes: png }],
        { maxImageInputBytes: 10 },
      ),
    (err: unknown) => err instanceof AttachmentError && /超过/.test(err.message),
  );
});
