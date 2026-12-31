import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { SidebarBotRow } = await importWeb<{ SidebarBotRow: any }>('features/sidebar/SidebarBotRow');
const { SidebarCollapsedRail } = await importWeb<{ SidebarCollapsedRail: any }>('features/sidebar/SidebarCollapsedRail');
const i18n = await importWeb<{
  setLocalePreference: (pref: string) => string;
  resetLocaleStateForTests: () => void;
}>('lib/i18n');

const noop = () => {};

const makeBot = (id: string, name: string) => ({
  id,
  name,
  createdAt: 1,
  updatedAt: 1,
});

const schedule = {
  id: 'sched-1',
  botId: 'bot-1',
  title: 'Daily digest',
  enabled: true,
  scheduleSummary: '每天 09:00',
  cron: '0 9 * * *',
  prompt: 'digest',
  createdAt: 1,
  updatedAt: 1,
};

const decodeAttr = (html: string): string =>
  html
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

const countOf = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

const renderRow = (over: Record<string, unknown> = {}) =>
  renderUi(
    h(SidebarBotRow, {
      bot: makeBot('bot-1', 'Alpha'),
      isActive: false,
      running: false,
      unread: 0,
      pendingApprovalsCount: 0,
      botSchedules: [],
      onSelect: noop,
      menuContent: null,
      ...over,
    }),
  );

const renderRail = (over: Record<string, unknown> = {}) =>
  renderUi(
    h(SidebarCollapsedRail, {
      bots: [makeBot('bot-a', 'Alpha'), makeBot('bot-b', 'Beta'), makeBot('bot-c', 'Gamma')],
      activeBotId: null,
      isLiveRunning: false,
      runningBotIds: new Set<string>(),
      botStatuses: {},
      unreadByBot: { 'bot-a': 4, 'bot-b': 7 },
      onSelectBot: noop,
      ...over,
    }),
  );

