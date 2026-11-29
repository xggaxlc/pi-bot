import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const {
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_EDGE,
  MAX_IMAGE_INPUT_BYTES,
  MAX_TEXT_BYTES,
  MAX_MATERIALIZE_BYTES,
  MAX_TOTAL_ATTACHMENTS_BYTES,
  TEXT_PROBE_BYTES,
  EMPTY_DROP_ERROR,
  attachmentError,
  classifyAttachmentWithReadCheck,
  directoryDropError,
  emptyFileError,
  extractDroppedFiles,
  hasFileDataTransfer,
  materializeReadableFile,
  probeFileReadable,
  totalAttachmentBytesError,
  unreadableFileError,
} = await importWeb<typeof import('../web/src/lib/attachments.js')>('lib/attachments');

const { prepareAttachments } = await importWeb<typeof import('../web/src/lib/prepareAttachments.js')>(
  'lib/prepareAttachments',
);

// ------------------------------------------------------------------ readability, materialization & drop extraction

test('materializeReadableFile snapshots readable files into memory and rejects unreadable container files', async () => {
  const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const original = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'xxxx.docx', {
    type: docxMime,
    lastModified: 1700000000000,
  });
  const okRes = await materializeReadableFile(original);
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.notEqual(okRes.file, original, 'returns an independent in-memory File snapshot');
    assert.equal(okRes.file.name, 'xxxx.docx');
    assert.equal(okRes.file.type, docxMime);
    assert.equal(okRes.file.lastModified, 1700000000000);
    assert.deepEqual(new Uint8Array(await okRes.file.arrayBuffer()), new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
  }

  // Simulate macOS ~/Library/Containers/com.tencent.xinWeChat/... TCC / NotReadableError
  const blockedFile = {
    name: 'xxxx.docx',
    type: docxMime,
    size: 4096,
    lastModified: 1700000000000,
    async arrayBuffer() {
      throw new DOMException('The requested file could not be read', 'NotReadableError');
    },
  } as unknown as File;
  const blockedRes = await materializeReadableFile(blockedFile);
  assert.equal(blockedRes.ok, false);
  if (!blockedRes.ok) {
    assert.equal(blockedRes.error, unreadableFileError('xxxx.docx'));
    assert.match(blockedRes.error, /无法读取/);
    assert.match(blockedRes.error, /桌面|下载目录/);
    assert.match(blockedRes.error, /「\+」/);
  }

  // Metadata reports non-zero size, yet OS returns 0 bytes on read
  const ghostFile = {
    name: 'ghost.docx',
    type: docxMime,
    size: 2048,
    lastModified: 1700000000000,
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  } as unknown as File;
  const ghostRes = await materializeReadableFile(ghostFile);
  assert.equal(ghostRes.ok, false);
  if (!ghostRes.ok) {
    assert.equal(ghostRes.error, unreadableFileError('ghost.docx'));
  }
});

test('probeFileReadable and classifyAttachmentWithReadCheck surface read failures instead of misreporting format', async () => {
  const blockedUnknown = {
    name: 'Dockerfile',
    type: '',
    size: 256,
    lastModified: 1700000000000,
    async arrayBuffer() {
      throw new DOMException('Permission denied', 'NotReadableError');
    },
  } as unknown as File;
  const classified = await classifyAttachmentWithReadCheck(blockedUnknown);
  assert.equal(classified.kind, null);
  assert.equal(classified.readError, unreadableFileError('Dockerfile'));

  const blockedLargeImage = {
    name: 'scan.png',
    type: 'image/png',
    size: MAX_DOCUMENT_BYTES + 1024,
    slice() {
      return {
        async arrayBuffer() {
          throw new DOMException('Permission denied', 'NotReadableError');
        },
      };
    },
  } as unknown as File;
  assert.equal(await probeFileReadable(blockedLargeImage), unreadableFileError('scan.png'));

  const readableText = new File(['FROM node:24\n'], 'Dockerfile', { type: '' });
  const okClassified = await classifyAttachmentWithReadCheck(readableText);
  assert.equal(okClassified.kind, 'text');
  assert.equal(okClassified.readError, undefined);
  assert.ok(okClassified.materialized instanceof File);
});

