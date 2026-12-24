import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// `outbound-files.ts` pulls in `config.ts` (for the uploads directory), which refuses to boot under
// `PI_BOT_TEST=1` unless `PI_BOT_DATA` is a throwaway directory. Set it before the dynamic imports below.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-outbound-'));
process.env.PI_BOT_DATA = dataDir;

const {
  DEFAULT_OUTBOUND_MAX_FILE_BYTES,
  DEFAULT_OUTBOUND_MAX_FILE_MB,
  MAX_ROUND_FILES,
  OutboundFileError,
  auditDetail,
  botFileSubmission,
  classifyOutboundExt,
  describeDelivery,
  formatBytes,
  matchesMagic,
  prepareOutboundBytes,
  prepareOutboundFile,
  prepareOutboundFileAsync,
  randomStoredName,
  resolveOutboundSource,
  roundMaxBytesFor,
  roundUsage,
  validateOutboundContent,
} = await import('../src/media/outbound-files.js');
const { countsAsUnread } = await import('../src/runtime/live-view.js');

/** A workspace-shaped root: everything is created under it, and one file sits just outside it. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-outbound-root-'));
const root = path.join(sandbox, 'workspace');
const uploads = path.join(sandbox, 'uploads');
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(uploads, { recursive: true });

let counter = 0;
/** A unique directory per test, so nothing leaks between cases. */
function workdir(): string {
  counter += 1;
  const dir = path.join(root, `case-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function writeFile(dir: string, name: string, bytes: Buffer | string): string {
  const target = path.join(dir, name);
  fs.writeFileSync(target, bytes);
  return target;
}

/** Expectations on the thrown `OutboundFileError`, by code. */
function rejects(fn: () => unknown, code: string, message?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof OutboundFileError, `expected an OutboundFileError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (message) assert.match(error.message, message);
    // Failures are model-facing: they must never hand back an absolute path.
    assert.ok(!error.message.includes(root), `the message leaked the workspace root: ${error.message}`);
    return true;
  });
}

const delivered = (dir: string, name: string) =>
  prepareOutboundFile({ botId: 'bot-test', root, rawPath: path.join(dir, name), archived: false, round: { count: 0, bytes: 0 }, uploadsDir: uploads });

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ path safety

test('a `..` escape out of the root is refused', () => {
  const dir = workdir();
  writeFile(sandbox, 'secret-outside.txt', 'top secret');
  rejects(() => resolveOutboundSource(root, path.relative(root, path.join(sandbox, 'secret-outside.txt'))), 'outside_root');
  // Also the plain `..` spelling from a nested directory.
  rejects(() => resolveOutboundSource(dir, path.relative(dir, path.join(sandbox, 'secret-outside.txt'))), 'outside_root');
  rejects(() => resolveOutboundSource(dir, '../../secret-outside.txt'), 'outside_root');
  // Control group: under the same relative-path rules, a file **inside** the base must still resolve. Without it
  // the two rejections above could equally be "refuses everything" (the old `assert.ok(dir)` here proved nothing).
  const inside = writeFile(dir, 'inside.txt', 'ok');
  assert.equal(resolveOutboundSource(dir, 'inside.txt').path, inside);
  assert.equal(resolveOutboundSource(root, path.relative(root, inside)).path, inside);
});

test('an absolute path outside the root is refused, an absolute path inside it is fine', () => {
  const dir = workdir();
  writeFile(sandbox, 'outside.txt', 'nope');
  writeFile(dir, 'inside.txt', 'yes');
  rejects(() => resolveOutboundSource(root, path.join(sandbox, 'outside.txt')), 'outside_root');
  const resolved = resolveOutboundSource(root, path.join(dir, 'inside.txt'));
  assert.equal(resolved.path, path.join(dir, 'inside.txt'));
});

test('a symlink is refused even when it points inside the root', () => {
  const dir = workdir();
  const target = writeFile(dir, 'real.txt', 'real content');
  const linkInside = path.join(dir, 'link-inside.txt');
  fs.symlinkSync(target, linkInside);
  rejects(() => resolveOutboundSource(root, linkInside), 'symlink');

  const outside = writeFile(sandbox, 'outside-link-target.txt', 'outside');
  const linkOutside = path.join(dir, 'link-outside.txt');
  fs.symlinkSync(outside, linkOutside);
  rejects(() => resolveOutboundSource(root, linkOutside), 'outside_root');
});

test('directories, device-ish paths, empty files and missing files are refused', () => {
  const dir = workdir();
  rejects(() => resolveOutboundSource(root, dir), 'not_regular');
  rejects(() => resolveOutboundSource(root, path.join(dir, 'nope.txt')), 'not_found');
  const empty = writeFile(dir, 'empty.txt', '');
  rejects(() => resolveOutboundSource(root, empty), 'empty_file');
  rejects(() => resolveOutboundSource(root, '   '), 'empty_path');
});

// ------------------------------------------------------------------ allow-list

function makeUstarTar(entryName = 'report.txt'): Buffer {
  const header = Buffer.alloc(512, 0);
  Buffer.from(entryName).copy(header, 0);
  Buffer.from('ustar\0').copy(header, 257);
  Buffer.from('00').copy(header, 263);
  return Buffer.concat([header, Buffer.alloc(512, 0)]);
}

