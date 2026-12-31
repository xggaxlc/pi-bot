/**
 * 极简纯色剪影 + 镂空胶囊眼 Bot 头像图标集测试：
 * - 全套 20 枚图标 ID 完整向后兼容
 * - 全部基于 currentColor 纯色块着色 + SVG <mask> 镂空眼睛，无硬编码十六进制色值
 * - 默认 solid 表面无外框（transparent 背景），保留 data-avatar-* / .pb-avatar-box 主题钩子与 status 微动效属性
 * - 在 solid / tinted-duotone / mono-hairline 三类表面下正常渲染
 * - AvatarColorPicker 选中态图标格子随所选主题色实时联动
 * - botsContentKey / botsSignature 正确序列化 avatar 字段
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
const { botsContentKey } = await importWeb<{ botsContentKey: (bots: any[]) => string }>('features/chat/entry/rowModel');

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

test('20 枚纯色剪影 Bot 图标保留全部既有 ID、基于 currentColor 着色、含镂空眼 mask 且无硬编码色值', async () => {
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
    const html = await renderUi(h(item.icon, { strokeWidth: 2 }));
    assert.ok(html.includes('<svg'), `${item.id} 应渲染原生 svg`);
    assert.ok(html.includes('viewBox="0 0 24 24"'), `${item.id} 应使用统一 24x24 viewBox`);
    assert.ok(html.includes('fill="currentColor"'), `${item.id} 应基于 currentColor 着色`);
    assert.ok(html.includes('<mask '), `${item.id} 应使用 SVG mask 镂空眼睛`);
    assert.ok(html.includes('pb-avatar-eyes'), `${item.id} 应包含可动画眼睛组 pb-avatar-eyes`);
    assert.equal(/#[0-9a-f]{3,6}/i.test(html), false, `${item.id} 不得写死十六进制颜色，确保随主题色实时切换`);
  }
});

test('BotAvatarIcon 默认无外框、透传 status/size 与主题钩子，并在三类表面下正确渲染', async () => {
  for (const surface of ['solid', 'tinted-duotone', 'mono-hairline'] as const) {
    const html = await renderUi(
      h(BotAvatarIcon, {
        avatar: { icon: 'zap', color: '#10b981' },
        name: 'FastBot',
        surfaceOverride: surface,
        status: 'running',
        size: 'md',
      }),
    );
    assert.ok(html.includes(`data-avatar-surface="${surface}"`), `${surface} 表面应正常输出`);
    assert.ok(html.includes('data-avatar-container=""'), `${surface} 应保留 data-avatar-container 钩子`);
    assert.ok(html.includes('data-avatar-status="running"'), `${surface} 应输出 data-avatar-status`);
    assert.ok(html.includes('data-avatar-size="md"'), `${surface} 应输出 data-avatar-size`);
    assert.ok(html.includes('pb-avatar-box'), `${surface} 应保留 pb-avatar-box 类名`);
    assert.ok(html.includes('viewBox="0 0 24 24"'), `${surface} 表面应渲染自定义 24x24 图标`);
    if (surface === 'solid') {
      assert.ok(html.includes('background-color:transparent'), '默认 solid 表面应无背景方框');
      assert.ok(html.includes('color:#10b981'), '默认 solid 表面应直接给剪影着色');
    }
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

test('botsContentKey 正确序列化 avatar 字段而非 [object Object]', () => {
  const keyA = botsContentKey([{ id: 'b1', name: 'Bot', avatar: { icon: 'bot', color: '#10b981', shape: 'squircle' } }]);
  const keyB = botsContentKey([{ id: 'b1', name: 'Bot', avatar: { icon: 'zap', color: '#10b981', shape: 'squircle' } }]);
  const keyC = botsContentKey([{ id: 'b1', name: 'Bot', avatar: { icon: 'bot', color: '#3b82f6', shape: 'squircle' } }]);
  assert.ok(!keyA.includes('[object Object]'), '不得出现 [object Object]');
  assert.notEqual(keyA, keyB, '修改 icon 后指纹应变化');
  assert.notEqual(keyA, keyC, '修改 color 后指纹应变化');
});
