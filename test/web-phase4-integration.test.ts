/**
 * Phase 4 集成测试：主题同步（`theme.ts`）、移动端 `visualViewport` 适配、`CommandPalette` 渲染与 `App.tsx` 接线。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const themeMod = await importWeb<{
  THEME_STORAGE_KEY: string;
  getStoredTheme: () => 'auto' | 'light' | 'dark';
  setStoredTheme: (mode: 'auto' | 'light' | 'dark') => boolean;
  resolveIsDark: (mode: 'auto' | 'light' | 'dark', systemDark?: boolean) => boolean;
  nextThemeMode: (current: 'auto' | 'light' | 'dark') => 'auto' | 'light' | 'dark';
  applyThemeToDocument: (mode: 'auto' | 'light' | 'dark', systemDark?: boolean) => boolean;
}>('lib/theme');

const { computeVisualViewportAdjustment } = await importWeb<{
  computeVisualViewportAdjustment: (metrics: {
    innerHeight: number;
    height: number;
    offsetTop: number;
    scale?: number;
  }) => { height: number; offsetTop: number } | null;
}>('lib/visualViewport');

const { ThemeSwitcher } = await importWeb<{ ThemeSwitcher: any }>('ui/ThemeSwitcher');
const { CommandPalette } = await importWeb<{ CommandPalette: any }>('shell/CommandPalette');
const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');

const BOT_A = { id: 'bot-a', name: 'ALPHA', icon: 'robot', color: 'emerald', group: 'default', soul: '' };
const BOT_B = { id: 'bot-b', name: 'BETA', icon: 'sparkles', color: 'sky', group: 'default', soul: '' };

test('theme.ts：SSR 无 window/document 时安全返回默认值，且 resolveIsDark / nextThemeMode 逻辑正确', () => {
  assert.equal(themeMod.getStoredTheme(), 'auto');
  assert.equal(themeMod.resolveIsDark('light', true), false);
  assert.equal(themeMod.resolveIsDark('dark', false), true);
  assert.equal(themeMod.resolveIsDark('auto', true), true);
  assert.equal(themeMod.resolveIsDark('auto', false), false);

  assert.equal(themeMod.nextThemeMode('auto'), 'light');
  assert.equal(themeMod.nextThemeMode('light'), 'dark');
  assert.equal(themeMod.nextThemeMode('dark'), 'auto');
  assert.equal(themeMod.applyThemeToDocument('dark'), true);
  assert.equal(themeMod.applyThemeToDocument('light'), false);
});

test('theme.ts：使用 useSyncExternalStore 同步所有挂载组件并在 localStorage 不可用时仍保留内存态', () => {
  const src = `${readWebSource('lib/theme.ts')}\n${readWebSource('lib/theme/runtime.ts')}`;
  assert.match(src, /useSyncExternalStore/, 'theme 模块（lib/theme.ts 或 lib/theme/runtime.ts）应通过 useSyncExternalStore 同步页面内所有订阅组件');

  const prevWindow = (globalThis as any).window;
  try {
    (globalThis as any).window = {
      localStorage: {
        getItem: () => null,
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
      },
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const isDark = themeMod.setStoredTheme('dark');
    assert.equal(isDark, true);
    assert.equal(themeMod.getStoredTheme(), 'dark');
  } finally {
    (globalThis as any).window = prevWindow;
  }
});

test('ThemeSwitcher 在 SSR 下安全渲染 compact 与 segmented 两种形态', async () => {
  const compactHtml = await renderUi(h(ThemeSwitcher, { variant: 'compact', size: 'xs' }));
  assert.match(compactHtml, /data-theme-mode="auto"/);
  assert.match(compactHtml, /自动/);

  const segmentedHtml = await renderUi(h(ThemeSwitcher, { variant: 'segmented', size: 'sm' }));
  assert.match(segmentedHtml, /role="radiogroup"/);
  assert.match(segmentedHtml, /浅色/);
  assert.match(segmentedHtml, /深色/);
});

test('visualViewport：仅在软键盘压缩视口时返回适配高度与偏移，忽略正常桌面与双指缩放', () => {
  assert.equal(
    computeVisualViewportAdjustment({ innerHeight: 900, height: 900, offsetTop: 0, scale: 1 }),
    null,
  );
  assert.equal(
    computeVisualViewportAdjustment({ innerHeight: 900, height: 860, offsetTop: 0, scale: 1 }),
    null,
  );
  assert.equal(
    computeVisualViewportAdjustment({ innerHeight: 844, height: 500, offsetTop: 0, scale: 1.5 }),
    null,
  );
  assert.deepEqual(
    computeVisualViewportAdjustment({ innerHeight: 844, height: 508, offsetTop: 120.4, scale: 1 }),
    { height: 508, offsetTop: 120 },
  );
});

test('CommandPalette 在 SSR 下关闭时不渲染弹窗，开启时渲染 dialog、Bot 与快捷操作', async () => {
  const closedHtml = await renderUi(
    h(CommandPalette, {
      open: false,
      onOpenChange: () => {},
      bots: [BOT_A, BOT_B],
      activeBotId: 'bot-a',
      onSelectBot: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.equal(closedHtml, '');

  const openHtml = await renderUi(
    h(
      TooltipProvider,
      null,
      h(CommandPalette, {
        open: true,
        onOpenChange: () => {},
        bots: [BOT_A, BOT_B],
        activeBotId: 'bot-a',
        onSelectBot: () => {},
        onOpenSettings: () => {},
        onNewTopic: () => {},
        onStopAll: () => {},
        onCreateBot: () => {},
        onCreateGroup: () => {},
      }),
    ),
  );
  assert.ok(openHtml.includes('role="dialog"'));
  assert.ok(openHtml.includes('ALPHA'));
  assert.ok(openHtml.includes('BETA'));
  assert.ok(openHtml.includes('新建话题'));
  assert.ok(openHtml.includes('全部停止'));
  assert.ok(openHtml.includes('外观主题：浅色模式'));
});

test('App.tsx 与 ChatArea.tsx 接线完整：Warm Neutral 外壳、CommandPalette、设置回调与斜杠指令', () => {
  const appSource = readWebSource('app/App.tsx');
  assert.ok(
    appSource.includes('bg-[var(--bg-canvas)] text-[var(--text-primary)]'),
    'App.tsx 根容器应使用 Warm Neutral tokens',
  );
  assert.equal(appSource.includes('bg-white text-zinc-900'), false);
  const appModalsSource = readWebSource('app/useAppModals.ts');
  assert.match(appSource, /<CommandPalette[\s\S]*open=\{modals\.commandPaletteOpen\}/);
  assert.match(appModalsSource, /const handleOpenCommandPalette = useCallback\(\(\) => setCommandPaletteOpen\(true\), \[\]\);/);
  assert.match(appSource, /const handleOpenSettings = useCallback\(\(tab\?: SettingsTab\) => \{\s*setSettingsTab\(tab \?\? 'general'\);\s*\}, \[\]\);/);
  assert.match(appSource, /<Sidebar[\s\S]*onOpenCommandPalette=\{modals\.handleOpenCommandPalette\}/);
  assert.match(appSource, /<ChatArea[\s\S]*onOpenCommandPalette=\{modals\.handleOpenCommandPalette\}/);
  assert.match(appSource, /<ChatArea[\s\S]*onOpenSettings=\{handleOpenSettings\}/);

  const chatAreaSource = readWebSource('features/chat/ChatArea.tsx');
  const composerDockSource = readWebSource('features/chat/area/ChatComposerDock.tsx');
  assert.match(chatAreaSource, /useVisualViewport/);
  assert.match(chatAreaSource, /onSlashNewTopic=/);
  assert.match(chatAreaSource, /onSlashStopAll=/);
  assert.match(chatAreaSource, /onSlashSchedule=/);
  assert.match(composerDockSource, /onSlashSettings=/);
});