test('SidebarBotRow: pending approval beats unread and schedules, and still surfaces unread count in title/aria-label', async () => {
  i18n.resetLocaleStateForTests();
  i18n.setLocalePreference('zh-Hans');
  try {
    const html = await renderRow({
      unread: 5,
      pendingApprovalsCount: 2,
      botSchedules: [schedule],
    });
    const decoded = decodeAttr(html);

    assert.ok(decoded.includes('>待审批<'), `approval badge must be visible: ${decoded}`);
    assert.equal(countOf(html, 'role="status"'), 1, 'row must render exactly one right badge');
    assert.ok(
      decoded.includes('title="待审批 · 5 条未读"') && decoded.includes('aria-label="待审批 · 5 条未读"'),
      `approval badge must include unread count in title and aria-label: ${decoded}`,
    );
    assert.ok(!decoded.includes('aria-label="5 条未读"'), 'standalone unread badge must not be rendered');
    assert.ok(!html.includes('定时任务'), 'schedule badge must not be rendered when approval or unread wins');

    const approvalOnly = decodeAttr(await renderRow({ unread: 0, pendingApprovalsCount: 1, botSchedules: [schedule] }));
    assert.ok(
      approvalOnly.includes('title="待审批"') && approvalOnly.includes('aria-label="待审批"'),
      `approval-only title/aria-label must stay concise: ${approvalOnly}`,
    );

    const unreadOverSchedule = decodeAttr(
      await renderRow({ unread: 5, pendingApprovalsCount: 0, botSchedules: [schedule] }),
    );
    assert.ok(unreadOverSchedule.includes('aria-label="5 条未读"'), 'unread still beats schedules');
    assert.ok(!unreadOverSchedule.includes('定时任务'), 'schedule badge stays below unread');
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('SidebarBotRow: approval + unread tooltip uses all three locales', async () => {
  const expected: Record<string, string> = {
    'zh-Hans': '待审批 · 3 条未读',
    'zh-Hant': '待審批 · 3 則未讀',
    en: 'Approval · 3 unread',
  };
  try {
    for (const [locale, label] of Object.entries(expected)) {
      i18n.setLocalePreference(locale);
      const html = decodeAttr(await renderRow({ unread: 3, pendingApprovalsCount: 1 }));
      assert.ok(html.includes(`title="${label}"`) && html.includes(`aria-label="${label}"`), `${locale}: ${html}`);
    }
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('SidebarCollapsedRail: shows pending approval ahead of unread and uses three-locale labels', async () => {
  const expected: Record<string, { approval: string; unread: string }> = {
    'zh-Hans': { approval: '待审批', unread: '4 条未读' },
    'zh-Hant': { approval: '待審批', unread: '4 則未讀' },
    en: { approval: 'Approval', unread: '4 unread' },
  };
  try {
    for (const [locale, labels] of Object.entries(expected)) {
      i18n.setLocalePreference(locale);
      const html = decodeAttr(
        await renderRail({
          pendingApprovalsByBotId: new Map([['bot-a', 2]]),
        }),
      );

      assert.equal(countOf(html, 'data-collapsed-badge="approval"'), 1, `${locale} must show one approval badge: ${html}`);
      assert.equal(
        countOf(html, 'data-collapsed-badge="unread"'),
        1,
        `${locale} only bot-b (unread without approval) should show unread badge: ${html}`,
      );
      const expectedAria = `Alpha · ${labels.approval} · ${labels.unread}`;
      assert.ok(html.includes(`aria-label="${expectedAria}"`), `${locale} missing combined aria-label: ${html}`);
      assert.ok(!html.includes(`aria-label="Alpha · ${labels.approval}"`), 'must not drop unread info when unread > 0');
      assert.ok(html.includes('>7<'), 'bot-b unread count 7 should be rendered');

      const noUnreadHtml = decodeAttr(
        await renderRail({
          unreadByBot: {},
          pendingApprovalsByBotId: new Map([['bot-a', 1]]),
        }),
      );
      assert.ok(
        noUnreadHtml.includes(`aria-label="Alpha · ${labels.approval}"`),
        `${locale} approval-only aria-label mismatch: ${noUnreadHtml}`,
      );
      assert.equal(countOf(noUnreadHtml, 'data-collapsed-badge="unread"'), 0);
    }
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('Sidebar wires approvals into both expanded rows and collapsed rail', async () => {
  const { readWebSource } = await import('./helpers/web.js');
  const src = readWebSource('features/sidebar/Sidebar.tsx');
  assert.ok(
    src.includes('pendingApprovalsByBotId={pendingApprovalsByBotId}'),
    'Sidebar must pass pendingApprovalsByBotId to SidebarCollapsedRail',
  );
});

function classesOfOpeningTagBefore(html: string, needle: string, tagName: string, offset: number): Set<string> {
  const idx = html.indexOf(needle);
  assert.ok(idx >= 0, `应渲染 ${needle}`);
  let tagPos = html.lastIndexOf(`<${tagName}`, idx);
  for (let i = 0; i < offset; i += 1) tagPos = html.lastIndexOf(`<${tagName}`, tagPos - 1);
  assert.ok(tagPos >= 0, `找不到包含 ${needle} 的 <${tagName}> 祖先（offset=${offset}）`);
  const openTag = html.slice(tagPos, html.indexOf('>', tagPos));
  const cls = openTag.match(/class="([^"]*)"/)?.[1] ?? '';
  return new Set(cls.split(/\s+/).filter(Boolean));
}

test('侧栏头像外层容器用 flex 消除 inline-flex 行盒基线下沉（避免状态圆点偏离头像角）', async () => {
  const rowHtml = decodeAttr(await renderRow({ running: true }));
  // <div wrapper><div BotAvatarIcon root><div data-avatar-container data-avatar-size="md"> — 往上数两层 <div> 是 wrapper
  const rowWrapperClasses = classesOfOpeningTagBefore(rowHtml, 'data-avatar-size="md"', 'div', 2);
  for (const cls of ['relative', 'flex', 'shrink-0']) {
    assert.ok(rowWrapperClasses.has(cls), `SidebarBotRow 头像外层容器缺少 ${cls}（实际 ${[...rowWrapperClasses].join(' ')}）`);
  }

  const railHtml = decodeAttr(await renderRail({ botStatuses: { 'bot-a': 'running' }, runningBotIds: new Set(['bot-a']) }));
  const railBtnClasses = classesOfOpeningTagBefore(railHtml, 'data-avatar-size="md"', 'button', 0);
  for (const cls of ['relative', 'flex', 'items-center', 'justify-center', 'p-1.5']) {
    assert.ok(railBtnClasses.has(cls), `SidebarCollapsedRail Bot 按钮缺少 ${cls}（实际 ${[...railBtnClasses].join(' ')}）`);
  }
});
