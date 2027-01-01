import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const {
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_EDGE,
  MAX_IMAGE_INPUT_BYTES,
  MAX_TEXT_BYTES,
  MAX_MATERIALIZE_BYTES,
  MAX_TOTAL_ATTACHMENTS_BYTES,
  TEXT_PROBE_BYTES,
  EMPTY_DROP_ERROR,
  attachmentDownloadHref,
  attachmentError,
  canBrowserPreviewImage,
  classifyAttachmentWithReadCheck,
  classifyFile,
  classifyFileWithSniff,
  directoryDropError,
  emptyFileError,
  extractDroppedFiles,
  extractPastedFiles,
  hasFileDataTransfer,
  isDirectDownloadable,
  isServerTranscodedImage,
  materializeReadableFile,
  probeFileReadable,
  totalAttachmentBytesError,
  unreadableFileError,
} = await importWeb<typeof import('../web/src/lib/attachments.js')>('lib/attachments');

const { prepareAttachments } = await importWeb<typeof import('../web/src/features/chat/lib/prepareAttachments.js')>(
  'features/chat/lib/prepareAttachments',
);

const { shrinkImage } = await importWeb<typeof import('../web/src/features/chat/lib/imageShrink.js')>('features/chat/lib/imageShrink');
const { AttachmentList } = await importWeb<typeof import('../web/src/features/chat/AttachmentList.js')>(
  'features/chat/AttachmentList',
);
const { ImageLightbox } = await importWeb<typeof import('../web/src/features/dialogs/ImageLightbox.js')>(
  'features/dialogs/ImageLightbox',
);
const {
  FilePreviewDialog,
  MAX_PREVIEW_BYTES,
  formatJsonPreview,
  previewKindFor,
  readPreviewTextWithLimit,
  wrapSvgDocument,
} = await importWeb<typeof import('../web/src/features/chat/FilePreviewDialog.js')>(
  'features/chat/FilePreviewDialog',
);
const { IFRAME_SANDBOX_CSP, PREVIEW_HTML_CSP, buildPreviewHtmlSrcdoc } = await importWeb<
  typeof import('../web/src/features/chat/lib/sandboxedIframe.js')
>('features/chat/lib/sandboxedIframe');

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

