import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, renderUi } from './helpers/web.js';

const {
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_TEXT_BYTES,
  attachmentError,
  canBrowserPreviewImage,
  classifyFile,
  classifyFileWithSniff,
  isServerTranscodedImage,
} = await importWeb<typeof import('../web/src/lib/attachments.js')>('lib/attachments');

const { shrinkImage } = await importWeb<typeof import('../web/src/lib/imageShrink.js')>('lib/imageShrink');
const { AttachmentList } = await importWeb<typeof import('../web/src/features/chat/AttachmentList.js')>(
  'features/chat/AttachmentList',
);

function sizedFile(name: string, type: string, size: number): File {
  // 构造轻量 File 替身以覆盖大体积上限分支，避免在单测里真实分配 30MB+ 内存。
  return { name, type, size } as unknown as File;
}

// ------------------------------------------------------------------ classifyFile

test('classifyFile recognizes expanded image formats and MIMEs', () => {
  for (const name of ['a.png', 'b.jpg', 'c.jpeg', 'd.gif', 'e.webp', 'f.heic', 'g.heif', 'h.bmp', 'i.tiff', 'j.tif', 'k.avif']) {
    assert.equal(classifyFile(new File(['x'], name, { type: '' })), 'image', `${name} with empty MIME`);
    assert.equal(
      classifyFile(new File(['x'], name, { type: 'application/octet-stream' })),
      'image',
      `${name} with octet-stream`,
    );
  }
  assert.equal(classifyFile(new File(['x'], 'photo', { type: 'image/heic' })), 'image');
  assert.equal(classifyFile(new File(['x'], 'photo', { type: 'image/heif' })), 'image');
  assert.equal(classifyFile(new File(['x'], 'photo', { type: 'image/bmp' })), 'image');
  assert.equal(classifyFile(new File(['x'], 'photo', { type: 'image/tiff' })), 'image');
  assert.equal(classifyFile(new File(['x'], 'photo', { type: 'image/avif' })), 'image');
});

test('classifyFile recognizes expanded document and archive formats', () => {
  const docs = [
    'a.pdf', 'b.doc', 'c.docx', 'd.xls', 'e.xlsx', 'f.ppt', 'g.pptx',
    'h.rtf', 'i.odt', 'j.ods', 'k.odp', 'l.epub',
    'm.zip', 'n.tar', 'o.gz', 'p.tgz', 'q.7z', 'r.rar', 's.bz2', 't.xz',
    'u.eml', 'v.sqlite', 'w.db', 'x.parquet',
  ];
  for (const name of docs) {
    assert.equal(classifyFile(new File(['x'], name, { type: '' })), 'file', `${name} should classify as file`);
  }
  assert.equal(classifyFile(new File(['{\\rtf1}'], 'notes.rtf', { type: 'text/rtf' })), 'file');
  assert.equal(classifyFile(new File(['x'], 'mail.eml', { type: 'message/rfc822' })), 'file');
  assert.equal(classifyFile(new File(['x'], 'book.epub', { type: 'application/epub+zip' })), 'file');
});

test('classifyFile treats extensionless or unknown files as null synchronously', () => {
  assert.equal(classifyFile(new File(['FROM node:22\n'], 'Dockerfile')), null);
  assert.equal(classifyFile(new File(['all:\n\techo ok\n'], 'Makefile')), null);
  assert.equal(classifyFile(new File(['server {}'], 'nginx.conf')), null);
  assert.equal(classifyFile(new File(['syntax = "proto3";'], 'api.proto')), null);
  // 没有扩展名且名字恰好叫 png 的文本文件不应被误判为图片
  assert.equal(classifyFile(new File(['not an image'], 'png')), null);
  // .env 仍按文本识别
  assert.equal(classifyFile(new File(['KEY=1'], '.env')), 'text');
});

// ------------------------------------------------------------------ classifyFileWithSniff

