/**
 * 手机选图即时反馈（分支 `fix/mobile-attach-feedback`）。
 *
 * 用户在手机上点「+」选一张相册照片，界面几秒到十几秒**完全没有反应**：`ChatInputBar.addFiles()`
 * 老实现是「全部 `prepareAttachments` 完再入列」，而准备一张 12MP 照片要解码整张原图 + 最多 6 轮
 * 重编码。本文件锁三件事：
 *
 * - A：选完立刻入列（`preparing` + Object URL 缩略图）、准备完按 id 回填、处理中不许发、
 *   被拒绝的项摘掉、中途删除不复活、切 Bot 不回错桶；
 * - B：`shrinkImage` 只画一次中间画布（不再每个候选重画原图），jpeg 源免 alpha 探测，
 *   「永不更大」/`blocked`/webp 不可用时退回 jpeg 的语义不变；
 * - C：`decode()` 超时兜底 —— 超时是**独立结果**（`decodeTimeout`，专属文案 + 原地重试），**不是** `blocked`，
 *   `<img>` 兜底解码器会在 bitmap 挂住时顶上，`blob:` URL 该回收的回收；
 * - F（#548 review A1/A2/A3）：压缩后把卡片缩略图换成小预览并回收原图 URL、解码超时走专属文案并摘掉卡片
 *   （发送闸门随之放开）、被摘掉的原文件仍可原地重试。
 *
 * 渲染沿用 W-c0 的 SSR 基座（`renderToStaticMarkup`：不跑 effect、点不了按钮）：状态机放在纯逻辑
 * `lib/attachmentQueue.ts` 里直接测，卡片长相用 `PendingAttachmentList` 的受控 props 渲染断言 ——
 * 与 `test/web-render-progress.test.ts` 用受控 prop 断言展开态是同一套做法，不引第二套渲染器。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const {
  PREPARING_LABEL,
  PREPARING_SEND_ERROR,
  UPLOADING_SEND_ERROR,
  UPLOAD_FAILED_SEND_ERROR,
  applyPreparedAttachments,
  pendingAttachmentSendError,
  stageIncomingFiles,
} = await importWeb<typeof import('../web/src/features/chat/lib/attachmentQueue.js')>('features/chat/lib/attachmentQueue');
const { prepareAttachments } = await importWeb<typeof import('../web/src/features/chat/lib/prepareAttachments.js')>(
  'features/chat/lib/prepareAttachments',
);
const { isSyncRejectedAttachment } = await importWeb<typeof import('../web/src/lib/attachments.js')>(
  'lib/attachments',
);
const { shrinkImage, PREVIEW_EDGE } = await importWeb<
  typeof import('../web/src/features/chat/lib/imageShrink.js')
>('features/chat/lib/imageShrink');
const { DECODE_TIMEOUT_NOTE } = await importWeb<{ DECODE_TIMEOUT_NOTE: string }>('lib/attachments');
const { readAttachments, removeAttachment } = await importWeb<
  typeof import('../web/src/features/chat/lib/pendingAttachments.js')
>('features/chat/lib/pendingAttachments');
const { PendingAttachmentList, buildPendingLightboxImages } = await importWeb<
  typeof import('../web/src/features/chat/PendingAttachmentList.js')
>('features/chat/PendingAttachmentList');
const { ImageLightbox } = await importWeb<typeof import('../web/src/features/dialogs/ImageLightbox.js')>(
  'features/dialogs/ImageLightbox',
);

// ------------------------------------------------------------------ 测试替身

/** 只用来触发 `classifyFile` 的假文件：大小/名字/类型够用，不真的读盘。 */
function fakeFile(name: string, type: string, size = 4096): File {
  return { name, type, size, lastModified: 1_700_000_000_000 } as unknown as File;
}

function collectRevoked(): { revoked: string[]; restore: () => void } {
  const revoked: string[] = [];
  const original = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  return {
    revoked,
    restore: () => {
      URL.revokeObjectURL = original;
    },
  };
}

interface FakeDecodeOptions {
  width: number;
  height: number;
  /** `getImageData` 返回的 alpha 值（省略 = 全 255 不透明）。 */
  alpha?: number;
  encode: (mime: string) => Blob | null;
}

/**
 * 替换 `createImageBitmap` + `OffscreenCanvas`：让 `shrinkImage` 在 Node 里跑完整条压缩链，
 * 并记录「画了几次、编码了几次、白底填了几次」—— B 的收益就是「画一次」而不是「每个候选画一次」。
 */
function installFakeDecode(options: FakeDecodeOptions) {
  const draws: Array<{ width: number; height: number }> = [];
  const encodes: string[] = [];
  const fills: number[] = [];
  const globals = globalThis as unknown as Record<string, unknown>;
  const originalBitmap = globals.createImageBitmap;
  const originalCanvas = globals.OffscreenCanvas;

  globals.createImageBitmap = async () => ({
    width: options.width,
    height: options.height,
    close() {},
  });

  globals.OffscreenCanvas = class {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      return {
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'high',
        globalCompositeOperation: 'source-over',
        fillStyle: '#000000',
        drawImage: (_source: unknown, _x: number, _y: number, width: number, height: number) => {
          draws.push({ width, height });
        },
        getImageData: (_x: number, _y: number, width: number, height: number) => {
          const data = new Uint8ClampedArray(width * height * 4);
          const alpha = options.alpha ?? 255;
          for (let i = 3; i < data.length; i += 4) data[i] = alpha;
          return { data };
        },
        fillRect: (_x: number, _y: number, width: number, height: number) => {
          fills.push(width * height);
        },
      };
    }
    async convertToBlob(request: { type: string }) {
      encodes.push(request.type);
      return options.encode(request.type);
    }
  };

  return {
    draws,
    encodes,
    fills,
    restore: () => {
      globals.createImageBitmap = originalBitmap;
      globals.OffscreenCanvas = originalCanvas;
    },
  };
}