test('the allow-list covers images / videos / text / pdf+office+archives, and returns the right preview kind', () => {
  assert.equal(DEFAULT_OUTBOUND_MAX_FILE_MB, 1024);
  assert.equal(DEFAULT_OUTBOUND_MAX_FILE_BYTES, 1024 * 1024 * 1024);
  assert.deepEqual(
    ['.png', '.jpg', '.jpeg', '.gif', '.webp'].map((ext) => classifyOutboundExt(ext).kind),
    ['image', 'image', 'image', 'image', 'image'],
  );
  for (const ext of ['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.ogv', '.avi']) {
    const spec = classifyOutboundExt(ext);
    assert.equal(spec.kind, 'video', ext);
    assert.equal(spec.maxBytes, DEFAULT_OUTBOUND_MAX_FILE_BYTES, ext);
    assert.ok(spec.mime.startsWith('video/'), `${ext} mime should be video/*`);
    assert.ok(spec.magic, `${ext} must require magic validation`);
  }
  for (const ext of ['.md', '.txt', '.log', '.csv', '.json', '.jsonl', '.yaml', '.html', '.htm', '.svg', '.py', '.ts', '.tsx', '.go', '.rs', '.sql', '.diff', '.patch']) {
    const spec = classifyOutboundExt(ext);
    assert.equal(spec.kind, 'file', ext);
    assert.equal(spec.mime, 'text/plain; charset=utf-8', ext);
    assert.equal(spec.maxBytes, DEFAULT_OUTBOUND_MAX_FILE_BYTES, ext);
  }
  for (const ext of ['.pdf', '.zip', '.docx', '.xlsx', '.pptx', '.rtf', '.tar', '.gz', '.tgz', '.7z', '.bz2', '.xz']) {
    const spec = classifyOutboundExt(ext);
    assert.equal(spec.kind, 'file', ext);
    assert.equal(spec.maxBytes, DEFAULT_OUTBOUND_MAX_FILE_BYTES, ext);
  }
  assert.equal(classifyOutboundExt('.PDF').kind, 'file', 'extension matching is case-insensitive');
  assert.equal(classifyOutboundExt('.MP4').kind, 'video', 'video extension matching is case-insensitive');
  assert.equal(classifyOutboundExt('.DOCX').magic, 'zip', 'OpenXML extension matching is case-insensitive');
});

test('rejected types are refused by extension, and secrets by file name', () => {
  for (const ext of [
    '.ppt', '.doc', '.xls', '.rar',
    '.sh', '.bash', '.zsh', '.fish', '.bat', '.cmd', '.ps1',
    '.exe', '.dll', '.so', '.dylib', '.bin', '.app', '.dmg', '.msi', '.deb', '.rpm', '.com', '.scr', '.jar',
  ]) {
    rejects(() => classifyOutboundExt(ext), 'type_not_allowed');
  }
  // Secrets carry no extension at all, so they are matched on the basename.
  rejects(() => classifyOutboundExt('', '.env'), 'type_not_allowed');
  rejects(() => classifyOutboundExt('.local', '.env.local'), 'type_not_allowed');
  rejects(() => classifyOutboundExt('.env', 'prod.env'), 'type_not_allowed');
  rejects(() => classifyOutboundExt('.pem', '.pem'), 'type_not_allowed');
  rejects(() => classifyOutboundExt('.key', 'server.key'), 'type_not_allowed');
  rejects(() => classifyOutboundExt('.p12', 'cert.p12'), 'type_not_allowed');
  rejects(() => classifyOutboundExt('.pfx', 'cert.pfx'), 'type_not_allowed');
  rejects(() => classifyOutboundExt('.kdbx', 'vault.kdbx'), 'type_not_allowed');
  rejects(() => classifyOutboundExt(''), 'type_not_allowed');
});

// ------------------------------------------------------------------ content

