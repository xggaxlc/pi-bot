/**
 * 设置导航重构守卫：
 * - TAB_GROUPS 5 个分组，外观组内置 general+about；模型与运行含 providers/context/limits/swarm
 * - app.settings.tab 的 meta.group='appearance' 插在「通用」后、「关于」前（带 icon）；未声明 group 的进末尾「功能扩展」组
 * - 手机端第一屏是分组列表（MobileSettingsHome），详情页同级切换 ≤4 用 SegmentedControl、>4 用网格，均无横向滚动类
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-settings-nav-test-'));
process.env.PI_BOT_DATA = testDataDir;
test.after(() => {
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { TAB_GROUPS, TABS } = await importWeb<any>('features/settings/modal/tabs');
const { buildSettingsNavGroups, normalizePluginTab } = await importWeb<any>(
  'features/settings/modal/settingsNavigation',
);
const { MobileSettingsHome, MobileSettingsSwitcher } = await importWeb<any>(
  'features/settings/modal/MobileSettingsHome',
);

const t = (key: string) => {
  const found = TABS.find((item: any) => item.labelKey === key);
  return found ? found.label : key;
};

test('TAB_GROUPS 收敛为 5 个均衡分组，外观组内置通用与关于', () => {
  assert.equal(TAB_GROUPS.length, 5);
  assert.deepEqual(
    TAB_GROUPS.map((g: any) => g.id),
    ['appearance', 'models', 'automation', 'env', 'data'],
  );
  assert.deepEqual(TAB_GROUPS[0].tabIds, ['general', 'about']);
  assert.deepEqual(TAB_GROUPS[1].tabIds, ['providers', 'context', 'limits', 'swarm']);
  assert.ok(TAB_GROUPS.every((g: any) => Boolean(g.icon)));
});

test('插件 app.settings.tab 按 meta.group 归类：appearance 在通用后关于前，未声明 group 的进末尾扩展组', () => {
  const skins = normalizePluginTab(
    { key: 'app-skins', id: 'x1', meta: { id: 'app-skins', label: '主题与外观', group: 'appearance' } },
    TAB_GROUPS[0].icon,
  );
  const other = normalizePluginTab(
    { key: 'legacy-panel', id: 'x2', meta: { id: 'legacy-panel', label: '旧插件面板' } },
    TAB_GROUPS[0].icon,
  );
  const groups = buildSettingsNavGroups({
    groups: TAB_GROUPS,
    tabs: TABS,
    plugins: [other, skins],
    dirtyTabs: new Set(['limits']),
    t: t as any,
    extensionsTitle: '功能扩展',
    extensionsIcon: TAB_GROUPS[2].icon,
    locale: 'zh-Hans',
  });

  assert.deepEqual(
    groups.map((g: any) => g.title),
    ['外观与通用', '模型与运行', '能力与扩展', '环境与安全', '数据与用量', '功能扩展'],
  );
  const appearanceLabels = groups[0].entries.map((e: any) => e.label);
  assert.deepEqual(appearanceLabels, ['通用', '主题与外观', '关于']);
  assert.equal(groups[0].entries[1].icon, skins.icon, '插件入口带图标（默认外观组图标或 meta.icon）');
  assert.deepEqual(
    groups[5].entries.map((e: any) => e.label),
    ['旧插件面板'],
  );
  assert.equal(groups[1].dirty, true, 'limits 草稿未保存时模型与运行分组带未保存标记');
  assert.equal(groups[0].dirty, false);
});

test('手机第一屏分组列表与详情页切换器均无横向滚动类', async () => {
  const groups = buildSettingsNavGroups({
    groups: TAB_GROUPS,
    tabs: TABS,
    plugins: [],
    dirtyTabs: new Set(),
    t: t as any,
    extensionsTitle: '功能扩展',
    extensionsIcon: TAB_GROUPS[2].icon,
    locale: 'zh-Hans',
  });

  const homeHtml = await renderUi(
    h(MobileSettingsHome, { title: '平台设置', groups, onOpenGroup: () => {}, onClose: () => {} }),
  );
  assert.ok(homeHtml.includes('data-testid="settings-mobile-home"'));
  for (const g of groups) {
    assert.ok(homeHtml.includes(`settings-mobile-group-${g.id}`), `首页包含分组入口 ${g.title}`);
  }
  assert.ok(!homeHtml.includes('overflow-x-auto'), '手机首页绝不横向滚动');
  assert.ok(!homeHtml.includes('rounded-full'), '手机首页按钮与卡片不用药丸圆角');

  const four = await renderUi(
    h(MobileSettingsSwitcher, {
      label: '切换',
      group: groups[1],
      activeKey: 'providers',
      onSelectEntry: () => {},
    }),
  );
  assert.ok(four.includes('role="radiogroup"'), '≤4 个子页用 SegmentedControl');
  assert.ok(!four.includes('overflow-x-auto'), '≤4 子页切换不横滑');

  const seven = await renderUi(
    h(MobileSettingsSwitcher, {
      label: '切换',
      group: groups[2],
      activeKey: 'skills',
      onSelectEntry: () => {},
    }),
  );
  assert.ok(seven.includes('grid-cols-4'), '>4 个子页用 4 列网格');
  assert.ok(!seven.includes('overflow-x-auto'), '>4 子页切换不横滑');
});