test('attachmentError enforces 20MB limit for server-transcoded images and 3.4MB for inline images', () => {
  const fiveMb = 5 * 1024 * 1024;
  const twentyOneMb = 21 * 1024 * 1024;

  for (const name of ['photo.heic', 'photo.heif', 'scan.bmp', 'scan.tiff', 'scan.tif', 'pic.avif']) {
    const f5 = sizedFile(name, '', fiveMb);
    assert.equal(isServerTranscodedImage(f5), true, `${name} should be server-transcoded`);
    assert.equal(attachmentError(f5, 'image'), null, `${name} at 5MB should pass client check`);

    const f21 = sizedFile(name, '', twentyOneMb);
    const err = attachmentError(f21, 'image');
    assert.ok(err, `${name} at 21MB should be rejected`);
    assert.match(err, /超过 20MB/);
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

  assert.equal(attachmentError(new File([], 'empty.txt'), 'text'), '「empty.txt」没有读到内容。如果你是从微信、邮件等应用里直接拖进来的，请先复制到本机（比如桌面），再拖一次。');

  const okDoc = sizedFile('archive.rar', '', MAX_DOCUMENT_BYTES);
  assert.equal(attachmentError(okDoc, 'file'), null);
  const bigDoc = sizedFile('archive.rar', '', MAX_DOCUMENT_BYTES + 1);
  assert.match(attachmentError(bigDoc, 'file') ?? '', /超过 500MB/);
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

// ------------------------------------------------------------------ FilePreviewDialog & previewKindFor

test('previewKindFor classifies html, svg, markdown, video, json, text extensions and rejects binaries', () => {
  assert.equal(previewKindFor('report.html'), 'html');
  assert.equal(previewKindFor('REPORT.HTM'), 'html');
  assert.equal(previewKindFor('chart.svg'), 'svg');
  assert.equal(previewKindFor('README.md'), 'markdown');
  assert.equal(previewKindFor('guide.MARKDOWN'), 'markdown');
  assert.equal(previewKindFor('nested/dir/data.json'), 'json');

  for (const name of ['demo.mp4', 'clip.m4v', 'screen.MOV', 'capture.webm', 'movie.mkv', 'sample.ogv', 'old.avi']) {
    assert.equal(previewKindFor(name), 'video', `${name} -> video`);
  }

  for (const name of ['app.ts', 'notes.txt', 'config.yaml', 'query.sql', '.env']) {
    assert.equal(previewKindFor(name), 'text', `${name} -> text`);
  }

  for (const name of ['archive.zip', 'proposal.docx', 'deck.pdf', 'photo.png', 'Makefile', 'broken.']) {
    assert.equal(previewKindFor(name), null, `${name} -> null`);
  }
});

test('AttachmentList renders download link and preview button only for previewable attachments with url', async () => {
  const html = await renderUi(
    h(AttachmentList, {
      attachments: [
        { name: 'page.html', kind: 'text', url: '/uploads/page.html', bytes: 1200 },
        { name: 'icon.svg', kind: 'text', url: '/uploads/icon.svg', bytes: 500 },
        { name: 'data.json', kind: 'text', url: '/uploads/data.json', bytes: 300 },
        { name: 'archive.zip', kind: 'file', url: '/uploads/archive.zip', bytes: 2048 },
        { name: 'spec.docx', kind: 'file', url: '/uploads/spec.docx', bytes: 4096 },
        { name: 'missing-url.html', kind: 'text', bytes: 100 },
      ],
    }),
  );

  for (const name of ['page.html', 'icon.svg', 'data.json', 'archive.zip', 'spec.docx']) {
    assert.match(html, new RegExp(`data-attachment-file="${name.replace('.', '\\.')}"`), `${name} has download link`);
  }

  assert.match(html, /data-attachment-preview="page\.html"/);
  assert.match(html, /data-attachment-preview="icon\.svg"/);
  assert.match(html, /data-attachment-preview="data\.json"/);

  assert.doesNotMatch(html, /data-attachment-preview="archive\.zip"/);
  assert.doesNotMatch(html, /data-attachment-preview="spec\.docx"/);
  assert.doesNotMatch(html, /data-attachment-preview="missing-url\.html"/);

  // .html and .svg both use FileCode2
  assert.ok((html.match(/lucide-file-code/g) ?? []).length >= 2, 'html and svg use FileCode2');
});

test('AttachmentList bot variant highlights file deliverables and places delete button inline without floating corner overlap', async () => {
  const botHtml = await renderUi(
    h(AttachmentList, {
      variant: 'bot',
      entryId: 'e-1',
      conversationId: 'conv-1',
      deletable: true,
      attachments: [
        { name: 'fox_snow_5s.zip', kind: 'file', url: '/api/bots/b1/uploads/abc.zip', bytes: 1258291 },
        { name: 'report.html', kind: 'text', url: '/api/bots/b1/uploads/rep.html', bytes: 2048 },
      ],
    }),
  );

  assert.match(botHtml, /data-attachment-variant="bot"/);
  assert.match(botHtml, /border-l-\[var\(--accent-brand\)\]/, 'bot 附件卡带左侧主题强调条');
  assert.match(botHtml, /bg-amber-500\/15/, '压缩包使用琥珀色图标徽章');
  assert.match(botHtml, /bg-sky-500\/15/, '代码/HTML 使用天蓝色图标徽章');
  assert.match(botHtml, /ZIP · 1\.2 MB/, '展示大写格式标签与大小');
  assert.match(botHtml, /data-attachment-delete="0"/, '保留删除按钮');
  assert.equal(botHtml.includes('-right-1.5 -top-1.5'), false, '文件卡删除按钮不再悬浮压在右上角边框上');

  const defaultHtml = await renderUi(
    h(AttachmentList, {
      attachments: [{ name: 'notes.txt', kind: 'text', url: '/uploads/notes.txt', bytes: 512 }],
    }),
  );
  assert.match(defaultHtml, /data-attachment-variant="default"/);
  assert.equal(defaultHtml.includes('border-l-[var(--accent-brand)]'), false, '普通附件不使用 bot 强调条');
});

// ------------------------------------------------------------------ 附件卡可读性 / 可达性（PR #451 事后审）

/** sRGB 8-bit → WCAG 相对亮度。 */
function relativeLuminance([r, g, b]: readonly [number, number, number]): number {
  const channel = (value: number): number => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** 半透明前景压到不透明底色上的实际像素值（附件卡的胶囊背景都是 rgba 令牌）。 */
function composite(
  fg: readonly [number, number, number],
  alpha: number,
  bg: readonly [number, number, number],
): [number, number, number] {
  return [0, 1, 2].map((i) => Math.round(fg[i]! * alpha + bg[i]! * (1 - alpha))) as [number, number, number];
}

const BRAND_FILL_LIGHT: [number, number, number] = [4, 120, 87]; // --accent-brand-fill 亮色 #047857
const BRAND_FG_LIGHT: [number, number, number] = [255, 255, 255]; // --accent-brand-fg 亮色 #ffffff
const BRAND_FILL_DARK: [number, number, number] = [16, 185, 129]; // --accent-brand-fill 暗色 #10b981
const BRAND_FG_DARK: [number, number, number] = [5, 27, 17]; // --accent-brand-fg 暗色 #051b11
const BRAND_LIGHT: [number, number, number] = [5, 150, 105]; // --accent-brand 亮色 #059669
const BRAND_DARK: [number, number, number] = [16, 185, 129]; // --accent-brand 暗色 #10b981
const CARD_LIGHT: [number, number, number] = [255, 255, 255]; // --bg-elevated 亮色
const CARD_DARK: [number, number, number] = [37, 36, 33]; // --bg-elevated 暗色 #252421

test('附件卡「下载」胶囊、删除点击区与焦点环：亮色 AA 达标、窄容器不溢出、键盘可见焦点', async () => {
  const botHtml = await renderUi(
    h(AttachmentList, {
      variant: 'bot',
      entryId: 'e-1',
      conversationId: 'conv-1',
      deletable: true,
      attachments: [
        { name: 'report.csv', kind: 'text', url: '/api/bots/b1/uploads/report.csv', bytes: 2048 },
        { name: 'artifact.bin', kind: 'file', url: '/api/bots/b1/uploads/artifact.bin', bytes: 512 },
      ],
    }),
  );

  // A1 下载胶囊统一走品牌填充/前景 token，随多主题预设切换且全预设 WCAG AA >= 4.5:1。
  const downloadPillMatch = botHtml.match(
    /<span class="([^"]+)">\s*<svg[^>]*lucide-download[\s\S]*?<\/svg>\s*<span[^>]*>下载<\/span>\s*<\/span>/,
  );
  assert.ok(downloadPillMatch, '应渲染 bot 下载胶囊');
  const pillClass = downloadPillMatch[1]!;

  assert.ok(pillClass.includes('bg-[var(--accent-brand-soft)]'), '下载胶囊静置底色应使用 --accent-brand-soft');
  assert.ok(pillClass.includes('text-[var(--accent-brand-fill)]'), '下载胶囊静置前景应使用 --accent-brand-fill');
  assert.ok(
    pillClass.includes('group-hover/download:bg-[var(--accent-brand-fill)]'),
    '下载胶囊 hover 底色应使用 --accent-brand-fill',
  );
  assert.ok(
    pillClass.includes('group-hover/download:text-[var(--accent-brand-fg)]'),
    '下载胶囊 hover 前景应使用 --accent-brand-fg',
  );
  for (const forbidden of [
    'text-emerald-700',
    'dark:text-emerald-300',
    'group-hover/download:text-emerald-800',
    'dark:group-hover/download:text-emerald-200',
    'text-[var(--accent-brand)]',
    'group-hover/download:bg-[var(--accent-brand)]',
  ]) {
    assert.equal(pillClass.includes(forbidden), false, `下载胶囊不应再使用硬编码或低对比类 ${forbidden}`);
  }
  // 未知扩展名的 bot 附件图标与卡片边框也不应硬编码 emerald-500/25 或 stone-400/70
  assert.ok(
    botHtml.includes('border-[color-mix(in_srgb,var(--accent-brand)_25%,transparent)]'),
    'bot 默认附件图标使用基于 --accent-brand 的混色边框',
  );
  const unknownBotCard = botHtml.match(/<a[^>]*data-attachment-file="artifact\.bin"[\s\S]*?<\/a>/)?.[0] ?? '';
  assert.ok(unknownBotCard.length > 0, '应渲染 artifact.bin 附件卡');
  assert.equal(unknownBotCard.includes('border-emerald-500/25'), false, 'bot 默认附件图标不再硬编码 border-emerald-500/25');
  assert.equal(botHtml.includes('stone-400/70'), false, '附件卡片 hover 边框不再硬编码 stone-400/70');
  assert.ok(botHtml.includes('var(--border-subtle)'), '附件卡片边框使用 --border-subtle');
  assert.ok(botHtml.includes('var(--border-strong)'), '附件卡片 hover 边框使用 --border-strong');

  // 实测色值算的对比度（静置为 --accent-brand-fill on --accent-brand-soft@elevated，hover 为 --accent-brand-fg on --accent-brand-fill）。
  const lightRestBg = composite(BRAND_LIGHT, 0.11, CARD_LIGHT);
  const darkRestBg = composite(BRAND_DARK, 0.15, CARD_DARK);

  const lightRest = contrastRatio(BRAND_FILL_LIGHT, lightRestBg);
  const lightHover = contrastRatio(BRAND_FG_LIGHT, BRAND_FILL_LIGHT);
  const darkRest = contrastRatio(BRAND_FILL_DARK, darkRestBg);
  const darkHover = contrastRatio(BRAND_FG_DARK, BRAND_FILL_DARK);
  const previousLightRest = contrastRatio(BRAND_LIGHT, lightRestBg);
  const previousLightHover = contrastRatio(BRAND_FG_LIGHT, BRAND_LIGHT);

  assert.ok(lightRest >= 4.5, `亮色静置 ${lightRest.toFixed(2)}:1 需 ≥ 4.5`);
  assert.ok(lightHover >= 4.5, `亮色 hover ${lightHover.toFixed(2)}:1 需 ≥ 4.5`);
  assert.ok(darkRest >= 4.5, `暗色静置 ${darkRest.toFixed(2)}:1 需 ≥ 4.5`);
  assert.ok(darkHover >= 4.5, `暗色 hover ${darkHover.toFixed(2)}:1 需 ≥ 4.5`);
  // 负对照的算式基线：若直接使用 --accent-brand 当前景或 hover 底色，在亮色下确实不过线。
  assert.ok(previousLightRest < 4.5, `旧配色亮色静置 ${previousLightRest.toFixed(2)}:1 本就不达标`);
  assert.ok(previousLightHover < 4.5, `旧配色亮色 hover ${previousLightHover.toFixed(2)}:1 本就不达标`);

  // A2 窄容器：`sm:min-w-[260px]` 会压过 max-w-full，下限降到 200px。
  assert.equal(botHtml.includes('sm:min-w-[260px]'), false, '不再用 260px 的 min-width');
  assert.ok(botHtml.includes('sm:min-w-[200px]'), '窄容器下限 200px');

  // A3 删除点击区 ≥ 44px 宽：min-w-11（2.75rem）+ px-3。
  const deleteButton = /<button[^>]*data-attachment-delete="0"[^>]*>/.exec(botHtml)?.[0] ?? '';
  assert.ok(deleteButton.includes('min-w-11'), '删除按钮宽度下限 ≥ 44px');

  // A4 两处可聚焦元素都有可见焦点环（inset，否则被卡片 overflow-hidden 裁掉）。
  for (const [label, pattern] of [
    ['预览', /<button[^>]*data-attachment-preview="report\.csv"[^>]*>/],
    ['删除', /<button[^>]*data-attachment-delete="0"[^>]*>/],
  ] as const) {
    const tag = pattern.exec(botHtml)?.[0] ?? '';
    assert.ok(tag.includes('focus-visible:ring-2'), `${label}按钮要有 2px 焦点环`);
    assert.ok(tag.includes('focus-visible:ring-inset'), `${label}按钮焦点环要 inset`);
    assert.ok(tag.includes('focus-visible:ring-[var(--accent-brand)]'), `${label}按钮焦点环用主题色`);
  }
});

test('FilePreviewDialog source and SSR iframes enforce strict sandboxing without allow-same-origin', async () => {
  const source = readWebSource('features/chat/FilePreviewDialog.tsx');
  assert.equal(source.includes('allow-same-origin'), false, 'FilePreviewDialog must NEVER include allow-same-origin');

  const htmlPreview = await renderUi(
    h(FilePreviewDialog, {
      open: true,
      onOpenChange: () => {},
      attachment: { name: 'demo.html', url: '/uploads/demo.html', bytes: 64 },
      initialContent: '<h1>Hi</h1><script>window.x=1</script>',
    }),
  );
  assert.match(htmlPreview, /role="dialog"/);
  assert.match(htmlPreview, /效果预览/);
  assert.match(htmlPreview, /源码/);
  assert.match(htmlPreview, /<iframe[^>]+sandbox="allow-scripts"/);
  assert.match(htmlPreview, /<iframe[^>]+referrerPolicy="no-referrer"/i);
  assert.doesNotMatch(htmlPreview, /allow-same-origin/);
  assert.match(htmlPreview, /<a[^>]+href="\/uploads\/demo\.html"[^>]+download="demo\.html"/);

  const svgPreview = await renderUi(
    h(FilePreviewDialog, {
      open: true,
      onOpenChange: () => {},
      attachment: { name: 'diagram.svg', url: '/uploads/diagram.svg', bytes: 64 },
      initialContent: '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>',
    }),
  );
  assert.match(svgPreview, /<iframe[^>]+sandbox=""/);
  assert.doesNotMatch(svgPreview, /sandbox="allow-scripts"/);
  assert.doesNotMatch(svgPreview, /allow-same-origin/);
  assert.match(svgPreview, /<iframe[^>]+referrerPolicy="no-referrer"/i);
  assert.match(wrapSvgDocument('<svg/>'), /display:\s*flex/);

  const jsonPreview = await renderUi(
    h(FilePreviewDialog, {
      open: true,
      onOpenChange: () => {},
      attachment: { name: 'config.json', url: '/uploads/config.json', bytes: 32 },
      initialContent: '{"a":1,"b":[2,3]}',
    }),
  );
  assert.doesNotMatch(jsonPreview, /<iframe/);
  assert.match(jsonPreview, /<pre[\s>]/);
  assert.equal(formatJsonPreview('{"a":1}'), '{\n  "a": 1\n}');
  assert.equal(formatJsonPreview('{broken'), '{broken');

  const oversizedPreview = await renderUi(
    h(FilePreviewDialog, {
      open: true,
      onOpenChange: () => {},
      attachment: { name: 'huge.html', url: '/uploads/huge.html', bytes: MAX_PREVIEW_BYTES + 1 },
    }),
  );
  assert.doesNotMatch(oversizedPreview, /<iframe/);
  assert.match(oversizedPreview, /超过 1 MB/);
  assert.match(oversizedPreview, /href="\/uploads\/huge\.html"[^>]+download="huge\.html"/);
});

test('FilePreviewDialog renders Markdown attachments as formatted HTML (not raw <pre>) with source toggle', async () => {
  const md = [
    '# 发布说明',
    '',
    '这是 **重点内容** 与 `inline_code`。',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```ts',
    'const count: number = 42;',
    '```',
  ].join('\n');

  const html = await renderUi(
    h(FilePreviewDialog, {
      open: true,
      onOpenChange: () => {},
      attachment: { name: 'README.md', url: '/api/bots/b1/uploads/readme.md', bytes: 256 },
      initialContent: md,
    }),
  );

  assert.match(html, /Markdown 渲染预览/);
  assert.match(html, /效果预览/);
  assert.match(html, /源码/);
  assert.match(html, /data-markdown-preview=""/);
  assert.match(html, /<h1>发布说明<\/h1>/);
  assert.match(html, /<strong>重点内容<\/strong>/);
  assert.match(html, /<table[\s>]/);
  assert.match(html, /<th[^>]*>列A<\/th>/);
  assert.match(html, /<span class="token" style="color:#569CD6">const<\/span>/, 'Markdown 代码块带 Prism 语法高亮');
  assert.equal(html.includes('# 发布说明'), false, '默认渲染态不应直接展示原始 Markdown 井号标题');

  // Markdown 文档若以 `<think>` 开头也不应被误当成模型思考过程剥掉。
  const withThink = await renderUi(
    h(FilePreviewDialog, {
      open: true,
      onOpenChange: () => {},
      attachment: { name: 'notes.markdown', url: '/api/bots/b1/uploads/notes.markdown', bytes: 64 },
      initialContent: '<think>draft</think>\n\n## 正文',
    }),
  );
  assert.match(withThink, /<h2>正文<\/h2>/);
  assert.equal(withThink.includes('已完成深度思考'), false, 'Markdown 预览不渲染思考折叠卡');

  // Markdown 渲染必须安全过滤脚本与 javascript: 协议链接（不启用 raw HTML 执行）。
  const xssHtml = await renderUi(
    h(FilePreviewDialog, {
      open: true,
      onOpenChange: () => {},
      attachment: { name: 'untrusted.md', url: '/api/bots/b1/uploads/untrusted.md', bytes: 80 },
      initialContent: '<script>alert(1)</script>\n\n[点我](javascript:alert(1))',
    }),
  );
  assert.equal(xssHtml.includes('<script>'), false, 'Markdown 预览不得输出原生 <script> 标签');
  assert.equal(xssHtml.includes('javascript:alert'), false, 'Markdown 预览不得保留 javascript: 链接');
});

test('FilePreviewDialog and AttachmentList render video preview without hitting the 1 MB text cap', async () => {
  const videoUrl = '/api/bots/bot-1/uploads/deadbeef12345678.mp4';
  const oneGb = 1024 * 1024 * 1024;

  const dialogHtml = await renderUi(
    h(FilePreviewDialog, {
      open: true,
      onOpenChange: () => {},
      attachment: { name: '演示录屏.mp4', url: videoUrl, bytes: oneGb },
    }),
  );
  assert.match(dialogHtml, /1 GB · 视频预览/);
  assert.match(dialogHtml, /data-video-preview=""/);
  assert.match(dialogHtml, new RegExp(`<video[^>]+src="${videoUrl}"[^>]+controls[^>]*playsInline[^>]*preload="metadata"`, 'i'));
  assert.equal(dialogHtml.includes('超过 1 MB'), false, '视频走流式播放不受 1 MB 文本预览上限限制');
  assert.equal(dialogHtml.includes('复制'), false, '视频预览弹窗不展示文本复制按钮');
  assert.ok(
    dialogHtml.includes(`href="${videoUrl}?filename=${encodeURIComponent('演示录屏.mp4')}"`),
    '视频预览弹窗下载按钮带原始文件名 ?filename=',
  );

  const listHtml = await renderUi(
    h(AttachmentList, {
      variant: 'bot',
      entryId: 'e-vid',
      conversationId: 'conv-1',
      deletable: true,
      attachments: [{ name: '演示录屏.mp4', kind: 'video', url: videoUrl, bytes: oneGb }],
    }),
  );
  assert.match(listHtml, /data-attachment-video="演示录屏\.mp4"/);
  assert.match(listHtml, /data-attachment-variant="bot"/);
  assert.match(listHtml, new RegExp(`<video[^>]+src="${videoUrl}"[^>]+controls`, 'i'));
  assert.match(listHtml, /MP4 · 1 GB/);
  assert.match(listHtml, /data-attachment-preview="演示录屏\.mp4"/);
  assert.match(listHtml, /data-attachment-file="演示录屏\.mp4"/);
  assert.match(listHtml, /data-attachment-delete="0"/);

  // kind === 'text' 的纯文本文件即使扩展名像视频也不渲染成坏掉的 <video> 播放器。
  const textMisnamedHtml = await renderUi(
    h(AttachmentList, {
      attachments: [{ name: 'notes.mp4', kind: 'text', url: '/uploads/notes.mp4', bytes: 64 }],
    }),
  );
  assert.doesNotMatch(textMisnamedHtml, /<video[\s>]/);
});

test('attachmentDownloadHref and download links pass ?filename= for /api/bots/:id/uploads/:storedName', async () => {
  const storedUrl = '/api/bots/bot-1/uploads/13cf1e903d889c3223ab5808a1a4d113.docx';
  const expectedHref = `${storedUrl}?filename=${encodeURIComponent('扫码采集方案.docx')}`;

  assert.equal(attachmentDownloadHref(storedUrl, '扫码采集方案.docx'), expectedHref);
  assert.equal(attachmentDownloadHref('blob:http://localhost/123', 'photo.png'), 'blob:http://localhost/123');
  assert.equal(attachmentDownloadHref('/uploads/plain.txt', 'plain.txt'), '/uploads/plain.txt');
  assert.equal(attachmentDownloadHref(undefined, 'a.docx'), undefined);

  const listHtml = await renderUi(
    h(AttachmentList, {
      attachments: [{ name: '扫码采集方案.docx', kind: 'file', url: storedUrl, bytes: 39200 }],
    }),
  );
  assert.ok(
    listHtml.includes(`href="${expectedHref}"`),
    `AttachmentList download href should include ?filename= (got: ${listHtml})`,
  );

  const previewUrl = '/api/bots/bot-1/uploads/99aa88bb.md';
  const expectedPreviewHref = `${previewUrl}?filename=${encodeURIComponent('方案说明.md')}`;
  const dialogHtml = await renderUi(
    h(FilePreviewDialog, {
      open: true,
      onOpenChange: () => {},
      attachment: { name: '方案说明.md', url: previewUrl, bytes: 128 },
      initialContent: '# Hello',
    }),
  );
  assert.ok(
    dialogHtml.includes(`href="${expectedPreviewHref}"`),
    `FilePreviewDialog download href should include ?filename=`,
  );
});

test('AttachmentList 单图使用固定宽高缩略图 + object-cover 防溢出，多图使用九宫格固定正方形网格', async () => {
  const singleImageHtml = await renderUi(
    h(AttachmentList, {
      attachments: [{ name: 'single.png', kind: 'image', url: '/uploads/single.png' }],
    }),
  );
  const imgMatch = singleImageHtml.match(/<img[^>]+src="\/uploads\/single\.png"[^>]+class="([^"]*)"/);
  assert.ok(imgMatch, '找到单图 img 标签');
  const imgClass = imgMatch[1];
  // 单图 <img> 的 class 必须同时包含确定像素宽高（w-36 / sm:w-40）与 object-cover
  assert.match(
    imgClass,
    /w-36 h-36\s+sm:w-40 sm:h-40\s+object-cover/,
    '单图包含固定像素宽高与 object-cover',
  );
  // 必须不包含 max-w-[min(、object-contain、w-auto
  assert.equal(imgClass.includes('max-w-[min('), false, '单图 img 不含 max-w-[min(');
  assert.equal(imgClass.includes('object-contain'), false, '单图 img 不含 object-contain');
  assert.equal(imgClass.includes('w-auto'), false, '单图 img 不含 w-auto');
  assert.equal(imgClass.includes('h-auto'), false, '单图 img 不含 h-auto');
  assert.equal(imgClass.includes('max-h-'), false, '单图 img 不含 max-h-*');
  // 容器防溢出
  assert.match(singleImageHtml, /<div[^>]+class="[^"]*min-w-0\s+max-w-full[^"]*"/, '外层容器包含 min-w-0 max-w-full 防溢出');
  assert.match(singleImageHtml, /<li[^>]+class="[^"]*min-w-0\s+max-w-full[^"]*"/, 'li 容器包含 min-w-0 max-w-full');

  const multiImageHtml = await renderUi(
    h(AttachmentList, {
      attachments: [
        { name: 'img1.png', kind: 'image', url: '/uploads/img1.png' },
        { name: 'img2.png', kind: 'image', url: '/uploads/img2.png' },
      ],
    }),
  );
  assert.match(multiImageHtml, /<img[^>]+src="\/uploads\/img1\.png"[^>]+class="[^"]*w-24 h-24[^"]*object-cover[^"]*"/);
  assert.match(multiImageHtml, /<img[^>]+src="\/uploads\/img2\.png"[^>]+class="[^"]*w-24 h-24[^"]*object-cover[^"]*"/);
});

// ------------------------------------------------------------------ 移动端附件卡动作区（图标态）

/** 把 class 串切成 token，避免 `px-2` 命中 `px-2.5` 这类子串误判。 */
function classTokens(value: string): string[] {
  return value.split(/\s+/).filter(Boolean);
}

/** 取元素起始到第一个 `>`，只看开标签。 */
function openTagOf(element: string): string {
  const end = element.indexOf('>');
  return end >= 0 ? element.slice(0, end + 1) : element;
}

test('附件卡动作区移动端只显示图标：下载/预览文字标签 hidden sm:inline，桌面端文案与间距不变', async () => {
  const html = await renderUi(
    h(AttachmentList, {
      variant: 'bot',
      entryId: 'e-1',
      conversationId: 'conv-1',
      deletable: true,
      attachments: [{ name: 'PLAYBOOK.md', kind: 'text', url: '/api/bots/b1/uploads/pb.md', bytes: 39200 }],
    }),
  );

  const cardAnchor = /<a[^>]*data-attachment-file="PLAYBOOK\.md"[^>]*>[\s\S]*?<\/a>/.exec(html)?.[0] ?? '';
  assert.ok(cardAnchor, '找到文件卡下载链接');

  // 1. 下载胶囊：整行 <a> 本身就是点击区，移动端只留图标、padding 收窄；桌面端仍是 px-2.5。
  const pillClass = /<span class="([^"]*group-hover\/download[^"]*)">/.exec(cardAnchor)?.[1] ?? '';
  const pillTokens = classTokens(pillClass);
  assert.ok(pillTokens.includes('px-2'), `胶囊移动端 padding 收窄到 px-2（实际：${pillClass}）`);
  assert.ok(pillTokens.includes('sm:px-2.5'), '胶囊桌面端 padding 保持 px-2.5');

  // 2. 下载文字标签：DOM 里保留文案，移动端靠 hidden 收起、sm: 以上显示。
  const downloadLabel = /<span class="([^"]*)">下载<\/span>/.exec(cardAnchor)?.[1] ?? '';
  const downloadTokens = classTokens(downloadLabel);
  assert.ok(downloadTokens.includes('hidden'), '下载文字标签移动端隐藏');
  assert.ok(downloadTokens.includes('sm:inline'), '下载文字标签桌面端显示');

  // 3. 预览按钮：图标态点击区 ≥44px，padding 移动端 px-2.5 / 桌面端 px-3。
  const previewButton =
    /<button[^>]*data-attachment-preview="PLAYBOOK\.md"[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0] ?? '';
  assert.ok(previewButton, '找到预览按钮');
  const previewTag = openTagOf(previewButton);
  assert.ok(previewTag.includes('min-w-11'), '预览按钮图标态点击区 ≥ 44px');
  const previewTokens = classTokens(/class="([^"]*)"/.exec(previewTag)?.[1] ?? '');
  assert.ok(previewTokens.includes('px-2.5'), '预览按钮移动端 padding 收窄到 px-2.5');
  assert.ok(previewTokens.includes('sm:px-3'), '预览按钮桌面端 padding 保持 px-3');
  assert.ok(previewTokens.includes('gap-1'), '预览按钮图标与文字间距不变');

  const previewLabel = /<span class="([^"]*)">预览<\/span>/.exec(previewButton)?.[1] ?? '';
  const previewLabelTokens = classTokens(previewLabel);
  assert.ok(previewLabelTokens.includes('hidden'), '预览文字标签移动端隐藏');
  assert.ok(previewLabelTokens.includes('sm:inline'), '预览文字标签桌面端显示');

  // 4. 类型图标块与内容区间距：移动端略收，桌面端不变。
  const anchorTokens = classTokens(/class="([^"]*)"/.exec(openTagOf(cardAnchor))?.[1] ?? '');
  assert.ok(anchorTokens.includes('gap-2') && anchorTokens.includes('sm:gap-3'), '内容区移动端 gap-2 / 桌面端 gap-3');
  assert.ok(anchorTokens.includes('px-3') && anchorTokens.includes('py-2.5'), '卡片 padding 保持不变');
  assert.ok(cardAnchor.includes('h-8 w-8') && cardAnchor.includes('sm:h-9 sm:w-9'), '类型图标块移动端 32px / 桌面端 36px');

  // 5. 删除按钮本来就只有图标，移动端行为不受影响。
  const deleteTag = /<button[^>]*data-attachment-delete="0"[^>]*>/.exec(html)?.[0] ?? '';
  assert.ok(deleteTag.includes('min-w-11'), '删除按钮点击区仍 ≥ 44px');
  assert.equal(deleteTag.includes('删除<'), false, '删除按钮不带文字标签');
});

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

  // 可读性检查跟准备一起搬到 useStagedAttachments；拖放被拒的接线仍在 ChatInputBar。
  const stagedSrc = readWebSource('features/chat/useStagedAttachments.ts');
  assert.ok(stagedSrc.includes('classifyAttachmentWithReadCheck'));
  assert.ok(stagedSrc.includes('materializeReadableFile'));
  assert.ok(stagedSrc.includes('probeFileReadable'));
  assert.ok(stagedSrc.includes('prepareAttachments'));
  const inputBarSrc = readWebSource('features/chat/ChatInputBar.tsx');
  assert.ok(inputBarSrc.includes('onDropRejected'));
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
        retention: { keep: 3 },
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
        retention: { keep: 3 },
      },
    }),
  );
  assert.match(quotaHtml, /已超配额/);
});