const blobOf = (bytes: number, type: string): Blob => new Blob([new Uint8Array(bytes)], { type });

// ------------------------------------------------------------------ A：立即入列 + 处理中

test('A1: 选完立刻入列（缩略图 + 处理中 + 拦住发送），准备完按同一 id 回填', async () => {
  const photo = fakeFile('IMG_0001.HEIC.jpg', 'image/jpeg', 5 * 1024 * 1024);
  const created: string[] = [];
  const staged = stageIncomingFiles(new Map(), 'bot-a', [photo], {
    createPreviewUrl: (file) => {
      const url = `blob:${file.name}`;
      created.push(url);
      return url;
    },
    now: () => 1_700_000_000_000,
    random: () => 0.123456,
  });

  assert.equal(staged.entries.length, 1);
  const entry = staged.entries[0]!;
  // 立刻就有东西：缩略图 URL、可判定的 kind、「处理中」标记。
  assert.equal(entry.previewUrl, 'blob:IMG_0001.HEIC.jpg');
  assert.equal(entry.kind, 'image');
  assert.equal(entry.preparing, true);
  assert.equal(readAttachments(staged.buckets, 'bot-a').length, 1, '同步就进了桶，不等压缩');

  // 发送闸门：处理中不许发（文案沿用「请稍候」一族的措辞）。
  assert.equal(pendingAttachmentSendError(staged.entries), PREPARING_SEND_ERROR);
  assert.match(PREPARING_SEND_ERROR, /图片还在处理，请稍候再发送。/);

  // SSR：缩略图 + 文件名 + 「处理中」角标 + 转圈遮罩，且不显示上传百分比。
  const html = await renderUi(
    h(PendingAttachmentList, {
      items: staged.entries,
      brokenPreviews: {},
      onPreviewBroken: () => {},
      onRemove: () => {},
      onRetryUpload: () => {},
    }),
  );
  assert.match(html, /src="blob:IMG_0001\.HEIC\.jpg"/, '缩略图立刻用 Object URL 渲染');
  assert.match(html, /IMG_0001\.HEIC\.jpg/, '文件名可见');
  assert.match(html, new RegExp(PREPARING_LABEL), '文件名旁有「处理中」角标');
  assert.match(html, /animate-spin/, '缩略图上有转圈遮罩');
  assert.match(html, /data-preparing="true"/);
  assert.doesNotMatch(html, /0%/, '处理中不显示上传百分比（那会让人以为在传图）');
  assert.doesNotMatch(html, /已压缩/);

  // 准备完成：换 file/kind/shrunk，id 与 previewUrl 不变（缩略图不闪、不重载）。
  const shrunkFile = new File([blobOf(120_000, 'image/webp')], 'IMG_0001.HEIC.webp', { type: 'image/webp' });
  const applied = applyPreparedAttachments(staged.buckets, 'bot-a', staged.entries, [
    { source: photo, file: shrunkFile, kind: 'image', shrunk: true },
  ]);

  assert.equal(applied.dropped.length, 0);
  assert.equal(applied.accepted.length, 1);
  const patched = applied.items[0]!;
  assert.equal(patched.id, entry.id, 'id 不变（同一张卡片）');
  assert.equal(patched.previewUrl, entry.previewUrl, 'previewUrl 不变（缩略图不闪）');
  assert.equal(patched.preparing, false);
  assert.equal(patched.file, shrunkFile);
  assert.equal(patched.shrunk, true);
  // 回填后只等 staging 上传；上传完（ready）就是正常可发状态。
  assert.equal(pendingAttachmentSendError(applied.items), UPLOADING_SEND_ERROR);
  const uploaded = applied.items.map((item) => ({ ...item, uploadStatus: 'ready' as const, progress: 100 }));
  assert.equal(pendingAttachmentSendError(uploaded), null, '准备完 + 上传完即可发送');
  const failed = applied.items.map((item) => ({ ...item, uploadStatus: 'error' as const }));
  assert.equal(pendingAttachmentSendError(failed), UPLOAD_FAILED_SEND_ERROR, '上传失败那条文案不变');

  // 回填后的卡片不再显示「处理中」，改显示压缩角标。
  const patchedHtml = await renderUi(
    h(PendingAttachmentList, {
      items: applied.items,
      brokenPreviews: {},
      onPreviewBroken: () => {},
      onRemove: () => {},
      onRetryUpload: () => {},
    }),
  );
  assert.doesNotMatch(patchedHtml, new RegExp(PREPARING_LABEL));
  assert.match(patchedHtml, /已压缩/);
});