test('hasFileDataTransfer and extractDroppedFiles handle empty drops, directories, and regular files', () => {
  assert.equal(hasFileDataTransfer(null), false);
  assert.equal(hasFileDataTransfer({ types: ['text/plain'], files: [] }), false);
  assert.equal(hasFileDataTransfer({ types: ['Files'], files: [] }), true);

  // Empty file list even though types had Files (e.g. WeChat / sandboxed container promise)
  const emptyRes = extractDroppedFiles({ types: ['Files'], files: [], items: [] });
  assert.equal(emptyRes.hasFileTransfer, true);
  assert.equal(emptyRes.files.length, 0);
  assert.equal(emptyRes.directories.length, 0);
  assert.match(EMPTY_DROP_ERROR, /没有读到拖入的文件/);

  // Directory drop via webkitGetAsEntry
  const dirRes = extractDroppedFiles({
    types: ['Files'],
    files: [new File([], '2026-11')],
    items: [
      {
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: true, name: '2026-11' }),
        getAsFile: () => new File([], '2026-11'),
      },
    ],
  });
  assert.equal(dirRes.files.length, 0);
  assert.deepEqual(dirRes.directories, ['2026-11']);
  assert.match(directoryDropError('2026-11'), /不支持直接发送文件夹「2026-11」/);

  // Regular file drop fallback to dataTransfer.files
  const doc = new File(['abc'], 'xxxx.docx');
  const fileRes = extractDroppedFiles({ types: ['Files'], files: [doc] });
  assert.equal(fileRes.hasFileTransfer, true);
  assert.equal(fileRes.files.length, 1);
  assert.equal(fileRes.files[0], doc);
});

test('attachments exports correct constants and message builders', () => {
  assert.equal(MAX_IMAGE_EDGE, 1568);
  assert.equal(MAX_IMAGE_INPUT_BYTES, 20 * 1024 * 1024);
  assert.equal(MAX_TEXT_BYTES, 500 * 1024 * 1024);
  assert.equal(MAX_DOCUMENT_BYTES, 500 * 1024 * 1024);
  assert.equal(MAX_MATERIALIZE_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_TOTAL_ATTACHMENTS_BYTES, 1024 * 1024 * 1024);
  assert.match(emptyFileError('foo.txt'), /没有读到内容/);
  assert.match(totalAttachmentBytesError('foo.txt'), /不能超过 1GB/);
});

test('classifyAttachmentWithReadCheck probes large unknown-extension text files via 64KB slice without reading full file', async () => {
  let fullRead = false;
  let slicedEnd = 0;
  // Build a 64KB chunk ending with a 3-byte UTF-8 Chinese char cut after byte 1 at the 64KB boundary.
  const probeBuf = Buffer.alloc(TEXT_PROBE_BYTES, 0x61); // 'a'
  const ch = Buffer.from('中', 'utf8'); // 3 bytes: E4 B8 AD
  probeBuf[TEXT_PROBE_BYTES - 1] = ch[0]!; // cut mid-character at 64KB edge!

  const hugeUnknownText = {
    name: 'server.customlog',
    type: '',
    size: 50 * 1024 * 1024,
    slice(start: number, end: number) {
      slicedEnd = end;
      return {
        async arrayBuffer() {
          const out = probeBuf.subarray(start, end);
          return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
        },
      };
    },
    async arrayBuffer() {
      fullRead = true;
      return new ArrayBuffer(0);
    },
  } as unknown as File;

  const res = await classifyAttachmentWithReadCheck(hugeUnknownText);
  assert.equal(res.kind, 'text');
  assert.equal(res.materialized, undefined);
  assert.equal(slicedEnd, TEXT_PROBE_BYTES);
  assert.equal(fullRead, false);
});

test('Composer and ChatInputBar integrate readability check and drop rejection handling', () => {
  const composerSrc = readWebSource('features/chat/Composer.tsx');
  assert.ok(composerSrc.includes('extractDroppedFiles'));
  assert.ok(composerSrc.includes('hasFileDataTransfer'));
  assert.ok(composerSrc.includes('onDropRejected'));

  const inputBarSrc = readWebSource('features/chat/ChatInputBar.tsx');
  assert.ok(inputBarSrc.includes('classifyAttachmentWithReadCheck'));
  assert.ok(inputBarSrc.includes('materializeReadableFile'));
  assert.ok(inputBarSrc.includes('probeFileReadable'));
  assert.ok(inputBarSrc.includes('onDropRejected'));
  assert.ok(inputBarSrc.includes('prepareAttachments'));
});
test('P1: 空壳且无扩展名的微信截图文件给出可操作提示，绝不误判为不支持格式', async () => {
  const ghostWechatScreenshot = {
    name: '截图 2026-11-17 下午2.15.30',
    type: '',
    size: 0,
    lastModified: 1700000000000,
    async arrayBuffer() {
      throw new DOMException('The requested file could not be read', 'NotReadableError');
    },
  } as unknown as File;

  // 1. classifyAttachmentWithReadCheck 阶段
  const classified = await classifyAttachmentWithReadCheck(ghostWechatScreenshot);
  assert.equal(classified.kind, null);
  assert.ok(classified.readError, '空壳截图应直接返回 readError');
  assert.match(classified.readError, /没有读到内容|复制到桌面/);
  assert.doesNotMatch(classified.readError, /不支持/);

  // 2. attachmentError 阶段
  const directError = attachmentError(ghostWechatScreenshot, null);
  assert.ok(directError);
  assert.match(directError, /没有读到内容|复制到桌面/);
  assert.doesNotMatch(directError, /不支持/);

  // 3. prepareAttachments 阶段端到端校验
  const prepRes = await prepareAttachments([ghostWechatScreenshot]);
  assert.equal(prepRes.prepared.length, 0);
  assert.match(prepRes.errorMessage, /没有读到内容|复制到桌面/);
  assert.doesNotMatch(prepRes.errorMessage, /不支持/);
});

