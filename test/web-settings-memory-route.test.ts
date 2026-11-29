/**
 * 第 8 批：设置路由以可见导航为 SSOT。
 * `#/settings/memory` 与 `#/b/<id>/settings/memory` 打开既有 MemoryManager，不渲染 DataTab，
 * 未识别页签不得默默落到数据页。`memory` 已从 SETTINGS_TABS 去掉。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const {
  parseHash,
  formatHash,
  SETTINGS_TABS,
  SETTINGS_MEMORY_SEGMENT,
  consumeMemoryManagerOpenSeq,
} = await importWeb<{
  parseHash: (hash: string) => {
    botId: string | null;
    settingsTab: string | null;
    workId: string | null;
    openMemoryManager?: true;
  };
  formatHash: (route: {
    botId: string | null;
    settingsTab: string | null;
    workId: string | null;
    openMemoryManager?: true;
  }) => string;
  SETTINGS_TABS: readonly string[];
  SETTINGS_MEMORY_SEGMENT: string;
  consumeMemoryManagerOpenSeq: (
    prevSeq: number,
    seq: number,
    hasBot: boolean,
  ) => { open: boolean; nextPrev: number };
}>('store/route');

const { applyRoute, resetStore, store, actions } = await importWeb<{
  applyRoute: (route: unknown) => void;
  resetStore: () => void;
  store: { get: () => any };
  actions: { session: (fn: (session: any) => any) => void; ui: (fn: (ui: any) => any) => void };
}>('store/state');

const { TABS } = await importWeb<{ TABS: Array<{ id: string }> }>('features/settings/modal/tabs');
const { SettingsTabContent } = await importWeb<{ SettingsTabContent: any }>(
  'features/settings/modal/SettingsTabContent',
);

test('SETTINGS_TABS 与可见导航对齐，且不含 memory', () => {
  assert.equal(SETTINGS_MEMORY_SEGMENT, 'memory');
  assert.ok(!SETTINGS_TABS.includes('memory'));
  assert.deepEqual(
    SETTINGS_TABS.slice(),
    TABS.map((tab) => tab.id),
    '可见 TABS 是页签 SSOT，路由联合必须与之相同',
  );
});

test('#/settings/memory 与 #/b/<id>/settings/memory 规范化为打开记忆管理，而不是设置页签', () => {
  assert.deepEqual(parseHash('#/settings/memory'), {
    botId: null,
    settingsTab: null,
    workId: null,
    openMemoryManager: true,
  });
  assert.deepEqual(parseHash('#/b/bot-a/settings/memory'), {
    botId: 'bot-a',
    settingsTab: null,
    workId: null,
    openMemoryManager: true,
  });
  // 规范化后不再写出 /settings/memory（记忆走既有 MemoryManager，不是设置页签）
  assert.equal(
    formatHash(parseHash('#/b/bot-a/settings/memory')),
    '#/b/bot-a',
  );
  assert.equal(formatHash({ botId: 'bot-a', settingsTab: null, workId: null, openMemoryManager: true }), '#/b/bot-a');
});

test('applyRoute: memory 哈希关闭设置并递增 memoryManagerOpenSeq；未识别页签不落到 data', () => {
  resetStore();
  actions.session((session: any) => ({ ...session, bots: [{ id: 'bot-a' }, { id: 'bot-b' }] }));

  applyRoute(parseHash('#/b/bot-a/settings/data'));
  assert.equal(store.get().ui.settingsTab, 'data');
  assert.equal(store.get().ui.memoryManagerOpenSeq, 0);

  applyRoute(parseHash('#/b/bot-a/settings/memory'));
  assert.equal(store.get().session.activeBotId, 'bot-a');
  assert.equal(store.get().ui.settingsTab, null, '记忆哈希必须关闭设置，不得停在 data');
  assert.equal(store.get().ui.memoryManagerOpenSeq, 1);

  // 已在该 Bot 且设置已关时，再次打开记忆链接仍要递增（不能被 early-return 吞掉）
  applyRoute(parseHash('#/b/bot-a/settings/memory'));
  assert.equal(store.get().ui.memoryManagerOpenSeq, 2);

  applyRoute(parseHash('#/settings/memory'));
  assert.equal(store.get().ui.settingsTab, null);
  assert.equal(store.get().ui.memoryManagerOpenSeq, 3);

  applyRoute(parseHash('#/b/bot-a/settings/nope'));
  assert.equal(store.get().ui.settingsTab, null, '未识别页签不得默默落到 data');
  assert.equal(store.get().ui.memoryManagerOpenSeq, 3);
});

test('SettingsTabContent: 未识别 tab 不渲染 DataTab', async () => {
  const form = {
    tab: 'memory',
    loading: false,
    payload: {},
    loadError: null,
  };
  const html = await renderUi(
    h(SettingsTabContent, { form, templates: [] }),
  );
  assert.match(html, /settings-unknown-tab/);
  assert.match(html, /没有这个设置页签/);
  assert.doesNotMatch(html, /数据导出|备份|回收站/);
});

test('consumeMemoryManagerOpenSeq: seq 不变时不应再次打开（opener / activeBot 引用 / 会话变化等同 seq）', () => {
  const opened = consumeMemoryManagerOpenSeq(0, 1, true);
  assert.deepEqual(opened, { open: true, nextPrev: 1 });

  // 关掉弹窗后 seq 不会清零；opener 因 conversationId / activeConversationId 换新、
  // bots 数组换新引用导致 activeBot 引用变化，都会重跑 effect，但不得重开。
  const sameSeqNewBotRef = consumeMemoryManagerOpenSeq(opened.nextPrev, 1, true);
  assert.deepEqual(sameSeqNewBotRef, { open: false, nextPrev: 1 });
  const sameSeqAfterRerender = consumeMemoryManagerOpenSeq(1, 1, true);
  assert.deepEqual(sameSeqAfterRerender, { open: false, nextPrev: 1 });
  assert.equal(consumeMemoryManagerOpenSeq(0, 0, true).open, false);
});

test('consumeMemoryManagerOpenSeq: seq 再递增才打开；尚无 bot 时不消费 seq', () => {
  assert.deepEqual(consumeMemoryManagerOpenSeq(0, 1, false), { open: false, nextPrev: 0 }, '没有 bot 先不消费，等列表到达');
  assert.deepEqual(consumeMemoryManagerOpenSeq(0, 1, true), { open: true, nextPrev: 1 }, 'bot 出现后打开一次');
  assert.deepEqual(consumeMemoryManagerOpenSeq(1, 1, true), { open: false, nextPrev: 1 });
  assert.deepEqual(consumeMemoryManagerOpenSeq(1, 2, true), { open: true, nextPrev: 2 }, 'seq 再递增才打开');
  assert.deepEqual(consumeMemoryManagerOpenSeq(2, 2, true), { open: false, nextPrev: 2 });
});

test('App.tsx 只在 seq 增加时打开记忆管理，不把 opener / activeBot 单独当作打开条件', () => {
  const src = readWebSource('app/App.tsx');
  assert.match(src, /consumeMemoryManagerOpenSeq/);
  assert.match(src, /memoryManagerOpenSeqRef/);
  assert.match(src, /useRef\(0\)/);
  // 不得再写成「有 seq 且有 bot 就打开」——那会在会话加载完成后把已关闭的弹窗重开。
  assert.doesNotMatch(
    src,
    /if \(!memoryManagerOpenSeq \|\| !activeBot\) return;\s*void handleOpenBotMemory\(activeBot\);/,
  );
});