test('A2: 被拒绝的项在准备完成后从列表摘掉，错误沿用 prepareAttachments 的原话', async () => {
  const tooBig = fakeFile('huge.jpg', 'image/jpeg', 21 * 1024 * 1024);
  const goodText = new File([new TextEncoder().encode('hello')], 'notes.txt', { type: 'text/plain' });
  const unsupported = fakeFile('unknown.xyz', 'application/octet-stream', 8);
  // 同步判不出来、要到压缩阶段才被拒的图片（动图不压扁）：它照旧入列、带缩略图，准备完再摘掉并回收 URL。
  // 21MB 的图走的是另一条路——同步预判（`isSyncRejectedAttachment`），见 D1：它连卡片都不出。
  const animated = new File([blobOf(4096, 'image/gif')], 'anim.gif', { type: 'image/gif' });
  const files = [tooBig, goodText, unsupported, animated];

  const staged = stageIncomingFiles(new Map(), 'bot-a', files, {
    createPreviewUrl: (file) => `blob:${file.name}`,
  });
  assert.deepEqual(
    staged.entries.map((item) => item.file.name),
    ['notes.txt', 'unknown.xyz', 'anim.gif'],
    '21MB 的图同步就不占卡片；其余三个先入列，用户马上看得到',
  );
  assert.deepEqual(staged.skipped, [], '同步被判掉的那个不算「超出名额」');
  assert.equal(staged.entries[2]!.previewUrl, 'blob:anim.gif', '能入列的图片立刻出缩略图');

  const decoded = installFakeDecode({ width: 4000, height: 3000, encode: (mime) => blobOf(900, mime) });
  let prepared: Awaited<ReturnType<typeof prepareAttachments>>['prepared'];
  let errorMessage = '';
  try {
    ({ prepared, errorMessage } = await prepareAttachments(files));
  } finally {
    decoded.restore();
  }
  assert.equal(prepared.length, 1, '只有 txt 通过');

  const { revoked, restore } = collectRevoked();
  try {
    const applied = applyPreparedAttachments(staged.buckets, 'bot-a', staged.entries, prepared);
    assert.deepEqual(applied.items.map((item) => item.file.name), ['notes.txt']);
    assert.deepEqual(applied.dropped, [staged.entries[1]!.id, staged.entries[2]!.id]);
    assert.deepEqual(revoked, ['blob:anim.gif'], '被拒绝的图片回收缩略图 URL');

    // 「服务端原话」：这里就是 prepareAttachments 自己产出的文案，界面上走现有 setAttachError。
    assert.match(errorMessage, /「huge\.jpg」超过 20MB，请缩小后再发。/);
    assert.match(errorMessage, /不支持「unknown\.xyz」/);
    assert.match(errorMessage, /「anim\.gif」动图无法自动压缩/);
    assert.equal(pendingAttachmentSendError(applied.items), UPLOADING_SEND_ERROR);
  } finally {
    restore();
  }
});

test('A3: 处理中被删除的项不会被准备结果复活；准备结果只写回发起时的 Bot 桶', () => {
  const first = fakeFile('a.jpg', 'image/jpeg');
  const second = fakeFile('b.jpg', 'image/jpeg');
  let buckets = stageIncomingFiles(new Map(), 'bot-a', [first, second], {
    createPreviewUrl: (file) => `blob:${file.name}`,
  }).buckets;
  const stagedEntries = readAttachments(buckets, 'bot-a');
  const goneId = stagedEntries[0]!.id;

  // 用户在处理中途点了删除（`removePending` 走 removeAttachment + revoke）。
  const removal = removeAttachment(buckets, 'bot-a', goneId);
  buckets = removal.buckets;
  // 另一个 Bot 的桶里也有一份附件，回填绝不能碰它。
  buckets = new Map(buckets);
  buckets.set('bot-b', [{ ...stagedEntries[0]!, id: 'b-own' }]);

  const applied = applyPreparedAttachments(buckets, 'bot-a', stagedEntries, [
    { source: first, file: first, kind: 'image', shrunk: false },
    { source: second, file: second, kind: 'image', shrunk: false },
  ]);

  assert.deepEqual(applied.items.map((item) => item.id), [stagedEntries[1]!.id], '被删的 a 没有复活');
  assert.ok(applied.dropped.includes(goneId));
  assert.equal(readAttachments(applied.buckets, 'bot-b').length, 1, '别的 Bot 的桶原样');
  assert.equal(readAttachments(applied.buckets, 'bot-b')[0]!.id, 'b-own');
});

test('A4: 超出数量上限的尾部文件不入列，但仍交给 prepareAttachments 产出提示', async () => {
  const existing = Array.from({ length: 7 }, (_, i) => fakeFile(`exist-${i}.txt`, 'text/plain', 4));
  const incoming = Array.from({ length: 3 }, (_, i) => fakeFile(`inc-${i}.txt`, 'text/plain', 4));
  const staged = stageIncomingFiles(new Map([['bot-a', existing.map((file, i) => ({
    id: `e-${i}`,
    file,
    kind: 'text' as const,
    uploadStatus: 'ready' as const,
    progress: 100,
  }))]]), 'bot-a', incoming);

  assert.deepEqual(staged.entries.map((item) => item.file.name), ['inc-0.txt'], '只剩 1 个空位');
  assert.deepEqual(staged.skipped.map((file) => file.name), ['inc-1.txt', 'inc-2.txt']);

  const { prepared, errorMessage } = await prepareAttachments(incoming, { existingFiles: existing });
  assert.equal(prepared.length, 1);
  assert.match(errorMessage, /一次最多 8 个文件。/);
});

// ---------------------------------------------------- D：名额只算合法文件（独立评审发现的回归）
//
// 老实现：`prepareAttachments` 只把**通过校验**的文件计入 8 个名额，所以「9 个里 1 个非法」时
// 8 个合法文件全进。两段式（先同步入列）如果按原始顺序先截 8 个，非法文件就白占一格、第 9 个
// 合法文件被 `skipped`，还提示「一次最多 8 个文件。」——D 组锁住修正后的语义。