// B1：导入端已经只收本实例 upload 路径，这里是渲染层的兜底闸门 —— 历史里已经存在的条目、旧包、
// 手改过的数据都不该能把 `javascript:` 变成一个可点链接。
test('attachmentDownloadHref：可执行 / 不可信 scheme 一律不给 href，AttachmentList 不渲染可点链接（B1）', async () => {
  for (const url of [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' \tjavascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
  ]) {
    assert.equal(attachmentDownloadHref(url, 'a.html'), undefined, `${JSON.stringify(url)} 不该拿到 href`);
  }
  // 负对照：正常下载路径与 blob 预览照旧。
  assert.equal(
    attachmentDownloadHref('/api/bots/b1/uploads/abc.png', 'a.png'),
    `/api/bots/b1/uploads/abc.png?filename=${encodeURIComponent('a.png')}`,
  );
  assert.equal(attachmentDownloadHref('blob:http://localhost/1', 'a.png'), 'blob:http://localhost/1');

  const html = await renderUi(
    h(AttachmentList, {
      attachments: [
        { name: 'evil.html', kind: 'file', url: 'javascript:alert(document.cookie)', bytes: 12 },
        { name: 'ok.png', kind: 'file', url: '/api/bots/b1/uploads/abcdef.png', bytes: 34 },
      ],
    }),
  );
  assert.ok(!html.includes('href="javascript:'), `恶意 URL 进了 href：${html}`);
  assert.ok(!html.includes('javascript:alert'), `恶意 URL 还在渲染结果里：${html}`);
  assert.ok(html.includes('evil.html'), '附件本身仍要显示（只是不可点）');
  assert.ok(html.includes('/api/bots/b1/uploads/abcdef.png?filename=ok.png'), '正常附件仍要能下载');
});

