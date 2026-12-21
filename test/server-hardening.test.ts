import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-server-hardening-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('Malformed JSON in request body returns 400 with code bad_request instead of naked 500', async () => {
  const res = await app.request('/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: '{"broken": json',
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string; code: string };
  assert.equal(body.code, 'bad_request');
  assert.match(body.error, /Malformed JSON/);
});

test('Unhandled internal errors trigger app.onError and return standardized 500 JSON', async () => {
  const origList = platform.db.listAudit.bind(platform.db);
  try {
    platform.db.listAudit = () => {
      throw new Error('Simulated database corruption');
    };
    const res = await app.request('/api/audit');
    assert.equal(res.status, 500);
    const body = (await res.json()) as { error: string; code: string };
    assert.equal(body.code, 'internal_error');
    assert.equal(body.error, '服务器内部错误，请稍后重试');
    assert.ok(!body.error.includes('Simulated database corruption'));
  } finally {
    platform.db.listAudit = origList;
  }
});

test('GET /api/bots/:id/uploads/:name asynchronously serves uploaded files and handles 404 correctly', async () => {
  const bot = platform.store.createBot({ name: 'UploadBot' });
  const uploadsDir = path.join(PATHS.bots, bot.id, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  const fileName = 'test-file.txt';
  const fileContent = 'Hello, async upload test!';
  fs.writeFileSync(path.join(uploadsDir, fileName), fileContent, 'utf-8');

  // 1. 成功异步读取
  const res = await app.request(`/api/bots/${bot.id}/uploads/${fileName}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'private, max-age=3600');
  const etag = res.headers.get('etag');
  assert.ok(etag, 'uploads response should include ETag');
  const text = await res.text();
  assert.equal(text, fileContent);

  const res304 = await app.request(`/api/bots/${bot.id}/uploads/${fileName}`, {
    headers: { 'if-none-match': etag! },
  });
  assert.equal(res304.status, 304);

  // Also test strong/stripped form matching weak ETag
  const strippedEtag = etag!.startsWith('W/') ? etag!.slice(2) : etag!;
  const res304Weak = await app.request(`/api/bots/${bot.id}/uploads/${fileName}`, {
    headers: { 'if-none-match': strippedEtag },
  });
  assert.equal(res304Weak.status, 304);

  // 2. 文件不存在返回 404
  const res404 = await app.request(`/api/bots/${bot.id}/uploads/non-existent.png`);
  assert.equal(res404.status, 404);
  const body404 = (await res404.json()) as { error: string };
  assert.equal(body404.error, '文件不存在');

  // 3. 不存在的 Bot 返回 404
  const resBot404 = await app.request(`/api/bots/non-existent-bot/uploads/${fileName}`);
  assert.equal(resBot404.status, 404);
});

test('GET /api/bots/:id/uploads/:name serves .html and .svg as sandboxed attachments while keeping images inline', async () => {
  const bot = platform.store.createBot({ name: 'SandboxUploadBot' });
  const uploadsDir = path.join(PATHS.bots, bot.id, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  const htmlBody = '<!doctype html><script>alert(1)</script>';
  const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  fs.writeFileSync(path.join(uploadsDir, 'page.html'), htmlBody, 'utf-8');
  fs.writeFileSync(path.join(uploadsDir, 'diagram.svg'), svgBody, 'utf-8');
  fs.writeFileSync(path.join(uploadsDir, 'pixel.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  for (const [name, expectedBody] of [
    ['page.html', htmlBody],
    ['diagram.svg', svgBody],
  ] as const) {
    const res = await app.request(`/api/bots/${bot.id}/uploads/${name}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.match(res.headers.get('content-disposition') ?? '', /^attachment;/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), 'sandbox');
    assert.equal(await res.text(), expectedBody);
  }

  const imgRes = await app.request(`/api/bots/${bot.id}/uploads/pixel.png`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.match(imgRes.headers.get('content-disposition') ?? '', /^inline;/);
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(imgRes.headers.get('content-security-policy'), null);
});

test('GET /api/bots/:id/uploads/:name honours validated ?filename= in Content-Disposition and blocks spoofing', async () => {
  const bot = platform.store.createBot({ name: 'DownloadFilenameBot' });
  const uploadsDir = path.join(PATHS.bots, bot.id, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  const storedDocx = '13cf1e903d889c3223ab5808a1a4d113.docx';
  const storedPng = 'aabbccdd11223344.png';
  fs.writeFileSync(path.join(uploadsDir, storedDocx), Buffer.from('PK\x03\x04dummy-docx'));
  fs.writeFileSync(path.join(uploadsDir, storedPng), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  // 1. Non-ASCII (Chinese) original filename: RFC 5987 filename* carries UTF-8 name, ASCII fallback stays safe.
  const cjkName = '扫码采集方案.docx';
  const cjkRes = await app.request(
    `/api/bots/${bot.id}/uploads/${storedDocx}?filename=${encodeURIComponent(cjkName)}`,
  );
  assert.equal(cjkRes.status, 200);
  assert.equal(
    cjkRes.headers.get('content-disposition'),
    `attachment; filename="${storedDocx}"; filename*=UTF-8''${encodeURIComponent(cjkName)}`,
  );

  // 2. ASCII filename with spaces and parentheses: RFC 5987 encodes parentheses, fallback keeps readable ASCII.
  const asciiName = 'Q1 Report (final).docx';
  const asciiRes = await app.request(
    `/api/bots/${bot.id}/uploads/${storedDocx}?filename=${encodeURIComponent(asciiName)}`,
  );
  assert.equal(asciiRes.status, 200);
  assert.equal(
    asciiRes.headers.get('content-disposition'),
    `attachment; filename="${asciiName}"; filename*=UTF-8''Q1%20Report%20%28final%29.docx`,
  );

  // 3. Images stay inline while still advertising original filename for Save-As.
  const imgName = '设计稿.png';
  const imgRes = await app.request(
    `/api/bots/${bot.id}/uploads/${storedPng}?filename=${encodeURIComponent(imgName)}`,
  );
  assert.equal(imgRes.status, 200);
  assert.equal(
    imgRes.headers.get('content-disposition'),
    `inline; filename="${storedPng}"; filename*=UTF-8''${encodeURIComponent(imgName)}`,
  );

  // 4. Extension spoofing, path traversal, and control chars fall back to storedName.
  for (const bad of ['malware.exe', '../../etc/passwd', 'a\\b.docx', 'evil\r\nX-Injected: 1.docx', '..', '   ']) {
    const badRes = await app.request(
      `/api/bots/${bot.id}/uploads/${storedDocx}?filename=${encodeURIComponent(bad)}`,
    );
    assert.equal(badRes.status, 200);
    assert.equal(
      badRes.headers.get('content-disposition'),
      `attachment; filename="${storedDocx}"; filename*=UTF-8''${storedDocx}`,
      `rejected filename ${JSON.stringify(bad)} must fall back to storedName`,
    );
  }
});

test('GET /api/bots/:id/uploads/:name serves video inline with HTTP Range support and attachment on ?filename=', async () => {
  const bot = platform.store.createBot({ name: 'VideoRangeBot' });
  const uploadsDir = path.join(PATHS.bots, bot.id, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  const storedVideo = '0123456789abcdef0123456789abcdef.mp4';
  const body = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  fs.writeFileSync(path.join(uploadsDir, storedVideo), body);

  // 1. Full GET without ?filename= -> inline video/mp4 + Accept-Ranges: bytes, no sandbox CSP
  const full = await app.request(`/api/bots/${bot.id}/uploads/${storedVideo}`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.match(full.headers.get('content-disposition') ?? '', /^inline;/);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('content-length'), String(body.length));
  assert.equal(full.headers.get('content-security-policy'), null);
  assert.equal(await full.text(), body.toString('utf8'));

  // 2. Download link with ?filename= -> attachment disposition preserving original display name
  const dl = await app.request(
    `/api/bots/${bot.id}/uploads/${storedVideo}?filename=${encodeURIComponent('演示视频.mp4')}`,
  );
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition') ?? '', /^attachment;/);
  assert.ok((dl.headers.get('content-disposition') ?? '').includes(encodeURIComponent('演示视频.mp4')));

  // 3. Partial Range: bytes=0-9
  const partial = await app.request(`/api/bots/${bot.id}/uploads/${storedVideo}`, {
    headers: { Range: 'bytes=0-9' },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), `bytes 0-9/${body.length}`);
  assert.equal(partial.headers.get('content-length'), '10');
  assert.equal(await partial.text(), '0123456789');

  // 4. Open-ended Range: bytes=30-
  const openEnded = await app.request(`/api/bots/${bot.id}/uploads/${storedVideo}`, {
    headers: { Range: 'bytes=30-' },
  });
  assert.equal(openEnded.status, 206);
  assert.equal(openEnded.headers.get('content-range'), `bytes 30-${body.length - 1}/${body.length}`);
  assert.equal(await openEnded.text(), 'UVWXYZ');

  // 5. Suffix Range: bytes=-4
  const suffix = await app.request(`/api/bots/${bot.id}/uploads/${storedVideo}`, {
    headers: { Range: 'bytes=-4' },
  });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), `bytes ${body.length - 4}-${body.length - 1}/${body.length}`);
  assert.equal(await suffix.text(), 'WXYZ');

  // 6. Out-of-bounds Range -> 416 Range Not Satisfiable
  const invalid = await app.request(`/api/bots/${bot.id}/uploads/${storedVideo}`, {
    headers: { Range: 'bytes=9999-' },
  });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), `bytes */${body.length}`);

  // 7. HEAD returns headers without streaming body (both full and partial)
  const headFull = await app.request(`/api/bots/${bot.id}/uploads/${storedVideo}`, { method: 'HEAD' });
  assert.equal(headFull.status, 200);
  assert.equal(headFull.headers.get('accept-ranges'), 'bytes');
  assert.equal(headFull.headers.get('content-length'), String(body.length));
  assert.equal(await headFull.text(), '');

  const headPartial = await app.request(`/api/bots/${bot.id}/uploads/${storedVideo}`, {
    method: 'HEAD',
    headers: { Range: 'bytes=0-9' },
  });
  assert.equal(headPartial.status, 206);
  assert.equal(headPartial.headers.get('content-range'), `bytes 0-9/${body.length}`);
  assert.equal(await headPartial.text(), '');

  // 8. Unit edge cases of parseByteRange
  const { parseByteRange } = await import('../src/media/inbound-attachments.js');
  assert.deepEqual(parseByteRange(undefined, 100), { kind: 'full' });
  assert.deepEqual(parseByteRange('bytes=0-9999', 100), { kind: 'partial', start: 0, end: 99 });
  assert.deepEqual(parseByteRange('bytes=0-1, 2-3', 100), { kind: 'full' });
  assert.deepEqual(parseByteRange('bytes=0-0', 0), { kind: 'unsatisfiable' });
  assert.deepEqual(parseByteRange('bytes=10-5', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseByteRange('bytes=-0', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseByteRange('bytes=abc-def', 100), { kind: 'unsatisfiable' });
});

test('GET /api/bootstrap strips obsolete and unconsumed fields', async () => {
  const res = await app.request('/api/bootstrap');
  assert.equal(res.status, 200);
  const boot = (await res.json()) as Record<string, unknown>;

  // Retained and valid fields
  assert.ok(Array.isArray(boot.bots));
  assert.ok(Array.isArray(boot.groups));
  assert.ok(Array.isArray(boot.templates));
  assert.ok(Array.isArray(boot.models));
  assert.ok(typeof boot.statuses === 'object');
  assert.ok(boot.settings && typeof boot.settings === 'object');

  // Stripped redundant fields
  assert.equal(boot.workspaces, undefined);
  assert.equal(boot.plugins, undefined);
  assert.equal(boot.security, undefined);
  assert.equal(boot.securityPresets, undefined);
  assert.equal(boot.defaultModel, undefined);
  assert.equal(boot.limits, undefined);
});
