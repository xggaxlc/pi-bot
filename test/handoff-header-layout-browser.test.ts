import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildOneThemePack } from '../kernel-plugins/app-skins/skins/packs.js';
import { findChromium, launchChromium, tempDir } from './helpers/cdp.js';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

function probeChromeBinary(): string | null {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  if (process.env.PI_BOT_TEST_CHROME && fs.existsSync(process.env.PI_BOT_TEST_CHROME)) {
    return process.env.PI_BOT_TEST_CHROME;
  }
  // Prefer google-chrome over snap-wrapped /usr/bin/chromium (snap isolates /tmp).
  for (const name of ['google-chrome', 'chromium-browser', 'chromium']) {
    try {
      const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (out && fs.existsSync(out)) return out;
    } catch {
      // Not on PATH.
    }
  }
  return findChromium();
}

const CHROME_BINARY = probeChromeBinary();

interface HeaderReport {
  caseId: string;
  dlgW: number;
  dlgOverflow: number;
  headerOverflow: number;
  metaOverflow: number;
  metaDirectChild: boolean;
  row1ContainsMeta: boolean;
  headerH: number;
  row1H: number;
  avatarW: number;
  avatarH: number;
  avatarRight: number;
  avatarCenterY: number;
  titleLeft: number;
  titleRight: number;
  titleClientWidth: number;
  titleSpanCenterY: number;
  titleTextCenterY: number;
  titleTruncated: boolean;
  statusLeft: number;
  statusRight: number;
  statusCenterY: number;
  closeLeft: number;
  closeRight: number;
  closeTop: number;
  closeW: number;
  closeH: number;
  closeCenterY: number;
  closeInViewport: boolean;
  closeClickable: boolean;
  headerContentLeft: number;
  headerContentRight: number;
  headerTop: number;
  metaLeft: number;
  metaRight: number;
  firstMetaChildLeft: number;
  taskLeft: number;
  taskLines: number;
  badgesPresent: { model: boolean; thinking: boolean; context: boolean; elapsed: boolean };
  badgesBottom: number | null;
  taskTop: number;
  elapsedInsideTaskLine: boolean;
}

