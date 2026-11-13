/**
 * G-15 关于页前端单测：升级预检未能读取 runtime.db 但按 D138 放行继续时，展示黄色（amber）警告横幅。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { AboutTab } = await importWeb<{ AboutTab: React.FC<{ initialInFlightWarning?: string | null }> }>(
  'features/settings/AboutTab',
);

test('G-15: AboutTab 收到 inFlight.error 时渲染黄色（amber）警告横幅与错误详情', async () => {
  const html = await renderUi(
    h(AboutTab, { initialInFlightWarning: 'SQLITE_CANTOPEN: unable to open database file' }),
  );
  assert.match(html, /bg-amber-50/);
  assert.match(html, /border-amber-200/);
  assert.match(html, /text-amber-900/);
  assert.match(html, /未能读取 runtime\.db/);
  assert.match(html, /备份兜底/);
  assert.match(html, /SQLITE_CANTOPEN: unable to open database file/);
});

test('G-15: AboutTab 无 inFlight.error 时不渲染预检警告横幅', async () => {
  const html = await renderUi(h(AboutTab));
  assert.doesNotMatch(html, /在途工作预检未能读取 runtime\.db/);
});

test('G-15: AboutTab 接线检查——触发升级后读取 res.inFlight?.error，且不含 any', () => {
  const source = readWebSource('features/settings/AboutTab.tsx');
  assert.match(source, /setInFlightWarning\(res\.inFlight\?\.error \?\? null\)/);
  assert.doesNotMatch(source, /\bcatch\s*\(\s*err:\s*any\s*\)/);
  assert.doesNotMatch(source, /\bas\s+any\b/);
});
