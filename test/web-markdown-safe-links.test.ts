/**
 * Markdown 链接与图片安全 / 可用性收口回归测试。
 *
 * 钉住：
 * 1. `lib/safeUrl` 白名单只放行 `http:` / `https:` / `mailto:`（图片另放行本实例 `/api/bots/:id/uploads/:name`）；
 *    `file://`、`vscode://`、`javascript:`、本地绝对/相对路径、`#anchor` 一律拒绝；
 * 2. 三处 Markdown 渲染器（`MessageRenderer`、`InlineMarkdown`、`DecisionMarkdown`）对不可跳转链接不渲染 `<a>`，
 *    直接退回普通文本或保留原有行内 `<code>`，点击不会新开空白页或 404；
 * 3. `InlineMarkdown`、`MessageRenderer` 与 `DecisionMarkdown` 对无效图片来源不渲染 `<a href="">` 或破损 `<img src="">`。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { resolveSafeHttpUrl, resolveSafeMarkdownHref, resolveSafeMarkdownImageSrc } = await importWeb<{
  resolveSafeHttpUrl: (raw: unknown, options?: { allowCredentials?: boolean }) => string | undefined;
  resolveSafeMarkdownHref: (raw: unknown) => string | undefined;
  resolveSafeMarkdownImageSrc: (raw: unknown) => string | undefined;
}>('lib/safeUrl');

const { MessageRenderer } = await importWeb<{ MessageRenderer: any }>('features/chat/MessageRenderer');
const { InlineMarkdown } = await importWeb<{ InlineMarkdown: any }>('components/InlineMarkdown');
const { DecisionMarkdown } = await importWeb<{ DecisionMarkdown: any }>('features/board/decision/DecisionMarkdown');

test('safeUrl 纯函数白名单与边界过滤', () => {
  // 允许的超链接
  assert.equal(resolveSafeMarkdownHref('https://github.com/xggaxlc/pi-bot/pull/593'), 'https://github.com/xggaxlc/pi-bot/pull/593');
  assert.equal(resolveSafeMarkdownHref(' http://localhost:3210/test '), 'http://localhost:3210/test');
  assert.equal(resolveSafeMarkdownHref('mailto:duwei@example.com'), 'mailto:duwei@example.com');

  // 拒绝 file:// / 自定义协议 / 脚本 / 本地或相对路径 / 锚点 / 畸形 URL
  for (const bad of [
    undefined,
    '',
    '   ',
    'file:///workspace/pi-bot/web/src/features/dialogs/ImageLightbox.tsx',
    'vscode://file/home/user/a.ts',
    'cursor://file/home/user/a.ts',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    '/home/user/a.ts',
    'src/app.ts',
    '../refactor/09-gaps.md',
    'backend-structure.md',
    '#section',
    '//evil.com/path',
    'https:example.com',
    'https:\t//example.com',
    'mailto:',
    'mailto:?subject=hi',
  ]) {
    assert.equal(resolveSafeMarkdownHref(bad), undefined, `应拒绝超链接：${String(bad)}`);
  }

  // 图片来源：允许 http(s) 与本实例 uploads，拒绝其他一切本地/相对/空路径
  assert.equal(resolveSafeMarkdownImageSrc('https://example.com/pic.png'), 'https://example.com/pic.png');
  assert.equal(resolveSafeMarkdownImageSrc('/api/bots/b1/uploads/shot123.png'), '/api/bots/b1/uploads/shot123.png');
  for (const badImg of [
    '',
    'file:///home/user/pic.png',
    'data:image/png;base64,AAA',
    'javascript:alert(1)',
    'relative.png',
    '/home/user/pic.png',
    '/api/bots/b1/uploads/../secret.png',
  ]) {
    assert.equal(resolveSafeMarkdownImageSrc(badImg), undefined, `应拒绝图片来源：${String(badImg)}`);
  }

  // OAuth URL：allowCredentials=false 拒绝内嵌凭据
  assert.equal(resolveSafeHttpUrl('https://accounts.google.com/o/oauth2/auth', { allowCredentials: false }), 'https://accounts.google.com/o/oauth2/auth');
  assert.equal(resolveSafeHttpUrl('http://127.0.0.1:8080/authorize', { allowCredentials: false }), 'http://127.0.0.1:8080/authorize');
  assert.equal(resolveSafeHttpUrl('https://user:pass@evil.com/auth', { allowCredentials: false }), undefined);
  assert.equal(resolveSafeHttpUrl('javascript:alert(1)', { allowCredentials: false }), undefined);
});

test('MessageRenderer：文件/相对/危险链接退回正文或保留代码胶囊，仅保留安全外链与图片', async () => {
  const md = [
    '- 改动：[ImageLightbox.tsx](file:///workspace/pi-bot/web/src/features/dialogs/ImageLightbox.tsx)、[`acp-direct-chat.ts`](file:///home/user/acp-direct-chat.ts)',
    '- 相对：[09-gaps.md](../refactor/09-gaps.md) / [绝对](/home/user/foo.ts) / [VS Code](vscode://file/a.ts) / [锚点](#sec) / [脚本](javascript:alert(1))',
    '- 外链：[PR #593](https://github.com/xggaxlc/pi-bot/pull/593) · duwei@example.com',
    '- 无效图：![本地图](file:///home/user/a.png) ![相对图](a.png)',
    '- 有效图：![线上图](https://example.com/ok.png) ![附件图](/api/bots/b1/uploads/ok.png)',
  ].join('\n');

  const html = await renderUi(h(MessageRenderer, { content: md }));

  // 文件 / 相对 / 危险链接不能渲染成 <a>
  assert.match(html, /ImageLightbox\.tsx/);
  assert.match(html, /<code[^>]*>acp-direct-chat\.ts<\/code>/);
  assert.match(html, /09-gaps\.md/);
  assert.match(html, /绝对/);
  assert.match(html, /VS Code/);
  assert.match(html, /锚点/);
  assert.match(html, /脚本/);

  const anchors = html.match(/<a\b[^>]*>[\s\S]*?<\/a>/g) ?? [];
  assert.equal(anchors.length, 2, `只允许保留 PR 外链与 mailto 共 2 个 <a>，实际：${JSON.stringify(anchors)}`);
  assert.ok(anchors.some((a) => a.includes('href="https://github.com/xggaxlc/pi-bot/pull/593"') && a.includes('PR #593')));
  assert.ok(anchors.some((a) => a.includes('href="mailto:duwei@example.com"') && a.includes('duwei@example.com')));

  // 无效图不得渲染 <img src="">，有效图正常渲染
  assert.match(html, /本地图/);
  assert.match(html, /相对图/);
  const imgs = html.match(/<img\b[^>]*>/g) ?? [];
  assert.equal(imgs.length, 2, `只应渲染 2 张有效图片，实际：${JSON.stringify(imgs)}`);
  assert.ok(imgs.some((img) => img.includes('src="https://example.com/ok.png"')));
  assert.ok(imgs.some((img) => img.includes('src="/api/bots/b1/uploads/ok.png"')));
});

test('InlineMarkdown：file:// 与相对路径不渲染成 <a>，无效图不渲染成空 href <a>', async () => {
  const md = [
    '已改 [work-subagent.ts](file:///home/user/work-subagent.ts) 与 [说明](docs/readme.md)，',
    '详见 [PR](https://example.com/pr/1)。',
    '![本地图](file:///home/user/a.png) ![线上图](https://example.com/pic.png)',
  ].join(' ');

  const html = await renderUi(h(InlineMarkdown, { text: md }));
  assert.match(html, /work-subagent\.ts/);
  assert.match(html, /说明/);
  assert.match(html, /本地图/);

  const anchors = html.match(/<a\b[^>]*>[\s\S]*?<\/a>/g) ?? [];
  assert.equal(anchors.length, 2, `只保留安全外链与有效图片链接共 2 个 <a>，实际：${JSON.stringify(anchors)}`);
  assert.ok(anchors.some((a) => a.includes('href="https://example.com/pr/1"') && a.includes('PR')));
  assert.ok(anchors.some((a) => a.includes('href="https://example.com/pic.png"') && a.includes('线上图')));
  assert.equal(html.includes('href=""'), false, '不允许出现空 href 自跳链');
});

test('DecisionMarkdown：块级/行内只放行安全外链，按钮内文件引用不加下划线', async () => {
  const blockHtml = await renderUi(
    h(DecisionMarkdown, {
      content: '请查看 [a.ts](file:///home/user/a.ts) 与 [文档](https://example.com/doc) ![本地图](file:///a.png)',
    }),
  );
  assert.match(blockHtml, /a\.ts/);
  assert.match(blockHtml, /本地图/);
  const blockAnchors = blockHtml.match(/<a\b[^>]*>[\s\S]*?<\/a>/g) ?? [];
  assert.equal(blockAnchors.length, 1);
  assert.ok(blockAnchors[0]!.includes('href="https://example.com/doc"'));
  assert.equal(blockHtml.includes('<img'), false, '无效本地图不渲染 <img>');

  const inlineHtml = await renderUi(
    h(DecisionMarkdown, {
      inline: true,
      content: '确认 [b.ts](src/b.ts) 或 [公告](https://example.com/note)',
    }),
  );
  assert.match(inlineHtml, /b\.ts/);
  const inlineAnchors = inlineHtml.match(/<a\b[^>]*>[\s\S]*?<\/a>/g) ?? [];
  assert.equal(inlineAnchors.length, 1);
  assert.ok(inlineAnchors[0]!.includes('href="https://example.com/note"'));

  // inButton：文件链接既不出 <a> 也不加 underline；有效外链文本保留 underline
  const btnFileHtml = await renderUi(
    h(DecisionMarkdown, {
      inline: true,
      inButton: true,
      content: '修改 [c.ts](file:///home/user/c.ts)',
    }),
  );
  assert.match(btnFileHtml, /c\.ts/);
  assert.equal(btnFileHtml.includes('<a '), false);
  assert.equal(btnFileHtml.includes('underline'), false, '按钮内非外链引用不应带下划线');

  const btnExtHtml = await renderUi(
    h(DecisionMarkdown, {
      inline: true,
      inButton: true,
      content: '查看 [规范](https://example.com/spec)',
    }),
  );
  assert.equal(btnExtHtml.includes('<a '), false);
  assert.match(btnExtHtml, /<span class="underline">规范<\/span>/);
});