test('D0: 同步预判只判同步能确定的（不猜未知扩展名）', () => {
  assert.equal(isSyncRejectedAttachment(fakeFile('huge.jpg', 'image/jpeg', 21 * 1024 * 1024)), true);
  assert.equal(
    isSyncRejectedAttachment(fakeFile('photo.jpg', 'image/jpeg', 5 * 1024 * 1024)),
    false,
    '5MB 的 jpeg 压完能过（3.4MB 是压缩后的判据），不能同步判死',
  );
  assert.equal(isSyncRejectedAttachment(new File([], 'empty.txt', { type: 'text/plain' })), true);
  assert.equal(isSyncRejectedAttachment(fakeFile('app.exe', 'application/octet-stream', 8)), true);
  assert.equal(isSyncRejectedAttachment(fakeFile('Dockerfile', '', 8)), false, '没有扩展名要走内容嗅探');
  assert.equal(isSyncRejectedAttachment(fakeFile('data.dat', 'application/octet-stream', 8)), false);
  assert.equal(isSyncRejectedAttachment(fakeFile('notes.txt', 'text/plain', 8)), false);
});

test('D1: 9 个文件里第 1 个是 21MB 图 → 8 个合法文件全部入列，非法那个不出卡片', async () => {
  const huge = fakeFile('huge.jpg', 'image/jpeg', 21 * 1024 * 1024);
  const oks = Array.from(
    { length: 8 },
    (_, i) => new File([new TextEncoder().encode(`hello ${i}`)], `ok-${i}.txt`, { type: 'text/plain' }),
  );
  const files = [huge, ...oks];

  const staged = stageIncomingFiles(new Map(), 'bot-a', files, {
    createPreviewUrl: (file) => `blob:${file.name}`,
  });
  assert.deepEqual(
    staged.entries.map((item) => item.file.name),
    oks.map((file) => file.name),
    '8 个合法文件按顺序填满 8 格（含 ok-7）',
  );
  assert.deepEqual(staged.skipped, [], '没有合法文件被挤掉');
  assert.ok(!staged.entries.some((item) => item.file.name === 'huge.jpg'), '非法文件不占名额、不出卡片');
  assert.equal(readAttachments(staged.buckets, 'bot-a').length, 8);

  const { prepared, errorMessage } = await prepareAttachments(files);
  assert.equal(prepared.length, 8, '合法文件一个不少');
  assert.match(errorMessage, /「huge\.jpg」超过 20MB，请缩小后再发。/, '提示照旧由 prepareAttachments 产出');
  assert.doesNotMatch(errorMessage, /一次最多 8 个文件。/, '这里是「超 20MB」，不是「超名额」');
});

test('D2: 9 个全合法 → 入列 8 个、skipped 1 个，提示「一次最多 8 个文件。」', async () => {
  const files = Array.from(
    { length: 9 },
    (_, i) => new File([new TextEncoder().encode(`hello ${i}`)], `ok-${i}.txt`, { type: 'text/plain' }),
  );

  const staged = stageIncomingFiles(new Map(), 'bot-a', files);
  assert.equal(staged.entries.length, 8);
  assert.deepEqual(staged.skipped.map((file) => file.name), ['ok-8.txt'], '第 9 个才被名额挡下');

  const { prepared, errorMessage } = await prepareAttachments(files);
  assert.equal(prepared.length, 8);
  assert.match(errorMessage, /一次最多 8 个文件。/, '提示里的数字不变');
});

test('D3: 空壳文件不占名额（不同步入列），错误提示还在', async () => {
  const empty = new File([], 'empty.txt', { type: 'text/plain' });
  const oks = Array.from(
    { length: 8 },
    (_, i) => new File([new TextEncoder().encode(`hello ${i}`)], `ok-${i}.txt`, { type: 'text/plain' }),
  );
  const files = [empty, ...oks];

  const staged = stageIncomingFiles(new Map(), 'bot-a', files);
  assert.deepEqual(
    staged.entries.map((item) => item.file.name),
    oks.map((file) => file.name),
    '空壳不占格：8 个合法文件全进',
  );
  assert.deepEqual(staged.skipped, []);

  const { prepared, errorMessage } = await prepareAttachments(files);
  assert.equal(prepared.length, 8);
  assert.match(errorMessage, /「empty\.txt」没有读到内容/);
});

test('D4: 明确二进制扩展名不占名额，判不出来的未知扩展名照旧入列', () => {
  const exe = fakeFile('tool.exe', 'application/octet-stream', 1024);
  const dockerfile = fakeFile('Dockerfile', '', 512);
  const weird = fakeFile('data.dat', 'application/octet-stream', 512);
  const oks = Array.from({ length: 6 }, (_, i) => fakeFile(`ok-${i}.txt`, 'text/plain', 64));

  const staged = stageIncomingFiles(new Map(), 'bot-a', [exe, dockerfile, weird, ...oks]);
  assert.deepEqual(
    staged.entries.map((item) => item.file.name),
    ['Dockerfile', 'data.dat', ...oks.map((file) => file.name)],
    '.exe 同步判掉；没有扩展名 / 未知扩展名的一律先算合法',
  );
  assert.deepEqual(staged.skipped, [], '6 + 2 个没超 8 格');
});

// ------------------------------------------------------------------ B：shrinkImage 提速但语义不变

test('B1: jpeg 源跳过 alpha 探测，原图只画一次，每个候选只编码一次', async () => {
  const file = new File([blobOf(4096, 'image/jpeg')], 'photo.jpg', { type: 'image/jpeg' });
  const env = installFakeDecode({
    width: 4000,
    height: 3000,
    encode: (mime) => blobOf(mime === 'image/webp' ? 900 : 700, mime),
  });
  try {
    const res = await shrinkImage(file);
    assert.equal(res.shrunk, true);
    assert.equal(res.file.type, 'image/jpeg', 'jpeg 比 webp 小 → 取 jpeg');
    assert.equal(res.file.name, 'photo.jpg');

    // 老实现：每个候选新建 1568px 画布、重画一遍原图（最多 6 次）。现在只有一次缩图绘制，
    // 外加一次给缩略图用的小预览（`makePreview`，512px；jpeg 源免 alpha 探测）。
    assert.deepEqual(
      env.draws,
      [{ width: PREVIEW_EDGE, height: 384 }, { width: 1568, height: 1176 }],
      '原图只画一次 + 一次小预览（no alpha probe for jpeg）',
    );
    assert.deepEqual(
      env.encodes,
      ['image/webp', 'image/webp', 'image/jpeg'],
      '小预览一次 webp + 同一轮 webp/jpeg 各编码一次',
    );
    assert.equal(env.fills.length, 1, 'jpeg 候选填一次白底（frame 已在下面，destination-over）');
  } finally {
    env.restore();
  }
});