// ---------------------------------------------------------------- 下载入口：同源/跨域判断

// 浏览器会忽略跨域 http(s) 链接上的 `download`，直接在当前页打开；SSR（无 window）时只能按 URL 形态保守判断。
test('isDirectDownloadable：相对路径 / blob / 同源可下载，跨域绝对地址不可下载', () => {
  for (const url of ['/api/bots/b1/uploads/a.png', '/a.png', 'blob:http://localhost/1']) {
    assert.equal(isDirectDownloadable(url), true, `${url} 应可下载`);
  }
  for (const url of [
    'https://example.com/x.png',
    'http://example.com/x.png',
    '//example.com/x.png',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    '',
    undefined,
  ]) {
    assert.equal(isDirectDownloadable(url), false, `${String(url)} 不该直接下载`);
  }
});

test('AttachmentList：缩略图下载钮带 data-attachment-download 与 ?filename=', async () => {
  const html = await renderUi(
    h(AttachmentList, {
      attachments: [
        { name: 'shot.png', kind: 'image', url: '/api/bots/b1/uploads/abc123.png', bytes: 10 },
      ],
    }),
  );
  assert.match(html, /data-attachment-download="0"/);
  assert.match(html, /href="\/api\/bots\/b1\/uploads\/abc123\.png\?filename=shot\.png"/);
});

