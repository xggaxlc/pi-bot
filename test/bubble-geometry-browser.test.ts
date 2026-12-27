import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildOneThemePack, createThemePacks } from '../kernel-plugins/app-skins/skins/packs.js';
import { buildStructureCss, minifySkinCss } from '../kernel-plugins/app-skins/skins/structureCss.js';
import { findChromium, launchChromium, tempDir } from './helpers/cdp.js';
import { h, importWeb, renderUi } from './helpers/web.js';

function probeChromeBinary(): string | null {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const fromHelper = findChromium();
  if (fromHelper) return fromHelper;
  for (const name of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (out && fs.existsSync(out)) return out;
    } catch {
      // Not on PATH.
    }
  }
  return null;
}

const CHROME_BINARY = probeChromeBinary();

test('Real Chrome geometry: CollapsibleTextBubble keeps short text single-line and wraps long text within bounds across mobile & desktop', {
  skip: CHROME_BINARY ? false : 'No Chromium / Chrome found (set PI_BOT_TEST_CHROME or CHROME_PATH)',
}, async () => {
  const prevEnvChrome = process.env.PI_BOT_TEST_CHROME;
  if (!process.env.PI_BOT_TEST_CHROME && CHROME_BINARY) process.env.PI_BOT_TEST_CHROME = CHROME_BINARY;

  const { CollapsibleTextBubble } = await importWeb<{ CollapsibleTextBubble: any }>(
    'features/chat/entry/CollapsibleTextBubble',
  );

  const workDir = tempDir('pibot-bubble-geom-');
  const cssOut = path.join(workDir, 'tailwind.css');
  const htmlFile = path.join(workDir, 'index.html');
  let browser: Awaited<ReturnType<typeof launchChromium>> | null = null;

  try {
    // Compile real Tailwind CSS from web/src/index.css without touching public/
    const webDir = path.resolve('web');
    const twBin = path.join(webDir, 'node_modules', '.bin', 'tailwindcss');
    execFileSync(
      twBin,
      ['-i', path.join(webDir, 'src', 'index.css'), '-o', cssOut, '--minify'],
      { cwd: webDir, stdio: 'pipe' },
    );
    const tailwindCss = fs.readFileSync(cssOut, 'utf8');
    const imessagePack = buildOneThemePack('imessage');
    const lightVars = Object.entries(imessagePack.light)
      .map(([k, v]) => `${k}:${v}`)
      .join(';');

    const shortCases = ['继续', '好', '嗯', 'hello', '我的意思是问你 怎么做'];
    const longCases = [
      '这是一段非常长的中文消息，用来验证在手机窄屏和桌面视口下用户气泡能够到达最大宽度上限后正常折行，而不会横向溢出整个聊天消息流容器。'.repeat(2),
      'x'.repeat(120),
      `https://example.com/${'segment-'.repeat(20)}end`,
    ];

    const renderBubbleRow = async (id: string, text: string) => {
      const markup = await renderUi(
        h(CollapsibleTextBubble, { text, copyText: text }),
      );
      return `<div data-case="${id}" data-user-row="" class="group flex flex-col items-end gap-1.5 min-w-0 max-w-full">${markup}</div>`;
    };
    const shortRows = await Promise.all(shortCases.map((txt, i) => renderBubbleRow(`short-${i}`, txt)));
    const longRows = await Promise.all(longCases.map((txt, i) => renderBubbleRow(`long-${i}`, txt)));

    const html = `<!DOCTYPE html>
<html lang="zh-Hans" data-theme-preset="imessage" data-skin-bubble="on" data-skin-mobile-full="1" data-skin-glass="on" data-skin-motion="ios" style="${lightVars}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>${tailwindCss}</style>
<style data-theme-pack-css="imessage">${imessagePack.css}</style>
</head>
<body class="bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans antialiased">
  <div data-chat-scroll="" class="chat-scroll-pane px-3 sm:px-6 lg:px-10 py-4" style="width:100%;overflow-y:auto;overflow-x:hidden;">
    <div data-chat-stream="" class="chat-stream max-w-[780px] mx-auto w-full space-y-3">
      ${shortRows.join('\n')}
      ${longRows.join('\n')}
    </div>
  </div>
</body>
</html>`;
    fs.writeFileSync(htmlFile, html, 'utf8');

    browser = await launchChromium({ userDataDir: path.join(workDir, 'profile') });
    const page = await browser.newPage();
    await page.navigate(pathToFileURL(htmlFile).href);
    await page.waitFor('document.querySelectorAll("[data-user-bubble]").length === ' + (shortCases.length + longCases.length));

    const viewports = [
      { width: 393, height: 852, mobile: true, maxRatio: 0.88 },
      { width: 320, height: 700, mobile: true, maxRatio: 0.88 },
      { width: 1280, height: 800, mobile: false, maxRatio: 0.85 },
    ];

    for (const vp of viewports) {
      await page.setViewport(vp.width, vp.height, vp.mobile);
      const report = await page.evaluate<{
        streamWidth: number;
        streamScrollWidth: number;
        rows: Array<{ id: string; wrapW: number; bubbleW: number; bubbleH: number; lineCount: number }>;
      }>(`(() => {
        const stream = document.querySelector('[data-chat-stream]');
        const rows = Array.from(document.querySelectorAll('[data-case]')).map((row) => {
          const wrap = row.querySelector('[data-user-bubble-wrap]');
          const bubble = row.querySelector('[data-user-bubble]');
          const textDiv = bubble.firstElementChild;
          const range = document.createRange();
          range.selectNodeContents(textDiv);
          const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0.5 && r.height > 0.5);
          // Count distinct visual lines by bucketing vertical midpoint within 4px.
          const lines = [];
          for (const r of rects) {
            const cy = r.top + r.height / 2;
            if (!lines.some((y) => Math.abs(y - cy) < 4)) lines.push(cy);
          }
          const wr = wrap.getBoundingClientRect();
          const br = bubble.getBoundingClientRect();
          return {
            id: row.getAttribute('data-case'),
            wrapW: Math.round(wr.width * 10) / 10,
            bubbleW: Math.round(br.width * 10) / 10,
            bubbleH: Math.round(br.height * 10) / 10,
            lineCount: lines.length,
          };
        });
        return {
          streamWidth: Math.round(stream.clientWidth * 10) / 10,
          streamScrollWidth: Math.round(stream.scrollWidth * 10) / 10,
          rows,
        };
      })()`);

      assert.ok(
        report.streamScrollWidth <= report.streamWidth + 1,
        `vp=${vp.width}: chat-stream overflows horizontally (${report.streamScrollWidth} > ${report.streamWidth})`,
      );
      const expectedCap = Math.min(report.streamWidth * vp.maxRatio, 600) + 1.5;
      console.log(`[bubble-geometry] vp=${vp.width} stream=${report.streamWidth}/${report.streamScrollWidth}`, JSON.stringify(report.rows));

      for (let i = 0; i < shortCases.length; i += 1) {
        const row = report.rows.find((r) => r.id === `short-${i}`)!;
        assert.equal(
          row.lineCount,
          1,
          `vp=${vp.width} text="${shortCases[i]}": expected 1 line, got ${row.lineCount} (wrapW=${row.wrapW}, bubbleW=${row.bubbleW}, bubbleH=${row.bubbleH})`,
        );
        assert.ok(
          Math.abs(row.bubbleW - row.wrapW) <= 1,
          `vp=${vp.width} text="${shortCases[i]}": bubbleW (${row.bubbleW}) must match wrapW (${row.wrapW})`,
        );
      }
      for (let i = 0; i < longCases.length; i += 1) {
        const row = report.rows.find((r) => r.id === `long-${i}`)!;
        assert.ok(row.bubbleW <= expectedCap, `vp=${vp.width} long-${i}: bubbleW ${row.bubbleW} exceeds cap ${expectedCap}`);
        assert.ok(row.lineCount >= 2, `vp=${vp.width} long-${i}: expected wrapped multi-line text, got ${row.lineCount}`);
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
    if (prevEnvChrome === undefined) delete process.env.PI_BOT_TEST_CHROME;
    else process.env.PI_BOT_TEST_CHROME = prevEnvChrome;
  }
});

test('Real Chrome CSSOM: minifySkinCss matches original CSSRule list for all 8 packs, overrides, and edge cases', {
  skip: CHROME_BINARY ? false : 'No Chromium / Chrome found (set PI_BOT_TEST_CHROME or CHROME_PATH)',
}, async () => {
  const prevEnvChrome = process.env.PI_BOT_TEST_CHROME;
  if (!process.env.PI_BOT_TEST_CHROME && CHROME_BINARY) process.env.PI_BOT_TEST_CHROME = CHROME_BINARY;

  const workDir = tempDir('pibot-css-equiv-');
  const htmlFile = path.join(workDir, 'index.html');
  let browser: Awaited<ReturnType<typeof launchChromium>> | null = null;
  try {
    const packs = createThemePacks();
    const samples: Array<{ name: string; raw: string; min: string }> = packs.map((pack) => {
      const raw = buildStructureCss(`html[data-theme-preset="${pack.id}"]`);
      return { name: `pack:${pack.id}`, raw, min: minifySkinCss(raw) };
    });
    const customIm = buildOneThemePack('imessage', {
      accent: 'orange',
      iconSurface: 'circle',
      iconShape: 'squircle',
    });
    samples.push({
      name: 'pack:imessage-custom',
      raw: customIm.css ?? '',
      min: minifySkinCss(customIm.css ?? ''),
    });
    const edgeCssList: Array<[string, string]> = [
      ['edge:comment-selector', 'div/*x*/.cls{color:red}'],
      ['edge:url-comment', '.a{background:url(data:image/svg+xml;utf8,a/*b);color:blue}'],
      ['edge:url-braces', '.a{background:url(data:image/svg+xml;utf8,a{b;c:d;});color:blue}'],
      ['edge:scope', '@scope (.card) to (.footer) { div .child { color: red; } }'],
      ['edge:starting-style', '@starting-style { div .box { opacity: 0; } }'],
    ];
    for (const [name, raw] of edgeCssList) {
      samples.push({ name, raw, min: minifySkinCss(raw) });
    }

    fs.writeFileSync(htmlFile, '<!DOCTYPE html><html><head><meta charset="utf-8" /></head><body></body></html>', 'utf8');
    browser = await launchChromium({ userDataDir: path.join(workDir, 'profile') });
    const page = await browser.newPage();
    await page.navigate(pathToFileURL(htmlFile).href);

    const script = [
      '(() => {',
      '  const samples = ' + JSON.stringify(samples) + ';',
      // TS 字符串里写双反斜杠，内嵌脚本文本里才是正则 \s（原先只写单个反斜杠导致变成了匹配字母 s）
      '  const norm = (s) => s.replace(/\\s+/g, " ").replace(/\\s*([{},;>~])\\s*/g, "$1").trim();',
      '  const serializeRules = (rules) => Array.from(rules).map((r) => {',
      '    if (r.cssRules) {',
      '      return {',
      '        type: r.constructor.name,',
      '        header: norm(r.conditionText || r.name || r.cssText.split("{")[0] || ""),',
      '        children: serializeRules(r.cssRules),',
      '      };',
      '    }',
      '    return {',
      '      type: r.constructor.name,',
      '      selector: r.selectorText ? norm(r.selectorText) : "",',
      '      cssText: norm(r.cssText),',
      '    };',
      '  });',
      '  const parse = (cssText) => {',
      '    const sheet = new CSSStyleSheet();',
      '    sheet.replaceSync(cssText);',
      '    return serializeRules(sheet.cssRules);',
      '  };',
      '  return samples.map(({ name, raw, min }) => {',
      '    const a = parse(raw);',
      '    const b = parse(min);',
      '    const aj = JSON.stringify(a);',
      '    const bj = JSON.stringify(b);',
      '    if (aj !== bj) {',
      '      const maxLen = Math.max(a.length, b.length);',
      '      let diff = "len " + a.length + " vs " + b.length;',
      '      for (let i = 0; i < maxLen; i += 1) {',
      '        if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) {',
      '          diff = "rule[" + i + "] raw=" + JSON.stringify(a[i]) + " min=" + JSON.stringify(b[i]);',
      '          break;',
      '        }',
      '      }',
      '      return { name, ok: false, reason: diff };',
      '    }',
      '    return { name, ok: true };',
      '  });',
      '})()',
    ].join('\n');

    const results = await page.evaluate<Array<{ name: string; ok: boolean; reason?: string }>>(script);
    const failed = results.filter((r) => !r.ok);
    assert.deepEqual(failed, [], `CSSOM mismatch: ${JSON.stringify(failed, null, 2)}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
    if (prevEnvChrome === undefined) delete process.env.PI_BOT_TEST_CHROME;
    else process.env.PI_BOT_TEST_CHROME = prevEnvChrome;
  }
});