test('B2: 透明 png 仍只出 webp 候选，不画白底', async () => {
  const file = new File([blobOf(4096, 'image/png')], 'shot.png', { type: 'image/png' });
  const env = installFakeDecode({
    width: 4000,
    height: 3000,
    alpha: 100,
    encode: (mime) => blobOf(800, mime),
  });
  try {
    const res = await shrinkImage(file);
    assert.equal(res.shrunk, true);
    assert.equal(res.file.type, 'image/webp');
    assert.equal(res.file.name, 'shot.webp');
    assert.deepEqual(
      env.draws,
      [{ width: PREVIEW_EDGE, height: 384 }, { width: 64, height: 64 }, { width: 1568, height: 1176 }],
      '一次小预览 + 一次 64px 探测 + 一次缩图',
    );
    assert.equal(env.fills.length, 0, '有 alpha 时不会走 jpeg 候选，不填白底');
    assert.deepEqual(env.encodes, ['image/webp', 'image/webp'], '小预览 + 候选各一次 webp');
  } finally {
    env.restore();
  }
});

test('B3: 编码结果永不更大 —— 全部候选都不更小时原样返回（不是 blocked）', async () => {
  const file = new File([blobOf(4096, 'image/jpeg')], 'photo.jpg', { type: 'image/jpeg' });
  const env = installFakeDecode({
    width: 4000,
    height: 3000,
    encode: (mime) => blobOf(5000, mime),
  });
  try {
    const res = await shrinkImage(file);
    assert.equal(res.file, file, '原图原样返回');
    assert.equal(res.shrunk, false);
    assert.notEqual(res.blocked, true, '「没压小」不等于「不能发」');
    assert.match(res.note ?? '', /原图更小/);
    assert.ok(env.encodes.length <= 6, `编码次数仍受 MAX_ENCODES 限制（实际 ${env.encodes.length}）`);
  } finally {
    env.restore();
  }
});

test('B4: 浏览器写不出 webp 时退回 jpeg（透明源填白底），不再每轮重画原图', async () => {
  const file = new File([blobOf(4096, 'image/png')], 'shot.png', { type: 'image/png' });
  const env = installFakeDecode({
    width: 4000,
    height: 3000,
    alpha: 100,
    // webp 请求返回 png（浏览器静默降级的真实形态），jpeg 正常。
    encode: (mime) => blobOf(900, mime === 'image/webp' ? 'image/png' : 'image/jpeg'),
  });
  try {
    const res = await shrinkImage(file);
    assert.equal(res.shrunk, true);
    assert.equal(res.file.type, 'image/jpeg');
    assert.equal(res.file.name, 'shot.jpg');
    assert.equal(
      env.draws.filter((d) => d.width === 1568).length,
      1,
      '缩图只画一次（老实现是每个候选再画一次）',
    );
    assert.equal(env.fills.length, 1);
  } finally {
    env.restore();
  }
});

test('B5: blocked 语义不变 —— 动图不压扁、直接拒绝', async () => {
  const file = new File([blobOf(4096, 'image/gif')], 'anim.gif', { type: 'image/gif' });
  const env = installFakeDecode({ width: 4000, height: 3000, encode: (mime) => blobOf(900, mime) });
  try {
    const res = await shrinkImage(file);
    assert.equal(res.blocked, true);
    assert.equal(res.file, file);
    assert.match(res.note ?? '', /动图无法自动压缩/);
    assert.equal(env.draws.length, 0, '判定在绘制之前，不做无用功');
  } finally {
    env.restore();
  }
});

// ------------------------------------------------------------------ C：decode 超时兜底

test('C1: 两条解码器都解不出来 → decodeTimeout（专属文案），不是 blocked、也不是「超限」', async () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const originalBitmap = globals.createImageBitmap;
  const originalCanvas = globals.OffscreenCanvas;
  const originalImage = globals.Image;
  globals.createImageBitmap = () => new Promise(() => {});
  globals.OffscreenCanvas = undefined;
  // `<img>` 也挂住：两条路都用光预算才是真超时（bitmap 那份预算 + 兜底那份预算 = decodeTimeoutMs）。
  globals.Image = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {}
  };
  try {
    for (const [name, type] of [
      ['stuck.jpg', 'image/jpeg'],
      ['stuck.heic', 'image/heic'],
    ] as const) {
      const file = fakeFile(name, type);
      const startedAt = Date.now();
      const res = await shrinkImage(file, { decodeTimeoutMs: 60 });
      const elapsed = Date.now() - startedAt;
      assert.equal(res.file, file, `${name} 原文件拿回去重试`);
      assert.equal(res.shrunk, false);
      assert.notEqual(res.blocked, true, `${name} 不能因为手机慢就被拒收`);
      assert.equal(res.decodeTimeout, true, `${name} 必须标成超时，让调用方给专属文案`);
      assert.equal(res.note, DECODE_TIMEOUT_NOTE);
      assert.ok(elapsed < 60 * 3, `总耗时仍守住一个预算（实际 ${elapsed}ms）`);
    }
  } finally {
    globals.createImageBitmap = originalBitmap;
    globals.OffscreenCanvas = originalCanvas;
    globals.Image = originalImage;
  }
});