test('magic numbers have to match the extension', () => {
  assert.equal(matchesMagic('png', PNG_HEAD), true);
  assert.equal(matchesMagic('jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])), true);
  assert.equal(matchesMagic('gif', Buffer.from('GIF89a')), true);
  assert.equal(matchesMagic('webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])), true);
  assert.equal(matchesMagic('pdf', Buffer.from('%PDF-1.7')), true);
  assert.equal(matchesMagic('zip', Buffer.from('PK\u0003\u0004')), true);
  assert.equal(matchesMagic('gzip', Buffer.from([0x1f, 0x8b, 0x08, 0x00])), true);
  assert.equal(matchesMagic('7z', Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04])), true);
  assert.equal(matchesMagic('bz2', Buffer.from([0x42, 0x5a, 0x68, 0x39])), true);
  assert.equal(matchesMagic('xz', Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00])), true);
  assert.equal(matchesMagic('tar', makeUstarTar()), true);
  assert.equal(matchesMagic('rtf', Buffer.from('{\\rtf1\\ansi Hello}')), true);
  assert.equal(matchesMagic('png', Buffer.from('not a png at all')), false);
  assert.equal(matchesMagic('tar', Buffer.from('not a tar')), false);
  assert.equal(matchesMagic('tar', Buffer.alloc(512, 0)), false);

  rejects(() => validateOutboundContent({ kind: 'image', maxBytes: 1, mime: 'image/png', magic: 'png' }, Buffer.from('GIF89a...'), 'x.png'), 'magic_mismatch');
  rejects(() => validateOutboundContent({ kind: 'file', maxBytes: 1, mime: 'application/pdf', magic: 'pdf' }, Buffer.from('MZ...'), 'x.pdf'), 'magic_mismatch');
  rejects(() => validateOutboundContent({ kind: 'file', maxBytes: 1, mime: 'application/zip', magic: 'zip' }, Buffer.from('hello'), 'x.zip'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.docx'), Buffer.from('plain text fake docx'), 'fake.docx'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.xlsx'), Buffer.from('plain text fake xlsx'), 'fake.xlsx'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.pptx'), Buffer.from('plain text fake pptx'), 'fake.pptx'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.gz'), Buffer.from('not gzip'), 'fake.gz'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.tgz'), Buffer.from('not tgz'), 'fake.tgz'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.7z'), Buffer.from('not 7z'), 'fake.7z'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.bz2'), Buffer.from('not bz2'), 'fake.bz2'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.xz'), Buffer.from('not xz'), 'fake.xz'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.tar'), Buffer.from('not tar'), 'fake.tar'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.tar'), Buffer.alloc(512, 0), 'zero.tar'), 'magic_mismatch');
  rejects(() => validateOutboundContent(classifyOutboundExt('.rtf'), Buffer.from('not rtf'), 'fake.rtf'), 'magic_mismatch');
  // Polyglot executable headers are rejected even if later bytes match a container magic (e.g. MZ... + ustar).
  const polyglotTar = makeUstarTar('MZ-polyglot');
  rejects(() => validateOutboundContent(classifyOutboundExt('.tar'), polyglotTar, 'poly.tar'), 'magic_mismatch', /PE/);
  const elfTar = makeUstarTar();
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(elfTar, 0);
  rejects(() => validateOutboundContent(classifyOutboundExt('.tar'), elfTar, 'elf.tar'), 'magic_mismatch', /ELF/);
});

test('end-to-end prepareOutboundFile succeeds for office, archives and rtf with matching magics', () => {
  const dir = workdir();
  const samples: Array<[string, Buffer]> = [
    ['report.docx', Buffer.from('PK\x03\x04docx')],
    ['sheet.xlsx', Buffer.from('PK\x03\x04xlsx')],
    ['deck.pptx', Buffer.from('PK\x03\x04pptx')],
    ['bundle.tar', makeUstarTar()],
    ['archive.gz', Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00])],
    ['archive.tgz', Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00])],
    ['archive.7z', Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04])],
    ['archive.bz2', Buffer.from([0x42, 0x5a, 0x68, 0x39, 0x31])],
    ['archive.xz', Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00])],
    ['notes.rtf', Buffer.from('{\\rtf1\\ansi Hello}')],
  ];
  for (const [name, bytes] of samples) {
    writeFile(dir, name, bytes);
    const delivery = delivered(dir, name);
    assert.equal(delivery.displayName, name);
    assert.equal(delivery.kind, 'file');
    assert.equal(delivery.bytes, bytes.length);
  }
  writeFile(dir, 'bad.docx', 'not a zip');
  rejects(() => delivered(dir, 'bad.docx'), 'magic_mismatch');
});

test('end-to-end prepareOutboundFile succeeds for .html, .htm, and .svg as text/plain and rejects executable disguises', () => {
  const dir = workdir();
  const samples: Array<[string, string]> = [
    ['report.html', '<!doctype html><html><body><h1>Hi</h1></body></html>'],
    ['legacy.htm', '<html><body><p>Hello</p></body></html>'],
    ['chart.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'],
  ];
  for (const [name, content] of samples) {
    writeFile(dir, name, content);
    const delivery = delivered(dir, name);
    assert.equal(delivery.displayName, name);
    assert.equal(delivery.kind, 'file');
    assert.equal(delivery.mime, 'text/plain; charset=utf-8');
    assert.equal(delivery.bytes, Buffer.byteLength(content, 'utf8'));
    assert.equal(fs.readFileSync(path.join(uploads, delivery.storedName), 'utf8'), content);
  }

  writeFile(dir, 'elf.html', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]));
  rejects(() => delivered(dir, 'elf.html'), 'magic_mismatch', /ELF/);
  writeFile(dir, 'pe.svg', Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
  rejects(() => delivered(dir, 'pe.svg'), 'magic_mismatch', /PE/);
  writeFile(dir, 'binary.svg', Buffer.from([0xff, 0xfe, 0xfd]));
  rejects(() => delivered(dir, 'binary.svg'), 'magic_mismatch');
});

test('a binary wearing a .txt hat is refused, and so are NUL / non-UTF-8 bytes', () => {
  const text = { kind: 'file' as const, maxBytes: DEFAULT_OUTBOUND_MAX_FILE_BYTES, mime: 'text/plain; charset=utf-8' };
  validateOutboundContent(text, Buffer.from('hello world\n'), 'ok.txt');
  rejects(() => validateOutboundContent(text, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]), 'elf.txt'), 'magic_mismatch', /ELF/);
  rejects(() => validateOutboundContent(text, Buffer.from([0x4d, 0x5a, 0x90, 0x00]), 'pe.txt'), 'magic_mismatch', /PE/);
  rejects(() => validateOutboundContent(text, Buffer.from([0xfe, 0xed, 0xfa, 0xce, 0x00]), 'macho.txt'), 'magic_mismatch', /Mach-O/);
  rejects(() => validateOutboundContent(text, Buffer.from([0x68, 0x69, 0x00, 0x00]), 'nul.txt'), 'magic_mismatch');
  rejects(() => validateOutboundContent(text, Buffer.from([0xff, 0xfe, 0xfd]), 'latin.txt'), 'magic_mismatch');
});

