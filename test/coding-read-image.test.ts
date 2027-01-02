import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import sharp from 'sharp';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { DEFAULT_IMAGE_LIMITS } from '@earendil-works/pi-durable/tools';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-coding-read-data-'));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-coding-read-ws-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { readTool } = await import('../src/plugins/coding.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

const ctx = { abortSignal: new AbortController().signal } as never;

function makeApi(env: NodeExecutionEnv, options: { vision?: boolean } = {}) {
  const vision = options.vision ?? true;
  return {
    conversationId: 1,
    env,
    outputWindow: undefined,
    output: () => undefined,
    retainedOutput: () => ({ text: '', truncated: false }),
    diagnostic: () => undefined,
    agent: async () => ({
      model: { provider: 'test-provider', modelId: 'test-model' },
    }),
    models: {
      getModel: () => ({
        input: vision ? ['text', 'image'] : ['text'],
        inputLimits: { images: { resize: DEFAULT_IMAGE_LIMITS } },
      }),
    },
  } as never;
}

function makeBmp24(width: number, height: number): Buffer {
  const rowStride = Math.floor((width * 3 + 3) / 4) * 4;
  const buf = Buffer.alloc(54 + rowStride * height);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = 54 + y * rowStride + x * 3;
      buf[off] = 40;
      buf[off + 1] = 180;
      buf[off + 2] = 90;
    }
  }
  return buf;
}

test('readTool reads inline PNG on disk and returns ImageContent + info diagnostic', async () => {
  const env = new NodeExecutionEnv({ cwd: workspace });
  const pngPath = path.join(workspace, 'chart.png');
  const png = await sharp({
    create: { width: 300, height: 200, channels: 3, background: { r: 20, g: 40, b: 80 } },
  }).png().toBuffer();
  fs.writeFileSync(pngPath, png);

  const res = await readTool.execute({ path: 'chart.png' }, makeApi(env), ctx);
  assert.equal(res.isError, undefined);
  assert.equal(res.output.length, 1);
  const block = res.output[0] as { type: string; data: string; mimeType: string };
  assert.equal(block.type, 'image');
  assert.equal(block.mimeType, 'image/png');
  assert.deepEqual(res.structuredOutput, block);
  assert.ok(res.diagnostics?.some((d) => d.code === 'image' && d.message.includes('Read image file chart.png [image/png].')));
});

test('readTool downscales and compresses >4.5MB / >2000px noisy PNG to fit DEFAULT_IMAGE_LIMITS', async () => {
  const env = new NodeExecutionEnv({ cwd: workspace });
  // 2200x2200 incompressible RGB noise PNG is > 10MB on disk (well above 4.5MB base64 cap).
  const width = 2200;
  const height = 2200;
  const noise = crypto.randomBytes(width * height * 3);
  const bigPng = await sharp(noise, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 1 }).toBuffer();
  assert.ok(bigPng.length > 4.5 * 1024 * 1024, `expected bigPng > 4.5MB, got ${bigPng.length}`);

  fs.writeFileSync(path.join(workspace, 'huge-render.png'), bigPng);

  const res = await readTool.execute({ path: 'huge-render.png' }, makeApi(env), ctx);
  assert.equal(res.isError, undefined);
  const block = res.output[0] as { type: string; data: string; mimeType: string };
  assert.equal(block.type, 'image');
  assert.ok(block.data.length <= DEFAULT_IMAGE_LIMITS.maxBytes, `base64 length ${block.data.length} exceeds cap`);

  const outMeta = await sharp(Buffer.from(block.data, 'base64')).metadata();
  assert.ok((outMeta.width ?? 0) <= DEFAULT_IMAGE_LIMITS.maxWidth);
  assert.ok((outMeta.height ?? 0) <= DEFAULT_IMAGE_LIMITS.maxHeight);

  const msg = res.diagnostics?.find((d) => d.code === 'image')?.message ?? '';
  assert.ok(msg.includes('Resized from 2200x2200'), `expected resize diagnostic, got: ${msg}`);
});

