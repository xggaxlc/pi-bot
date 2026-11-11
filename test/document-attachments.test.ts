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
  modelContent,
  storeAttachments,
  uploadContentType,
} = await import('../src/attachments.js');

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

test('document exceeding 30MB is rejected with informative error', async () => {
  // Create a buffer just over 30MB
  const oversizedBytes = Buffer.alloc(MAX_DOCUMENT_BYTES + 1024);

  await assert.rejects(
    async () => {
      await storeAttachments('bot-doc-test', [
        { name: 'huge-data.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: oversizedBytes },
      ]);
    },
    (err: unknown) => {
      assert.ok(err instanceof AttachmentError);
      assert.match(err.message, /超过 30MB，请缩小后再发。/);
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