test('ImageLightbox：跨域图片不渲染下载钮，「原图」入口保留；同源图片仍可下载（含无 name 兜底）', async () => {
  const crossOrigin = await renderUi(
    h(ImageLightbox, {
      images: [{ url: 'https://example.com/x.png', name: 'x.png' }],
      index: 0,
      onIndexChange: () => {},
    }),
  );
  assert.match(crossOrigin, /<img[^>]*src="https:\/\/example\.com\/x\.png"/);
  assert.ok(!crossOrigin.includes('aria-label="下载原图"'), `跨域图不该有下载钮：${crossOrigin}`);
  assert.ok(crossOrigin.includes('href="https://example.com/x.png"'), '「原图」新标签入口应保留');

  const sameOrigin = await renderUi(
    h(ImageLightbox, {
      images: [{ url: '/api/bots/b1/uploads/abc123.png', name: 'shot.png' }],
      index: 0,
      onIndexChange: () => {},
    }),
  );
  assert.match(sameOrigin, /aria-label="下载原图"/);
  assert.match(sameOrigin, /href="\/api\/bots\/b1\/uploads\/abc123\.png\?filename=shot\.png"/);
  assert.match(sameOrigin, /download="shot\.png"/);

  // name 缺失时也要保留 download 属性：空值让浏览器从 URL / Content-Disposition 推断文件名。
  const unnamed = await renderUi(
    h(ImageLightbox, {
      images: [{ url: '/api/bots/b1/uploads/abc123.png' }],
      index: 0,
      onIndexChange: () => {},
    }),
  );
  assert.match(unnamed, /\bdownload=""/, `无 name 时丢掉了 download 属性：${unnamed}`);
});