test('video formats validate magic bytes, deliver as kind=video, and reject disguised binaries', async () => {
  const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);
  const movMoovBytes = Buffer.from([0x00, 0x00, 0x00, 0x10, 0x6d, 0x6f, 0x6f, 0x76, 0x00, 0x00, 0x00, 0x08]);
  const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
  const oggBytes = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]);
  const aviBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI '), Buffer.from('LIST')]);

  assert.equal(matchesMagic('mp4', mp4Bytes), true);
  assert.equal(matchesMagic('mov', movMoovBytes), true);
  assert.equal(matchesMagic('ebml', webmBytes), true);
  assert.equal(matchesMagic('ogg', oggBytes), true);
  assert.equal(matchesMagic('avi', aviBytes), true);
  assert.equal(matchesMagic('mp4', Buffer.from('not an mp4')), false);
  assert.equal(matchesMagic('avi', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])), false);

  const dir = workdir();
  const samples: Array<[string, Buffer, string]> = [
    ['demo.mp4', mp4Bytes, 'MP4 视频'],
    ['clip.m4v', mp4Bytes, 'M4V 视频'],
    ['screen.mov', movMoovBytes, 'MOV 视频'],
    ['capture.webm', webmBytes, 'WebM 视频'],
    ['movie.mkv', webmBytes, 'MKV 视频'],
    ['clip.ogv', oggBytes, 'OGV 视频'],
    ['legacy.avi', aviBytes, 'AVI 视频'],
  ];
  for (const [name, bytes, expectedLabel] of samples) {
    writeFile(dir, name, bytes);
    const delivery = await prepareOutboundFileAsync({
      botId: 'bot-test',
      root,
      rawPath: path.join(dir, name),
      archived: false,
      round: { count: 0, bytes: 0 },
      uploadsDir: uploads,
    });
    assert.equal(delivery.kind, 'video', `${name} must deliver as kind=video`);
    assert.equal(delivery.bytes, bytes.length);
    assert.ok(describeDelivery(delivery).includes(expectedLabel), `${name} label should be ${expectedLabel}`);
    assert.deepEqual(fs.readFileSync(path.join(uploads, delivery.storedName)), bytes);
  }

  writeFile(dir, 'fake.mp4', 'plain text pretending to be video');
  rejects(() => delivered(dir, 'fake.mp4'), 'magic_mismatch');
  writeFile(dir, 'elf.mp4', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]));
  rejects(() => delivered(dir, 'elf.mp4'), 'magic_mismatch', /ELF/);
});

// ------------------------------------------------------------------ limits

test('the configurable single-file size limit is enforced before anything is copied', async () => {
  const dir = workdir();
  const limit = 4096;
  const big = writeFile(dir, 'big.txt', Buffer.alloc(limit + 1, 0x41));
  const before = fs.readdirSync(uploads).length;
  rejects(
    () =>
      prepareOutboundFile({
        botId: 'bot-test',
        root,
        rawPath: path.join(dir, path.basename(big)),
        archived: false,
        round: { count: 0, bytes: 0 },
        uploadsDir: uploads,
        maxFileBytes: limit,
      }),
    'too_large',
    /超过单文件上限/,
  );
  await assert.rejects(
    () =>
      prepareOutboundFileAsync({
        botId: 'bot-test',
        root,
        rawPath: path.join(dir, path.basename(big)),
        archived: false,
        round: { count: 0, bytes: 0 },
        uploadsDir: uploads,
        maxFileBytes: limit,
      }),
    (err: unknown) => err instanceof OutboundFileError && err.code === 'too_large',
  );
  rejects(
    () =>
      prepareOutboundBytes({
        botId: 'bot-test',
        archived: false,
        round: { count: 0, bytes: 0 },
        uploadsDir: uploads,
        maxFileBytes: limit,
        source: { name: 'big.txt', ext: '.txt', bytes: Buffer.alloc(limit + 1, 0x41) },
      }),
    'too_large',
    /超过单文件上限/,
  );
  assert.equal(fs.readdirSync(uploads).length, before, 'a refused call must not leave a copy behind');

  // Raising maxFileBytes above the file size lets the exact same file succeed.
  const ok = await prepareOutboundFileAsync({
    botId: 'bot-test',
    root,
    rawPath: path.join(dir, path.basename(big)),
    archived: false,
    round: { count: 0, bytes: 0 },
    uploadsDir: uploads,
    maxFileBytes: limit + 1,
  });
  assert.equal(ok.bytes, limit + 1);
  assert.equal(formatBytes(1024 * 1024 * 1024), '1 GB');
  assert.equal(formatBytes(1.5 * 1024 * 1024 * 1024), '1.5 GB');
});

