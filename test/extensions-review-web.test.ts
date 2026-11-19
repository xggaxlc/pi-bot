import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

test('sandboxed srcdoc strips <meta http-equiv="refresh"> in every variant', async () => {
  const { buildSandboxedSrcdoc } = await importWeb<typeof import('../web/src/lib/sandboxedIframe.js')>(
    'lib/sandboxedIframe',
  );

  const variants = [
    '<meta http-equiv="refresh" content="0;url=https://evil.example">',
    "<META HTTP-EQUIV='REFRESH' CONTENT='0; url=https://evil.example'>",
    '<meta content="0;url=https://evil.example" http-equiv=refresh>',
    '<meta  http-equiv = "Refresh" content="5">',
    '<meta content="0; url=https://evil.example"\n  http-equiv="refresh" />',
  ];

  for (const meta of variants) {
    const doc = buildSandboxedSrcdoc({
      html: `<div id="ok">hi</div>${meta}`,
      channel: 'ch-refresh',
      theme: 'light',
      cssVars: { '--bg-canvas': '#ffffff' },
    });
    assert.doesNotMatch(doc, /http-equiv\s*=\s*["']?\s*refresh/i, `meta refresh must be stripped: ${meta}`);
    assert.ok(!doc.includes('evil.example'), `redirect target must not survive: ${meta}`);
    assert.ok(doc.includes('id="ok"'), 'payload content is preserved');
    assert.ok(doc.includes('Content-Security-Policy'), 'the injected CSP meta is untouched');
  }

  // Unrelated metas are preserved.
  const keep = buildSandboxedSrcdoc({
    html: '<head><meta name="viewport" content="width=device-width"><meta charset="utf-8"></head><body>x</body>',
    channel: 'ch-keep',
    theme: 'dark',
    cssVars: {},
  });
  assert.ok(keep.includes('name="viewport"'));
  assert.ok(keep.includes('charset="utf-8"'));
});

test('⌘K extension commands refocus the composer when no arguments are needed', async () => {
  const { shouldFocusComposerAfterCommand } = await importWeb<
    typeof import('../web/src/lib/extensionCommands.js')
  >('lib/extensionCommands');

  // Argument-less commands run immediately: nothing else restores focus, so the composer must be refocused.
  assert.equal(shouldFocusComposerAfterCommand(false), true);
  // Commands with arguments go through prefill, which focuses the textarea itself.
  assert.equal(shouldFocusComposerAfterCommand(true), false);

  // Wiring guard: the decision must actually be used by ChatArea.
  const chatArea = readWebSource('features/chat/ChatArea.tsx');
  assert.ok(chatArea.includes('if (shouldFocusComposerAfterCommand(command.takesArgs))'));
  assert.ok(chatArea.includes('focusComposerAfterCommand(composerInputRef)'));
});

test('UiBlockRenderer truncates over-limit block payloads and says so', async () => {
  const extExpr = await importWeb<typeof import('../web/src/lib/extExpr.js')>('lib/extExpr');
  const { limitUiBlocks, MAX_RENDERED_IFRAME_BLOCKS, MAX_RENDERED_UI_BLOCKS } = extExpr;
  assert.equal(MAX_RENDERED_UI_BLOCKS, 50);
  assert.equal(MAX_RENDERED_IFRAME_BLOCKS, 2);

  const sixty = Array.from({ length: 60 }, (_, i) => ({
    type: 'badge_row' as const,
    items: [{ label: `B${i}` }],
  }));
  const limited = limitUiBlocks(sixty as never);
  assert.equal(limited.blocks.length, 50);
  assert.equal(limited.droppedBlocks, 10);
  assert.equal(limited.droppedIframes, 0);

  const manyIframes = [0, 1, 2, 3].map((i) => ({
    type: 'iframe' as const,
    id: `widget-${i}`,
    html: '<b>x</b>',
    height: 120,
  }));
  const limitedIframes = limitUiBlocks(manyIframes as never);
  assert.equal(limitedIframes.blocks.length, 2);
  assert.equal(limitedIframes.droppedIframes, 2);

  const { UiBlockRenderer } = await importWeb<typeof import('../web/src/features/extensions/UiBlockRenderer.js')>(
    'features/extensions/UiBlockRenderer',
  );

  const html = await renderUi(h(UiBlockRenderer, { blocks: sixty }));
  assert.ok(html.includes('B49'), 'the 50th block is rendered');
  assert.ok(!html.includes('B50'), 'blocks past the cap are not rendered');
  assert.match(html, /data-ui-blocks-truncated="10"/);
  assert.ok(html.includes('已省略 10 个超出上限的 UI 块'));

  const iframeHtml = await renderUi(h(UiBlockRenderer, { blocks: manyIframes }));
  const iframeCount = (iframeHtml.match(/data-ext-iframe-wrap=/g) ?? []).length;
  assert.equal(iframeCount, 2, 'at most two sandboxed iframes are mounted');
  assert.match(iframeHtml, /data-ui-blocks-truncated="2"/);

  // Under the caps nothing is truncated.
  const smallHtml = await renderUi(h(UiBlockRenderer, { blocks: sixty.slice(0, 3) }));
  assert.ok(!smallHtml.includes('data-ui-blocks-truncated'));
});

test('server-side block limits reject 60 blocks / 3 iframes (shared constants)', async () => {
  const manifest = await import('../src/domain/extensions-manifest.js');
  assert.equal(manifest.MAX_UI_BLOCKS, 50);
  assert.equal(manifest.MAX_IFRAME_BLOCKS, 2);

  const sixty = Array.from({ length: 60 }, (_, i) => ({ type: 'markdown', content: `block ${i}` }));
  assert.match(manifest.validateUiBlockLimits(sixty) ?? '', /UI block count exceeds limit \(max 50, got 60\)/);

  const iframes = [0, 1, 2].map((i) => ({ type: 'iframe', id: `w${i}`, html: '<b>x</b>' }));
  assert.match(manifest.validateUiBlockLimits(iframes) ?? '', /iframe block count exceeds limit \(max 2\)/);

  assert.equal(manifest.validateUiBlockLimits(sixty.slice(0, 50)), null);
  assert.equal(manifest.validateUiBlockLimits(iframes.slice(0, 2)), null);
});