test('buildPreviewHtmlSrcdoc injects relaxed preview CSP, strips meta refresh, and omits window.piBot bridge', () => {
  assert.equal(
    IFRAME_SANDBOX_CSP,
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none';",
    'extension sandbox CSP must remain strict and unchanged',
  );

  // Relaxed preview CSP allows external images/styles/fonts while keeping scripts and network/frame sinks locked down.
  assert.ok(PREVIEW_HTML_CSP.includes("img-src data: blob: https: http:;"), 'preview CSP should allow https/http images');
  assert.ok(PREVIEW_HTML_CSP.includes("style-src 'unsafe-inline' https: http:;"), 'preview CSP should allow https/http styles');
  assert.ok(PREVIEW_HTML_CSP.includes("font-src data: https: http:;"), 'preview CSP should allow https/http fonts');
  assert.ok(PREVIEW_HTML_CSP.includes("script-src 'unsafe-inline';"), 'preview CSP must only allow inline scripts');
  assert.doesNotMatch(PREVIEW_HTML_CSP, /script-src[^;]*https?:/i, 'preview CSP must not allow external scripts');
  assert.ok(PREVIEW_HTML_CSP.includes("default-src 'none';"));
  assert.ok(PREVIEW_HTML_CSP.includes("connect-src 'none';"));
  assert.ok(PREVIEW_HTML_CSP.includes("form-action 'none';"));
  assert.ok(PREVIEW_HTML_CSP.includes("frame-src 'none';"));
  assert.ok(PREVIEW_HTML_CSP.includes("object-src 'none';"));
  assert.ok(PREVIEW_HTML_CSP.includes("base-uri 'none';"));

  const withHead = buildPreviewHtmlSrcdoc(
    '<!doctype html><html><head><title>Demo</title><meta HTTP-EQUIV="Refresh" content="0;url=https://evil.example"></head><body>Hi</body></html>',
  );
  assert.ok(withHead.includes(`content="${PREVIEW_HTML_CSP}"`), 'CSP meta should be injected into <head>');
  assert.equal(withHead.includes(`content="${IFRAME_SANDBOX_CSP}"`), false, 'preview should not use strict extension CSP');
  assert.doesNotMatch(withHead, /http-equiv\s*=\s*["']?refresh/i, 'meta refresh must be stripped');
  assert.equal(withHead.includes('window.piBot'), false, 'preview must not expose extension bridge');

  const withHtmlOnly = buildPreviewHtmlSrcdoc(
    "<html><body><META http-equiv='refresh' content='1'><p>Body</p></body></html>",
  );
  assert.ok(withHtmlOnly.includes(`content="${PREVIEW_HTML_CSP}"`));
  assert.doesNotMatch(withHtmlOnly, /http-equiv\s*=\s*["']?refresh/i);
  assert.equal(withHtmlOnly.includes('window.piBot'), false);

  const fragment = buildPreviewHtmlSrcdoc('<meta http-equiv=refresh content="0;url=https://evil.example"><div>Hi</div>');
  assert.ok(fragment.includes(`content="${PREVIEW_HTML_CSP}"`));
  assert.doesNotMatch(fragment, /http-equiv\s*=\s*["']?refresh/i);
  assert.equal(fragment.includes('window.piBot'), false);
});

test('FilePreviewDialog HTML preview renders sandboxed iframe with relaxed preview CSP srcDoc', async () => {
  const html = await renderUi(
    h(FilePreviewDialog, {
      open: true,
      onOpenChange: () => {},
      attachment: { name: 'report.html', bytes: 120 },
      initialContent: '<meta http-equiv="refresh" content="0;url=https://evil.example"><h1>Hello</h1>',
    }),
  );
  assert.match(html, /sandbox="allow-scripts"/);
  assert.match(html, /referrerPolicy="no-referrer"/i);
  const decoded = html.replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"');
  assert.ok(decoded.includes(`content="${PREVIEW_HTML_CSP}"`), 'iframe srcDoc must include relaxed preview CSP meta tag');
  assert.doesNotMatch(html, /http-equiv=&quot;refresh&quot;/i, 'meta refresh must be stripped from iframe srcDoc');
});

test('readPreviewTextWithLimit enforces streaming byte limit, content-length, UTF-8 split chunks, and text() fallback', async () => {
  // 1) Declared Content-Length > maxBytes cancels body immediately
  let declaredCancelled = false;
  const declaredStream = new ReadableStream<Uint8Array>({
    cancel() {
      declaredCancelled = true;
    },
  });
  const declaredRes = new Response(declaredStream, { headers: { 'content-length': '20' } });
  await assert.rejects(() => readPreviewTextWithLimit(declaredRes, 10));
  assert.equal(declaredCancelled, true);

  // 2) Streaming chunks exceeding maxBytes cancel reader early without pulling further chunks
  let pulled = 0;
  let streamCancelled = false;
  const encoder = new TextEncoder();
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(encoder.encode('123456'));
    },
    cancel() {
      streamCancelled = true;
    },
  });
  const oversizedRes = new Response(oversizedStream);
  await assert.rejects(() => readPreviewTextWithLimit(oversizedRes, 10));
  assert.equal(streamCancelled, true);
  assert.equal(pulled, 2, 'must stop pulling as soon as cumulative bytes exceed limit');

  // 3) Multi-byte UTF-8 character split across chunks decodes intact
  const fullBytes = encoder.encode('你好世界');
  const splitStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(fullBytes.subarray(0, 4));
      controller.enqueue(fullBytes.subarray(4));
      controller.close();
    },
  });
  assert.equal(await readPreviewTextWithLimit(new Response(splitStream), 100), '你好世界');

  // 4) Fallback when res.body is null
  const nullBodyOk = {
    headers: new Headers(),
    body: null,
    text: async () => 'short',
  } as unknown as Response;
  assert.equal(await readPreviewTextWithLimit(nullBodyOk, 10), 'short');

  const nullBodyBig = {
    headers: new Headers(),
    body: null,
    text: async () => '0123456789abcdef',
  } as unknown as Response;
  await assert.rejects(() => readPreviewTextWithLimit(nullBodyBig, 10));
});