test('streaming copy rejects invalid UTF-8 / NUL bytes in later chunks and rolls back destination', async () => {
  const dir = workdir();
  const payload = Buffer.concat([Buffer.alloc(1_500_000, 0x61), Buffer.from([0x00]), Buffer.from('tail')]);
  writeFile(dir, 'late-nul.txt', payload);
  const before = fs.readdirSync(uploads).length;
  rejects(() => delivered(dir, 'late-nul.txt'), 'magic_mismatch');
  assert.equal(fs.readdirSync(uploads).length, before, 'sync rollback removes partial copy');
  await assert.rejects(
    () =>
      prepareOutboundFileAsync({
        botId: 'bot-test',
        root,
        rawPath: path.join(dir, 'late-nul.txt'),
        archived: false,
        round: { count: 0, bytes: 0 },
        uploadsDir: uploads,
      }),
    (err: unknown) => err instanceof OutboundFileError && err.code === 'magic_mismatch',
  );
  assert.equal(fs.readdirSync(uploads).length, before, 'async rollback removes partial copy');

  // Multi-byte UTF-8 character ('中' = E4 B8 AD) straddling the exact 1 MB (1048576) chunk boundary must succeed.
  const boundaryPayload = Buffer.concat([Buffer.alloc(1048575, 0x61), Buffer.from('中尾', 'utf8')]);
  writeFile(dir, 'utf8-boundary.txt', boundaryPayload);
  const okSync = delivered(dir, 'utf8-boundary.txt');
  assert.deepEqual(fs.readFileSync(path.join(uploads, okSync.storedName)), boundaryPayload);
  const okAsync = await prepareOutboundFileAsync({
    botId: 'bot-test',
    root,
    rawPath: path.join(dir, 'utf8-boundary.txt'),
    archived: false,
    round: { count: 0, bytes: 0 },
    uploadsDir: uploads,
  });
  assert.deepEqual(fs.readFileSync(path.join(uploads, okAsync.storedName)), boundaryPayload);

  // Truncated multi-byte UTF-8 sequence at EOF must be rejected and rolled back.
  const truncatedPayload = Buffer.concat([Buffer.alloc(1048575, 0x61), Buffer.from([0xe4, 0xb8])]);
  writeFile(dir, 'utf8-truncated.txt', truncatedPayload);
  const beforeTrunc = fs.readdirSync(uploads).length;
  rejects(() => delivered(dir, 'utf8-truncated.txt'), 'magic_mismatch');
  assert.equal(fs.readdirSync(uploads).length, beforeTrunc, 'truncated UTF-8 sync rollback');
  await assert.rejects(
    () =>
      prepareOutboundFileAsync({
        botId: 'bot-test',
        root,
        rawPath: path.join(dir, 'utf8-truncated.txt'),
        archived: false,
        round: { count: 0, bytes: 0 },
        uploadsDir: uploads,
      }),
    (err: unknown) => err instanceof OutboundFileError && err.code === 'magic_mismatch',
  );
  assert.equal(fs.readdirSync(uploads).length, beforeTrunc, 'truncated UTF-8 async rollback');
});

test('prepareRemoteOutboundFileAsync streams via openBinaryReader (short reads, archived check before I/O, rollback)', async () => {
  const { prepareRemoteOutboundFileAsync } = await import('../src/media/outbound-files.js');
  const tarPayload = makeUstarTar('demo.txt');
  let canonicalCalls = 0;
  let openCalls = 0;
  let readCalls = 0;
  let closed = 0;

  const makeRemoteEnv = (bytes: Buffer, maxReadLen = 100) =>
    ({
      id: 'pi-env:remote-stream',
      cwd: '/srv/app',
      canonicalPath: async (target: string) => {
        canonicalCalls += 1;
        return { ok: true as const, value: target };
      },
      openBinaryReader: async (target: string) => {
        openCalls += 1;
        return {
          ok: true as const,
          value: {
            info: async () => ({
              ok: true as const,
              value: { name: path.posix.basename(target), path: target, kind: 'file' as const, size: bytes.length, mtimeMs: 1 },
            }),
            read: async (offset: number, length: number) => {
              readCalls += 1;
              if (offset >= bytes.length) return { ok: true as const, value: new Uint8Array(0) };
              const end = Math.min(bytes.length, offset + Math.min(length, maxReadLen));
              return { ok: true as const, value: new Uint8Array(bytes.subarray(offset, end)) };
            },
            close: async () => {
              closed += 1;
            },
          },
        };
      },
    }) as never;

  const fakeCtx = { abortSignal: new AbortController().signal } as never;

  // Archived session is refused BEFORE touching the remote environment at all.
  await assert.rejects(
    () =>
      prepareRemoteOutboundFileAsync({
        botId: 'bot-test',
        env: makeRemoteEnv(tarPayload),
        root: '/srv/app',
        rawPath: 'bundle.tar',
        context: fakeCtx,
        archived: true,
        round: { count: 0, bytes: 0 },
        uploadsDir: uploads,
      }),
    (err: unknown) => err instanceof OutboundFileError && err.code === 'archived',
  );
  assert.equal(canonicalCalls, 0, 'archived must fail before remote canonicalPath');
  assert.equal(openCalls, 0, 'archived must fail before opening remote reader');

  // Short reads (100 bytes each) across a 1024-byte .tar (magic at offset 257) assemble header and stream cleanly.
  const deliveredTar = await prepareRemoteOutboundFileAsync({
    botId: 'bot-test',
    env: makeRemoteEnv(tarPayload, 100),
    root: '/srv/app',
    rawPath: 'bundle.tar',
    context: fakeCtx,
    archived: false,
    round: { count: 0, bytes: 0 },
    uploadsDir: uploads,
  });
  assert.equal(deliveredTar.bytes, tarPayload.length);
  assert.ok(readCalls >= 4, 'streamed in multiple reads');
  assert.equal(closed, 1, 'reader closed cleanly');
  assert.deepEqual(fs.readFileSync(deliveredTar.path), tarPayload);
});

