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

const BOT = {
  id: 'bot-worker',
  name: 'Dev Worker',
  icon: 'robot',
  color: 'emerald',
  group: 'default',
  soul: '',
  model: { provider: 'fake', modelId: 'fake-1' },
};
const DELEGATOR = { ...BOT, id: 'bot-pm', name: 'PM' };

const T0 = 1_760_000_000_000;
const entry = (patch: Record<string, unknown> & { id: string; role: string }): any => ({
  conversationId: 'conv-handoff',
  text: '',
  ts: T0,
  seq: 1,
  kind: 'app.chat',
  ...patch,
});

function buildHandoffRows(): any[] {
  return [
    entry({ id: 't1-tool-1', seq: 1, role: 'tool', toolName: 'read', toolArgs: { path: 'a.ts' }, text: 'ok', ts: T0 }),
    entry({ id: 't1-tool-2', seq: 2, role: 'tool', toolName: 'bash', toolArgs: { command: 'ls' }, text: 'ok', ts: T0 + 1000 }),
    entry({ id: 't1-msg-1', seq: 3, role: 'assistant', text: 'First paragraph after initial process summary.', ts: T0 + 2000 }),
    entry({ id: 't1-tool-3', seq: 4, role: 'tool', toolName: 'read', toolArgs: { path: 'b.ts' }, text: 'ok', ts: T0 + 3000 }),
    entry({ id: 't1-tool-4', seq: 5, role: 'tool', toolName: 'bash', toolArgs: { command: 'pwd' }, text: 'ok', ts: T0 + 4000 }),
    entry({ id: 't1-msg-2', seq: 6, role: 'assistant', text: 'Second paragraph after continuation process summary.', ts: T0 + 5000 }),
  ];
}

function buildHandoffBodyFirstRows(): any[] {
  return [
    entry({ id: 't2-msg-1', seq: 11, role: 'assistant', text: 'Opening paragraph for a turn that starts with body text.', ts: T0 + 10_000 }),
    entry({ id: 't2-tool-1', seq: 12, role: 'tool', toolName: 'read', toolArgs: { path: 'c.ts' }, text: 'ok', ts: T0 + 11_000 }),
    entry({ id: 't2-tool-2', seq: 13, role: 'tool', toolName: 'bash', toolArgs: { command: 'git status' }, text: 'ok', ts: T0 + 12_000 }),
    entry({ id: 't2-msg-2', seq: 14, role: 'assistant', text: 'Closing paragraph after continuation process summary.', ts: T0 + 13_000 }),
  ];
}

function buildTopicRows(): any[] {
  return [
    entry({ id: 'th-tool-1', seq: 21, role: 'tool', toolName: 'read', toolArgs: { path: 'x.ts' }, text: 'ok', ts: T0 + 20_000 }),
    entry({ id: 'th-tool-2', seq: 22, role: 'tool', toolName: 'bash', toolArgs: { command: 'npm test' }, text: 'ok', ts: T0 + 21_000 }),
    entry({ id: 'th-msg-1', seq: 23, role: 'assistant', text: 'Topic history body after first process group.', ts: T0 + 22_000 }),
    entry({ id: 'th-tool-3', seq: 24, role: 'tool', toolName: 'read', toolArgs: { path: 'y.ts' }, text: 'ok', ts: T0 + 23_000 }),
    entry({ id: 'th-tool-4', seq: 25, role: 'tool', toolName: 'bash', toolArgs: { command: 'echo ok' }, text: 'ok', ts: T0 + 24_000 }),
    entry({ id: 'th-msg-2', seq: 26, role: 'assistant', text: 'Topic history body after continuation process group.', ts: T0 + 25_000 }),
    entry({ id: 'th-user-break', seq: 27, role: 'user', text: 'Follow-up question', ts: T0 + 26_000 }),
    entry({ id: 'th-msg-3', seq: 28, role: 'assistant', text: 'Topic history body-first turn.', ts: T0 + 27_000 }),
    entry({ id: 'th-tool-5', seq: 29, role: 'tool', toolName: 'read', toolArgs: { path: 'z.ts' }, text: 'ok', ts: T0 + 28_000 }),
    entry({ id: 'th-tool-6', seq: 30, role: 'tool', toolName: 'bash', toolArgs: { command: 'true' }, text: 'ok', ts: T0 + 29_000 }),
    entry({ id: 'th-msg-4', seq: 31, role: 'assistant', text: 'Topic history continuation after body-first start.', ts: T0 + 30_000 }),
  ];
}

