import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

// 分组标题的未读汇总是纯函数，直接从组件模块导入（`Sidebar.tsx` 里只用类型位置，不需要 DOM）。
// 见 `test/web-components-robustness.test.ts` / `test/unread-indicators.test.ts` 的同类写法。
const { formatUnreadCount, sumUnread, unreadOfBot } = await importWeb('features/sidebar/Sidebar');
const { UNREAD_COUNT_CAP } = await importWeb('lib/unread');

interface MockBot {
  id: string;
  group: string | null;
  pinned?: boolean;
  hidden?: boolean;
}

const bot = (id: string, group: string | null, extra: Partial<MockBot> = {}): MockBot => ({
  id,
  group,
  ...extra,
});

/** 复刻 Sidebar 的分组口径：未隐藏、未被置顶移出的 Bot 才进分组列表。 */
const groupBotsOf = (bots: MockBot[], groupId: string): MockBot[] => {
  const visible = bots.filter((b) => !b.hidden);
  const unpinned = visible.filter((b) => !b.pinned);
  return unpinned.filter((b) => b.group === groupId);
};

const mockBots: MockBot[] = [
  bot('b1', 'g1', { pinned: true }), // 被置顶移出分组 → 不计入 g1
  bot('b2', 'g1'),
  bot('b3', 'g1'),
  bot('b4', 'g2'),
  bot('b5', 'g2', { hidden: true }), // 已隐藏 → 不计入 g2
  bot('b6', null),
];

const unread = { b1: 7, b2: 2, b3: 3, b4: 1, b5: 4, b6: 9 };

test('group unread sum only counts the bots visible in that group', () => {
  // g1 可见 Bot 只有 b2/b3（b1 被置顶移走），否则会和置顶区重复统计
  assert.deepEqual(
    groupBotsOf(mockBots, 'g1').map((b) => b.id),
    ['b2', 'b3'],
  );
  assert.equal(sumUnread(groupBotsOf(mockBots, 'g1'), unread, null), 5);

  // g2 只剩 b4（b5 已隐藏）
  assert.equal(sumUnread(groupBotsOf(mockBots, 'g2'), unread, null), 1);
});

test('group unread sum is 0 when every counted bot has no unread', () => {
  const quiet = { b1: 7, b4: 0, b5: 4 };
  assert.equal(sumUnread(groupBotsOf(mockBots, 'g1'), quiet, null), 0, 'no badge is rendered for 0');
  assert.equal(sumUnread([], unread, null), 0, 'empty group never shows a badge');
});

test('the active bot never contributes to its group badge', () => {
  const bots = groupBotsOf(mockBots, 'g1');
  assert.equal(sumUnread(bots, unread, null), 5);
  assert.equal(sumUnread(bots, unread, 'b2'), 3, 'active bot b2 drops out, b3 keeps its 3');
  assert.equal(unreadOfBot('b2', unread, 'b2'), 0);
});

test('dirty unread values are normalised instead of poisoning the sum', () => {
  const dirty = { b2: -4, b3: 2.7 } as Record<string, number>;
  assert.equal(unreadOfBot('b2', dirty, null), 0, 'negative unread clamps to 0');
  assert.equal(unreadOfBot('b3', dirty, null), 2, 'fractional unread floors');
  assert.equal(unreadOfBot('missing', dirty, null), 0, 'absent entry means no unread');
  assert.equal(sumUnread(groupBotsOf(mockBots, 'g1'), dirty, null), 2);
});

test('counts above the cap render as N+ so the title row cannot overflow', () => {
  const huge = { b2: UNREAD_COUNT_CAP + 40, b3: 1 };
  const total = sumUnread(groupBotsOf(mockBots, 'g1'), huge, null);
  assert.equal(total, UNREAD_COUNT_CAP + 41, 'the sum itself is not capped');
  assert.equal(formatUnreadCount(total), `${UNREAD_COUNT_CAP}+`);
  assert.equal(formatUnreadCount(UNREAD_COUNT_CAP - 1), String(UNREAD_COUNT_CAP - 1));
  assert.equal(formatUnreadCount(UNREAD_COUNT_CAP), `${UNREAD_COUNT_CAP}+`);
  assert.equal(formatUnreadCount(0), '0', 'the caller hides 0 — formatUnreadCount stays pure');
});