test('the 9th file in one round is refused, and so is a round that would pass the round byte ceiling', () => {
  const dir = workdir();
  writeFile(dir, 'ok.txt', 'fine');
  rejects(
    () => prepareOutboundFile({ botId: 'bot-test', root, rawPath: path.join(dir, 'ok.txt'), archived: false, round: { count: MAX_ROUND_FILES, bytes: 0 }, uploadsDir: uploads }),
    'round_limit',
  );
  const roundLimit = roundMaxBytesFor();
  rejects(
    () => prepareOutboundFile({ botId: 'bot-test', root, rawPath: path.join(dir, 'ok.txt'), archived: false, round: { count: 0, bytes: roundLimit }, uploadsDir: uploads }),
    'round_bytes',
  );
  assert.equal(MAX_ROUND_FILES, 8);
});

test('the round scan stops at the user input that started the round', () => {
  const file = { kind: 'app.bot-file', data: { attachments: [{ name: 'a.png', kind: 'image', url: '/u/a', bytes: 100 }] } };
  const assistant = { kind: 'app.chat', model: [{ role: 'assistant' }] };
  const toolResult = { kind: 'app.chat', model: [{ role: 'toolResult' }] };
  const user = { kind: 'app.chat', model: [{ role: 'user' }] };

  // newest → oldest: two deliveries this round, then the user input that started it.
  const usage = roundUsage([file, assistant, toolResult, file, user, { kind: 'app.bot-file', data: {} }]);
  assert.equal(usage.count, 2, 'only the deliveries after the round boundary count');
  assert.equal(usage.bytes, 200);
  assert.equal(usage.stopped, true);

  // No boundary reached: the caller must keep paging.
  const unbounded = roundUsage([file, assistant, toolResult]);
  assert.equal(unbounded.count, 1);
  assert.equal(unbounded.stopped, false);
});

test('the round scan stops at ACP input entries that carry no model', () => {
  const file = { kind: 'app.bot-file', data: { attachments: [{ name: 'a.png', kind: 'image', url: '/u/a', bytes: 100 }] } };
  const reply = { kind: 'app.acp-reply', data: { text: '已发。' } };
  const tool = { kind: 'app.acp-tool', data: { toolName: 'send_file' } };
  const progress = { kind: 'app.work-progress', data: { workId: 'w1', kind: 'progress', text: '进展' } };
  const botId = 'dev-codebuddy';

  // ACP direct chats write display-only entries with no `model` at all: input kinds that are always inputs stop
  // the scan, and wake entries are recognised by `wake: true` (their own kind is shared with display cards).
  for (const boundary of [
    { kind: 'app.chat', data: { author: 'user', text: '再发两个文件' } },
    { kind: 'app.chat', data: { author: 'system', text: '定时任务输入' } },
    { kind: 'app.bot-message', data: { from: 'claude', to: botId, text: '回执', direction: 'request' } },
    { kind: 'app.followup-wake', data: { followUpId: 'fu_1', reason: '补发文件', wake: true } },
    { kind: 'app.scheduled-report', data: { wake: true, scheduleId: 'st_1', runId: 'sr_1' } },
    { kind: 'app.note', data: { text: 'Swarm 已结束', level: 'info', wake: true } },
    { kind: 'app.work-answer', data: { decisionId: 'd_1' } },
  ]) {
    // newest → oldest: two deliveries this round, then the input that started it, then an older delivery.
    const usage = roundUsage([file, reply, tool, progress, file, boundary, file], { botId });
    assert.equal(usage.count, 2, `only the deliveries after the ${boundary.kind} boundary count`);
    assert.equal(usage.bytes, 200);
    assert.equal(usage.stopped, true, `${boundary.kind} must stop the scan`);
  }

  // Display-only writes reuse some input kinds and carry no `model` either; they land in the middle of a round
  // and must NOT cut the scan — otherwise a warning note, a report card, a task card or the sender's own copy
  // resets the text and byte quota inside the same round.
  for (const displayOnly of [
    { kind: 'app.note', data: { text: '任务已取消', level: 'warn' } },
    { kind: 'app.note', data: { text: '所选模型当前不可用，已改用备用模型', level: 'warn' } },
    { kind: 'app.task-card', data: { taskId: 't1', status: 'queued', direction: 'outbound' } },
    { kind: 'app.scheduled-report', data: { scheduleId: 'st_1', runId: 'sr_1', status: 'completed' } },
    { kind: 'app.bot-message', data: { from: botId, to: 'claude', text: '已交给对方', direction: 'request' } },
  ]) {
    const usage = roundUsage([file, reply, tool, progress, file, displayOnly, file], { botId });
    assert.equal(usage.count, 3, `${displayOnly.kind} display entry must not cut the round`);
    assert.equal(usage.bytes, 300);
    assert.equal(usage.stopped, false, `${displayOnly.kind} display entry is not a boundary`);
  }

  // Native write-only entries (no model) never stopped the scan before #997 and still must not: only a model user
  // message starts a native round (a task card that carries one still does).
  const nativeNote = { kind: 'app.note', data: { text: '已切换到备用模型', level: 'warn' } };
  const nativeCard = { kind: 'app.task-card', data: { taskId: 't1', direction: 'outbound' } };
  const nativeUserCard = { kind: 'app.task-card', model: [{ role: 'user' }], data: { taskId: 't1', direction: 'inbound' } };
  const native = roundUsage([file, nativeNote, nativeCard, file, nativeUserCard, file]);
  assert.equal(native.count, 2, 'native display writes do not stop the scan; a model user message does');
  assert.equal(native.bytes, 200);
  assert.equal(native.stopped, true);

  // The sender's own copy is filtered by botId; without an id the kind rule still applies, and with another
  // bot's id the same entry is an incoming message and stops the scan.
  const ownCopy = { kind: 'app.bot-message', data: { from: botId, to: 'claude', text: '已发', direction: 'request' } };
  assert.equal(roundUsage([file, ownCopy, file]).stopped, true, 'no botId keeps the kind-only behaviour');
  assert.equal(roundUsage([file, ownCopy, file], { botId: 'claude' }).stopped, true, 'incoming message is a boundary');
  assert.equal(roundUsage([file, ownCopy, file], { botId }).stopped, false, "the sender's own copy is not");

  // The bot's own output inside its round never stops the scan: without an input boundary, paging continues.
  const ownOutput = roundUsage([file, reply, tool, progress, file, { kind: 'app.bot-file-removed', data: {} }], { botId });
  assert.equal(ownOutput.count, 2);
  assert.equal(ownOutput.bytes, 200);
  assert.equal(ownOutput.stopped, false);

  // A full previous round (8 files) followed by a new ACP user message starts the new round at zero.
  const previousRound = Array.from({ length: MAX_ROUND_FILES }, () => file);
  assert.equal(roundUsage(previousRound).count, MAX_ROUND_FILES, 'the previous round alone is still full');
  const newRound = roundUsage([{ kind: 'app.chat', data: { author: 'user', text: '新一轮' } }, ...previousRound], { botId });
  assert.equal(newRound.count, 0);
  assert.equal(newRound.bytes, 0);
  assert.equal(newRound.stopped, true);
});

