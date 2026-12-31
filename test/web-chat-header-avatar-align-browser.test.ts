import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildOneThemePack } from '../kernel-plugins/app-skins/skins/packs.js';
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

interface HeaderAlignReport {
  id: string;
  headerH: number;
  wrapperDisplay: string;
  wrapperLineHeight: string;
  wrapperAlignItems: string;
  wrapperH: number;
  avatarW: number;
  avatarH: number;
  avatarCenterY: number;
  nameFontSize: string;
  nameLineHeight: string;
  nameSpanH: number;
  nameSpanCenterY: number;
  nameTextH: number;
  nameTextCenterY: number;
  avatarLeft: number;
  nameSpanLeft: number;
  deltaToSpan: number;
  deltaToText: number;
}

test('Real Chrome geometry: mobile ChatHeaderBar aligns xs BotAvatarIcon vertically with Bot name and hides it on desktop', {
  skip: CHROME_BINARY ? false : 'No Chromium / Chrome found (set PI_BOT_TEST_CHROME or CHROME_PATH)',
}, async () => {
  const prevEnvChrome = process.env.PI_BOT_TEST_CHROME;
  if (!process.env.PI_BOT_TEST_CHROME && CHROME_BINARY) process.env.PI_BOT_TEST_CHROME = CHROME_BINARY;

  const { ChatHeaderBar } = await importWeb<typeof import('../web/src/features/chat/area/ChatHeaderBar.js')>(
    'features/chat/area/ChatHeaderBar',
  );
  const { BASE_THEME_PACK } = await importWeb<typeof import('../web/src/lib/theme.js')>('lib/theme');

  const workDir = tempDir('pibot-chat-header-align-');
  const cssOut = path.join(workDir, 'tailwind.css');
  const htmlFile = path.join(workDir, 'index.html');
  let browser: Awaited<ReturnType<typeof launchChromium>> | null = null;

  try {
    const webDir = path.resolve('web');
    const twBin = path.join(webDir, 'node_modules', '.bin', 'tailwindcss');
    execFileSync(
      twBin,
      ['-i', path.join(webDir, 'src', 'index.css'), '-o', cssOut, '--minify'],
      { cwd: webDir, stdio: 'pipe' },
    );
    const tailwindCss = fs.readFileSync(cssOut, 'utf8');
    const baseVars = Object.entries(BASE_THEME_PACK.light)
      .map(([k, v]) => `${k}:${v}`)
      .join(';');
    const imessagePack = buildOneThemePack('imessage');
    const imessageVars = Object.entries(imessagePack.light)
      .map(([k, v]) => `${k}:${v}`)
      .join(';');

    const baseProps = {
      unreadTotal: 0,
      turns: 1,
      maxTurns: 400,
      turnBudgetTight: false,
      contextTokens: 8200,
      contextWindow: 100_000,
      enabledBotSchedulesCount: 0,
      runningBotSchedulesCount: 0,
      stoppableCount: 0,
      rightPanelOpen: false,
      hasRunningTasks: false,
      onOpenMobileMenu: () => {},
      onOpenCommandPalette: () => {},
      onOpenSchedulesInspector: () => {},
      onOpenStopAll: () => {},
      onOpenConfirmReset: () => {},
      onToggleRightPanel: () => {},
    };

    const cases = [
      { id: 'zh-short', name: '平台维护', avatar: { icon: 'bot', color: '#3b82f6' } },
      { id: 'en-short', name: 'Platform', avatar: { icon: 'bot', color: '#10b981' } },
      { id: 'long-name', name: '这是一个特别长的机器人名字用于截断校验', avatar: { icon: 'bot', color: '#f59e0b' } },
    ];

    const headerHtmls = await Promise.all(
      cases.map(async (c) => {
        const markup = await renderUi(
          h(ChatHeaderBar, {
            ...baseProps,
            activeBot: { id: `bot-${c.id}`, name: c.name, avatar: c.avatar } as any,
          }),
        );
        return `<section data-case="${c.id}" data-bot-name="${c.name}">${markup}</section>`;
      }),
    );

    const html = `<!DOCTYPE html>
<html lang="zh-Hans" data-theme-preset="base" style="${baseVars}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>${tailwindCss}</style>
<style id="extra-theme"></style>
</head>
<body class="bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans antialiased">
  ${headerHtmls.join('\n')}
</body>
</html>`;
    fs.writeFileSync(htmlFile, html, 'utf8');

    browser = await launchChromium({ userDataDir: path.join(workDir, 'profile') });
    const page = await browser.newPage();
    await page.navigate(pathToFileURL(htmlFile).href);
    await page.waitFor(`document.querySelectorAll('section[data-case] header').length === ${cases.length}`);

    const measure = () =>
      page.evaluate<HeaderAlignReport[]>(`(() => {
        return Array.from(document.querySelectorAll('section[data-case]')).map((sec) => {
          const header = sec.querySelector('header');
          const botName = sec.getAttribute('data-bot-name');
          const avatarBox = header.querySelector('[data-avatar-container][data-avatar-size="xs"]');
          const avatarRoot = avatarBox.parentElement;
          const wrapper = avatarRoot.parentElement;
          const nameSpan = Array.from(header.querySelectorAll('span')).find((el) => el.textContent === botName);
          const textNode = nameSpan.firstChild;
          const range = document.createRange();
          range.selectNodeContents(textNode);

          const hr = header.getBoundingClientRect();
          const wr = wrapper.getBoundingClientRect();
          const ar = avatarBox.getBoundingClientRect();
          const sr = nameSpan.getBoundingClientRect();
          const tr = range.getBoundingClientRect();
          const wcs = getComputedStyle(wrapper);
          const ncs = getComputedStyle(nameSpan);

          const avatarCenterY = ar.top + ar.height / 2;
          const nameSpanCenterY = sr.top + sr.height / 2;
          const nameTextCenterY = tr.top + tr.height / 2;
          const r = (n) => Math.round(n * 100) / 100;

          return {
            id: sec.getAttribute('data-case'),
            headerH: r(hr.height),
            wrapperDisplay: wcs.display,
            wrapperLineHeight: wcs.lineHeight,
            wrapperAlignItems: wcs.alignItems,
            wrapperH: r(wr.height),
            avatarW: r(ar.width),
            avatarH: r(ar.height),
            avatarCenterY: r(avatarCenterY),
            nameFontSize: ncs.fontSize,
            nameLineHeight: ncs.lineHeight,
            nameSpanH: r(sr.height),
            nameSpanCenterY: r(nameSpanCenterY),
            nameTextH: r(tr.height),
            nameTextCenterY: r(nameTextCenterY),
            avatarLeft: r(ar.left),
            nameSpanLeft: r(sr.left),
            deltaToSpan: r(avatarCenterY - nameSpanCenterY),
            deltaToText: r(avatarCenterY - nameTextCenterY),
          };
        });
      })()`);

    const themes = [
      { id: 'base', preset: 'base', vars: baseVars, css: '' },
      { id: 'imessage', preset: 'imessage', vars: imessageVars, css: imessagePack.css ?? '' },
    ];
    const mobileViewports = [
      { width: 390, height: 844 },
      { width: 430, height: 932 },
    ];
    const desktopViewports = [
      { width: 768, height: 800 },
      { width: 1280, height: 800 },
    ];

    for (const theme of themes) {
      await page.evaluate(`(() => {
        document.documentElement.setAttribute('data-theme-preset', ${JSON.stringify(theme.preset)});
        document.documentElement.setAttribute('style', ${JSON.stringify(theme.vars)});
        document.getElementById('extra-theme').textContent = ${JSON.stringify(theme.css)};
      })()`);

      for (const vp of mobileViewports) {
        await page.setViewport(vp.width, vp.height, true);
        const reports = await measure();
        console.log(`[chat-header-avatar-align] theme=${theme.id} vp=${vp.width}x${vp.height}`, JSON.stringify(reports));

        for (const row of reports) {
          assert.notEqual(row.wrapperDisplay, 'none', `theme=${theme.id} vp=${vp.width} ${row.id}: avatar should be visible on mobile`);
          assert.ok(Math.abs(row.avatarW - 16) <= 0.5 && Math.abs(row.avatarH - 16) <= 0.5, `theme=${theme.id} vp=${vp.width} ${row.id}: xs avatar box must stay 16x16, got ${row.avatarW}x${row.avatarH}`);
          assert.ok(Math.abs(row.wrapperH - row.avatarH) <= 0.5, `theme=${theme.id} vp=${vp.width} ${row.id}: wrapper height (${row.wrapperH}) must match avatar height (${row.avatarH}) without line-box extra space`);
          assert.ok(row.avatarLeft < row.nameSpanLeft, `theme=${theme.id} vp=${vp.width} ${row.id}: avatar must sit left of Bot name`);
          assert.ok(
            Math.abs(row.deltaToSpan) <= 1,
            `theme=${theme.id} vp=${vp.width} ${row.id}: avatar centerY (${row.avatarCenterY}) vs name span centerY (${row.nameSpanCenterY}) differs by ${row.deltaToSpan}px (expected <= 1px)`,
          );
          assert.ok(
            Math.abs(row.deltaToText) <= 1,
            `theme=${theme.id} vp=${vp.width} ${row.id}: avatar centerY (${row.avatarCenterY}) vs name text node centerY (${row.nameTextCenterY}) differs by ${row.deltaToText}px (expected <= 1px)`,
          );
        }
      }

      for (const vp of desktopViewports) {
        await page.setViewport(vp.width, vp.height, false);
        const reports = await measure();
        for (const row of reports) {
          assert.equal(row.wrapperDisplay, 'none', `theme=${theme.id} vp=${vp.width} ${row.id}: avatar wrapper must remain hidden at >= md`);
          assert.equal(row.avatarW, 0, `theme=${theme.id} vp=${vp.width} ${row.id}: hidden avatar width must be 0`);
          assert.equal(row.avatarH, 0, `theme=${theme.id} vp=${vp.width} ${row.id}: hidden avatar height must be 0`);
        }
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
    if (prevEnvChrome === undefined) delete process.env.PI_BOT_TEST_CHROME;
    else process.env.PI_BOT_TEST_CHROME = prevEnvChrome;
  }
});
