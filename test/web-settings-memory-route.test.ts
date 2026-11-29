/**
 * 第 8 批：设置路由以可见导航为 SSOT。
 * `#/settings/memory` 与 `#/b/<id>/settings/memory` 打开既有 MemoryManager，不渲染 DataTab，
 * 未识别页签不得默默落到数据页。`memory` 已从 SETTINGS_TABS 去掉。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const {
  parseHash,
  formatHash,
  SETTINGS_TABS,
  SETTINGS_MEMORY_SEGMENT,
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