test('an archived conversation is refused before the filesystem is touched', () => {
  const dir = workdir();
  writeFile(dir, 'ok.txt', 'fine');
  const before = fs.readdirSync(uploads).length;
  rejects(
    () => prepareOutboundFile({ botId: 'bot-test', root, rawPath: path.join(dir, 'ok.txt'), archived: true, round: { count: 0, bytes: 0 }, uploadsDir: uploads }),
    'archived',
  );
  assert.equal(fs.readdirSync(uploads).length, before);
});

// ------------------------------------------------------------------ storage

test('the stored name is random, carries only the extension, and stays stable for the caller', () => {
  const dir = workdir();
  const source = writeFile(dir, '季度报告-最终版.md', '# 结论\n');
  const first = delivered(dir, path.basename(source));
  const second = delivered(dir, path.basename(source));

  assert.equal(first.displayName, '季度报告-最终版.md', 'the display name is the original one');
  assert.match(first.storedName, /^[0-9a-f]{32}\.md$/, `unexpected stored name: ${first.storedName}`);
  assert.notEqual(first.storedName, second.storedName, 'two deliveries never share a stored name');
  assert.ok(!first.storedName.includes('季度报告'), 'the stored name cannot be derived from the original name');
  assert.ok(!first.storedName.includes(path.basename(source, '.md')));
  assert.equal(first.url, `/api/bots/bot-test/uploads/${first.storedName}`);
  assert.equal(fs.readFileSync(path.join(uploads, first.storedName), 'utf8'), '# 结论\n', 'the copy holds the bytes');
  assert.equal(fs.existsSync(source), true, 'the original is copied, never moved');

  // 500 random names, no collisions and never the original stem.
  const names = new Set(Array.from({ length: 500 }, () => randomStoredName('.txt')));
  assert.equal(names.size, 500);
  for (const name of names) assert.match(name, /^[0-9a-f]{32}\.txt$/);
});

test('the original file may change after delivery without touching the copy', () => {
  const dir = workdir();
  const source = writeFile(dir, 'snapshot.txt', 'first version');
  const delivery = delivered(dir, path.basename(source));
  fs.writeFileSync(source, 'second version');
  assert.equal(fs.readFileSync(path.join(uploads, delivery.storedName), 'utf8'), 'first version');
});

// ------------------------------------------------------------------ entry shape

