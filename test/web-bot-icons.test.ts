/**
 * 自定义 20 枚建筑几何双层 Bot 头像图标集测试：
 * - 全套 20 枚图标 ID 完整向后兼容
 * - 全部基于 currentColor 着色（主描边 + 局部闭合双色调面层），无硬编码色值
 * - 在 solid / tinted-duotone / mono-hairline 三类表面下正常渲染
 * - AvatarColorPicker 选中态图标格子随所选主题色实时联动
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { BOT_ICONS, DEFAULT_BOT_ICON, getBotIcon } = await importWeb<{
  BOT_ICONS: Array<{ id: string; label: string; icon: any }>;
  DEFAULT_BOT_ICON: string;
  getBotIcon: (id?: string) => any;
}>('lib/botIcons');

const { BotAvatarIcon } = await importWeb<{ BotAvatarIcon: any }>('components/BotAvatarIcon');
const { AvatarColorPicker } = await importWeb<{ AvatarColorPicker: any }>('components/AvatarColorPicker');

const EXPECTED_ICON_IDS = [
  'bot',
  'code',
  'terminal',
  'brain',
  'chart',
  'search',
  'shield',
  'wrench',
  'sparkles',
  'message',
  'compass',
  'rocket',
  'cpu',
  'layers',
  'pen',
  'book',
  'eye',
  'briefcase',
  'zap',
  'coffee',
];

test('自定义 20 枚双层 Bot 图标保留全部既有 ID、基于 currentColor 着色且无硬编码色值', async () => {
  assert.equal(DEFAULT_BOT_ICON, 'bot');
  assert.deepEqual(
    BOT_ICONS.map((item) => item.id),
    EXPECTED_ICON_IDS,
    '20 枚 Bot 图标 ID 必须保持完整向后兼容',
  );
  assert.equal(getBotIcon(undefined), getBotIcon('bot'), '缺省图标应回退默认 bot 图标');
  assert.equal(getBotIcon('non-existent'), getBotIcon('bot'), '未知图标 ID 应回退默认 bot 图标');

  for (const item of BOT_ICONS) {
    assert.equal(getBotIcon(item.id), item.icon, `getBotIcon(${item.id}) 应返回对应自定义图标`);
    const html = await renderUi(h(item.icon, { fillOpacity: 0.16, strokeWidth: 1.9 }));
    assert.ok(html.includes('<svg'), `${item.id} 应渲染原生 svg`);
    assert.ok(html.includes('viewBox="0 0 24 24"'), `${item.id} 应使用统一 24x24 viewBox`);
    assert.ok(html.includes('stroke="currentColor"'), `${item.id} 主描边应继承 currentColor`);
    assert.ok(html.includes('fill="currentColor"'), `${item.id} 应包含基于 currentColor 的双色调内层`);
    assert.ok(html.includes('fill-opacity="0.16"'), `${item.id} 双色调内层应响应 fillOpacity`);
    assert.equal(/#[0-9a-f]{3,6}/i.test(html), false, `${item.id} 不得写死十六进制颜色，确保随主题色实时切换`);
  }
});

test('BotAvatarIcon 与 AvatarColorPicker 在三类主题表面下正确渲染并联动主题色', async () => {
  for (const surface of ['solid', 'tinted-duotone', 'mono-hairline'] as const) {
    const html = await renderUi(
      h(BotAvatarIcon, {
        avatar: { icon: 'zap', color: '#10b981' },
        name: 'FastBot',
        surfaceOverride: surface,
      }),
    );
    assert.ok(html.includes(`data-avatar-surface="${surface}"`), `${surface} 表面应正常输出`);
    assert.ok(html.includes('viewBox="0 0 24 24"'), `${surface} 表面应渲染自定义 24x24 图标`);
  }

  const pickerHtml = await renderUi(
    h(AvatarColorPicker, {
      icon: 'zap',
      color: '#10b981',
      botName: 'FastBot',
      onChangeIcon: () => {},
      onChangeColor: () => {},
    }),
  );
  assert.ok(pickerHtml.includes('aria-checked="true"'), 'AvatarColorPicker 应标记选中态图标');
  assert.ok(pickerHtml.includes('#10b981'), 'AvatarColorPicker 选中态应联动所选主题色');
});