interface MeasureRow {
  kind: 'turn-header' | 'process-icon' | 'body' | 'status';
  label: string;
  left: number;
  offsetFromInner: number;
  boxOffsetFromInner?: number;
}

interface CaseReport {
  innerLeft: number;
  scrollWidth: number;
  clientWidth: number;
  avatarCount: number;
  visibleAvatars: number;
  rows: MeasureRow[];
}

function assertClose(actual: number, expected: number, tol: number, msg: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${msg}: actual=${actual.toFixed(2)}, expected=${expected.toFixed(2)} (tol=${tol})`,
  );
}

test('Real Chrome geometry: handoff & topic-history dialogs align continuation rows on mobile-full=1 without regressing other modes', {
  skip: CHROME_BINARY ? false : 'No Chromium / Chrome found (set PI_BOT_TEST_CHROME or CHROME_PATH)',
}, async () => {
  const prevEnvChrome = process.env.PI_BOT_TEST_CHROME;
  if (!process.env.PI_BOT_TEST_CHROME && CHROME_BINARY) process.env.PI_BOT_TEST_CHROME = CHROME_BINARY;

  const { HandoffTimeline } = await importWeb<{ HandoffTimeline: any }>('features/chat/handoff/HandoffTimeline');
  const { LiveBubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');
  const { ProcessStepGroup } = await importWeb<{ ProcessStepGroup: any }>('features/chat/ProcessStepGroup');
  const { MessageBubbleRow } = await importWeb<{ MessageBubbleRow: any }>('features/chat/entry/MessageBubbleRow');
  const { buildFoldedProcessLayout } = await importWeb<{
    buildFoldedProcessLayout: (entries: any[], opts: { showThinking: boolean; showTools: boolean }) => {
      hidden: Set<number>;
      anchors: Map<number, any>;
      thinkingFolded: Set<number>;
    };
  }>('lib/processGroup');
  const { buildHandoffTimelineView } = await importWeb<{
    buildHandoffTimelineView: (rows: any[], opts: { showThinking: boolean; showTools: boolean; liveRunning?: boolean }) => any;
  }>('lib/taskExecutionView');

  const renderTopicStream = async (entries: any[]): Promise<string> => {
    const layout = buildFoldedProcessLayout(entries, { showThinking: true, showTools: true });
    let inAssistantTurn = false;
    const children: any[] = [];
    entries.forEach((item, index) => {
      if (layout.hidden.has(index)) return;
      const processGroup = layout.anchors.get(index);
      if (processGroup) {
        const showTurnHeader = !inAssistantTurn;
        inAssistantTurn = true;
        children.push(
          h(ProcessStepGroup, {
            key: processGroup.id,
            group: processGroup,
            turnHeader: showTurnHeader
              ? { activeBot: BOT, timestamp: item.ts, timestampLabel: '12:00' }
              : undefined,
          }),
        );
        return;
      }
      if (item.role === 'user' || item.role === 'assistant' || item.role === 'bot-file') {
        const isBotSide = item.role === 'assistant' || item.role === 'bot-file';
        const hideHeader = isBotSide && inAssistantTurn;
        inAssistantTurn = isBotSide;
        children.push(
          h(MessageBubbleRow, {
            key: item.id,
            entry: item,
            displayTs: item.ts,
            activeBot: BOT,
            allBots: [DELEGATOR, BOT],
            showThinking: true,
            hideHeader,
            onSelectBot: () => {},
          }),
        );
      }
    });
    return renderUi(h('div', { style: { display: 'contents' } }, ...children));
  };

  const handoffRows = buildHandoffRows().map((e) => ({ entry: e, roundStart: false }));
  const handoffLayout = buildHandoffTimelineView(handoffRows, { showThinking: true, showTools: true, liveRunning: true });
  const handoffTimelineHtml = await renderUi(
    h(HandoffTimeline, {
      rows: handoffRows,
      showThinking: true,
      showTools: true,
      executorBot: BOT,
      executorName: BOT.name,
      delegatorName: DELEGATOR.name,
      timelineView: handoffLayout,
      allBots: [DELEGATOR, BOT],
      onOpenBot: () => {},
    }),
  );
  const liveBubbleHtml = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: 'Streaming reply aligned with continuation rows.',
      tools: [
        { callId: 'live-1', name: 'read', status: 'done', output: 'ok' },
        { callId: 'live-2', name: 'bash', status: 'done', output: 'ok' },
      ],
      activeBot: BOT,
      allBots: [DELEGATOR, BOT],
      showThinking: true,
      showTools: true,
      hideHeader: handoffLayout.liveHideHeader,
      onSelectBot: () => {},
    }),
  );
  const liveWaitingHtml = await renderUi(
    h(LiveBubble, {
      running: true,
      waitingForUser: true,
      partial: '',
      activeBot: BOT,
      allBots: [DELEGATOR, BOT],
      showThinking: true,
      showTools: true,
      hideHeader: true,
      onSelectBot: () => {},
    }),
  );

  const bodyFirstRows = buildHandoffBodyFirstRows().map((e) => ({ entry: e, roundStart: false }));
  const handoffBodyFirstHtml = await renderUi(
    h(HandoffTimeline, {
      rows: bodyFirstRows,
      showThinking: true,
      showTools: true,
      executorBot: BOT,
      executorName: BOT.name,
      delegatorName: DELEGATOR.name,
      allBots: [DELEGATOR, BOT],
      onOpenBot: () => {},
    }),
  );

  const topicHtml = await renderTopicStream(buildTopicRows());
  const mainChatHtml = await renderTopicStream(buildTopicRows().slice(0, 6));

  const workDir = tempDir('pibot-handoff-align-');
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
    const imessagePack = buildOneThemePack('imessage');
    const lightVars = Object.entries(imessagePack.light)
      .map(([k, v]) => `${k}:${v}`)
      .join(';');

    const html = `<!DOCTYPE html>
<html lang="zh-Hans" data-theme-preset="imessage" data-skin-bubble="on" data-skin-mobile-full="1" data-skin-glass="on" data-skin-motion="ios" style="${lightVars}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>${tailwindCss}</style>
<style id="theme-pack-css" data-theme-pack-css="imessage">${imessagePack.css}</style>
</head>
<body class="bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans antialiased m-0">
  <div class="p-0 space-y-6">
    <div id="dlg-handoff" role="dialog" aria-label="Handoff console" class="w-full max-w-[780px] mx-auto bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[var(--radius-xl)] overflow-hidden flex flex-col">
      <div class="pt-4 pb-3.5 px-4 sm:px-6 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] text-sm font-bold">Dev Worker · Task</div>
      <div data-case="handoff" class="chat-stream flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-3.5 sm:px-6 py-4 bg-[color-mix(in_srgb,var(--bg-canvas)_55%,transparent)]">
        ${handoffTimelineHtml}
        ${liveBubbleHtml}
      </div>
    </div>

    <div id="dlg-handoff-body-first" role="dialog" aria-label="Handoff body-first" class="w-full max-w-[780px] mx-auto bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[var(--radius-xl)] overflow-hidden flex flex-col">
      <div class="pt-4 pb-3.5 px-4 sm:px-6 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] text-sm font-bold">Dev Worker · Body-first</div>
      <div data-case="handoff-body-first" class="chat-stream flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-3.5 sm:px-6 py-4 bg-[color-mix(in_srgb,var(--bg-canvas)_55%,transparent)]">
        ${handoffBodyFirstHtml}
      </div>
    </div>

    <div id="dlg-handoff-waiting" role="dialog" aria-label="Handoff waiting" class="w-full max-w-[780px] mx-auto bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[var(--radius-xl)] overflow-hidden flex flex-col">
      <div data-case="handoff-waiting" class="chat-stream flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-3.5 sm:px-6 py-4 bg-[color-mix(in_srgb,var(--bg-canvas)_55%,transparent)]">
        ${liveWaitingHtml}
      </div>
    </div>

    <div id="dlg-topic" role="dialog" aria-label="Topic history" class="w-full max-w-3xl mx-auto bg-[var(--bg-elevated)] border border-[var(--border-subtle)] rounded-[var(--radius-xl)] overflow-hidden flex flex-col">
      <div class="px-4 py-3 sm:px-5 border-b border-[var(--border-subtle)] text-[15px] font-semibold">Topic History</div>
      <div data-case="topic-history" class="chat-stream min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3 py-3 sm:px-5 sm:py-4">
        ${topicHtml}
      </div>
    </div>

    <div data-chat-scroll="" class="chat-scroll-pane px-3 sm:px-6 lg:px-10 py-4 bg-[var(--bg-canvas)]">
      <div data-case="main-chat" data-chat-stream="" class="chat-stream max-w-[780px] mx-auto w-full">
        ${mainChatHtml}
      </div>
    </div>
  </div>
</body>
</html>`;
    fs.writeFileSync(htmlFile, html, 'utf8');

    browser = await launchChromium({ userDataDir: path.join(workDir, 'profile') });
    const page = await browser.newPage();
    await page.navigate(pathToFileURL(htmlFile).href);
    await page.waitFor('document.querySelectorAll("[data-case]").length === 5');

    const measureScript = `(caseName) => {
      const container = document.querySelector('[data-case="' + caseName + '"]');
      if (!container) return null;
      const cStyle = getComputedStyle(container);
      const cRect = container.getBoundingClientRect();
      const innerLeft = cRect.left + parseFloat(cStyle.borderLeftWidth || '0') + parseFloat(cStyle.paddingLeft || '0');
      const avatars = Array.from(container.querySelectorAll('[data-assistant-avatar]'));
      const visibleAvatars = avatars.filter((el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0;
      });
      // Also count any BotAvatarIcon not marked with data-assistant-avatar inside assistant rows
      const unmarkedAvatarContainers = Array.from(container.querySelectorAll('[data-avatar-container]')).filter((el) => {
        if (el.closest('[data-user-row]') || el.closest('[data-handoff-bubble=""]')) return false;
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0;
      });
      const textLeft = (el) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if ((node.textContent || '').trim()) {
            const range = document.createRange();
            range.selectNodeContents(node);
            const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
            if (rects.length > 0) return rects[0].left;
          }
        }
        return el.getBoundingClientRect().left;
      };
      const rows = [];
      const rowNodes = Array.from(container.querySelectorAll('[data-assistant-body] > div:first-child, button[data-process-header][data-process-summary], .prose p, [role="status"]'));
      for (const el of rowNodes) {
        let kind;
        let left;
        let boxOffsetFromInner;
        let label = '';
        if (el.matches('button[data-process-header][data-process-summary]')) {
          kind = 'process-icon';
          const icon = el.querySelector('svg');
          left = icon ? icon.getBoundingClientRect().left : textLeft(el);
          label = (el.textContent || '').trim().slice(0, 36);
        } else if (el.matches('.prose p')) {
          kind = 'body';
          left = textLeft(el);
          const prose = el.closest('.prose');
          if (prose) boxOffsetFromInner = prose.getBoundingClientRect().left - innerLeft;
          label = (el.textContent || '').trim().slice(0, 36);
        } else if (el.matches('[role="status"]')) {
          kind = 'status';
          left = textLeft(el);
          label = (el.textContent || '').trim().slice(0, 36);
        } else if (el.matches('[data-assistant-body] > div:first-child') && el.querySelector('.font-semibold') && !el.querySelector('[data-process-group]') && !el.querySelector('.prose')) {
          kind = 'turn-header';
          const nameEl = el.querySelector('.font-semibold');
          left = nameEl ? textLeft(nameEl) : textLeft(el);
          label = (nameEl ? nameEl.textContent : el.textContent || '').trim().slice(0, 36);
        } else {
          continue;
        }
        rows.push({ kind, label, left, offsetFromInner: left - innerLeft, boxOffsetFromInner });
      }
      return {
        innerLeft,
        scrollWidth: container.scrollWidth,
        clientWidth: container.clientWidth,
        avatarCount: avatars.length,
        visibleAvatars: Math.max(visibleAvatars.length, unmarkedAvatarContainers.length),
        rows,
      };
    }`;

    const setMode = async (mode: { width: number; height: number; mobile: boolean; skin: 'imessage' | null; mobileFull?: '0' | '1' }) => {
      await page.setViewport(mode.width, mode.height, mode.mobile);
      await page.evaluate(`(() => {
        const html = document.documentElement;
        const style = document.getElementById('theme-pack-css');
        const skin = ${JSON.stringify(mode.skin)};
        if (!skin) {
          html.removeAttribute('data-theme-preset');
          html.removeAttribute('data-skin-bubble');
          html.removeAttribute('data-skin-mobile-full');
          html.removeAttribute('data-skin-glass');
          html.removeAttribute('data-skin-motion');
          if (style) style.disabled = true;
        } else {
          html.setAttribute('data-theme-preset', skin);
          html.setAttribute('data-skin-bubble', 'on');
          html.setAttribute('data-skin-mobile-full', ${JSON.stringify(mode.mobileFull ?? '1')});
          html.setAttribute('data-skin-glass', 'on');
          html.setAttribute('data-skin-motion', 'ios');
          if (style) style.disabled = false;
        }
        void document.body.offsetHeight;
      })()`);
    };

    const measure = async (caseName: string): Promise<CaseReport> => {
      const r = await page.evaluate<CaseReport | null>(`(${measureScript})(${JSON.stringify(caseName)})`);
      assert.ok(r, `Missing case ${caseName}`);
      return r;
    };

    // 1. 393px, skin on, mobile-full=1
    await setMode({ width: 393, height: 852, mobile: true, skin: 'imessage', mobileFull: '1' });

    const shotDir = process.env.PI_BOT_SAVE_SCREENSHOTS;
    if (shotDir) {
      fs.mkdirSync(shotDir, { recursive: true });
      await page.evaluate(`document.getElementById('dlg-handoff')?.scrollIntoView({ block: 'start' })`);
      await page.screenshot(path.join(shotDir, 'handoff-393-mobile-full-1.png'));
      await page.evaluate(`document.getElementById('dlg-topic')?.scrollIntoView({ block: 'start' })`);
      await page.screenshot(path.join(shotDir, 'topic-history-393-mobile-full-1.png'));
      await page.evaluate(`window.scrollTo(0, 0)`);
    }

    const mHandoff = await measure('handoff');
    assert.ok(mHandoff.scrollWidth <= mHandoff.clientWidth + 1, `handoff mobile-full=1 overflow: ${mHandoff.scrollWidth} > ${mHandoff.clientWidth}`);
    assert.equal(mHandoff.visibleAvatars, 0, `handoff mobile-full=1 should hide all avatars, got ${mHandoff.visibleAvatars}`);
    assert.equal(mHandoff.rows.length, 7, `expected header + 3 process icons + 3 body paragraphs (incl. LiveBubble), got ${JSON.stringify(mHandoff.rows)}`);
    for (const row of mHandoff.rows) {
      assertClose(row.offsetFromInner, 0, 1, `handoff 393 mobile-full=1 ${row.kind} "${row.label}"`);
    }

    const mBodyFirst = await measure('handoff-body-first');
    assert.equal(mBodyFirst.visibleAvatars, 0, `handoff-body-first 393 mobile-full=1 should hide avatar, got ${mBodyFirst.visibleAvatars}`);
    assert.ok(mBodyFirst.avatarCount >= 1, 'handoff-body-first opening row must carry data-assistant-avatar');
    assert.equal(mBodyFirst.rows.length, 4, `expected header + body + process icon + body, got ${JSON.stringify(mBodyFirst.rows)}`);
    for (const row of mBodyFirst.rows) {
      assertClose(row.offsetFromInner, 0, 1, `handoff-body-first 393 mobile-full=1 ${row.kind} "${row.label}"`);
    }

    const mWaiting = await measure('handoff-waiting');
    assert.equal(mWaiting.rows.length, 1, `expected waiting status row, got ${JSON.stringify(mWaiting.rows)}`);
    assertClose(mWaiting.rows[0]!.offsetFromInner, 0, 1, 'handoff-waiting 393 mobile-full=1 status');

    const mTopic = await measure('topic-history');
    assert.ok(mTopic.scrollWidth <= mTopic.clientWidth + 1, `topic-history mobile-full=1 overflow: ${mTopic.scrollWidth} > ${mTopic.clientWidth}`);
    assert.equal(mTopic.visibleAvatars, 0, `topic-history 393 mobile-full=1 should hide all avatars, got ${mTopic.visibleAvatars}`);
    assert.equal(mTopic.rows.length, 9, `expected 2 turn headers + 3 process icons + 4 bodies, got ${JSON.stringify(mTopic.rows)}`);
    for (const row of mTopic.rows) {
      assertClose(row.offsetFromInner, 0, 1, `topic-history 393 mobile-full=1 ${row.kind} "${row.label}"`);
    }

    const mMain = await measure('main-chat');
    assert.equal(mMain.visibleAvatars, 0, `main-chat 393 mobile-full=1 should hide avatars`);
    for (const row of mMain.rows) {
      // Main chat keeps assistant bubble padding (1px border + 16px left padding), so align the outer .prose box.
      const edge = row.kind === 'body' ? row.boxOffsetFromInner! : row.offsetFromInner;
      assertClose(edge, 0, 1, `main-chat 393 mobile-full=1 ${row.kind} "${row.label}"`);
      if (row.kind === 'body') {
        assertClose(row.offsetFromInner, 17, 1, `main-chat 393 mobile-full=1 bubble text padding "${row.label}"`);
      }
    }

    // 2. 393px, skin on, mobile-full=0
    await setMode({ width: 393, height: 852, mobile: true, skin: 'imessage', mobileFull: '0' });
    const f0Handoff = await measure('handoff');
    assert.ok(f0Handoff.visibleAvatars >= 1, 'handoff 393 mobile-full=0 must show avatar');
    const f0ContHandoff = f0Handoff.rows.slice(2);
    for (const row of f0ContHandoff) {
      assertClose(row.offsetFromInner, 44, 1, `handoff 393 mobile-full=0 continuation ${row.kind} "${row.label}"`);
    }
    const f0BodyFirst = await measure('handoff-body-first');
    assert.ok(f0BodyFirst.visibleAvatars >= 1, 'handoff-body-first 393 mobile-full=0 must show avatar');
    for (const row of f0BodyFirst.rows.slice(2)) {
      assertClose(row.offsetFromInner, 44, 1, `handoff-body-first 393 mobile-full=0 continuation ${row.kind} "${row.label}"`);
    }
    const f0Topic = await measure('topic-history');
    assert.ok(f0Topic.visibleAvatars >= 2, 'topic-history 393 mobile-full=0 must show avatars');
    assertClose(f0Topic.rows[2]!.offsetFromInner, 44, 1, 'topic-history 393 mobile-full=0 MessageBubbleRow continuation');
    assertClose(f0Topic.rows[3]!.offsetFromInner, 44, 1, 'topic-history 393 mobile-full=0 ProcessStepGroup continuation');

    const f0Main = await measure('main-chat');
    assert.ok(f0Main.visibleAvatars >= 1, 'main-chat 393 mobile-full=0 must show avatar');
    assertClose(f0Main.rows[2]!.boxOffsetFromInner!, 40, 1, 'main-chat 393 mobile-full=0 MessageBubbleRow ml-9 stays 32+8=40');

    // 3. 1280px desktop, skin on, mobile-full=1
    await setMode({ width: 1280, height: 900, mobile: false, skin: 'imessage', mobileFull: '1' });
    const dHandoff = await measure('handoff');
    assert.ok(dHandoff.visibleAvatars >= 1, 'handoff 1280 desktop must show avatar');
    for (const row of dHandoff.rows.slice(2)) {
      assertClose(row.offsetFromInner, 44, 1, `handoff 1280 desktop continuation ${row.kind} "${row.label}"`);
    }
    const dBodyFirst = await measure('handoff-body-first');
    assert.ok(dBodyFirst.visibleAvatars >= 1, 'handoff-body-first 1280 desktop must show avatar');
    for (const row of dBodyFirst.rows.slice(2)) {
      assertClose(row.offsetFromInner, 44, 1, `handoff-body-first 1280 desktop continuation ${row.kind} "${row.label}"`);
    }
    const dTopic = await measure('topic-history');
    assert.ok(dTopic.visibleAvatars >= 2, 'topic-history 1280 desktop must show avatars');
    assertClose(dTopic.rows[2]!.offsetFromInner, 44, 1, 'topic-history 1280 desktop MessageBubbleRow continuation');
    assertClose(dTopic.rows[3]!.offsetFromInner, 44, 1, 'topic-history 1280 desktop ProcessStepGroup continuation');

    // 4. 393px, NO skin (no data-skin-* attributes and pack CSS disabled)
    await setMode({ width: 393, height: 852, mobile: true, skin: null });
    const nHandoff = await measure('handoff');
    assert.ok(nHandoff.visibleAvatars >= 1, 'handoff 393 no-skin must show avatar');
    for (const row of nHandoff.rows.slice(2)) {
      assertClose(row.offsetFromInner, 44, 1, `handoff 393 no-skin continuation ${row.kind} "${row.label}"`);
    }
    const nTopic = await measure('topic-history');
    assert.ok(nTopic.visibleAvatars >= 2, 'topic-history 393 no-skin must show avatars');
    assertClose(nTopic.rows[2]!.offsetFromInner, 44, 1, 'topic-history 393 no-skin MessageBubbleRow continuation');
    assertClose(nTopic.rows[3]!.offsetFromInner, 44, 1, 'topic-history 393 no-skin ProcessStepGroup continuation');
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
    if (prevEnvChrome === undefined) delete process.env.PI_BOT_TEST_CHROME;
    else process.env.PI_BOT_TEST_CHROME = prevEnvChrome;
  }
});
