/**
 * 第 8 批补丁：Settings 全屏外壳不再叠一层四边 safe-area。
 * 页头 / SettingsFooter 继续用各自的 env 计算（与基线 ed20b8a 一致）。
 * Handoff 是居中层，不在本测试范围内。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { readWebSource } from './helpers/web.js';

function dialogContentClassBlock(source: string): string {
  const start = source.indexOf('<Dialog.Content');
  assert.ok(start >= 0, '找不到 Dialog.Content');
  const className = source.indexOf('className={', start);
  assert.ok(className > start, 'Dialog.Content 没有 className');
  const open = source.indexOf('cn(', className);
  assert.ok(open > className, 'Dialog.Content className 应走 cn(...)');
  let i = open + 3;
  let depth = 1;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    i += 1;
  }
  return source.slice(open, i);
}

test('SettingsModal 的 Dialog.Content 不得带外壳四边 safe-area；页头与页脚仍保留 env 计算', () => {
  const modal = readWebSource('features/settings/SettingsModal.tsx');
  const contentClass = dialogContentClassBlock(modal);
  assert.doesNotMatch(contentClass, /WORKBENCH_SAFE_AREA_CLASS/);
  assert.doesNotMatch(contentClass, /safe-area-inset-/);
  assert.doesNotMatch(modal, /WORKBENCH_SAFE_AREA_CLASS/);

  assert.match(
    modal,
    /pt-\[calc\(0\.875rem_\+_env\(safe-area-inset-top,0px\)\)\]/,
    '页头仍负责顶部安全区',
  );

  const footer = readWebSource('features/settings/modal/SettingsFooter.tsx');
  assert.match(
    footer,
    /pb-\[calc\(0\.75rem_\+_env\(safe-area-inset-bottom,0px\)\)\]/,
    'SettingsFooter 仍负责底部安全区',
  );
});