test('Fix 7: extractDroppedFiles merges missing files from dataTransfer.files when items drops some entries', () => {
  const f1 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'a.png', { type: 'image/png' });
  const f2 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'b.png', { type: 'image/png' });
  const f3 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'c.png', { type: 'image/png' });

  // 1) items only yields 1 file while dataTransfer.files has all 3
  const partialDt = {
    items: [
      { kind: 'file', getAsFile: () => f1, webkitGetAsEntry: () => ({ isDirectory: false, name: 'a.png' }) },
      { kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => null },
      { kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => null },
    ],
    files: [f1, f2, f3],
  } as unknown as DataTransfer;
  const res1 = extractDroppedFiles(partialDt);
  assert.deepEqual(res1.files.map((f) => f.name), ['a.png', 'b.png', 'c.png']);
  assert.deepEqual(res1.directories, []);

  // 2) items has 1 directory + 1 file while dataTransfer.files has all 3 images
  const mixedDt = {
    items: [
      { kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => ({ isDirectory: true, name: 'folder' }) },
      { kind: 'file', getAsFile: () => f1, webkitGetAsEntry: () => ({ isDirectory: false, name: 'a.png' }) },
    ],
    files: [f1, f2, f3],
  } as unknown as DataTransfer;
  const res2 = extractDroppedFiles(mixedDt);
  assert.deepEqual(res2.directories, ['folder']);
  assert.deepEqual(res2.files.map((f) => f.name), ['a.png', 'b.png', 'c.png']);
});

test('extractDroppedFiles deduplicates mixed directory+file image whose items and files views differ in lastModified', () => {
  const folderEntry = new File([], 'folder');
  const fromItems = new File(['same-bytes'], 'image.png', { type: 'image/png', lastModified: 100 });
  const fromFiles = new File(['same-bytes'], 'image.png', { type: 'image/png', lastModified: 200 });
  const extra = new File(['other-bytes!'], 'other.png', { type: 'image/png', lastModified: 300 });

  const res = extractDroppedFiles({
    items: [
      { kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => ({ isDirectory: true, name: 'folder' }) },
      { kind: 'file', getAsFile: () => fromItems, webkitGetAsEntry: () => ({ isDirectory: false, name: 'image.png' }) },
    ],
    files: [folderEntry, fromFiles, extra],
  } as unknown as DataTransfer);

  assert.deepEqual(res.directories, ['folder']);
  assert.deepEqual(res.files, [fromItems, extra]);
});

test('extractDroppedFiles deduplicates mixed directory+file image whose items and files views differ in name and lastModified', () => {
  const folderEntry = new File([], 'folder');
  const fromItems = new File(['same-bytes'], 'image.png', { type: 'image/png', lastModified: 100 });
  const fromFiles = new File(['same-bytes'], 'blob', { type: 'image/png', lastModified: 200 });
  const extra = new File(['other-bytes!'], 'other.png', { type: 'image/png', lastModified: 300 });

  const res = extractDroppedFiles({
    items: [
      { kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => ({ isDirectory: true, name: 'folder' }) },
      { kind: 'file', getAsFile: () => fromItems, webkitGetAsEntry: () => ({ isDirectory: false, name: 'image.png' }) },
    ],
    files: [folderEntry, fromFiles, extra],
  } as unknown as DataTransfer);

  assert.deepEqual(res.directories, ['folder']);
  assert.deepEqual(res.files, [fromItems, extra]);
});

test('extractDroppedFiles preserves extra same-key image entries in mixed directory+file drops', () => {
  const folderEntry = new File([], 'folder');
  const imgA1 = new File(['same'], 'image.png', { type: 'image/png', lastModified: 1 });
  const imgA2 = new File(['same'], 'blob', { type: 'image/png', lastModified: 2 });
  const imgA3 = new File(['same'], 'extra.png', { type: 'image/png', lastModified: 3 });

  const singleExtra = extractDroppedFiles({
    items: [
      { kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => ({ isDirectory: true, name: 'folder' }) },
      { kind: 'file', getAsFile: () => imgA1, webkitGetAsEntry: () => ({ isDirectory: false, name: 'image.png' }) },
    ],
    files: [folderEntry, imgA2, imgA3],
  } as unknown as DataTransfer);
  assert.deepEqual(singleExtra.directories, ['folder']);
  assert.deepEqual(singleExtra.files, [imgA1, imgA3]);

  const imgA1b = new File(['same'], 'second.png', { type: 'image/png', lastModified: 4 });
  const imgA2b = new File(['same'], 'blob', { type: 'image/png', lastModified: 5 });
  const imgA4 = new File(['same'], 'third.png', { type: 'image/png', lastModified: 6 });

  const twoVsThree = extractDroppedFiles({
    items: [
      { kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => ({ isDirectory: true, name: 'folder' }) },
      { kind: 'file', getAsFile: () => imgA1, webkitGetAsEntry: () => ({ isDirectory: false, name: 'image.png' }) },
      { kind: 'file', getAsFile: () => imgA1b, webkitGetAsEntry: () => ({ isDirectory: false, name: 'second.png' }) },
    ],
    files: [folderEntry, imgA2, imgA2b, imgA4],
  } as unknown as DataTransfer);
  assert.deepEqual(twoVsThree.directories, ['folder']);
  assert.deepEqual(twoVsThree.files, [imgA1, imgA1b, imgA4]);
});

test('extractDroppedFiles keeps non-image files with same size and type but different names, and ignores lastModified', () => {
  const folderEntry = new File([], 'folder');
  const txtA = new File(['1234'], 'a.txt', { type: 'text/plain', lastModified: 1 });
  const txtADup = new File(['1234'], 'a.txt', { type: 'text/plain', lastModified: 999 });
  const txtB = new File(['5678'], 'b.txt', { type: 'text/plain', lastModified: 2 });

  const res = extractDroppedFiles({
    items: [
      { kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => ({ isDirectory: true, name: 'folder' }) },
      { kind: 'file', getAsFile: () => txtA, webkitGetAsEntry: () => ({ isDirectory: false, name: 'a.txt' }) },
    ],
    files: [folderEntry, txtADup, txtB],
  } as unknown as DataTransfer);

  assert.deepEqual(res.directories, ['folder']);
  assert.deepEqual(res.files, [txtA, txtB]);
  assert.deepEqual(
    res.files.map((f) => f.name),
    ['a.txt', 'b.txt'],
  );
});