test('the entry is display-only: no model, no head, no edits, no message content', () => {
  const submission = botFileSubmission({
    caption: '这是截图',
    delivery: { displayName: 'shot.png', kind: 'image', url: '/api/bots/bot-test/uploads/abc.png', bytes: 2048 },
    at: 1_700_000_000_000,
  });

  assert.equal(submission.type, 'write', 'a write settles to done without appending a user message');
  assert.deepEqual(Object.keys(submission).sort(), ['entry', 'type']);
  assert.equal(submission.entry.kind, 'app.bot-file');
  assert.deepEqual(Object.keys(submission.entry).sort(), ['data', 'kind']);
  for (const forbidden of ['model', 'head', 'edits', 'content', 'byTaskId']) {
    assert.equal(forbidden in submission.entry, false, `entry must not carry ${forbidden}`);
    assert.equal(forbidden in submission, false, `submission must not carry ${forbidden}`);
  }
  assert.deepEqual(Object.keys(submission.entry.data).sort(), ['at', 'attachments', 'text']);
  assert.equal(submission.entry.data.text, '这是截图');
  const attachment = (submission.entry.data.attachments as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual(attachment, {
    name: 'shot.png',
    kind: 'image',
    url: '/api/bots/bot-test/uploads/abc.png',
    bytes: 2048,
  });

  // The caption is clipped, and an empty one leaves no `text` key at all.
  const long = botFileSubmission({
    caption: 'x'.repeat(900),
    delivery: { displayName: 'a.txt', kind: 'file', url: '/u/a', bytes: 1 },
    at: 1,
  });
  assert.equal((long.entry.data.text as string).length, 500);
  const withoutCaption = botFileSubmission({
    caption: '   ',
    delivery: { displayName: 'a.txt', kind: 'file', url: '/u/a', bytes: 1 },
    at: 1,
  });
  assert.equal('text' in withoutCaption.entry.data, false);
});

test('neither the tool result nor the entry carries the file body (base64 or raw)', () => {
  const dir = workdir();
  const marker = 'SECRET-FILE-BODY-MARKER';
  const source = writeFile(dir, 'body.txt', `${marker}\n`.repeat(20));
  const delivery = delivered(dir, path.basename(source));

  const result = describeDelivery(delivery);
  const serialized = JSON.stringify(botFileSubmission({ delivery, at: 1 }));
  const base64 = Buffer.from(`${marker}\n`.repeat(20)).toString('base64');

  for (const text of [result, serialized]) {
    assert.ok(!text.includes(marker), 'the body must not come back');
    assert.ok(!text.includes(base64), 'the body must not come back as base64');
    assert.ok(!text.includes(root), 'no absolute path');
    assert.ok(!text.includes(uploads), 'no absolute path');
  }
  assert.equal(result, `已投递 body.txt（TXT 文件，${formatBytes(delivery.bytes)}）`);
  assert.ok(!result.includes(delivery.storedName), 'the tool result shows the display name, not the stored one');
});

test('the delivery result names the type in Chinese for images, office docs, and archives', () => {
  const base = { bytes: 1024 * 1024 };
  assert.equal(describeDelivery({ ...base, displayName: 'a.png', ext: '.png', kind: 'image' }), '已投递 a.png（PNG 图片，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.zip', ext: '.zip', kind: 'file' }), '已投递 a.zip（ZIP 压缩包，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.docx', ext: '.docx', kind: 'file' }), '已投递 a.docx（Word 文档，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.xlsx', ext: '.xlsx', kind: 'file' }), '已投递 a.xlsx（Excel 表格，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.pptx', ext: '.pptx', kind: 'file' }), '已投递 a.pptx（PPT 演示文稿，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.rtf', ext: '.rtf', kind: 'file' }), '已投递 a.rtf（RTF 文档，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.tar', ext: '.tar', kind: 'file' }), '已投递 a.tar（TAR 归档，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.gz', ext: '.gz', kind: 'file' }), '已投递 a.gz（GZIP 压缩包，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.tgz', ext: '.tgz', kind: 'file' }), '已投递 a.tgz（TGZ 压缩包，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.7z', ext: '.7z', kind: 'file' }), '已投递 a.7z（7Z 压缩包，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.bz2', ext: '.bz2', kind: 'file' }), '已投递 a.bz2（BZIP2 压缩包，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.xz', ext: '.xz', kind: 'file' }), '已投递 a.xz（XZ 压缩包，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.html', ext: '.html', kind: 'file' }), '已投递 a.html（HTML 文件，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.htm', ext: '.htm', kind: 'file' }), '已投递 a.htm（HTML 文件，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.svg', ext: '.svg', kind: 'file' }), '已投递 a.svg（SVG 矢量图，1 MB）');
});

test('the audit detail carries the code, extension, size and name — never a path', () => {
  const detail = auditDetail({ code: 'ok', ext: '.png', bytes: 2048, displayName: 'shot.png' });
  assert.equal(detail, 'code=ok ext=.png bytes=2048 name=shot.png');
  assert.ok(!detail.includes('/'), 'no path separator in the audit detail');
  assert.equal(auditDetail({ code: 'archived' }), 'code=archived');
});

test('a delivered file counts as unread, so the sidebar shows the badge', () => {
  assert.equal(countsAsUnread({ role: 'bot-file', text: '' } as never), true);
  assert.equal(countsAsUnread({ role: 'bot-file', text: '截图' } as never), true);
  assert.equal(countsAsUnread({ role: 'tool', text: 'x' } as never), false);
});