test('C2: <img> 的 onload/onerror 都不触发 → 超时放行并回收 blob: URL', async () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const originalBitmap = globals.createImageBitmap;
  const originalImage = globals.Image;
  const originalCreate = URL.createObjectURL;
  const { revoked, restore: restoreRevoke } = collectRevoked();

  globals.createImageBitmap = undefined;
  let created = 0;
  URL.createObjectURL = () => {
    created += 1;
    return `blob:stuck-${created}`;
  };
  globals.Image = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      // 永远不触发 load / error，复现「某些机型上两个事件都不来」。
    }
  };

  try {
    const file = fakeFile('stuck.png', 'image/png');
    const res = await shrinkImage(file, { decodeTimeoutMs: 20 });
    assert.equal(res.file, file);
    assert.equal(res.shrunk, false);
    assert.notEqual(res.blocked, true, '超时不是「坏图」，不许 blocked');
    assert.equal(res.decodeTimeout, true, '超时要能被调用方识别（专属文案 + 原地重试）');
    assert.equal(res.note, DECODE_TIMEOUT_NOTE, '文案是超时那条，不是「超过 3.4MB」');
    assert.deepEqual(revoked, ['blob:stuck-1'], '超时后立刻回收 Object URL');
  } finally {
    globals.createImageBitmap = originalBitmap;
    globals.Image = originalImage;
    URL.createObjectURL = originalCreate;
    restoreRevoke();
  }
});


// ------------------------------------------------------------------ F：A1 小预览 / A2 二次解码 / A3 闸门放开

test('F1: 回填时用小预览换掉缩略图并立刻回收原图 URL（全分辨率位图不再驻留）', () => {
  const photo = fakeFile('DSC_0001.jpg', 'image/jpeg', 5 * 1024 * 1024);
  const staged = stageIncomingFiles(new Map(), 'bot-a', [photo], {
    createPreviewUrl: (source) => `blob:original-${(source as File).name}`,
  });
  const shrunkFile = new File([blobOf(120_000, 'image/webp')], 'DSC_0001.webp', { type: 'image/webp' });
  const thumb = blobOf(9_000, 'image/webp');
  const revoked: string[] = [];
  const created: Blob[] = [];

  const applied = applyPreparedAttachments(
    staged.buckets,
    'bot-a',
    staged.entries,
    [{ source: photo, file: shrunkFile, kind: 'image', shrunk: true, preview: thumb }],
    {
      createPreviewUrl: (source) => {
        created.push(source);
        return `blob:thumb-${(source as Blob).size}`;
      },
      revokePreviewUrl: (url) => revoked.push(url),
    },
  );

  const patched = applied.items[0]!;
  assert.equal(created.length, 1, '小预览只建一次 URL');
  assert.equal(created[0], thumb, '建的是小预览 blob，不是原文件');
  assert.equal(patched.previewUrl, 'blob:thumb-9000', '卡片缩略图换成小预览');
  assert.deepEqual(revoked, ['blob:original-DSC_0001.jpg'], '原图 Object URL 立刻回收（这是内存收益本身）');
  assert.equal(patched.id, staged.entries[0]!.id, 'id 不变：同一张卡片、不重挂');
  assert.equal(patched.file, shrunkFile);
  assert.equal(patched.preparing, false);
});

test('F1b: 没有小预览时 URL 原样保留且不回收（换不了 ≠ 把图弄丢）', () => {
  const photo = fakeFile('DSC_0002.jpg', 'image/jpeg', 5 * 1024 * 1024);
  const staged = stageIncomingFiles(new Map(), 'bot-a', [photo], {
    createPreviewUrl: () => 'blob:original-DSC_0002.jpg',
  });
  const revoked: string[] = [];
  const applied = applyPreparedAttachments(
    staged.buckets,
    'bot-a',
    staged.entries,
    [{ source: photo, file: photo, kind: 'image', shrunk: false }],
    { revokePreviewUrl: (url) => revoked.push(url) },
  );
  assert.equal(applied.items[0]!.previewUrl, 'blob:original-DSC_0002.jpg');
  assert.deepEqual(revoked, [], '没换 URL 就不许回收');
});

test('F2: createImageBitmap 挂住时换 <img> 解码器再试一次，仍然能出图（A2）', async () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const originalBitmap = globals.createImageBitmap;
  const originalImage = globals.Image;
  const originalCanvas = globals.OffscreenCanvas;
  const originalCreate = URL.createObjectURL;

  // bitmap 永远不解 —— 只能靠 `<img>` 那条路。
  globals.createImageBitmap = () => new Promise(() => {});
  URL.createObjectURL = () => 'blob:via-img';
  globals.Image = class {
    naturalWidth = 4000;
    naturalHeight = 3000;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.());
    }
  };
  const env = installFakeDecode({ width: 4000, height: 3000, encode: (mime) => blobOf(800, mime) });
  // installFakeDecode 会把 createImageBitmap 换成「立刻成功」的假实现：装回去，让这条路继续挂着。
  globals.createImageBitmap = () => new Promise(() => {});

  try {
    const file = new File([blobOf(5 * 1024 * 1024, 'image/jpeg')], 'big.jpg', { type: 'image/jpeg' });
    const res = await shrinkImage(file, { decodeTimeoutMs: 400 });
    assert.notEqual(res.decodeTimeout, true, 'bitmap 挂住不等于超时：<img> 顶上来了');
    assert.equal(res.shrunk, true, '换了解码器照样压缩成功');
    assert.equal(res.file.type, 'image/webp');
    assert.ok(env.draws.some((d) => d.width === 1568), `<img> 解出来的 4000x3000 照样缩到 1568（实际 ${JSON.stringify(env.draws)}）`);
  } finally {
    globals.createImageBitmap = originalBitmap;
    globals.Image = originalImage;
    globals.OffscreenCanvas = originalCanvas;
    URL.createObjectURL = originalCreate;
    env.restore();
    globals.createImageBitmap = originalBitmap;
    globals.OffscreenCanvas = originalCanvas;
  }
});

