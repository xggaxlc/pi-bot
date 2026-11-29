import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { attachmentDownloadHref } = await importWeb<typeof import('../web/src/lib/attachments.js')>('lib/attachments');
const { AttachmentList } = await importWeb<typeof import('../web/src/features/chat/AttachmentList.js')>(
  'features/chat/AttachmentList',
);
const {
  FilePreviewDialog,
  MAX_PREVIEW_BYTES,
  formatJsonPreview,
  previewKindFor,
  wrapSvgDocument,
} = await importWeb<typeof import('../web/src/features/chat/FilePreviewDialog.js')>(
  'features/chat/FilePreviewDialog',
);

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

const EMERALD_700: [number, number, number] = [4, 120, 87]; // #047857
const EMERALD_800: [number, number, number] = [6, 95, 70]; // #065f46
const EMERALD_300: [number, number, number] = [110, 231, 183]; // #6ee7b7
const EMERALD_200: [number, number, number] = [167, 243, 208]; // #a7f3d0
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
      attachments: [{ name: 'report.csv', kind: 'text', url: '/api/bots/b1/uploads/report.csv', bytes: 2048 }],
    }),
  );

  // A1 前景色改了档：亮色 emerald-700 / 暗色 emerald-300，hover 再深一档（emerald-800 / emerald-200）。
  assert.ok(
    botHtml.includes('text-emerald-700 dark:text-emerald-300'),
    '胶囊前景必须换成 emerald-700 / dark:emerald-300',
  );
  assert.equal(
    /font-semibold text-\[var\(--accent-brand\)\]/.test(botHtml),
    false,
    '胶囊不再直接用 --accent-brand 当亮色前景（#059669 压 soft 只有 3.26:1）',
  );
  assert.ok(botHtml.includes('group-hover/download:text-emerald-800'), 'hover 用更深一档前景');
  assert.ok(botHtml.includes('dark:group-hover/download:text-emerald-200'), '暗色 hover 用更浅一档前景');
  assert.equal(
    botHtml.includes('group-hover/download:bg-[var(--accent-brand)]'),
    false,
    'hover 反色（白字压 #059669 = 3.77:1）必须去掉',
  );

  // 实测色值算的对比度（背景是 rgba 令牌压在 --bg-elevated 上的合成色）。
  const lightRestBg = composite(BRAND_LIGHT, 0.11, CARD_LIGHT);
  const lightHoverBg = composite(BRAND_LIGHT, 0.2, CARD_LIGHT);
  const darkRestBg = composite(BRAND_DARK, 0.15, CARD_DARK);
  const darkHoverBg = composite(BRAND_DARK, 0.25, CARD_DARK);

  const lightRest = contrastRatio(EMERALD_700, lightRestBg);
  const lightHover = contrastRatio(EMERALD_800, lightHoverBg);
  const darkRest = contrastRatio(EMERALD_300, darkRestBg);
  const darkHover = contrastRatio(EMERALD_200, darkHoverBg);
  const previousLightRest = contrastRatio(BRAND_LIGHT, lightRestBg);

  assert.ok(lightRest >= 4.5, `亮色静置 ${lightRest.toFixed(2)}:1 需 ≥ 4.5`);
  assert.ok(lightHover >= 4.5, `亮色 hover ${lightHover.toFixed(2)}:1 需 ≥ 4.5`);
  assert.ok(darkRest >= 4.5, `暗色静置 ${darkRest.toFixed(2)}:1 需 ≥ 4.5`);
  assert.ok(darkHover >= 4.5, `暗色 hover ${darkHover.toFixed(2)}:1 需 ≥ 4.5`);
  // 负对照的算式基线：旧配色确实不过线，否则上面四条断言等于没测。
  assert.ok(previousLightRest < 4.5, `旧配色亮色静置 ${previousLightRest.toFixed(2)}:1 本就不达标`);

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
