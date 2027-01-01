import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

test('sandboxedIframe enforces CSP, escaping, height clamping, and channel-scoped postMessage parsing', async () => {
  const {
    IFRAME_SANDBOX_ATTR,
    IFRAME_SANDBOX_CSP,
    MIN_IFRAME_HEIGHT,
    MAX_IFRAME_HEIGHT,
    DEFAULT_IFRAME_HEIGHT,
    clampIframeHeight,
    buildSandboxedSrcdoc,
    parseIframeMessage,
    SYNCED_THEME_CSS_VARS,
  } = await importWeb<typeof import('../web/src/features/chat/lib/sandboxedIframe.js')>('features/chat/lib/sandboxedIframe');

  assert.equal(IFRAME_SANDBOX_ATTR, 'allow-scripts allow-forms');
  assert.ok(!IFRAME_SANDBOX_ATTR.includes('allow-same-origin'));
  assert.ok(IFRAME_SANDBOX_CSP.includes("connect-src 'none'"));
  assert.ok(IFRAME_SANDBOX_CSP.includes("form-action 'none'"));
  assert.ok(SYNCED_THEME_CSS_VARS.includes('--bg-canvas'));
  assert.ok(!SYNCED_THEME_CSS_VARS.includes('--bg-app' as never));

  assert.equal(clampIframeHeight(undefined), DEFAULT_IFRAME_HEIGHT);
  assert.equal(clampIframeHeight(10), MIN_IFRAME_HEIGHT);
  assert.equal(clampIframeHeight(1200), MAX_IFRAME_HEIGHT);
  assert.equal(clampIframeHeight(310.6), 311);

  const srcdoc = buildSandboxedSrcdoc({
    html: '<div id="x">Hi</div>',
    channel: 'ch</script><!--test-->',
    theme: 'dark',
    cssVars: { '--bg-surface': '#111111', '--text-primary': '#eeeeee', '--bad-injection': 'red; } body{display:none}' },
  });
  assert.ok(srcdoc.includes('http-equiv="Content-Security-Policy"'));
  assert.ok(srcdoc.includes('data-theme="dark"'));
  assert.ok(srcdoc.includes('--bg-surface: #111111;'));
  assert.ok(srcdoc.includes('window.piBot'));
  assert.ok(!srcdoc.includes('ch</script><!--test-->'));
  assert.ok(srcdoc.includes('ch\\u003c/script\\u003e\\u003c!--test--\\u003e'));
  assert.ok(!srcdoc.includes('} body{'));

  assert.equal(parseIframeMessage({ type: 'pi-bot:ready', channel: 'wrong' }, 'ch-test-123'), null);
  assert.deepEqual(parseIframeMessage({ type: 'pi-bot:ready', channel: 'ch-test-123' }, 'ch-test-123'), {
    type: 'pi-bot:ready',
  });
  assert.deepEqual(
    parseIframeMessage({ type: 'pi-bot:resize', channel: 'ch-test-123', height: 9999 }, 'ch-test-123'),
    { type: 'pi-bot:resize', height: MAX_IFRAME_HEIGHT },
  );

  const nestedEvil = JSON.parse(
    '{"nested":{"__proto__":{"p":1},"constructor":"x","prototype":"y","ok":42},"arr":[{"__proto__":{"q":2},"v":1}]}',
  );
  const parsed = parseIframeMessage(
    {
      type: 'pi-bot:action',
      channel: 'ch-nest',
      actionId: 'save',
      values: nestedEvil,
      selectedIds: Array.from({ length: 80 }, (_, i) => (i === 0 ? 'a'.repeat(200) : `id-${i}`)),
    },
    'ch-nest',
  );
  assert.equal(parsed?.type, 'pi-bot:action');
  if (parsed?.type === 'pi-bot:action') {
    const nested = parsed.payload.values?.nested as Record<string, unknown>;
    assert.deepEqual(Object.keys(nested), ['ok']);
    assert.equal(nested.ok, 42);
    const arr = parsed.payload.values?.arr as Array<Record<string, unknown>>;
    assert.deepEqual(Object.keys(arr[0] ?? {}), ['v']);
    assert.equal(parsed.payload.selectedIds?.length, 64);
    assert.equal(parsed.payload.selectedIds?.[0], 'id-1');
    assert.ok(parsed.payload.selectedIds?.every((id) => id.length <= 128));
  }
});

test('sandboxed srcdoc strips meta refresh, resists CSP injection, and preserves $& sequences', async () => {
  const { buildSandboxedSrcdoc } = await importWeb<typeof import('../web/src/features/chat/lib/sandboxedIframe.js')>(
    'features/chat/lib/sandboxedIframe',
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
    assert.doesNotMatch(doc, /http-equiv\s*=\s*["']?\s*refresh/i);
    assert.ok(!doc.includes('evil.example'));
    assert.ok(doc.includes('id="ok"'));
    assert.ok(doc.includes('Content-Security-Policy'));
  }

  for (const attackerHtml of [
    '<!-- <head> --><script>evil()</script>',
    '<div data-x="<head>"></div>',
    '<img src="x"><head></head>',
  ]) {
    const doc = buildSandboxedSrcdoc({
      html: attackerHtml,
      channel: 'ch-sec',
      theme: 'light',
      cssVars: { '--bg-canvas': '#ffffff' },
    });
    const cspIdx = doc.indexOf('http-equiv="Content-Security-Policy"');
    const attackerIdx = doc.indexOf(attackerHtml);
    assert.ok(cspIdx > -1 && attackerIdx > -1 && cspIdx < attackerIdx);
  }

  const quotedHeadDoc = buildSandboxedSrcdoc({
    html: '<head title="a>b"></head>',
    channel: 'ch-sec',
    theme: 'light',
    cssVars: { '--bg-canvas': '#ffffff' },
  });
  assert.ok(quotedHeadDoc.startsWith('<head title="a>b"><meta http-equiv="Content-Security-Policy"'));

  const dollarDoc = buildSandboxedSrcdoc({
    html: '<!doctype html><html><head><title>x</title></head><body>ok</body></html>',
    channel: 'ch-dollar',
    theme: 'light',
    cssVars: { '--text-primary': '$& $$ $1' },
  });
  assert.ok(dollarDoc.includes('--text-primary: $& $$ $1;'));
});