test('F3: 解码超时 → 专属文案 + 卡片摘掉（闸门放开）+ 原文件可原地重试（A2/A3）', async () => {
  const photo = fakeFile('photo4000x3000.jpg', 'image/jpeg', 5 * 1024 * 1024);
  const staged = stageIncomingFiles(new Map(), 'bot-a', [photo], {
    createPreviewUrl: () => 'blob:photo4000x3000.jpg',
  });
  assert.equal(pendingAttachmentSendError(staged.entries), PREPARING_SEND_ERROR, '准备中本来就该拦住发送');

  // 压缩层：这张图解码超时（两条解码器都用光预算）。
  const prepared = await prepareAttachments([photo], {
    shrinkImage: async () => ({
      file: photo,
      shrunk: false,
      decodeTimeout: true,
      note: DECODE_TIMEOUT_NOTE,
    }),
  });

  assert.equal(prepared.prepared.length, 0, '没解开的图不该入列');
  assert.match(prepared.errorMessage, /图片解码超时，请重试或换一张/, '提示必须是超时那条');
  assert.doesNotMatch(prepared.errorMessage, /超过 3\.4MB/, '不许再说成「大小超限」');
  assert.equal(prepared.retryable.length, 1, '把原文件留下来给「重试解码」');
  assert.equal(prepared.retryable[0]!.file, photo);
  assert.equal(prepared.retryable[0]!.name, 'photo4000x3000.jpg');

  // 闸门：卡片摘掉之后没有 preparing / uploading 的残留，纯文本立刻能发。
  const revoked: string[] = [];
  const applied = applyPreparedAttachments(staged.buckets, 'bot-a', staged.entries, prepared.prepared, {
    revokePreviewUrl: (url) => revoked.push(url),
  });
  assert.equal(applied.items.length, 0, '超时那张卡片摘掉');
  assert.deepEqual(applied.dropped, [staged.entries[0]!.id]);
  assert.deepEqual(revoked, ['blob:photo4000x3000.jpg'], '连同它的 Object URL 一起回收');
  assert.equal(pendingAttachmentSendError(applied.items), null, '9 秒之后闸门必须自动放开：纯文本能发');

  // 原地重试：拿同一个 File 再走一遍，这次解开了（桩换掉即可）。
  const retried = await prepareAttachments([prepared.retryable[0]!.file], {
    shrinkImage: async () => ({
      file: new File([blobOf(120_000, 'image/webp')], 'photo4000x3000.webp', { type: 'image/webp' }),
      shrunk: true,
      preview: blobOf(4096, 'image/webp'),
    }),
  });
  assert.equal(retried.prepared.length, 1, '重试走的是同一条准备链路');
  assert.equal(retried.retryable.length, 0);
  assert.ok(retried.prepared[0]!.preview, '重试成功后照样带小预览');
});

test('F4: 兜底路径（准备阶段整体抛错）也不留「处理中」——闸门同样放开', async () => {
  const photo = fakeFile('broken.jpg', 'image/jpeg', 4096);
  const staged = stageIncomingFiles(new Map(), 'bot-a', [photo], { createPreviewUrl: () => 'blob:broken.jpg' });
  // 调用方在 catch 里按「一条结果都没有」回填：等价于所有条目被摘掉。
  const applied = applyPreparedAttachments(staged.buckets, 'bot-a', staged.entries, []);
  assert.equal(applied.items.length, 0);
  assert.equal(pendingAttachmentSendError(applied.items), null);
});

// ------------------------------------------------------------------ 接线：先入列、再 await 准备

test('A0: ChatInputBar 先同步入列再去 await 准备（不再是「全部准备完才入列」）', () => {
  // 入列 / 准备 / pagehide 清理搬到 useStagedAttachments；发送闸门仍在 ChatInputBar。
  const src = readWebSource('features/chat/useStagedAttachments.ts');
  const stageAt = src.indexOf('stageIncomingFiles(');
  const prepareAt = src.indexOf('await prepareAttachments(');
  assert.ok(stageAt > 0, '必须先 stageIncomingFiles');
  assert.ok(prepareAt > 0);
  assert.ok(stageAt < prepareAt, '入列必须发生在 await 准备之前（这就是「即时有反馈」）');
  const existingAt = src.indexOf('const existingFiles = readAttachments(');
  assert.ok(existingAt > 0, 'existingFiles 必须从入列前的桶里取');
  assert.ok(
    existingAt < stageAt,
    'existingFiles 在 stage 之前取：已有 7 个 + 再选 3 个合法 → 只进 1 个 + 「一次最多 8 个」',
  );
  assert.ok(src.includes('setPendingFiles(readAttachments(bucketsRef.current, botId))'), '入列后立刻刷新当前 Bot 的视图');
  assert.ok(src.includes('applyPreparedAttachments('), '准备完成后按 source 回填');
  assert.ok(src.includes('keepalive: true'), 'staging 清理逻辑不受影响');
  const barSrc = readWebSource('features/chat/ChatInputBar.tsx');
  assert.ok(barSrc.includes('pendingAttachmentSendError('), '发送闸门与文案只有一处判据');

  const listSrc = readWebSource('features/chat/PendingAttachmentList.tsx');
  assert.ok(listSrc.includes('animate-spin'));
  assert.ok(listSrc.includes("t('chat.attach.preparing')"));
  assert.ok(listSrc.includes('bg-black/40'), '缩略图上盖半透明遮罩');
});