test('P2: prepareAttachments 纯逻辑覆盖被拒、跳过、入列与数量上限行为', async () => {
  const ghostFile = {
    name: '截图 2026-11-17 下午2.15.30',
    type: '',
    size: 0,
    async arrayBuffer() {
      throw new DOMException('Not readable', 'NotReadableError');
    },
  } as unknown as File;

  const validTextFile = new File(['hello world'], 'notes.txt', { type: 'text/plain' });

  const unsupportedBinary = new File([new Uint8Array([0x00, 0x01, 0x02])], 'unknown.xyz', {
    type: 'application/octet-stream',
  });

  const oversizedDoc = {
    name: 'big.pdf',
    type: 'application/pdf',
    size: 510 * 1024 * 1024,
    slice: () => ({ arrayBuffer: async () => new ArrayBuffer(64) }),
    arrayBuffer: async () => new ArrayBuffer(64),
  } as unknown as File;

  const validMdFile = new File(['# Documentation'], 'doc.md', { type: 'text/markdown' });

  // 微信沙盒中受权限保护的非空文件（size > 0，嗅探可读性时抛 NotReadableError）
  const blockedContainerFile = {
    name: 'secret.conf',
    type: '',
    size: 1024,
    async arrayBuffer() {
      throw new DOMException('The file could not be read', 'NotReadableError');
    },
  } as unknown as File;

  const mixedRes = await prepareAttachments(
    [ghostFile, validTextFile, unsupportedBinary, oversizedDoc, validMdFile, blockedContainerFile],
    {
      directories: ['some-dir'],
    },
  );

  assert.equal(mixedRes.prepared.length, 2);
  assert.equal(mixedRes.prepared[0].file.name, 'notes.txt');
  assert.equal(mixedRes.prepared[1].file.name, 'doc.md');

  assert.match(mixedRes.errorMessage, /不支持直接发送文件夹「some-dir」/);
  assert.match(mixedRes.errorMessage, /「截图 2026-11-17 下午2.15.30」没有读到内容/);
  assert.match(mixedRes.errorMessage, /不支持「unknown.xyz」/);
  assert.match(mixedRes.errorMessage, /「big.pdf」超过 500MB/);
  assert.match(mixedRes.errorMessage, /「secret\.conf」无法读取/);
  assert.doesNotMatch(mixedRes.errorMessage, /不支持「secret\.conf」/);

  // 数量上限截断测试（MAX_ATTACHMENTS = 8）
  const existingFiles = Array.from({ length: 7 }, (_, i) => new File(['ok'], `exist-${i}.txt`, { type: 'text/plain' }));
  const incomingFiles = [
    new File(['1'], 'inc-1.txt', { type: 'text/plain' }),
    new File(['2'], 'inc-2.txt', { type: 'text/plain' }),
    new File(['3'], 'inc-3.txt', { type: 'text/plain' }),
  ];
  const capRes = await prepareAttachments(incomingFiles, { existingFiles });
  assert.equal(capRes.prepared.length, 1, '7 + 3 只能成功入列 1 个，达到 8 个上限');
  assert.match(capRes.errorMessage, /一次最多 8 个文件。/);

  const fullFiles = Array.from({ length: 8 }, (_, i) => new File(['ok'], `exist-${i}.txt`, { type: 'text/plain' }));
  const blockedCapRes = await prepareAttachments([new File(['1'], 'inc-1.txt', { type: 'text/plain' })], {
    existingFiles: fullFiles,
  });
  assert.equal(blockedCapRes.prepared.length, 0);
  assert.match(blockedCapRes.errorMessage, /一次最多 8 个文件。/);
});

