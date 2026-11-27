import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory for this test suite.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-doc-attachments-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const {
  AttachmentError,
  MAX_DOCUMENT_BYTES,
  MAX_TEXT_BYTES,
  MAX_TOTAL_ATTACHMENTS_BYTES,
  modelContent,
  storeAttachments,
  uploadContentType,
} = await import('../src/media/inbound-attachments.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

test('PDF attachment is accepted, stored on disk, and guided in prompt', async () => {
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
  const saved = await storeAttachments('bot-doc-test', [
    { name: 'quarterly-report.pdf', mime: 'application/pdf', bytes: pdfBytes },
  ]);

  assert.equal(saved.length, 1);
  const item = saved[0];
  assert.equal(item.name, 'quarterly-report.pdf');
  assert.equal(item.kind, 'file');
  assert.equal(item.mime, 'application/pdf');
  assert.equal(item.data, undefined, 'Documents must not carry inline base64 image data');
  assert.ok(fs.existsSync(item.path), 'Stored PDF must exist on disk');
  assert.deepEqual(fs.readFileSync(item.path), pdfBytes);

  const { display, content } = modelContent('请分析该报告', saved);
  assert.equal(display, '请分析该报告');
  assert.equal(display.includes('文件：quarterly-report.pdf'), false);

  const promptText = typeof content === 'string' ? content : content[0]?.type === 'text' ? content[0].text : '';
  assert.ok(promptText.includes('PDF/PPT/Word/Excel 等各类文档在磁盘上，可使用 bash 工具配合 python3'));
  assert.ok(promptText.includes(`- 文件 quarterly-report.pdf（application/pdf`));
  assert.ok(promptText.includes(item.path));
});

test('common document and archive formats (PPTX, DOCX, XLSX, ZIP) are stored on disk', async () => {
  const pptxBytes = Buffer.from('mock-pptx-binary-payload');
  const docxBytes = Buffer.from('mock-docx-binary-payload');
  const xlsxBytes = Buffer.from('mock-xlsx-binary-payload');
  const zipBytes = Buffer.from('PK\x03\x04mock-zip-payload');

  const saved = await storeAttachments('bot-doc-test', [
    { name: 'slides.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', bytes: pptxBytes },
    { name: 'spec.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: docxBytes },
    { name: 'financials.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: xlsxBytes },
    { name: 'codebase.zip', mime: 'application/zip', bytes: zipBytes },
  ]);

  assert.equal(saved.length, 4);

  const [pptx, docx, xlsx, zip] = saved;
  assert.equal(pptx.kind, 'file');
  assert.equal(pptx.name, 'slides.pptx');
  assert.ok(fs.existsSync(pptx.path));

  assert.equal(docx.kind, 'file');
  assert.equal(docx.name, 'spec.docx');
  assert.ok(fs.existsSync(docx.path));

  assert.equal(xlsx.kind, 'file');
  assert.equal(xlsx.name, 'financials.xlsx');
  assert.ok(fs.existsSync(xlsx.path));

  assert.equal(zip.kind, 'file');
  assert.equal(zip.name, 'codebase.zip');
  assert.ok(fs.existsSync(zip.path));
});

test('document and text limits are 500MB and oversized document is rejected with informative error', async () => {
  assert.equal(MAX_DOCUMENT_BYTES, 500 * 1024 * 1024);
  assert.equal(MAX_TEXT_BYTES, 500 * 1024 * 1024);
  assert.equal(MAX_TOTAL_ATTACHMENTS_BYTES, 1024 * 1024 * 1024);

  const over1Mb = Buffer.alloc(1024 * 1024 + 1024);
  await assert.rejects(
    async () => {
      await storeAttachments(
        'bot-doc-test',
        [
          { name: 'huge-data.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: over1Mb },
        ],
        { maxDocumentBytes: 1024 * 1024 },
      );
    },
    (err: unknown) => {
      assert.ok(err instanceof AttachmentError);
      assert.match(err.message, /超过 1MB，请缩小后再发。/);
      return true;
    },
  );
});

test('uploadContentType returns accurate MIME for document extensions', () => {
  assert.equal(uploadContentType('summary.pdf'), 'application/pdf');
  assert.equal(uploadContentType('slides.pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  assert.equal(uploadContentType('slides.ppt'), 'application/vnd.ms-powerpoint');
  assert.equal(uploadContentType('document.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(uploadContentType('document.doc'), 'application/msword');
  assert.equal(uploadContentType('table.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(uploadContentType('table.xls'), 'application/vnd.ms-excel');
  assert.equal(uploadContentType('bundle.zip'), 'application/zip');
  assert.equal(uploadContentType('bundle.tar'), 'application/x-tar');
  assert.equal(uploadContentType('bundle.gz'), 'application/gzip');
  assert.equal(uploadContentType('bundle.7z'), 'application/x-7z-compressed');
  assert.equal(uploadContentType('image.png'), 'image/png');
  assert.equal(uploadContentType('notes.txt'), 'text/plain; charset=utf-8');
});

test('unsupported binary formats are rejected with informative message', async () => {
  const binaryBytes = Buffer.from('\x7fELF\x02\x01\x01');

  await assert.rejects(
    async () => {
      await storeAttachments('bot-doc-test', [
        { name: 'unknown-binary.exe', mime: 'application/x-msdownload', bytes: binaryBytes },
      ]);
    },
    (err: unknown) => {
      assert.ok(err instanceof AttachmentError);
      assert.match(err.message, /不支持「unknown-binary.exe」/);
      assert.match(err.message, /PDF、PPT、Word、Excel、压缩包/);
      return true;
    },
  );
});
import { importWeb } from './helpers/web.js';

test('FILE_ACCEPT is set to */* to ensure mobile OS invokes system document picker', async () => {
  const { FILE_ACCEPT } = await importWeb('lib/attachments');
  assert.equal(FILE_ACCEPT, '*/*');
});

test('expanded document, archive, email, and database extensions are accepted and served with accurate MIME', async () => {
  const samples = [
    { name: 'memo.rtf', mime: 'text/rtf', expectedMime: 'application/rtf', payload: Buffer.from('{\\rtf1\\ansi hello}') },
    { name: 'report.odt', mime: 'application/octet-stream', expectedMime: 'application/vnd.oasis.opendocument.text', payload: Buffer.from('PK\x03\x04odt') },
    { name: 'sheet.ods', mime: '', expectedMime: 'application/vnd.oasis.opendocument.spreadsheet', payload: Buffer.from('PK\x03\x04ods') },
    { name: 'deck.odp', mime: '', expectedMime: 'application/vnd.oasis.opendocument.presentation', payload: Buffer.from('PK\x03\x04odp') },
    { name: 'book.epub', mime: '', expectedMime: 'application/epub+zip', payload: Buffer.from('PK\x03\x04epub') },
    { name: 'pack.rar', mime: '', expectedMime: 'application/vnd.rar', payload: Buffer.from('Rar!\x1a\x07\x00') },
    { name: 'logs.bz2', mime: '', expectedMime: 'application/x-bzip2', payload: Buffer.from('BZh91AY&SY') },
    { name: 'dump.xz', mime: '', expectedMime: 'application/x-xz', payload: Buffer.from('\xfd7zXZ\x00') },
    { name: 'thread.eml', mime: 'message/rfc822', expectedMime: 'message/rfc822', payload: Buffer.from('From: a@example.com\r\nSubject: Hi\r\n\r\nBody') },
    { name: 'app.sqlite', mime: '', expectedMime: 'application/vnd.sqlite3', payload: Buffer.from('SQLite format 3\x00') },
    { name: 'cache.db', mime: '', expectedMime: 'application/vnd.sqlite3', payload: Buffer.from('SQLite format 3\x00') },
    { name: 'events.parquet', mime: '', expectedMime: 'application/vnd.apache.parquet', payload: Buffer.from('PAR1\x00\x01') },
  ];

  // MAX_ATTACHMENTS is 8 per call, so store in two batches.
  const firstBatch = await storeAttachments('bot-doc-test', samples.slice(0, 8).map(({ name, mime, payload }) => ({ name, mime, bytes: payload })));
  const secondBatch = await storeAttachments('bot-doc-test', samples.slice(8).map(({ name, mime, payload }) => ({ name, mime, bytes: payload })));
  const allSaved = [...firstBatch, ...secondBatch];

  assert.equal(allSaved.length, samples.length);
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    const item = allSaved[i]!;
    assert.equal(item.kind, 'file', `${sample.name} must be classified as file`);
    assert.equal(item.mime, sample.expectedMime);
    assert.equal(uploadContentType(item.storedName), sample.expectedMime);
  }
});

test('SVG attachments are stored as text (not inline raster image) and served as text/plain', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  const saved = await storeAttachments('bot-doc-test', [
    { name: 'diagram.svg', mime: 'image/svg+xml', bytes: svg },
  ]);

  assert.equal(saved.length, 1);
  assert.equal(saved[0].kind, 'text');
  assert.equal(saved[0].data, undefined);
  assert.equal(uploadContentType(saved[0].storedName), 'text/plain; charset=utf-8');
});

test('UTF-8 files with unknown extensions or no extension (Dockerfile, Makefile, .conf, .proto, .nix) classify as text', async () => {
  const saved = await storeAttachments('bot-doc-test', [
    { name: 'Dockerfile', mime: 'application/octet-stream', bytes: Buffer.from('FROM node:24-alpine\nRUN echo ok\n') },
    { name: 'Makefile', mime: '', bytes: Buffer.from('all:\n\techo building\n') },
    { name: 'nginx.conf', mime: '', bytes: Buffer.from('server { listen 80; }\n') },
    { name: 'service.proto', mime: 'application/octet-stream', bytes: Buffer.from('syntax = "proto3";\nmessage Ping {}\n') },
    { name: 'flake.nix', mime: '', bytes: Buffer.from('{ description = "env"; }\n') },
  ]);

  assert.equal(saved.length, 5);
  for (const item of saved) {
    assert.equal(item.kind, 'text', `${item.name} should classify as text`);
    assert.equal(item.mime, 'text/plain');
    assert.equal(item.data, undefined);
  }
  assert.ok(saved[0].storedName.endsWith('.txt'));
  assert.ok(saved[2].storedName.endsWith('.conf'));
  assert.ok(saved[3].storedName.endsWith('.proto'));
  assert.ok(saved[4].storedName.endsWith('.nix'));

  // Non-UTF-8 binary payload with unknown extension must still be rejected.
  await assert.rejects(
    () => storeAttachments('bot-doc-test', [{ name: 'blob.dat', mime: '', bytes: Buffer.from([0xff, 0xfe, 0x00, 0x01]) }]),
    (err: unknown) => err instanceof AttachmentError && /不支持「blob.dat」/.test(err.message),
  );
});

test('guide text hints read and pdftoppm for scanned PDFs', async () => {
  const { ATTACHMENT_GUIDE_TEXT } = await import('../src/media/inbound-attachments.js');
  assert.ok(ATTACHMENT_GUIDE_TEXT.includes('read'));
  assert.ok(ATTACHMENT_GUIDE_TEXT.includes('pdftoppm'));
});


test('empty attachment file is rejected with copy guiding user to copy to local first', async () => {
  await assert.rejects(
    () =>
      storeAttachments('bot-doc-test', [
        {
          name: 'empty.docx',
          mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          bytes: Buffer.alloc(0),
        },
      ]),
    (err: unknown) =>
      err instanceof AttachmentError &&
      err.message ===
        '「empty.docx」没有读到内容。如果你是从微信、邮件等应用里直接拖进来的，请先复制到本机（比如桌面），再拖一次。',
  );
});
