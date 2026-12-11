/**
 * 设置 → 浏览器：「手动连接」小节的默认显隐（第 11 轮反馈修正）。
 *
 * 口径：已有至少一台已连接的本机浏览器（非远程资产）时，小节默认折叠成标题行；
 * 没有已连接资产时保持展开，兜底入口首屏可见。折叠状态只在页面内，不持久化。
 *
 * 基座是 test/helpers/web.ts 的静态渲染（不跑 effect、不处理点击），所以分两层：
 * - **显示**：直接喂 `ManualConnectionSection` 一个 expanded 状态，断言标题行 / token 入口。
 * - **默认值**：`isManualSectionCollapsed` 是纯函数，用模拟资产列表覆盖「有连接 / 仅远程 / 无连接 / 已撤销」。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { ManualConnectionSection, isManualSectionCollapsed } = await importWeb<{
  ManualConnectionSection: any;
  isManualSectionCollapsed: (assets: any[]) => boolean;
}>('features/settings/BrowserPairingSections');

const asset = (over: Record<string, unknown> = {}): any => ({
  assetId: 'a1',
  label: 'Chrome',
  connected: true,
  createdAt: 0,
  lastSeenAt: 0,
  revoked: false,
  ...over,
});

const renderSection = (expanded: boolean): Promise<string> =>
  renderUi(
    h(ManualConnectionSection, {
      expanded,
      token: '',
      busy: false,
      onToggle: () => {},
      onGenerate: () => {},
    }),
  );

test('manual section: collapsed keeps only the clickable title row', async () => {
  const html = await renderSection(false);
  assert.match(html, /data-expanded="false"/, '折叠态应落在 data-expanded 上');
  assert.ok(html.includes('aria-expanded="false"'), '标题按钮应带 aria-expanded');
  assert.ok(html.includes('手动连接'), '折叠时标题仍可见');
  assert.ok(html.includes('仅本机浏览器'), '折叠时本机限定徽标仍可见');
  assert.equal(html.includes('browser-manual-token'), false, '折叠时不应渲染手动 token 输入');
  assert.equal(html.includes('生成手动 token'), false, '折叠时不应渲染生成按钮');
});

test('manual section: expanded keeps the manual token entry', async () => {
  const html = await renderSection(true);
  assert.match(html, /data-expanded="true"/);
  assert.ok(html.includes('aria-expanded="true"'));
  assert.ok(html.includes('browser-manual-token'), '展开后应有手动 token 输入');
  assert.ok(html.includes('生成手动 token'), '展开后应有生成按钮');
});

test('manual section default: collapses only when a connected local browser exists', () => {
  assert.equal(isManualSectionCollapsed([]), false, '无资产时应展开');
  assert.equal(isManualSectionCollapsed([asset({ connected: false })]), false, '仅未连接时应展开');
  assert.equal(isManualSectionCollapsed([asset({ connected: true })]), true, '有已连接本机资产时应折叠');
  assert.equal(
    isManualSectionCollapsed([asset({ connected: true, machineId: 'mac', machineName: 'Mac' })]),
    false,
    '仅远程资产已连接不算本机，应仍展开',
  );
  assert.equal(isManualSectionCollapsed([asset({ connected: true, revoked: true })]), false, '已撤销资产不算');
});