test('P3: 大文件内存快照降级为切片探测，待发附件总量 1GB 上限精确控制', async () => {
  let arrayBufferCalled = false;
  let sliceCalled = false;
  const largeFile = {
    name: 'big-data.pdf',
    type: 'application/pdf',
    size: 10 * 1024 * 1024,
    slice(start: number, end: number) {
      sliceCalled = true;
      return {
        async arrayBuffer() {
          return new Uint8Array(Math.max(0, end - start)).buffer;
        },
      };
    },
    async arrayBuffer() {
      arrayBufferCalled = true;
      return new ArrayBuffer(10 * 1024 * 1024);
    },
  } as unknown as File;

  const matRes = await materializeReadableFile(largeFile);
  assert.equal(matRes.ok, true);
  assert.equal(sliceCalled, true, '应执行 slice(0, 64) 探查');
  assert.equal(arrayBufferCalled, false, '大于 8MB 的大文件绝不能全量读取 arrayBuffer');

  const unreadableLargeFile = {
    name: 'blocked-big.pdf',
    type: 'application/pdf',
    size: 10 * 1024 * 1024,
    slice() {
      return {
        async arrayBuffer() {
          throw new DOMException('Permission denied', 'NotReadableError');
        },
      };
    },
    async arrayBuffer() {
      throw new DOMException('Permission denied', 'NotReadableError');
    },
  } as unknown as File;
  const unreadableMatRes = await materializeReadableFile(unreadableLargeFile);
  assert.equal(unreadableMatRes.ok, false);
  if (!unreadableMatRes.ok) {
    assert.match(unreadableMatRes.error, /无法读取/);
  }

  // 构造已有 600MB（2×300MB，单文件不超过 500MB），新进 424MB，合计刚好 1024MB = 1GB
  const existing600MB = [
    {
      name: 'exist-1.pdf',
      type: 'application/pdf',
      size: 300 * 1024 * 1024,
    } as unknown as File,
    {
      name: 'exist-2.pdf',
      type: 'application/pdf',
      size: 300 * 1024 * 1024,
    } as unknown as File,
  ];
  const incoming424MB = {
    name: 'incoming-424.pdf',
    type: 'application/pdf',
    size: 424 * 1024 * 1024,
    slice: () => ({ arrayBuffer: async () => new ArrayBuffer(64) }),
    arrayBuffer: async () => new ArrayBuffer(64),
  } as unknown as File;

  const exactRes = await prepareAttachments([incoming424MB], { existingFiles: existing600MB });
  assert.equal(exactRes.prepared.length, 1, '刚好等于 1GB 上限时应成功入列');
  assert.equal(exactRes.notices.length, 0);

  // 新进 425MB（600MB + 425MB = 1025MB > 1GB），单文件未超 500MB 但总量超限
  const incoming425MB = {
    name: 'incoming-overflow.pdf',
    type: 'application/pdf',
    size: 425 * 1024 * 1024,
    slice: () => ({ arrayBuffer: async () => new ArrayBuffer(64) }),
    arrayBuffer: async () => new ArrayBuffer(64),
  } as unknown as File;

  const overflowRes = await prepareAttachments([incoming425MB], { existingFiles: existing600MB });
  assert.equal(overflowRes.prepared.length, 0, '超出总量上限的文件不能入列');
  assert.match(overflowRes.errorMessage, /全部待发文件总计不能超过 1GB/);
  assert.match(overflowRes.errorMessage, /incoming-overflow\.pdf/);
});

test('DataTab distinguishes archive_cap vs quota omission reasons clearly', async () => {
  const { DataTab } = await importWeb<typeof import('../web/src/features/settings/modal/DataTab.js')>(
    'features/settings/modal/DataTab',
  );
  const baseProps = {
    specs: [],
    drafts: {},
    disabled: false,
    onDraftChange: () => undefined,
    uploadsUsage: null,
    uploadsUsageError: '',
    onReloadUploadsUsage: () => undefined,
    backupError: '',
    trash: null,
    trashError: '',
    restoring: '',
    onReloadMaintenance: () => undefined,
    onRestoreFromTrash: () => undefined,
    bots: [],
  };

  const capHtml = await renderUi(
    h(DataTab, {
      ...baseProps,
      backupState: {
        at: 1_700_000_000_000,
        ok: true,
        attemptAt: 1_700_000_000_000,
        includesUploads: false,
        uploadsOmittedReason: 'archive_cap',
        note: null,
        retention: { keep: 7, keepDays: 7 },
      },
    }),
  );
  assert.match(capHtml, /超过 2GB 归档上限/);
  assert.match(capHtml, /没有其他备份/);
  assert.doesNotMatch(capHtml, /已超配额/);

  const quotaHtml = await renderUi(
    h(DataTab, {
      ...baseProps,
      backupState: {
        at: 1_700_000_000_000,
        ok: true,
        attemptAt: 1_700_000_000_000,
        includesUploads: false,
        uploadsOmittedReason: 'quota',
        note: null,
        retention: { keep: 7, keepDays: 7 },
      },
    }),
  );
  assert.match(quotaHtml, /已超配额/);
});