test('Real Chrome geometry: BotHandoffDialog aligns avatar with title row and spans metadata full width on mobile & desktop', {
  skip: CHROME_BINARY ? false : 'No Chromium / Chrome found (set PI_BOT_TEST_CHROME or CHROME_PATH)',
}, async () => {
  const prevEnvChrome = process.env.PI_BOT_TEST_CHROME;
  if (!process.env.PI_BOT_TEST_CHROME && CHROME_BINARY) process.env.PI_BOT_TEST_CHROME = CHROME_BINARY;

  installSsrDialogPortal();
  const { BotHandoffDialog } = await importWeb<{ BotHandoffDialog: any }>('features/chat/BotHandoffDialog');
  const { subagentAsTask } = await importWeb<{ subagentAsTask: (run: any) => any }>('features/chat/handoff/handoffDescribe');
  const { BASE_THEME_PACK } = await importWeb<typeof import('../web/src/lib/theme.js')>('lib/theme');

  const now = Date.now();
  const startedAt = now - 8 * 60 * 1000 - 15_000;
  const bot = { id: 'bot-dev', name: '平台维护-Gemini', title: '研发', avatar: { icon: 'bot', color: '#3b82f6' } };
  const longBot = {
    id: 'bot-long',
    // Mix CJK with a long unbroken Latin run so max-content stays well past the ~571px desktop title slot
    // regardless of platform CJK / fallback font advance widths (also guards unbroken-token truncation).
    name:
      '这是一个非常非常长的执行机器人名字用来验证第一行截断而不挤掉状态徽标和关闭按钮-' +
      'LongExecutorNameWithoutSpaces'.repeat(8),
    title: '研发',
    avatar: { icon: 'bot', color: '#10b981' },
  };
  const catalog = [
    {
      id: 'cpa/gpt-5.4',
      name: 'GPT-5.4',
      provider: 'team-gateway',
      contextWindow: 128_000,
      thinkingLevels: ['low', 'medium', 'high'],
    },
  ];

  const baseRun = (over: Record<string, unknown> = {}) => ({
    id: 'sa_header_001',
    botId: bot.id,
    parentConversationId: '1',
    subagentConversationId: null,
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: '排查 subagent 模型透传',
    spec: '检查参数',
    status: 'running',
    progress: '',
    result: '',
    error: '',
    createdAt: startedAt,
    startedAt,
    updatedAt: now,
    completedAt: null,
    ...over,
  });

  const cases = [
    {
      id: 'minimal',
      executor: bot,
      run: baseRun({ status: 'completed', completedAt: now, title: '修复页头对齐' }),
      expectBadges: false,
      expectElapsed: false,
      expectWrap: false,
      expectTruncate: false,
    },
    {
      id: 'full-badges-elapsed',
      executor: bot,
      run: baseRun({
        model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
        thinkingLevel: 'high',
        contextTokens: 24_500,
        contextWindow: 128_000,
      }),
      expectBadges: true,
      expectElapsed: true,
      expectWrap: false,
      expectTruncate: false,
    },
    {
      id: 'long-title-wrap',
      executor: bot,
      run: baseRun({
        model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
        thinkingLevel: 'high',
        contextTokens: 24_500,
        contextWindow: 128_000,
        title:
          '这是一段非常非常长的任务标题用于验证移动端与桌面端都会自动折行而不会产生横向溢出并且可以完整阅读标题内容 ' +
          `https://example.com/${'segment-'.repeat(8)}end`,
      }),
      expectBadges: true,
      expectElapsed: true,
      expectWrap: true,
      expectTruncate: false,
    },
    {
      id: 'long-name-truncate',
      executor: longBot,
      run: baseRun({
        botId: longBot.id,
        model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
        thinkingLevel: 'high',
        contextTokens: 24_500,
        contextWindow: 128_000,
        title: '短标题',
      }),
      expectBadges: true,
      expectElapsed: true,
      expectWrap: false,
      expectTruncate: true,
    },
    {
      id: 'no-badges-long-title',
      executor: bot,
      run: baseRun({
        status: 'completed',
        completedAt: now,
        title:
          '无元信息胶囊时超长任务标题同样应当从 Header 左边距开始占满整行并自动换行而不是横向溢出 ' +
          `https://example.com/${'part-'.repeat(10)}end`,
      }),
      expectBadges: false,
      expectElapsed: false,
      expectWrap: true,
      expectTruncate: false,
    },
  ];

  const workDir = tempDir('pibot-handoff-header-');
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
    const baseLightVars = varsOf(BASE_THEME_PACK.light);
    const imessagePack = buildOneThemePack('imessage');

    const sections = await Promise.all(
      cases.map(async (c) => {
        const markup = await renderUi(
          h(BotHandoffDialog, {
            open: true,
            onOpenChange: () => {},
            task: subagentAsTask(c.run),
            fromBot: c.executor,
            toBot: c.executor,
            allBots: [c.executor],
            availableModels: catalog,
          }),
        );
        return `<section data-case="${c.id}" style="display:none">${markup}</section>`;
      }),
    );

    const html = `<!DOCTYPE html>
<html lang="zh-Hans" data-theme-preset="base" style="${baseLightVars}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>${tailwindCss}</style>
<style id="extra-theme"></style>
</head>
<body class="bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans antialiased m-0">
  ${sections.join('\n')}
</body>
</html>`;
    fs.writeFileSync(htmlFile, html, 'utf8');

    browser = await launchChromium({ userDataDir: path.join(workDir, 'profile') });
    const page = await browser.newPage();
    await page.navigate(pathToFileURL(htmlFile).href);
    await page.waitFor(`document.querySelectorAll('section[data-case]').length === ${cases.length}`);

    const themes = [
      { id: 'base-light', preset: 'base', isDark: false, vars: baseLightVars, css: '' },
      { id: 'base-dark', preset: 'base', isDark: true, vars: varsOf(BASE_THEME_PACK.dark), css: '' },
      { id: 'imessage-light', preset: 'imessage', isDark: false, vars: varsOf(imessagePack.light), css: imessagePack.css ?? '' },
      { id: 'imessage-dark', preset: 'imessage', isDark: true, vars: varsOf(imessagePack.dark), css: imessagePack.css ?? '' },
    ];
    const viewports = [
      { width: 390, height: 844, mobile: true, expectedDlgW: 390 },
      { width: 1280, height: 800, mobile: false, expectedDlgW: 780 },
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

      for (const vp of viewports) {
        await page.setViewport(vp.width, vp.height, vp.mobile);
        await page.waitFor(`window.innerWidth === ${vp.width}`);

        for (const c of cases) {
          // Activate only the current dialog so elementFromPoint tests real hit-testing on the close button.
          await page.evaluate(`(() => {
            document.querySelectorAll('section[data-case]').forEach((el) => {
              el.style.display = el.getAttribute('data-case') === ${JSON.stringify(c.id)} ? 'block' : 'none';
            });
          })()`);
          // Wait for the dialog-in scale animation (finite) to finish before reading bounding rects.
          await page.waitFor(`(() => {
            const dlg = document.querySelector('section[data-case="${c.id}"] [role="dialog"]');
            if (!dlg) return false;
            const finiteRunning = dlg.getAnimations().some((a) => {
              const timing = a.effect?.getComputedTiming();
              return Boolean(timing && timing.iterations !== Infinity && (a.playState === 'running' || a.playState === 'pending'));
            });
            const closeRect = dlg.querySelector('button[aria-label]')?.getBoundingClientRect();
            const closeInViewport = Boolean(closeRect && closeRect.top >= 0 && closeRect.bottom <= window.innerHeight);
            const w = dlg.getBoundingClientRect().width;
            return !finiteRunning && closeInViewport && Math.abs(w - ${vp.expectedDlgW}) <= 1;
          })()`);

          const m = await page.evaluate<HeaderReport>(`(() => {
            const sec = document.querySelector('section[data-case="${c.id}"]');
            const dlg = sec.querySelector('[role="dialog"]');
            const header = dlg.querySelector('[data-handoff-header]');
            const row1 = header.firstElementChild;
            const meta = header.querySelector('[data-handoff-meta]');
            const avatarBox = row1.querySelector('[data-avatar-container][data-avatar-size="md"]');
            const titleSpan = row1.querySelector('span.truncate');
            const statusSpan = titleSpan.nextElementSibling;
            const closeBtn = row1.querySelector('button[aria-label]');
            const taskLine = meta.lastElementChild;
            const modelBadge = meta.querySelector('[data-testid="handoff-model-badge"]');
            const thinkingBadge = meta.querySelector('[data-testid="handoff-thinking-badge"]');
            const contextBadge = meta.querySelector('[data-testid="handoff-context-badge"]');
            const elapsed = meta.querySelector('[data-testid="work-detail-elapsed"]');
            const badgeGroup = modelBadge || thinkingBadge || contextBadge ? meta.firstElementChild : null;

            const hcs = getComputedStyle(header);
            const hr = header.getBoundingClientRect();
            const rr1 = row1.getBoundingClientRect();
            const ar = avatarBox.getBoundingClientRect();
            const tsr = titleSpan.getBoundingClientRect();
            const titleRange = document.createRange();
            titleRange.selectNodeContents(titleSpan);
            const tTextRect = Array.from(titleRange.getClientRects()).filter((x) => x.width > 0 && x.height > 0)[0];
            const sr = statusSpan.getBoundingClientRect();
            const cr = closeBtn.getBoundingClientRect();
            const mr = meta.getBoundingClientRect();
            const firstMetaRect = meta.firstElementChild.getBoundingClientRect();
            const taskRect = taskLine.getBoundingClientRect();

            const hit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
            const closeClickable = Boolean(hit && (hit === closeBtn || closeBtn.contains(hit)));

            // Count distinct visual line boxes across all non-empty text nodes inside taskLine.
            const lineTops = new Set();
            const walker = document.createTreeWalker(taskLine, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
              if (!(node.textContent || '').trim()) continue;
              const range = document.createRange();
              range.selectNodeContents(node);
              for (const rect of Array.from(range.getClientRects())) {
                if (rect.width > 0.5 && rect.height > 0.5) lineTops.add(Math.round(rect.top / 4));
              }
            }

            const r = (n) => Math.round(n * 100) / 100;
            const headerContentLeft = hr.left + parseFloat(hcs.borderLeftWidth) + parseFloat(hcs.paddingLeft);
            const headerContentRight = hr.right - parseFloat(hcs.borderRightWidth) - parseFloat(hcs.paddingRight);

            return {
              caseId: ${JSON.stringify(c.id)},
              dlgW: r(dlg.getBoundingClientRect().width),
              dlgOverflow: r(dlg.scrollWidth - dlg.clientWidth),
              headerOverflow: r(header.scrollWidth - header.clientWidth),
              metaOverflow: r(meta.scrollWidth - meta.clientWidth),
              metaDirectChild: meta.parentElement === header,
              row1ContainsMeta: row1.contains(meta),
              headerH: r(hr.height),
              row1H: r(rr1.height),
              avatarW: r(ar.width),
              avatarH: r(ar.height),
              avatarRight: r(ar.right),
              avatarCenterY: r(ar.top + ar.height / 2),
              titleLeft: r(tsr.left),
              titleRight: r(tsr.right),
              titleClientWidth: r(titleSpan.clientWidth),
              titleSpanCenterY: r(tsr.top + tsr.height / 2),
              titleTextCenterY: r(tTextRect.top + tTextRect.height / 2),
              titleTruncated: titleSpan.scrollWidth > titleSpan.clientWidth + 0.5,
              statusLeft: r(sr.left),
              statusRight: r(sr.right),
              statusCenterY: r(sr.top + sr.height / 2),
              closeLeft: r(cr.left),
              closeRight: r(cr.right),
              closeTop: r(cr.top),
              closeW: r(cr.width),
              closeH: r(cr.height),
              closeCenterY: r(cr.top + cr.height / 2),
              closeInViewport: cr.top >= 0 && cr.bottom <= window.innerHeight,
              closeClickable,
              headerContentLeft: r(headerContentLeft),
              headerContentRight: r(headerContentRight),
              headerTop: r(hr.top),
              metaLeft: r(mr.left),
              metaRight: r(mr.right),
              firstMetaChildLeft: r(firstMetaRect.left),
              taskLeft: r(taskRect.left),
              taskLines: lineTops.size,
              badgesPresent: {
                model: Boolean(modelBadge),
                thinking: Boolean(thinkingBadge),
                context: Boolean(contextBadge),
                elapsed: Boolean(elapsed),
              },
              badgesBottom: badgeGroup ? r(badgeGroup.getBoundingClientRect().bottom) : null,
              taskTop: r(taskRect.top),
              elapsedInsideTaskLine: Boolean(elapsed && taskLine.contains(elapsed)),
            };
          })()`);

          if (theme.id === 'base-light') {
            console.log(
              `[handoff-header-after] vp=${vp.width}x${vp.height} case=${m.caseId} headerH=${m.headerH} row1H=${m.row1H} ` +
                `avatarToTitleDeltaY=${(m.avatarCenterY - m.titleTextCenterY).toFixed(2)} ` +
                `metaIndentX=${(m.metaLeft - m.headerContentLeft).toFixed(2)} ` +
                `firstChildIndentX=${(m.firstMetaChildLeft - m.headerContentLeft).toFixed(2)} ` +
                `taskIndentX=${(m.taskLeft - m.headerContentLeft).toFixed(2)} taskLines=${m.taskLines} ` +
                `titleTrunc=${m.titleTruncated} dlgOv=${m.dlgOverflow} hdrOv=${m.headerOverflow}`,
            );
          }

          const ctx = `theme=${theme.id} vp=${vp.width}x${vp.height} case=${c.id}`;
          assert.ok(m.dlgOverflow <= 1, `${ctx}: dialog must not overflow horizontally (${m.dlgOverflow}px)`);
          assert.ok(m.headerOverflow <= 1, `${ctx}: header must not overflow horizontally (${m.headerOverflow}px)`);
          assert.ok(m.metaOverflow <= 1, `${ctx}: meta block must not overflow horizontally (${m.metaOverflow}px)`);
          assert.equal(m.metaDirectChild, true, `${ctx}: data-handoff-meta must be a direct child of header`);
          assert.equal(m.row1ContainsMeta, false, `${ctx}: row 1 must not contain the metadata block`);
          assert.ok(Math.abs(m.avatarW - 28) <= 0.5 && Math.abs(m.avatarH - 28) <= 0.5, `${ctx}: md avatar must be 28x28`);
          assert.ok(m.row1H <= 36, `${ctx}: row 1 must stay single-line, got ${m.row1H}px`);
          assert.ok(
            Math.abs(m.avatarCenterY - m.titleTextCenterY) <= 1,
            `${ctx}: avatar centerY (${m.avatarCenterY}) vs title text centerY (${m.titleTextCenterY}) delta exceeds 1px`,
          );
          assert.ok(
            Math.abs(m.avatarCenterY - m.titleSpanCenterY) <= 1,
            `${ctx}: avatar centerY (${m.avatarCenterY}) vs title span centerY (${m.titleSpanCenterY}) delta exceeds 1px`,
          );
          assert.ok(
            Math.abs(m.avatarCenterY - m.statusCenterY) <= 1,
            `${ctx}: status badge must align on row 1 with avatar (${m.avatarCenterY} vs ${m.statusCenterY})`,
          );
          assert.ok(
            Math.abs(m.avatarCenterY - m.closeCenterY) <= 1,
            `${ctx}: close button must align on row 1 with avatar (${m.avatarCenterY} vs ${m.closeCenterY})`,
          );
          assert.ok(m.avatarRight <= m.titleLeft + 0.5, `${ctx}: avatar must sit left of title`);
          assert.ok(m.titleClientWidth >= 40, `${ctx}: row 1 title must not be squeezed away (clientWidth=${m.titleClientWidth}px)`);
          assert.ok(m.titleRight <= m.statusLeft + 0.5, `${ctx}: title must not overlap status badge`);
          assert.ok(m.statusRight <= m.closeLeft + 0.5, `${ctx}: status badge must not overlap close button`);
          assert.ok(
            Math.abs(m.metaLeft - m.headerContentLeft) <= 1,
            `${ctx}: meta block left (${m.metaLeft}) must align with header content left (${m.headerContentLeft})`,
          );
          assert.ok(
            Math.abs(m.firstMetaChildLeft - m.headerContentLeft) <= 1,
            `${ctx}: first meta child left (${m.firstMetaChildLeft}) must not indent past header content left (${m.headerContentLeft})`,
          );
          assert.ok(
            Math.abs(m.metaRight - m.headerContentRight) <= 1,
            `${ctx}: meta block right (${m.metaRight}) must span full header content width (${m.headerContentRight})`,
          );
          assert.ok(m.closeW >= 28 && m.closeH >= 28, `${ctx}: close button must stay full size (${m.closeW}x${m.closeH})`);
          assert.ok(
            Math.abs(m.closeRight - m.headerContentRight) <= 1,
            `${ctx}: close button must stay flush right (${m.closeRight} vs ${m.headerContentRight})`,
          );
          assert.ok(m.closeTop - m.headerTop <= 24, `${ctx}: close button must sit in top-right row`);
          assert.equal(m.closeInViewport, true, `${ctx}: close button must stay inside the viewport`);
          assert.equal(m.closeClickable, true, `${ctx}: close button must be visible and hit-testable`);

          assert.deepEqual(m.badgesPresent, {
            model: c.expectBadges,
            thinking: c.expectBadges,
            context: c.expectBadges,
            elapsed: c.expectElapsed,
          }, `${ctx}: unexpected badge/elapsed presence`);
          assert.equal(m.elapsedInsideTaskLine, c.expectElapsed, `${ctx}: elapsed must sit inside the wrapping task line`);

          if (c.expectWrap) {
            assert.ok(m.taskLines >= 2, `${ctx}: long task title must wrap to >= 2 lines, got ${m.taskLines}`);
            assert.ok(
              Math.abs(m.taskLeft - m.headerContentLeft) <= 1,
              `${ctx}: wrapped task title must start at header content left (${m.taskLeft} vs ${m.headerContentLeft})`,
            );
          }
          if (c.expectTruncate) {
            assert.equal(m.titleTruncated, true, `${ctx}: long executor name must truncate cleanly on row 1`);
          }
          if (c.id === 'full-badges-elapsed' && vp.width >= 1280 && m.badgesBottom !== null) {
            assert.ok(m.taskTop < m.badgesBottom, `${ctx}: badges and concise task meta should naturally share one row on desktop`);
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