test('classifyFileWithSniff accepts UTF-8 unknown extensions and extensionless text files', async () => {
  assert.equal(
    await classifyFileWithSniff(new File(['FROM node:22\n# 中文注释\n'], 'Dockerfile')),
    'text',
  );
  assert.equal(
    await classifyFileWithSniff(new File(['all:\n\techo hello\n'], 'Makefile')),
    'text',
  );
  assert.equal(
    await classifyFileWithSniff(new File(['worker_processes auto;\n'], 'nginx.conf')),
    'text',
  );
  assert.equal(
    await classifyFileWithSniff(new File(['syntax = "proto3";\n'], 'schema.proto')),
    'text',
  );
});

test('classifyFileWithSniff rejects binary, invalid UTF-8, empty, and oversized unknown files', async () => {
  // 含 NUL 字节
  assert.equal(
    await classifyFileWithSniff(new File([new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00])], 'app.bin')),
    null,
  );
  // 非法 UTF-8 序列
  assert.equal(
    await classifyFileWithSniff(new File([new Uint8Array([0xff, 0xfe, 0x80, 0x81])], 'corrupt.dat')),
    null,
  );
  // 空未知文件
  assert.equal(await classifyFileWithSniff(new File([], 'empty.unknown')), null);
  // 超过 MAX_TEXT_BYTES 的未知文件不读内容直接拒绝
  assert.equal(
    await classifyFileWithSniff(sizedFile('huge.unknown', '', MAX_TEXT_BYTES + 1)),
    null,
  );
});

// ------------------------------------------------------------------ attachmentError & size limits

test('attachmentError enforces 8MB limit for server-transcoded images and 3.4MB for inline images', () => {
  const fiveMb = 5 * 1024 * 1024;
  const nineMb = 9 * 1024 * 1024;

  for (const name of ['photo.heic', 'photo.heif', 'scan.bmp', 'scan.tiff', 'scan.tif', 'pic.avif']) {
    const f5 = sizedFile(name, '', fiveMb);
    assert.equal(isServerTranscodedImage(f5), true, `${name} should be server-transcoded`);
    assert.equal(attachmentError(f5, 'image'), null, `${name} at 5MB should pass client check`);

    const f9 = sizedFile(name, '', nineMb);
    const err = attachmentError(f9, 'image');
    assert.ok(err, `${name} at 9MB should be rejected`);
    assert.match(err, /超过 8MB/);
  }

  // 标准内联格式与 GIF 仍受 MAX_IMAGE_BYTES 限制
  const oversizedPng = sizedFile('big.png', 'image/png', MAX_IMAGE_BYTES + 1);
  assert.equal(isServerTranscodedImage(oversizedPng), false);
  assert.match(attachmentError(oversizedPng, 'image') ?? '', /超过 3\.4MB/);

  const oversizedGif = sizedFile('anim.gif', 'image/gif', MAX_IMAGE_BYTES + 1);
  assert.equal(isServerTranscodedImage(oversizedGif), false);
  assert.match(attachmentError(oversizedGif, 'image') ?? '', /超过 3\.4MB/);
});

test('attachmentError returns friendly copy for unsupported, empty, and oversized document files', () => {
  const unsupported = attachmentError(new File(['x'], 'app.exe'), null);
  assert.ok(unsupported);
  assert.match(unsupported, /不支持「app\.exe」/);
  assert.match(unsupported, /HEIC/);

  assert.equal(attachmentError(new File([], 'empty.txt'), 'text'), '「empty.txt」是空的。');

  const okDoc = sizedFile('archive.rar', '', MAX_DOCUMENT_BYTES);
  assert.equal(attachmentError(okDoc, 'file'), null);
  const bigDoc = sizedFile('archive.rar', '', MAX_DOCUMENT_BYTES + 1);
  assert.match(attachmentError(bigDoc, 'file') ?? '', /超过 30MB/);
});

// ------------------------------------------------------------------ shrinkImage & previewability

test('shrinkImage passes transcodable images through unblocked when browser cannot decode', async () => {
  for (const [name, type] of [
    ['photo.heic', 'image/heic'],
    ['photo.heif', 'image/heif'],
    ['scan.bmp', 'image/bmp'],
    ['scan.tiff', 'image/tiff'],
    ['scan.tif', ''],
    ['pic.avif', 'image/avif'],
  ] as const) {
    const file = new File([new Uint8Array([1, 2, 3, 4])], name, { type });
    const res = await shrinkImage(file);
    assert.equal(res.file, file, `${name} should return original file`);
    assert.equal(res.shrunk, false);
    assert.notEqual(res.blocked, true, `${name} must NOT be blocked when browser lacks decoder`);
  }
});

