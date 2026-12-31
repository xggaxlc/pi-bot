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
  wrapperAlignItems: string;
  wrapperH: number;
  avatarW: number;
  avatarH: number;
  avatarLeft: number;
  avatarCenterY: number;
  nameSpanW: number;
  nameSpanLeft: number;
  nameSpanCenterY: number;
  nameTextCenterY: number;
  menuBtnW: number;
  menuBtnH: number;
  menuBtnCenterY: number;
  leftRightGap: number;
  deltaToSpan: number;
  deltaToText: number;
  deltaToMenuButton: number;
}

interface SidebarRowReport {
  botId: string;
  wrapperDisplay: string;
  wrapperH: number;
  avatarH: number;
  deltaToTextCol: number;
  dotBottomFromAvatarBottom: number | null;
  dotRightFromAvatarRight: number | null;
}

interface RailButtonReport {
  botName: string;
  btnW: number;
  btnH: number;
  avatarTopInset: number;
  avatarBottomInset: number;
  avatarDeltaToBtnCenter: number;
  dotBottomFromAvatarBottom: number | null;
  dotRightFromAvatarRight: number | null;
}

test('Real Chrome geometry: mobile ChatHeaderBar avatar centers with name/menu button and sidebar md avatar wrappers stay strut-free', {
  skip: CHROME_BINARY ? false : 'No Chromium / Chrome found (set PI_BOT_TEST_CHROME or CHROME_PATH)',
}, async () => {
  const prevEnvChrome = process.env.PI_BOT_TEST_CHROME;
  if (!process.env.PI_BOT_TEST_CHROME && CHROME_BINARY) process.env.PI_BOT_TEST_CHROME = CHROME_BINARY;

  const { ChatHeaderBar } = await importWeb<typeof import('../web/src/features/chat/area/ChatHeaderBar.js')>(
    'features/chat/area/ChatHeaderBar',
  );
  const { SidebarBotRow } = await importWeb<typeof import('../web/src/features/sidebar/SidebarBotRow.js')>(
    'features/sidebar/SidebarBotRow',
  );
  const { SidebarCollapsedRail } = await importWeb<typeof import('../web/src/features/sidebar/SidebarCollapsedRail.js')>(
    'features/sidebar/SidebarCollapsedRail',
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
    const varsOf = (tokens: Record<string, string>) =>
      Object.entries(tokens)
        .map(([k, v]) => `${k}:${v}`)
        .join(';');
    const baseVars = varsOf(BASE_THEME_PACK.light);
    const imessagePack = buildOneThemePack('imessage');

    const baseProps = {
      turns: 1,
      maxTurns: 400,
      turnBudgetTight: false,
      contextTokens: 8200,
      contextWindow: 100_000,
      enabledBotSchedulesCount: 1,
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
      { id: 'zh-short', name: '平台维护', unreadTotal: 0, avatar: { icon: 'bot', color: '#3b82f6' } },
      { id: 'en-short', name: 'Platform', unreadTotal: 3, avatar: { icon: 'bot', color: '#10b981' } },
      {
        id: 'long-name-unread',
        name: '这是一个特别长的机器人名字用于截断校验',
        unreadTotal: 12,
        avatar: { icon: 'bot', color: '#f59e0b' },
      },
    ];

    const headerHtmls = await Promise.all(
      cases.map(async (c) => {
        const markup = await renderUi(
          h(ChatHeaderBar, {
            ...baseProps,
            unreadTotal: c.unreadTotal,
            activeBot: { id: `bot-${c.id}`, name: c.name, avatar: c.avatar } as any,
          }),
        );
        return `<section data-case="${c.id}" data-bot-name="${c.name}">${markup}</section>`;
      }),
    );

    const sidebarRowsHtml = await Promise.all(
      [
        { id: 'sb-run', name: '平台维护', running: true, unread: 0, isActive: true },
        { id: 'sb-unread', name: 'Reviewer', running: false, unread: 2, isActive: false },
      ].map(async (b) =>
        renderUi(
          h(SidebarBotRow, {
            bot: { id: b.id, name: b.name, avatar: { icon: 'bot', color: '#3b82f6' } } as any,
            isActive: b.isActive,
            running: b.running,
            unread: b.unread,
            pendingApprovalsCount: 0,
            botSchedules: [],
            onSelect: () => {},
            menuContent: null,
          }),
        ),
      ),
    );

    const railHtml = await renderUi(
      h(SidebarCollapsedRail, {
        bots: [
          { id: 'sb-run', name: '平台维护', avatar: { icon: 'bot', color: '#3b82f6' } },
          { id: 'sb-unread', name: 'Reviewer', avatar: { icon: 'sparkles', color: '#8b5cf6' } },
        ] as any,
        activeBotId: 'sb-run',
        isLiveRunning: true,
        runningBotIds: new Set(['sb-run']),
        botStatuses: { 'sb-run': 'running', 'sb-unread': 'waiting' },
        unreadByBot: { 'sb-unread': 2 },
        onSelectBot: () => {},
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
  <main id="header-cases">${headerHtmls.join('\n')}</main>
  <div id="sidebar-cases" style="display:flex;align-items:flex-start;gap:24px;padding:16px;">
    <div data-sidebar-root="" style="width:260px" class="p-2 space-y-1">${sidebarRowsHtml.join('\n')}</div>
    <div data-sidebar-root="" class="flex w-14 bg-[var(--bg-sidebar)]">${railHtml}</div>
  </div>
</body>
</html>`;
    fs.writeFileSync(htmlFile, html, 'utf8');

    browser = await launchChromium({ userDataDir: path.join(workDir, 'profile') });
    const page = await browser.newPage();
    await page.navigate(pathToFileURL(htmlFile).href);
    await page.waitFor(`document.querySelectorAll('#header-cases section[data-case] header').length === ${cases.length}`);

    const measureHeaders = () =>
      page.evaluate<HeaderAlignReport[]>(`(() => {
        return Array.from(document.querySelectorAll('#header-cases section[data-case]')).map((sec) => {
          const header = sec.querySelector('header');
          const botName = sec.getAttribute('data-bot-name');
          const avatarBox = header.querySelector('[data-avatar-container][data-avatar-size="xs"]');
          const avatarRoot = avatarBox.parentElement;
          const wrapper = avatarRoot.parentElement;
          const leftGroup = wrapper.parentElement;
          const rightGroup = header.lastElementChild;
          const menuBtn = leftGroup.querySelector('button');
          const nameSpan = Array.from(leftGroup.querySelectorAll('span')).find((el) => el.textContent === botName);
          const textNode = nameSpan.firstChild;
          const range = document.createRange();
          range.selectNodeContents(textNode);

          const hr = header.getBoundingClientRect();
          const wr = wrapper.getBoundingClientRect();
          const ar = avatarBox.getBoundingClientRect();
          const sr = nameSpan.getBoundingClientRect();
          const tr = range.getBoundingClientRect();
          const mr = menuBtn.getBoundingClientRect();
          const lgr = leftGroup.getBoundingClientRect();
          const rgr = rightGroup.getBoundingClientRect();
          const wcs = getComputedStyle(wrapper);

          const avatarCenterY = ar.top + ar.height / 2;
          const r = (n) => Math.round(n * 100) / 100;

          return {
            id: sec.getAttribute('data-case'),
            headerH: r(hr.height),
            wrapperDisplay: wcs.display,
            wrapperAlignItems: wcs.alignItems,
            wrapperH: r(wr.height),
            avatarW: r(ar.width),
            avatarH: r(ar.height),
            avatarLeft: r(ar.left),
            avatarCenterY: r(avatarCenterY),
            nameSpanW: r(sr.width),
            nameSpanLeft: r(sr.left),
            nameSpanCenterY: r(sr.top + sr.height / 2),
            nameTextCenterY: r(tr.top + tr.height / 2),
            menuBtnW: r(mr.width),
            menuBtnH: r(mr.height),
            menuBtnCenterY: r(mr.top + mr.height / 2),
            leftRightGap: r(rgr.left - lgr.right),
            deltaToSpan: r(avatarCenterY - (sr.top + sr.height / 2)),
            deltaToText: r(avatarCenterY - (tr.top + tr.height / 2)),
            deltaToMenuButton: r(avatarCenterY - (mr.top + mr.height / 2)),
          };
        });
      })()`);

    const toVars = varsOf;
    const themes = [
      { id: 'base-light', preset: 'base', isDark: false, vars: baseVars, css: '' },
      { id: 'base-dark', preset: 'base', isDark: true, vars: toVars(BASE_THEME_PACK.dark), css: '' },
      { id: 'imessage-light', preset: 'imessage', isDark: false, vars: toVars(imessagePack.light), css: imessagePack.css ?? '' },
      { id: 'imessage-dark', preset: 'imessage', isDark: true, vars: toVars(imessagePack.dark), css: imessagePack.css ?? '' },
    ];
    const mobileViewports = [
      { width: 390, height: 844 },
      { width: 430, height: 932 },
      { width: 700, height: 800 },
    ];
    const desktopViewports = [
      { width: 768, height: 800 },
      { width: 1280, height: 800 },
    ];

    for (const theme of themes) {
      await page.evaluate(`(() => {
        const root = document.documentElement;
        root.setAttribute('data-theme-preset', ${JSON.stringify(theme.preset)});
        root.setAttribute('style', ${JSON.stringify(theme.vars)});
        root.classList.toggle('dark', ${JSON.stringify(theme.isDark)});
        root.style.colorScheme = ${JSON.stringify(theme.isDark ? 'dark' : 'light')};
        if (${JSON.stringify(theme.preset)} === 'base') {
          root.setAttribute('data-skin-motion', 'off');
          root.removeAttribute('data-skin-glass');
          root.removeAttribute('data-skin-bubble');
        } else {
          root.setAttribute('data-skin-motion', 'ios');
          root.setAttribute('data-skin-glass', 'on');
          root.setAttribute('data-skin-bubble', 'on');
        }
        document.getElementById('extra-theme').textContent = ${JSON.stringify(theme.css)};
      })()`);

      for (const vp of mobileViewports) {
        await page.setViewport(vp.width, vp.height, true);
        await page.waitFor(`window.innerWidth === ${vp.width}`);
        const reports = await measureHeaders();

        for (const row of reports) {
          const ctx = `theme=${theme.id} vp=${vp.width}x${vp.height} ${row.id}`;
          assert.ok(Math.abs(row.headerH - 48) <= 1, `${ctx}: header must render at ~48px height, got ${row.headerH}`);
          assert.equal(row.wrapperDisplay, 'flex', `${ctx}: avatar wrapper display must be flex on mobile (< md)`);
          assert.equal(row.wrapperAlignItems, 'center', `${ctx}: avatar wrapper must center items vertically`);
          assert.ok(Math.abs(row.avatarW - 16) <= 0.5 && Math.abs(row.avatarH - 16) <= 0.5, `${ctx}: xs avatar box must stay 16x16, got ${row.avatarW}x${row.avatarH}`);
          assert.ok(Math.abs(row.wrapperH - row.avatarH) <= 0.5, `${ctx}: wrapper height (${row.wrapperH}) must match avatar height (${row.avatarH}) without line-box extra space`);
          assert.ok(row.nameSpanW > 0, `${ctx}: Bot name must be visible on mobile`);
          assert.ok(Math.abs(row.menuBtnW - 32) <= 0.5 && Math.abs(row.menuBtnH - 32) <= 0.5, `${ctx}: mobile menu button must be visible 32x32, got ${row.menuBtnW}x${row.menuBtnH}`);
          assert.ok(row.avatarLeft + row.avatarW <= row.nameSpanLeft + 0.5, `${ctx}: avatar box must sit left of Bot name without overlap (avatarRight=${row.avatarLeft + row.avatarW}, nameLeft=${row.nameSpanLeft})`);
          assert.ok(row.leftRightGap >= 0, `${ctx}: left group must not overlap right group, gap=${row.leftRightGap}`);
          assert.ok(
            Math.abs(row.deltaToSpan) <= 1,
            `${ctx}: avatar centerY (${row.avatarCenterY}) vs name span centerY (${row.nameSpanCenterY}) differs by ${row.deltaToSpan}px (expected <= 1px)`,
          );
          assert.ok(
            Math.abs(row.deltaToText) <= 1,
            `${ctx}: avatar centerY (${row.avatarCenterY}) vs name text node centerY (${row.nameTextCenterY}) differs by ${row.deltaToText}px (expected <= 1px)`,
          );
          assert.ok(
            Math.abs(row.deltaToMenuButton) <= 1,
            `${ctx}: avatar centerY (${row.avatarCenterY}) vs menu button centerY (${row.menuBtnCenterY}) differs by ${row.deltaToMenuButton}px (expected <= 1px)`,
          );
        }
      }

      for (const vp of desktopViewports) {
        await page.setViewport(vp.width, vp.height, false);
        await page.waitFor(`window.innerWidth === ${vp.width}`);
        const reports = await measureHeaders();
        for (const row of reports) {
          const ctx = `theme=${theme.id} vp=${vp.width} ${row.id}`;
          assert.equal(row.wrapperDisplay, 'none', `${ctx}: avatar wrapper must remain hidden at >= md`);
          assert.equal(row.avatarW, 0, `${ctx}: hidden avatar width must be 0`);
          assert.equal(row.avatarH, 0, `${ctx}: hidden avatar height must be 0`);
          assert.ok(row.nameSpanW > 0, `${ctx}: Bot name must stay visible on desktop even though header avatar is hidden`);
        }
      }

      // Sidebar avatar wrappers (same inline-flex strut root cause): expanded row + collapsed rail.
      const sidebarVps = [
        { width: 390, height: 844, mobile: true },
        { width: 1280, height: 800, mobile: false },
      ];
      for (const vp of sidebarVps) {
        await page.setViewport(vp.width, vp.height, vp.mobile);
        await page.waitFor(`window.innerWidth === ${vp.width}`);
        const sideReport = await page.evaluate<{
          rows: SidebarRowReport[];
          railDisplay: string;
          railButtons: RailButtonReport[];
        }>(`(() => {
          const r = (n) => Math.round(n * 100) / 100;
          const sidebarBoxes = Array.from(document.querySelectorAll('#sidebar-cases [data-sidebar-root]'));
          const rowsBox = sidebarBoxes[0];
          const railBox = sidebarBoxes[1];
          const rail = railBox.firstElementChild;

          const rows = Array.from(rowsBox.querySelectorAll('[data-bot-item]')).map((row) => {
            const avatarBox = row.querySelector('[data-avatar-container][data-avatar-size="md"]');
            const avatarRoot = avatarBox.parentElement;
            const wrapper = avatarRoot.parentElement;
            const textCol = wrapper.nextElementSibling;
            const dot = Array.from(wrapper.children).find((el) => el.tagName === 'SPAN');
            const ar = avatarBox.getBoundingClientRect();
            const wr = wrapper.getBoundingClientRect();
            const tr = textCol.getBoundingClientRect();
            const dr = dot ? dot.getBoundingClientRect() : null;
            return {
              botId: row.getAttribute('data-bot-item'),
              wrapperDisplay: getComputedStyle(wrapper).display,
              wrapperH: r(wr.height),
              avatarH: r(ar.height),
              deltaToTextCol: r((ar.top + ar.height / 2) - (tr.top + tr.height / 2)),
              dotBottomFromAvatarBottom: dr ? r(dr.bottom - ar.bottom) : null,
              dotRightFromAvatarRight: dr ? r(dr.right - ar.right) : null,
            };
          });

          const railButtons = getComputedStyle(rail).display === 'none'
            ? []
            : Array.from(rail.querySelectorAll('button'))
                .filter((b) => b.querySelector('[data-avatar-container][data-avatar-size="md"]'))
                .map((b) => {
                  const avatarBox = b.querySelector('[data-avatar-container][data-avatar-size="md"]');
                  const ar = avatarBox.getBoundingClientRect();
                  const br = b.getBoundingClientRect();
                  const dot = Array.from(b.querySelectorAll('span.absolute')).find((el) => el.classList.contains('bottom-1'));
                  const dr = dot ? dot.getBoundingClientRect() : null;
                  return {
                    botName: avatarBox.parentElement.getAttribute('title'),
                    btnW: r(br.width),
                    btnH: r(br.height),
                    avatarTopInset: r(ar.top - br.top),
                    avatarBottomInset: r(br.bottom - ar.bottom),
                    avatarDeltaToBtnCenter: r((ar.top + ar.height / 2) - (br.top + br.height / 2)),
                    dotBottomFromAvatarBottom: dr ? r(dr.bottom - ar.bottom) : null,
                    dotRightFromAvatarRight: dr ? r(dr.right - ar.right) : null,
                  };
                });

          return { rows, railDisplay: getComputedStyle(rail).display, railButtons };
        })()`);

        assert.equal(sideReport.rows.length, 2, 'sidebar rows fixture must render 2 bot rows');
        for (const row of sideReport.rows) {
          const ctx = `SidebarBotRow theme=${theme.id} vp=${vp.width} bot=${row.botId}`;
          assert.ok(row.wrapperDisplay !== 'none', `${ctx}: avatar wrapper must be rendered`);
          assert.ok(Math.abs(row.avatarH - 28) <= 0.5, `${ctx}: md avatar must stay 28px tall, got ${row.avatarH}`);
          assert.ok(Math.abs(row.wrapperH - row.avatarH) <= 0.5, `${ctx}: wrapper height (${row.wrapperH}) must match 28px avatar without line-box strut descent`);
          assert.ok(Math.abs(row.deltaToTextCol) <= 1, `${ctx}: avatar center must align with text column center (delta=${row.deltaToTextCol}px)`);
          assert.ok(row.dotBottomFromAvatarBottom !== null, `${ctx}: fixture row must render a status dot`);
          assert.ok(Math.abs(row.dotBottomFromAvatarBottom! - 2) <= 1, `${ctx}: status dot bottom must sit 2px below avatar bottom (-bottom-0.5), got ${row.dotBottomFromAvatarBottom}`);
          assert.ok(row.dotRightFromAvatarRight !== null && Math.abs(row.dotRightFromAvatarRight! - 2) <= 1, `${ctx}: status dot right must sit 2px past avatar right (-right-0.5), got ${row.dotRightFromAvatarRight}`);
        }

        if (vp.width < 768) {
          assert.equal(sideReport.railDisplay, 'none', 'collapsed rail must stay hidden below md');
        } else {
          assert.equal(sideReport.railDisplay, 'flex', 'collapsed rail must be flex at >= md');
          assert.equal(sideReport.railButtons.length, 2, 'collapsed rail must render 2 bot buttons');
          for (const btn of sideReport.railButtons) {
            const ctx = `SidebarCollapsedRail theme=${theme.id} vp=${vp.width} bot=${btn.botName}`;
            assert.ok(Math.abs(btn.btnW - 42) <= 1 && Math.abs(btn.btnH - btn.btnW) <= 1, `${ctx}: rail button must be square 42x42 (p-1.5 + 28px avatar), got ${btn.btnW}x${btn.btnH}`);
            assert.ok(Math.abs(btn.avatarDeltaToBtnCenter) <= 1, `${ctx}: avatar center must match button center (delta=${btn.avatarDeltaToBtnCenter}px)`);
            assert.ok(Math.abs(btn.avatarTopInset - btn.avatarBottomInset) <= 1, `${ctx}: avatar top/bottom insets must be symmetric, got ${btn.avatarTopInset}/${btn.avatarBottomInset}`);
            if (btn.dotBottomFromAvatarBottom !== null) {
              assert.ok(Math.abs(btn.dotBottomFromAvatarBottom - 2) <= 1, `${ctx}: status dot bottom must sit 2px below avatar bottom, got ${btn.dotBottomFromAvatarBottom}`);
              assert.ok(btn.dotRightFromAvatarRight !== null && Math.abs(btn.dotRightFromAvatarRight - 2) <= 1, `${ctx}: status dot right must sit 2px past avatar right, got ${btn.dotRightFromAvatarRight}`);
            }
          }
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