test('Fix 7: prepareAttachments eagerly materializes dropped images before sequential shrinkImage runs', async () => {
  const pngBytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  let shrinkStarted = false;
  const makeExpiringImage = (name: string, expireAfterShrinkStart: boolean): File => {
    const file = new File([pngBytes], name, { type: 'image/png' });
    const origArrayBuffer = file.arrayBuffer.bind(file);
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => {
        if (expireAfterShrinkStart && shrinkStarted) {
          throw new DOMException('NotReadableError: DataTransfer handle expired', 'NotReadableError');
        }
        return await origArrayBuffer();
      },
    });
    return file;
  };

  const files = [
    makeExpiringImage('img1.png', false),
    makeExpiringImage('img2.png', true),
    makeExpiringImage('img3.png', true),
  ];

  const result = await prepareAttachments(files, {
    shrinkImage: async (file) => {
      shrinkStarted = true;
      await new Promise((r) => setTimeout(r, 10));
      return {
        file,
        name: file.name,
        mime: 'image/png',
        data: 'iVBORw0KGgo=',
        previewUrl: `data:image/png;base64,iVBORw0KGgo=`,
        originalBytes: pngBytes.byteLength,
        sentBytes: pngBytes.byteLength,
      };
    },
  });

  assert.equal(result.notices.length, 0, result.notices.join('; '));
  assert.deepEqual(
    result.prepared.map((a) => a.file.name),
    ['img1.png', 'img2.png', 'img3.png'],
  );
});

test('Fix 7 review: extractPastedFiles merges items and files by fileKey without dropping items-only files', () => {
  const f1 = new File(['1'], 'from-items-only.png', { type: 'image/png', lastModified: 1 });
  const f2 = new File(['22'], 'shared.png', { type: 'image/png', lastModified: 2 });
  const f3 = new File(['333'], 'from-files-only.png', { type: 'image/png', lastModified: 3 });

  const clipboard = {
    items: [
      { kind: 'file', getAsFile: () => f1 },
      { kind: 'file', getAsFile: () => f2 },
    ],
    files: [f2, f3],
  } as unknown as DataTransfer;

  const pasted = extractPastedFiles(clipboard);
  assert.deepEqual(
    pasted.map((f) => f.name),
    ['from-items-only.png', 'shared.png', 'from-files-only.png'],
  );
});

test('extractPastedFiles deduplicates a single image whose items and files views differ in lastModified', () => {
  const fromItems = new File(['same-bytes'], 'image.png', { type: 'image/png', lastModified: 100 });
  const fromFiles = new File(['same-bytes'], 'image.png', { type: 'image/png', lastModified: 200 });

  const clipboard = {
    items: [{ kind: 'file', getAsFile: () => fromItems }],
    files: [fromFiles],
  } as unknown as DataTransfer;

  const pasted = extractPastedFiles(clipboard);
  assert.equal(pasted.length, 1);
  assert.equal(pasted[0], fromItems);
});

test('extractPastedFiles deduplicates a single image whose items and files views differ in name and lastModified', () => {
  const fromItems = new File(['same-bytes'], 'image.png', { type: 'image/png', lastModified: 100 });
  const fromFiles = new File(['same-bytes'], 'blob', { type: 'image/png', lastModified: 200 });

  const clipboard = {
    items: [{ kind: 'file', getAsFile: () => fromItems }],
    files: [fromFiles],
  } as unknown as DataTransfer;

  const pasted = extractPastedFiles(clipboard);
  assert.equal(pasted.length, 1);
  assert.equal(pasted[0], fromItems);
});

test('extractPastedFiles keeps multiple images with different sizes and extra same-key files entries', () => {
  const imgA1 = new File(['a'], 'image.png', { type: 'image/png', lastModified: 1 });
  const imgA2 = new File(['a'], 'blob', { type: 'image/png', lastModified: 2 });
  const imgB1 = new File(['bb'], 'image.png', { type: 'image/png', lastModified: 3 });
  const imgB2 = new File(['bb'], 'blob', { type: 'image/png', lastModified: 4 });

  const twoDistinct = extractPastedFiles({
    items: [
      { kind: 'file', getAsFile: () => imgA1 },
      { kind: 'file', getAsFile: () => imgB1 },
    ],
    files: [imgA2, imgB2],
  } as unknown as DataTransfer);
  assert.equal(twoDistinct.length, 2);
  assert.deepEqual(
    twoDistinct.map((f) => f.size),
    [1, 2],
  );

  const imgA3 = new File(['a'], 'extra.png', { type: 'image/png', lastModified: 5 });
  const withExtraCopy = extractPastedFiles({
    items: [{ kind: 'file', getAsFile: () => imgA1 }],
    files: [imgA2, imgA3],
  } as unknown as DataTransfer);
  assert.equal(withExtraCopy.length, 2);
  assert.deepEqual(withExtraCopy, [imgA1, imgA3]);
});

test('extractPastedFiles keeps non-image files with same size and type but different names, and ignores lastModified', () => {
  const txtA = new File(['1234'], 'a.txt', { type: 'text/plain', lastModified: 1 });
  const txtB = new File(['5678'], 'b.txt', { type: 'text/plain', lastModified: 2 });
  const txtADup = new File(['1234'], 'a.txt', { type: 'text/plain', lastModified: 999 });

  const pasted = extractPastedFiles({
    items: [{ kind: 'file', getAsFile: () => txtA }],
    files: [txtADup, txtB],
  } as unknown as DataTransfer);
  assert.deepEqual(
    pasted.map((f) => f.name),
    ['a.txt', 'b.txt'],
  );
});

test('Fix 7 review: prepareAttachments skips sync-rejected files when counting slots and prefetches 9MB image + extensionless text', async () => {
  const pngHeader = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const oversized = sizedFile('huge.png', 'image/png', MAX_IMAGE_INPUT_BYTES + 1024);
  const nineMbBytes = new Uint8Array(9 * 1024 * 1024);
  nineMbBytes.set(pngHeader, 0);
  let shrinkStarted = false;
  const expiringFile = (file: File, expireAfterShrink: boolean): File => {
    const origArrayBuffer = file.arrayBuffer.bind(file);
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => {
        if (expireAfterShrink && shrinkStarted) {
          throw new DOMException('NotReadableError', 'NotReadableError');
        }
        return await origArrayBuffer();
      },
    });
    return file;
  };

  const firstImg = expiringFile(new File([pngHeader], 'first.png', { type: 'image/png' }), false);
  const nineMbImg = expiringFile(new File([nineMbBytes], 'big-9mb.png', { type: 'image/png' }), true);
  const dockerfile = expiringFile(new File(['FROM node:22\nCMD ["node"]\n'], 'Dockerfile', { type: '' }), true);

  const result = await prepareAttachments([oversized, firstImg, nineMbImg, dockerfile], {
    maxAttachments: 3,
    shrinkImage: async (file) => {
      shrinkStarted = true;
      await new Promise((r) => setTimeout(r, 10));
      return {
        file: new File([pngHeader], file.name, { type: 'image/png' }),
        name: file.name,
        mime: 'image/png',
        data: 'iVBORw0KGgo=',
        previewUrl: 'data:image/png;base64,iVBORw0KGgo=',
        originalBytes: file.size,
        sentBytes: pngHeader.byteLength,
      };
    },
  });

  assert.deepEqual(
    result.prepared.map((a) => a.file.name),
    ['first.png', 'big-9mb.png', 'Dockerfile'],
  );
  assert.equal(result.notices.length, 1, 'only the oversized image should emit a notice');
});

