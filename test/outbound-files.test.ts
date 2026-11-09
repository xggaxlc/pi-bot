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
  ARCHIVE_MAX_BYTES,
  MAX_ROUND_BYTES,
  MAX_ROUND_FILES,
  OutboundFileError,
  TEXT_MAX_BYTES,
  auditDetail,
  botFileSubmission,
  classifyOutboundExt,
  describeDelivery,
  formatBytes,
  matchesMagic,
  prepareOutboundFile,
  randomStoredName,
  resolveOutboundSource,
  roundUsage,
  validateOutboundContent,
} = await import('../src/outbound-files.js');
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
const png = (payload = 'body'): Buffer => Buffer.concat([PNG_HEAD, Buffer.from(payload, 'latin1')]);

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

test('the allow-list is exactly images / text / pdf+zip, and returns the right preview kind', () => {
  assert.deepEqual(
    ['.png', '.jpg', '.jpeg', '.gif', '.webp'].map((ext) => classifyOutboundExt(ext).kind),
    ['image', 'image', 'image', 'image', 'image'],
  );
  for (const ext of ['.md', '.txt', '.log', '.csv', '.json', '.jsonl', '.yaml', '.py', '.ts', '.tsx', '.go', '.rs', '.sql', '.diff', '.patch']) {
    assert.equal(classifyOutboundExt(ext).kind, 'file', ext);
  }
  assert.equal(classifyOutboundExt('.pdf').kind, 'file');
  assert.equal(classifyOutboundExt('.zip').kind, 'file');
  assert.equal(classifyOutboundExt('.PDF').kind, 'file', 'extension matching is case-insensitive');
});

test('rejected types are refused by extension, and secrets by file name', () => {
  for (const ext of ['.svg', '.html', '.sh', '.bash', '.ps1', '.exe', '.so', '.jar', '.ppt', '.doc', '.xls', '.tar', '.gz', '.7z', '.bin', '.dmg']) {
    rejects(() => classifyOutboundExt(ext), 'type_not_allowed');
  }
  // Secrets carry no extension at all, so they are matched on the basename.
  rejects(() => classifyOutboundExt('', '.env'), 'type_not_allowed');
  rejects(() => classifyOutboundExt('.pem', '.pem'), 'type_not_allowed');
  rejects(() => classifyOutboundExt('.key', 'server.key'), 'type_not_allowed');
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
  assert.equal(matchesMagic('png', Buffer.from('not a png at all')), false);

  rejects(() => validateOutboundContent({ kind: 'image', maxBytes: 1, mime: 'image/png', magic: 'png' }, Buffer.from('GIF89a...'), 'x.png'), 'magic_mismatch');
  rejects(() => validateOutboundContent({ kind: 'file', maxBytes: 1, mime: 'application/pdf', magic: 'pdf' }, Buffer.from('MZ...'), 'x.pdf'), 'magic_mismatch');
  rejects(() => validateOutboundContent({ kind: 'file', maxBytes: 1, mime: 'application/zip', magic: 'zip' }, Buffer.from('hello'), 'x.zip'), 'magic_mismatch');
});

test('a binary wearing a .txt hat is refused, and so are NUL / non-UTF-8 bytes', () => {
  const text = { kind: 'file' as const, maxBytes: TEXT_MAX_BYTES, mime: 'text/plain; charset=utf-8' };
  validateOutboundContent(text, Buffer.from('hello world\n'), 'ok.txt');
  rejects(() => validateOutboundContent(text, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]), 'elf.txt'), 'magic_mismatch', /ELF/);
  rejects(() => validateOutboundContent(text, Buffer.from([0x4d, 0x5a, 0x90, 0x00]), 'pe.txt'), 'magic_mismatch', /PE/);
  rejects(() => validateOutboundContent(text, Buffer.from([0xfe, 0xed, 0xfa, 0xce, 0x00]), 'macho.txt'), 'magic_mismatch', /Mach-O/);
  rejects(() => validateOutboundContent(text, Buffer.from([0x68, 0x69, 0x00, 0x00]), 'nul.txt'), 'magic_mismatch');
  rejects(() => validateOutboundContent(text, Buffer.from([0xff, 0xfe, 0xfd]), 'latin.txt'), 'magic_mismatch');
});

// ------------------------------------------------------------------ limits

test('the per-type size limit is enforced before anything is copied', () => {
  const dir = workdir();
  // TEXT_MAX_BYTES + 1 of plain text: over the 8MB text ceiling.
  const big = writeFile(dir, 'big.txt', Buffer.alloc(TEXT_MAX_BYTES + 1, 0x41));
  const before = fs.readdirSync(uploads).length;
  rejects(() => delivered(dir, path.basename(big)), 'too_large', /超过单文件上限/);
  assert.equal(fs.readdirSync(uploads).length, before, 'a refused call must not leave a copy behind');
  assert.ok(ARCHIVE_MAX_BYTES > TEXT_MAX_BYTES);
});

test('the 9th file in one round is refused, and so is a round that would pass 40MB', () => {
  const dir = workdir();
  writeFile(dir, 'ok.txt', 'fine');
  rejects(
    () => prepareOutboundFile({ botId: 'bot-test', root, rawPath: path.join(dir, 'ok.txt'), archived: false, round: { count: MAX_ROUND_FILES, bytes: 0 }, uploadsDir: uploads }),
    'round_limit',
  );
  rejects(
    () => prepareOutboundFile({ botId: 'bot-test', root, rawPath: path.join(dir, 'ok.txt'), archived: false, round: { count: 0, bytes: MAX_ROUND_BYTES }, uploadsDir: uploads }),
    'round_bytes',
  );
  // 40MB is the ceiling, not a target: the 8-file case above is the one that hits first in practice.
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

test('the delivery result names the type in Chinese for images and archives', () => {
  const base = { bytes: 1024 * 1024 };
  assert.equal(describeDelivery({ ...base, displayName: 'a.png', ext: '.png', kind: 'image' }), '已投递 a.png（PNG 图片，1 MB）');
  assert.equal(describeDelivery({ ...base, displayName: 'a.zip', ext: '.zip', kind: 'file' }), '已投递 a.zip（ZIP 压缩包，1 MB）');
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