test('shrinkImage still blocks undecodable standard inline images', async () => {
  for (const [name, type] of [
    ['bad.png', 'image/png'],
    ['bad.jpg', 'image/jpeg'],
    ['bad.webp', 'image/webp'],
    ['bad.gif', 'image/gif'],
  ] as const) {
    const file = new File([new Uint8Array([1, 2, 3])], name, { type });
    const res = await shrinkImage(file);
    assert.equal(res.blocked, true, `${name} should be blocked when undecodable`);
    assert.match(res.note ?? '', /无法解码/);
  }
});

test('canBrowserPreviewImage skips formats browsers generally cannot render', () => {
  assert.equal(canBrowserPreviewImage(new File(['x'], 'photo.heic', { type: 'image/heic' })), false);
  assert.equal(canBrowserPreviewImage(new File(['x'], 'photo.heif', { type: '' })), false);
  assert.equal(canBrowserPreviewImage(new File(['x'], 'scan.tiff', { type: 'image/tiff' })), false);
  assert.equal(canBrowserPreviewImage(new File(['x'], 'scan.tif', { type: '' })), false);

  assert.equal(canBrowserPreviewImage(new File(['x'], 'pic.png', { type: 'image/png' })), true);
  assert.equal(canBrowserPreviewImage(new File(['x'], 'pic.jpg', { type: 'image/jpeg' })), true);
  assert.equal(canBrowserPreviewImage(new File(['x'], 'pic.webp', { type: 'image/webp' })), true);
  assert.equal(canBrowserPreviewImage(new File(['x'], 'pic.avif', { type: 'image/avif' })), true);
});

// ------------------------------------------------------------------ AttachmentList rendering

test('AttachmentList renders distinct icons for spreadsheets, office docs, archives, and images', async () => {
  const html = await renderUi(
    h(AttachmentList, {
      attachments: [
        { name: 'budget.xlsx', kind: 'file', url: '/uploads/budget.xlsx', bytes: 2048 },
        { name: 'metrics.csv', kind: 'text', url: '/uploads/metrics.csv', bytes: 512 },
        { name: 'sheet.ods', kind: 'file', url: '/uploads/sheet.ods', bytes: 1024 },
        { name: 'proposal.docx', kind: 'file', url: '/uploads/proposal.docx', bytes: 4096 },
        { name: 'slides.pptx', kind: 'file', url: '/uploads/slides.pptx', bytes: 8192 },
        { name: 'notes.rtf', kind: 'file', url: '/uploads/notes.rtf', bytes: 300 },
        { name: 'book.epub', kind: 'file', url: '/uploads/book.epub', bytes: 10240 },
        { name: 'archive.rar', kind: 'file', url: '/uploads/archive.rar', bytes: 4096 },
        { name: 'logs.bz2', kind: 'file', url: '/uploads/logs.bz2', bytes: 4096 },
        { name: 'pkg.xz', kind: 'file', url: '/uploads/pkg.xz', bytes: 4096 },
        { name: 'data.parquet', kind: 'file', url: '/uploads/data.parquet', bytes: 4096 },
        { name: 'photo.jpg', kind: 'image', url: '/uploads/photo.jpg', bytes: 1024 },
      ],
    }),
  );

  assert.equal((html.match(/lucide-file-spreadsheet/g) ?? []).length, 3, 'xlsx, csv, ods -> FileSpreadsheet');
  assert.equal((html.match(/lucide-file-text/g) ?? []).length, 4, 'docx, pptx, rtf, epub -> FileText');
  assert.equal((html.match(/lucide-file-archive/g) ?? []).length, 3, 'rar, bz2, xz -> FileArchive');
  assert.match(html, /lucide-file(?![a-z-])/, 'parquet -> generic File icon');
  assert.match(html, /<img[^>]+src="\/uploads\/photo\.jpg"/, 'image attachment renders thumbnail');
});