test('readTool converts BMP and TIFF images on disk via shared sharp ImageProcessor', async () => {
  const env = new NodeExecutionEnv({ cwd: workspace });
  fs.writeFileSync(path.join(workspace, 'legacy.bmp'), makeBmp24(80, 60));

  const alphaRaw = Buffer.alloc(100 * 50 * 4, 200);
  alphaRaw[3] = 128;
  const tiffBuf = await sharp(alphaRaw, { raw: { width: 100, height: 50, channels: 4 } })
    .tiff({ compression: 'lzw' })
    .toBuffer();
  fs.writeFileSync(path.join(workspace, 'scan.tiff'), tiffBuf);

  const bmpRes = await readTool.execute({ path: 'legacy.bmp' }, makeApi(env), ctx);
  assert.equal(bmpRes.isError, undefined);
  const bmpBlock = bmpRes.output[0] as { type: string; data: string; mimeType: string };
  assert.equal(bmpBlock.type, 'image');
  assert.equal(bmpBlock.mimeType, 'image/jpeg');
  assert.ok(bmpRes.diagnostics?.some((d) => d.message.includes('Converted from image/bmp to image/jpeg')));

  const tiffRes = await readTool.execute({ path: 'scan.tiff' }, makeApi(env), ctx);
  assert.equal(tiffRes.isError, undefined);
  const tiffBlock = tiffRes.output[0] as { type: string; data: string; mimeType: string };
  assert.equal(tiffBlock.type, 'image');
  assert.equal(tiffBlock.mimeType, 'image/webp');
  assert.ok(tiffRes.diagnostics?.some((d) => d.message.includes('Converted from image/tiff to image/webp')));
});

test('readTool reads AVIF when sharp supports heif/avif', async (t) => {
  if (!sharp.format.heif?.output?.buffer || !sharp.format.heif?.input?.buffer) {
    t.skip('sharp heif/avif not supported in this build');
    return;
  }
  const env = new NodeExecutionEnv({ cwd: workspace });
  const avifBuf = await sharp({
    create: { width: 90, height: 70, channels: 3, background: { r: 10, g: 200, b: 150 } },
  }).avif().toBuffer();
  fs.writeFileSync(path.join(workspace, 'photo.avif'), avifBuf);

  const res = await readTool.execute({ path: 'photo.avif' }, makeApi(env), ctx);
  assert.equal(res.isError, undefined);
  const block = res.output[0] as { type: string; data: string; mimeType: string };
  assert.equal(block.type, 'image');
  assert.equal(block.mimeType, 'image/jpeg');
  assert.ok(res.diagnostics?.some((d) => d.message.includes('Converted from image/avif to image/jpeg')));
});

test('readTool rejects oversized GIF (> 2000px) per D10 without dropping frames', async () => {
  const env = new NodeExecutionEnv({ cwd: workspace });
  const bigGif = await sharp({
    create: { width: 2100, height: 2100, channels: 3, background: { r: 50, g: 50, b: 50 } },
  }).gif().toBuffer();
  fs.writeFileSync(path.join(workspace, 'huge.gif'), bigGif);

  const res = await readTool.execute({ path: 'huge.gif' }, makeApi(env), ctx);
  assert.equal(res.isError, true);
  assert.ok(res.diagnostics?.some((d) => d.code === 'unsupported_image'));
});

test('readTool preserves text reading and notes non-vision models on image reads', async () => {
  const env = new NodeExecutionEnv({ cwd: workspace });
  fs.writeFileSync(path.join(workspace, 'notes.txt'), 'line 1\nline 2\nline 3\n');
  const txtRes = await readTool.execute({ path: 'notes.txt', offset: 2, limit: 1 }, makeApi(env), ctx);
  assert.equal(txtRes.isError, undefined);
  assert.equal((txtRes.output[0] as { type: string; text: string }).text, 'line 2');

  const imgRes = await readTool.execute({ path: 'scan.tiff' }, makeApi(env, { vision: false }), ctx);
  assert.equal(imgRes.isError, undefined);
  assert.ok(imgRes.diagnostics?.some((d) => d.message.includes('does not support images')));
});