// ------------------------------------------------------------------ 发送按钮：处理中置灰 + 「处理中…」

const { ComposerActionButtons } = await importWeb<
  typeof import('../web/src/features/chat/composer/ComposerActionButtons.js')
>('features/chat/composer/ComposerActionButtons');

test('E1: 附件准备中 → 发送按钮置灰并显示「处理中…」，不再出现「发送」', async () => {
  const html = await renderUi(
    h(ComposerActionButtons, {
      running: false,
      hasContent: true,
      sending: false,
      modelsAvailable: true,
      preparing: true,
      onSubmit: () => {},
      onFollowUp: () => {},
    }),
  );
  const sendButton = html.match(/<button[^>]*>[\s\S]*?处理中…[\s\S]*?<\/button>/)?.[0] ?? '';
  assert.ok(sendButton, '必须渲染出一个「处理中…」按钮');
  assert.match(sendButton, /\bdisabled\b/, '处理中时按钮必须置灰（不是点了再报错）');
  assert.match(sendButton, /data-send-preparing="true"/);
  assert.match(sendButton, /animate-spin/, '图标位置是转圈');
  assert.match(sendButton, /aria-label="图片处理中，请稍候"/);
  // 同一位置不能再冒出可点的「发送」：置灰胶囊**代替**它。
  assert.doesNotMatch(html, /aria-label="发送"/);
});

test('E2: 没有准备中的附件时，发送按钮行为不变（可点 + 「发送」）', async () => {
  const html = await renderUi(
    h(ComposerActionButtons, {
      running: false,
      hasContent: true,
      sending: false,
      modelsAvailable: true,
      preparing: false,
      onSubmit: () => {},
      onFollowUp: () => {},
    }),
  );
  assert.match(html, /aria-label="发送"/);
  assert.doesNotMatch(html, /处理中…/);
  assert.doesNotMatch(html, /data-send-preparing/);
  const sendButton = html.match(/<button[^>]*aria-label="发送"[^>]*>/)?.[0] ?? '';
  assert.ok(sendButton, '空闲 + 有内容时发送按钮可点');
  assert.doesNotMatch(sendButton, /\bdisabled\b/, '有内容且没在发 → 不该禁用');
});

test('E3: 运行中排队情形也只换按钮，不丢「停止生成」', async () => {
  const html = await renderUi(
    h(ComposerActionButtons, {
      running: true,
      hasContent: true,
      sending: false,
      modelsAvailable: true,
      preparing: true,
      onSubmit: () => {},
      onFollowUp: () => {},
      onAbort: () => {},
    }),
  );
  assert.match(html, /aria-label="停止生成"/, '运行中仍能停');
  assert.match(html, /data-send-preparing="true"/, '排队按钮换成置灰的「处理中…」');
  assert.doesNotMatch(html, /aria-label="加入排队"/);
});

test('E4: 接线 —— ChatInputBar 把「有附件在准备」传给 Composer，Composer 传给按钮', () => {
  const barSrc = readWebSource('features/chat/ChatInputBar.tsx');
  assert.match(
    barSrc,
    /preparing=\{pendingFiles\.some\(\(item\) => item\.preparing === true\)\}/,
    'ChatInputBar 必须把 preparing 传下去',
  );
  const composerSrc = readWebSource('features/chat/Composer.tsx');
  assert.match(composerSrc, /preparing=\{preparing\}/, 'Composer 必须把它交给 ComposerActionButtons');
  const btnSrc = readWebSource('features/chat/composer/ComposerActionButtons.tsx');
  assert.match(btnSrc, /disabled/, '胶囊必须 disabled');
  assert.match(btnSrc, /处理中…/);
});

test('G: 待发大图预览携带 fullBlob（处理中不重复挂），ImageLightbox 在 SSR 下安全回退到 previewUrl', async () => {
  const readyBlob = new Blob(['ready-png'], { type: 'image/png' }) as unknown as File;
  Object.defineProperty(readyBlob, 'name', { value: 'shot.png' });
  const prepBlob = new Blob(['prep-png'], { type: 'image/png' }) as unknown as File;
  Object.defineProperty(prepBlob, 'name', { value: 'raw.png' });

  const images = buildPendingLightboxImages([
    {
      id: 'ready-1',
      file: readyBlob,
      kind: 'image',
      previewUrl: 'blob:thumb-512',
      preparing: false,
      uploadStatus: 'ready',
      progress: 100,
    },
    {
      id: 'prep-1',
      file: prepBlob,
      kind: 'image',
      previewUrl: 'blob:raw-url',
      preparing: true,
      uploadStatus: 'uploading',
      progress: 0,
    },
  ]);

  assert.equal(images.length, 2);
  assert.equal(images[0]?.url, 'blob:thumb-512');
  assert.equal(images[0]?.fullBlob, readyBlob);
  assert.equal(images[1]?.url, 'blob:raw-url');
  assert.equal(images[1]?.fullBlob, undefined);

  const lightboxHtml = await renderUi(
    h(ImageLightbox, {
      images,
      index: 0,
      onIndexChange: () => {},
    }),
  );
  assert.ok(lightboxHtml.includes('blob:thumb-512'));
  const lightboxSrc = readWebSource('features/dialogs/ImageLightbox.tsx');
  assert.match(lightboxSrc, /URL\.createObjectURL\(activeBlob\)/);
  assert.match(lightboxSrc, /URL\.revokeObjectURL\(created\)/);
});
