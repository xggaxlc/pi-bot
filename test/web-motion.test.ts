import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { findChromium, launchChromium, tempDir } from './helpers/cdp.js';
import {
  h,
  importWeb,
  installSsrDialogPortal,
  readWebSource,
  renderUi,
  webRoot,
  webSrcRoot,
} from './helpers/web.js';

// 必须在 import 任何 Radix Dialog 组件之前安装，使 Dialog.Portal 在 SSR 中直通渲染。
installSsrDialogPortal();

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const CHROME_BINARY = findChromium();
const { act, create } = requireFromWeb('react-test-renderer');
const { renderToStaticMarkup } = requireFromWeb('react-dom/server');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { BANNER_EXIT_MS, COLLAPSE_EXIT_MS, DIALOG_EXIT_MS, SHEET_EXIT_MS, TOAST_EXIT_MS, usePresence, usePresenceValue } =
  await importWeb<typeof import('../web/src/lib/usePresence.js')>('lib/usePresence');
const { useSheetSwipeDismiss } = await importWeb<
  typeof import('../web/src/lib/useSheetSwipeDismiss.js')
>('lib/useSheetSwipeDismiss');
const { DialogShell } = await importWeb<typeof import('../web/src/ui/DialogShell.js')>('ui/DialogShell');
const { Sheet } = await importWeb<typeof import('../web/src/ui/Sheet.js')>('ui/Sheet');
const { SmoothCollapse } = await importWeb<typeof import('../web/src/ui/SmoothCollapse.js')>('ui/SmoothCollapse');
const { QueuedMessagesPanel } = await importWeb<
  typeof import('../web/src/features/chat/area/QueuedMessagesPanel.js')
>('features/chat/area/QueuedMessagesPanel');
const { ModalSkeleton } = await importWeb<typeof import('../web/src/ui/ModalSkeleton.js')>('ui/ModalSkeleton');
const { RightTaskPanel } = await importWeb<
  typeof import('../web/src/features/board/RightTaskPanel.js')
>('features/board/RightTaskPanel');
const { WorkspacePanelDock } = await importWeb<any>('plugins/WorkspacePanelDock');
const { PanelRegistry } = await importWeb<any>('plugins/workbenchRegistry');
const { SettingsModelPicker } = await importWeb<
  typeof import('../web/src/components/SettingsModelPicker.js')
>('components/SettingsModelPicker');
const { ChatHeaderMoreMenu } = await importWeb<
  typeof import('../web/src/features/chat/area/ChatHeaderMoreMenu.js')
>('features/chat/area/ChatHeaderMoreMenu');
const { SlashCommandMenu } = await importWeb<
  typeof import('../web/src/features/chat/composer/SlashCommandMenu.js')
>('features/chat/composer/SlashCommandMenu');

function scanWebSources(dir: string, out: string[] = []): string[] {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) scanWebSources(full, out);
    else if (/\.(ts|tsx|css)$/.test(name)) out.push(full);
  }
  return out;
}

interface PendingTimer {
  id: number;
  delay: number;
  fn: () => void;
  cleared: boolean;
}

/**
 * 确定性定时器替身：只接管 delay >= 50ms 的业务退出定时器（如 exitMs = 160），
 * 放行 React 内部短调度（0ms），彻底避免真实时钟睡眠导致的高负载偶发抖动。
 */
function installExitTimers(): {
  pending: () => PendingTimer[];
  flushAll: () => void;
  restore: () => void;
} {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let nextId = 1;
  const queue: PendingTimer[] = [];

  (globalThis as unknown as Record<string, unknown>).setTimeout = (
    fn: (...args: unknown[]) => void,
    delay = 0,
    ...args: unknown[]
  ) => {
    if (typeof delay === 'number' && delay >= 50) {
      const entry: PendingTimer = {
        id: nextId++,
        delay,
        fn: () => fn(...args),
        cleared: false,
      };
      queue.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, delay, ...args);
  };

  (globalThis as unknown as Record<string, unknown>).clearTimeout = (handle: unknown) => {
    if (typeof handle === 'number') {
      const target = queue.find((item) => item.id === handle);
      if (target) {
        target.cleared = true;
        return;
      }
    }
    realClearTimeout(handle as ReturnType<typeof setTimeout>);
  };

  return {
    pending: () => queue.filter((item) => !item.cleared),
    flushAll: () => {
      for (const item of queue) {
        if (!item.cleared) {
          item.cleared = true;
          item.fn();
        }
      }
    },
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

test('usePresence & usePresenceValue: SSR 首帧语义与确定性退出/取消/reduced-motion 生命周期', () => {
  // 1. SSR 语义：open=false 不挂，open=true 立即可见；usePresenceValue 同步对齐
  const PresenceProbe = ({ open, exitMs = 160 }: { open: boolean; exitMs?: number }) => {
    const state = usePresence(open, exitMs);
    return h('div', { 'data-present': String(state.present), 'data-visible': String(state.visible) });
  };
  const ValueProbe = ({ val, exitMs = 160 }: { val: { id: string } | null; exitMs?: number }) => {
    const state = usePresenceValue(val, exitMs);
    return h('div', {
      'data-present': String(state.present),
      'data-visible': String(state.visible),
      'data-id': state.value?.id ?? 'none',
    });
  };

  const ssrClosed = renderToStaticMarkup(h(PresenceProbe, { open: false }));
  assert.match(ssrClosed, /data-present="false"/);
  assert.match(ssrClosed, /data-visible="false"/);

  const ssrOpen = renderToStaticMarkup(h(PresenceProbe, { open: true }));
  assert.match(ssrOpen, /data-present="true"/);
  assert.match(ssrOpen, /data-visible="true"/);

  const ssrValClosed = renderToStaticMarkup(h(ValueProbe, { val: null }));
  assert.match(ssrValClosed, /data-present="false"/);
  assert.match(ssrValClosed, /data-visible="false"/);
  assert.match(ssrValClosed, /data-id="none"/);

  const ssrValOpen = renderToStaticMarkup(h(ValueProbe, { val: { id: 'alpha' } }));
  assert.match(ssrValOpen, /data-present="true"/);
  assert.match(ssrValOpen, /data-visible="true"/);
  assert.match(ssrValOpen, /data-id="alpha"/);

  // 2. true -> false 延迟 exitMs 卸载；未到期前保持 present=true, visible=false，且保留上一非空值
  const timers = installExitTimers();
  let latestPresence: { present: boolean; visible: boolean } | null = null;
  let latestVal: { present: boolean; visible: boolean; value: { id: string } | null | undefined } | null = null;

  const LifecycleHarness = ({
    open,
    val,
    exitMs = 160,
  }: {
    open: boolean;
    val: { id: string } | null;
    exitMs?: number;
  }) => {
    latestPresence = usePresence(open, exitMs);
    latestVal = usePresenceValue(val, exitMs);
    return null;
  };

  let tree: ReturnType<typeof create> | undefined;
  try {
    act(() => {
      tree = create(h(LifecycleHarness, { open: false, val: null }));
    });
    assert.deepEqual(latestPresence, { present: false, visible: false });
    assert.deepEqual(latestVal, { present: false, visible: false, value: null });

    act(() => {
      tree.update(h(LifecycleHarness, { open: true, val: { id: 'item-1' } }));
    });
    assert.deepEqual(latestPresence, { present: true, visible: true });
    assert.deepEqual(latestVal, { present: true, visible: true, value: { id: 'item-1' } });
    assert.equal(timers.pending().length, 0);

    // 关闭瞬间：visible 立刻为 false，present 维持 true 且 value 保留 last non-null
    act(() => {
      tree.update(h(LifecycleHarness, { open: false, val: null }));
    });
    assert.deepEqual(latestPresence, { present: true, visible: false });
    assert.deepEqual(latestVal, { present: true, visible: false, value: { id: 'item-1' } });
    assert.equal(timers.pending().length, 2);
    assert.ok(timers.pending().every((t) => t.delay === 160));

    // 到期前重新打开：应取消退出定时器并立刻恢复 visible=true
    act(() => {
      tree.update(h(LifecycleHarness, { open: true, val: { id: 'item-2' } }));
    });
    assert.equal(timers.pending().length, 0, '重新打开必须 clearTimeout 取消退出定时器');
    assert.deepEqual(latestPresence, { present: true, visible: true });
    assert.deepEqual(latestVal, { present: true, visible: true, value: { id: 'item-2' } });

    // 再次关闭并推进定时器到期：彻底卸载并清空缓存值
    act(() => {
      tree.update(h(LifecycleHarness, { open: false, val: null }));
    });
    assert.deepEqual(latestPresence, { present: true, visible: false });
    assert.deepEqual(latestVal, { present: true, visible: false, value: { id: 'item-2' } });
    act(() => {
      timers.flushAll();
    });
    assert.deepEqual(latestPresence, { present: false, visible: false });
    assert.deepEqual(latestVal, { present: false, visible: false, value: null });
  } finally {
    act(() => {
      tree?.unmount();
    });
    timers.restore();
  }

  // 3. prefers-reduced-motion: reduce 应把退出延迟折叠为 0ms（不挂长定时器，立即卸载）
  const originalWindow = (globalThis as unknown as Record<string, unknown>).window;
  const reducedTimers = installExitTimers();
  let reducedTree: ReturnType<typeof create> | undefined;
  try {
    (globalThis as unknown as Record<string, unknown>).window = {
      matchMedia: (query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
      }),
    };

    act(() => {
      reducedTree = create(h(LifecycleHarness, { open: true, val: { id: 'reduced' }, exitMs: 200 }));
    });
    assert.deepEqual(latestPresence, { present: true, visible: true });

    act(() => {
      reducedTree.update(h(LifecycleHarness, { open: false, val: null, exitMs: 200 }));
    });
    assert.equal(reducedTimers.pending().length, 0, 'reduced-motion 下不应调度长退出定时器');
    assert.deepEqual(latestPresence, { present: false, visible: false });
    assert.deepEqual(latestVal, { present: false, visible: false, value: null });
  } finally {
    act(() => {
      reducedTree?.unmount();
    });
    reducedTimers.restore();
    if (originalWindow === undefined) {
      delete (globalThis as unknown as Record<string, unknown>).window;
    } else {
      (globalThis as unknown as Record<string, unknown>).window = originalWindow;
    }
  }
});

test('web/src/styles/animations.css 定义全套进出场动画类、折叠类与 prefers-reduced-motion 降级规则', () => {
  const css = readWebSource('styles/animations.css');

  const requiredSelectors = [
    '.animate-dialog-in',
    '.animate-dialog-out',
    '.animate-sheet-right-out',
    '.animate-sheet-left-out',
    '.animate-sheet-bottom-out',
    '.animate-popover-in',
    '.animate-popover-out',
    '.animate-toast-in',
    '.animate-toast-out',
    '.animate-banner-in',
    '.animate-banner-out',
    '.pibot-collapse',
    '.pibot-collapse[data-open="true"]',
    '.pibot-collapse-inner',
  ];

  for (const selector of requiredSelectors) {
    assert.ok(css.includes(selector), `index.css 缺少定义：${selector}`);
  }

  // 验证 @media (prefers-reduced-motion: reduce) 块覆盖全部动画与折叠类
  const reducedMatch = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/);
  assert.ok(reducedMatch, 'index.css 缺少 @media (prefers-reduced-motion: reduce) 块');
  const reducedBlock = reducedMatch[0];

  assert.match(reducedBlock, /animation-duration:\s*1ms\s*!important/);
  assert.match(reducedBlock, /transition-duration:\s*1ms\s*!important/);
  for (const selector of [
    '.animate-dialog-in',
    '.animate-dialog-out',
    '.animate-sheet-right-out',
    '.animate-sheet-left-out',
    '.animate-sheet-bottom-out',
    '.animate-popover-in',
    '.animate-popover-out',
    '.animate-toast-in',
    '.animate-toast-out',
    '.animate-banner-in',
    '.animate-banner-out',
    '.pibot-collapse',
  ]) {
    assert.ok(reducedBlock.includes(selector), `prefers-reduced-motion 块缺少：${selector}`);
  }

  // pibot-scale-in 必须用独立 scale/translate，避免覆盖 Tailwind 的 -translate-x-1/2 -translate-y-1/2 居中
  const scaleInMatch = css.match(/@keyframes\s+pibot-scale-in\s*\{[\s\S]*?\n\}/);
  assert.ok(scaleInMatch, 'index.css 缺少 @keyframes pibot-scale-in');
  assert.match(scaleInMatch[0], /\bscale:\s*0\.96;/);
  assert.match(scaleInMatch[0], /\btranslate:\s*0 8px;/);
  assert.equal(/\btransform\s*:/.test(scaleInMatch[0]), false, 'pibot-scale-in 不应使用 transform 属性');

  // 退场 Dialog.Overlay 必须用 !important 覆盖 Radix 内联 pointerEvents: "auto"
  assert.ok(css.includes('[data-state="closed"].animate-out'));
  assert.ok(css.includes('[data-state="closed"].animate-dialog-out'));
  assert.match(
    css,
    /\[data-state="closed"\]\.animate-out[\s\S]*?pointer-events:\s*none\s*!important/,
  );
});

test('所有带 forceMount 的 Dialog.Overlay 与 ImageLightbox 退场态都带 !pointer-events-none 防阻塞点击', () => {
  const overlays: string[] = [];
  const offenders: string[] = [];

  for (const file of scanWebSources(webSrcRoot)) {
    if (!file.endsWith('.tsx')) continue;
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(webRoot, file);
    for (const match of content.matchAll(/<Dialog\.Overlay\b[\s\S]*?\/>/g)) {
      const tag = match[0];
      if (!tag.includes('forceMount')) continue;
      overlays.push(rel);
      if (!tag.includes('!pointer-events-none') && !tag.includes('pointerEvents')) {
        offenders.push(`${rel}: <Dialog.Overlay forceMount> 缺少 !pointer-events-none`);
      }
    }
  }

  assert.equal(overlays.length, 17, `预期 17 处 <Dialog.Overlay forceMount>，实际 ${overlays.length}`);
  assert.deepEqual(offenders, []);

  const lightboxSource = readWebSource('features/dialogs/ImageLightbox.tsx');
  assert.match(
    lightboxSource,
    /<Dialog\.Content[\s\S]*?forceMount[\s\S]*?data-\[state=closed\]:!pointer-events-none/,
  );
});

test('web/src/** 不残留任何无效的 tailwindcss-animate 类名', () => {
  const deadClasses = ['zoom-in-95', 'zoom-in-98', 'slide-in-from-right', 'fade-in-0'] as const;
  const offenders: string[] = [];

  for (const file of scanWebSources(webSrcRoot)) {
    const content = fs.readFileSync(file, 'utf8');
    for (const dead of deadClasses) {
      if (content.includes(dead)) {
        offenders.push(`${path.relative(webRoot, file)}: ${dead}`);
      }
    }
  }

  assert.deepEqual(offenders, [], 'web/src/** 仍存在未清理的 tailwindcss-animate 死类名');
});

test('motion 组件 SSR 渲染：open=false 不输出弹层内容，open=true 完整渲染本体与动画类', async () => {
  // 1. DialogShell
  const dialogClosed = await renderUi(
    h(
      DialogShell,
      { open: false, onOpenChange: () => {}, title: '隐藏标题' },
      h('p', null, '隐藏正文'),
    ),
  );
  assert.equal(dialogClosed, '');

  const dialogOpen = await renderUi(
    h(
      DialogShell,
      {
        open: true,
        onOpenChange: () => {},
        title: '确认操作',
        footer: h('button', { type: 'button' }, '确定'),
      },
      h('p', null, '弹窗主体内容'),
    ),
  );
  assert.ok(dialogOpen.includes('确认操作'));
  assert.ok(dialogOpen.includes('弹窗主体内容'));
  assert.ok(dialogOpen.includes('animate-dialog-in'));
  assert.ok(dialogOpen.includes('animate-dialog-out'));

  // 2. Sheet（right / left / bottom）
  const sheetClosed = await renderUi(
    h(Sheet, { open: false, side: 'right', ariaLabel: '隐藏抽屉' }, h('div', null, '不可见')),
  );
  assert.equal(sheetClosed, '');

  for (const side of ['right', 'left', 'bottom'] as const) {
    const sheetOpen = await renderUi(
      h(
        Sheet,
        { open: true, side, ariaLabel: `抽屉-${side}` },
        h('div', null, `内容-${side}`),
      ),
    );
    assert.ok(sheetOpen.includes('role="dialog"'));
    assert.ok(sheetOpen.includes(`aria-label="抽屉-${side}"`));
    assert.ok(sheetOpen.includes(`内容-${side}`));
    assert.ok(sheetOpen.includes(`animate-sheet-${side}`));
    // 遮罩与抽屉本体都带 data-sheet-open，回弹后静态 CSS 才能持续抑制遮罩淡入重播
    assert.equal(
      sheetOpen.match(/data-sheet-open="true"/g)?.length,
      2,
      `抽屉(${side})遮罩必须与本体同步 data-sheet-open`,
    );
  }

  // 3. RightTaskPanel
  const bot = {
    id: 'bot-motion',
    name: '动效测试 Bot',
    title: '动效测试',
    avatar: { color: '#123456', initials: 'M' },
  } as unknown as Parameters<typeof RightTaskPanel>[0]['allBots'][number];

  const rightClosed = await renderUi(
    h(RightTaskPanel, {
      open: false,
      onClose: () => {},
      tasks: [],
      allBots: [bot],
      activeBot: bot,
    }),
  );
  assert.equal(rightClosed, '');

  const rightOpen = await renderUi(
    h(RightTaskPanel, {
      open: true,
      onClose: () => {},
      tasks: [],
      allBots: [bot],
      activeBot: bot,
    }),
  );
  assert.ok(rightOpen.includes('<aside'));
  assert.ok(rightOpen.includes('animate-sheet-right'));
  assert.ok(rightOpen.includes('data-inspector-section'));

  // 4. WorkspacePanelDock
  const dockRegistry = new PanelRegistry();
  dockRegistry.register(
    {
      id: 'desktop',
      title: '电脑桌面',
      icon: () => h('svg'),
      component: () => h('div', null, '电脑桌面'),
    },
    'desktop',
  );
  const desktopClosed = await renderUi(
    h(WorkspacePanelDock, { activeBot: null, conversationId: null, registry: dockRegistry }),
  );
  assert.equal(desktopClosed, '');

  dockRegistry.open('desktop');
  const desktopOpen = await renderUi(
    h(WorkspacePanelDock, { activeBot: null, conversationId: null, registry: dockRegistry }),
  );
  assert.ok(desktopOpen.includes('<aside'));
  assert.ok(desktopOpen.includes('animate-sheet-right'));
  assert.ok(desktopOpen.includes('电脑桌面'));

  // 5. SettingsModelPicker（初始关闭：只输出触发器，不提前挂载 Portal/dialog 内容）
  const pickerHtml = await renderUi(
    h(SettingsModelPicker, {
      id: 'motion-model-picker',
      label: '默认模型',
      value: 'openai/gpt-5',
      models: [{ provider: 'openai', id: 'gpt-5', name: 'GPT 5' }],
      onChange: () => {},
    }),
  );
  assert.ok(pickerHtml.includes('aria-haspopup="dialog"'));
  assert.ok(pickerHtml.includes('aria-expanded="false"'));
  assert.ok(!pickerHtml.includes('role="dialog"'));
  assert.ok(!pickerHtml.includes('搜索模型或厂商'));
  const pickerSource = readWebSource('components/SettingsModelPicker.tsx');
  assert.ok(pickerSource.includes('usePresence(open, DIALOG_EXIT_MS)'));
  assert.ok(pickerSource.includes('data-[state=open]:animate-dialog-in'));
  assert.ok(pickerSource.includes('data-[state=closed]:animate-dialog-out'));

  // 6. ChatHeaderMoreMenu
  const moreBaseProps = {
    hasActiveBot: true,
    turns: 3,
    maxTurns: 400,
    turnBudgetTight: false,
    contextTokens: 2048,
    contextWindow: 100_000,
    enabledBotSchedulesCount: 1,
    runningBotSchedulesCount: 0,
    stoppableCount: 0,
    rightPanelOpen: false,
    hasRunningTasks: false,
    onOpenSchedulesInspector: () => {},
    onOpenStopAll: () => {},
    onToggleRightPanel: () => {},
  };

  const moreClosed = await renderUi(h(ChatHeaderMoreMenu, { ...moreBaseProps, open: false }));
  assert.ok(moreClosed.includes('data-chat-header-more-trigger'));
  assert.ok(!moreClosed.includes('data-chat-header-more-panel'));

  const moreOpen = await renderUi(h(ChatHeaderMoreMenu, { ...moreBaseProps, open: true }));
  assert.ok(moreOpen.includes('data-chat-header-more-panel'));
  assert.ok(moreOpen.includes('animate-popover-in'));
  assert.ok(moreOpen.includes('data-side="bottom"'));

  // 7. SlashCommandMenu
  const slashBaseProps = {
    slashListboxId: 'motion-slash-box',
    hasSkillOptions: false,
    slashSkillsLoading: false,
    slashSkills: [],
    filteredSlashItems: [
      {
        kind: 'command' as const,
        key: 'cmd:help',
        command: '/help',
        label: '帮助',
        description: '查看帮助',
      },
    ] as Parameters<typeof SlashCommandMenu>[0]['filteredSlashItems'],
    activeSlashIndex: 0,
    slashOptionRefs: { current: [] },
    onHoverIndex: () => {},
    onPickItem: () => {},
  };

  const slashClosed = await renderUi(
    h(SlashCommandMenu, { ...slashBaseProps, slashOpen: false, slashSkillEmpty: false }),
  );
  assert.equal(slashClosed, '');

  const slashOpen = await renderUi(
    h(SlashCommandMenu, { ...slashBaseProps, slashOpen: true, slashSkillEmpty: false }),
  );
  assert.ok(slashOpen.includes('data-testid="slash-command-menu"'));
  assert.ok(slashOpen.includes('animate-popover-in'));
  assert.ok(slashOpen.includes('data-side="top"'));
  assert.ok(slashOpen.includes('/help'));
});

test('usePresenceValue keeps an external-store subscription live across open/close', () => {
  const timers = installExitTimers();
  const React = requireFromWeb('react') as typeof import('react');
  let value: { id: string } | null = null;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const getSnapshot = () => value;
  const setValue = (next: { id: string } | null) => {
    value = next;
    // oxlint-disable-next-line unicorn/no-useless-spread -- 先快照监听器集合，避免回调内退订/增订影响本轮通知
    for (const listener of [...listeners]) listener();
  };

  const Probe = () => {
    const current = React.useSyncExternalStore(subscribe, getSnapshot);
    const presence = usePresenceValue(current, 160);
    return h('div', {
      'data-present': String(presence.present),
      'data-visible': String(presence.visible),
      'data-value': presence.value?.id ?? 'none',
    });
  };

  let tree: ReturnType<typeof create> | undefined;
  try {
    act(() => {
      tree = create(h(Probe));
    });
    assert.equal(tree!.root.findByType('div').props['data-present'], 'false');

    act(() => {
      setValue({ id: 'general' });
    });
    assert.equal(tree!.root.findByType('div').props['data-present'], 'true');
    assert.equal(tree!.root.findByType('div').props['data-visible'], 'true');

    act(() => {
      setValue(null);
    });
    assert.equal(tree!.root.findByType('div').props['data-present'], 'true');
    assert.equal(tree!.root.findByType('div').props['data-visible'], 'false');

    act(() => {
      timers.flushAll();
    });
    assert.equal(tree!.root.findByType('div').props['data-present'], 'false');
    assert.equal(tree!.root.findByType('div').props['data-value'], 'none');
  } finally {
    act(() => {
      tree?.unmount();
    });
    timers.restore();
  }
});

test('animations.css 定义满幅抽屉位移动效、二级页面推拉动效与手势接管规则', () => {
  const css = readWebSource('styles/animations.css');

  for (const [name, expected] of [
    ['pibot-slide-in-up', 'translate: 0 100%;'],
    ['pibot-slide-out-down', 'translate: 0 100%;'],
    ['pibot-slide-in-right', 'translate: 100% 0;'],
    ['pibot-slide-out-right', 'translate: 100% 0;'],
    ['pibot-slide-in-left', 'translate: -100% 0;'],
    ['pibot-slide-out-left', 'translate: -100% 0;'],
  ] as const) {
    const match = css.match(new RegExp(`@keyframes\\s+${name}\\s*\\{[\\s\\S]*?\\n\\}`));
    assert.ok(match, `缺少 @keyframes ${name}`);
    assert.ok(match[0].includes(expected), `${name} 应包含满幅位移 ${expected}`);
  }

  assert.ok(css.includes('@keyframes pibot-view-push'));
  assert.ok(css.includes('@keyframes pibot-view-pop'));
  assert.ok(css.includes('.animate-view-push'));
  assert.ok(css.includes('.animate-view-pop'));
  assert.match(css, /\[data-sheet-dragging='true'\],[\s\S]*?\[data-swipe-dismissing='true'\][\s\S]*?animation:\s*none\s*!important/);
  assert.match(css, /\[data-sheet-interacted='true'\]\[data-state='open'\],[\s\S]*?\[data-sheet-interacted='true'\]\[data-sheet-open='true'\][\s\S]*?animation:\s*none\s*!important/);
  assert.ok(css.includes('[data-state="closed"][class*="animate-sheet-"]'));

  // 滑动关闭退场首帧接力：keyframes 从松手位移/透明度变量起步，缺省值保持 0px / 1 不影响其他调用方
  const slideOutDown = css.match(/@keyframes\s+pibot-slide-out-down\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(
    slideOutDown.includes('translate: 0 var(--pb-sheet-out-from-y, 0px);'),
    'pibot-slide-out-down 首帧应读取 --pb-sheet-out-from-y（缺省 0px）',
  );
  assert.ok(slideOutDown.includes('translate: 0 100%;'), 'pibot-slide-out-down 终帧仍应滑出 100%');
  const fadeOut = css.match(/@keyframes\s+pibot-fade-out\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(fadeOut.includes('opacity: var(--pb-fade-out-from, 1);'), 'pibot-fade-out 首帧应读取 --pb-fade-out-from（缺省 1）');
  assert.ok(fadeOut.includes('opacity: 0;'), 'pibot-fade-out 终帧仍应淡出到 0');

  // 退场时长仍在 usePresence 卸载窗口内
  const readCssMs = (name: string) => {
    const match = css.match(new RegExp(`${name}:\\s*([\\d.]+)ms`));
    assert.ok(match, `animations.css 缺少 ${name}`);
    return Number(match[1]);
  };
  assert.ok(DIALOG_EXIT_MS >= readCssMs('--pb-dur-sheet-bottom-out'), '底部抽屉退场必须短于 DIALOG_EXIT_MS');
  assert.ok(SHEET_EXIT_MS >= readCssMs('--pb-dur-sheet-bottom-out'), '底部抽屉退场必须短于 SHEET_EXIT_MS');
  assert.ok(DIALOG_EXIT_MS >= readCssMs('--pb-dur-backdrop-out'), '遮罩淡出必须短于 DIALOG_EXIT_MS');

  // 两条底部抽屉路径都走同一套退场类（才能命中上面的变量接力 keyframes）
  const dialogShellSource = readWebSource('ui/DialogShell.tsx');
  assert.ok(dialogShellSource.includes('max-sm:data-[state=closed]:animate-sheet-bottom-out'));
  assert.ok(dialogShellSource.includes('data-[state=closed]:fade-out'));
  // Sheet 遮罩与 DialogShell/Radix 遮罩都必须能命中 [data-sheet-interacted='true'] 抑制规则
  const sheetSource = readWebSource('ui/Sheet.tsx');
  assert.match(
    sheetSource,
    /ref=\{isBottom \? swipe\.overlayRef : undefined\}\s+data-sheet-open=\{visible \? 'true' : 'false'\}/,
    'Sheet 遮罩必须带 data-sheet-open 才能命中静态抑制规则',
  );
  assert.ok(sheetSource.includes("exit: 'animate-sheet-bottom-out pointer-events-none'"), 'Sheet 底部抽屉退场使用 animate-sheet-bottom-out');
  assert.ok(sheetSource.includes("'animate-out fade-out pointer-events-none'"), 'Sheet 遮罩退场使用 animate-out fade-out');

  const formsCss = readWebSource('styles/forms.css');
  assert.ok(formsCss.includes('touch-action: manipulation;'));

  const skinsSurfaces = fs.readFileSync(
    path.join(webRoot, '..', 'kernel-plugins/app-skins/skins/structure/surfaces.ts'),
    'utf8',
  );
  assert.ok(skinsSurfaces.includes("[role='dialog'][data-mobile-sheet='true']"));
  assert.ok(skinsSurfaces.includes("[role='dialog'][data-mobile-fullscreen='true']"));
});

test('Real Chrome geometry: 底部抽屉滑动关闭退场首帧从松手位置/遮罩透明度接力（两条抽屉路径）', {
  skip: CHROME_BINARY ? false : 'No Chromium / Chrome found (set PI_BOT_TEST_CHROME or CHROME_PATH)',
}, async () => {
  const webDir = webRoot;
  const workDir = tempDir('pibot-sheet-exit-geom-');
  const cssOut = path.join(workDir, 'tailwind.css');
  const htmlFile = path.join(workDir, 'index.html');
  let browser: Awaited<ReturnType<typeof launchChromium>> | null = null;

  const releaseDy = 200;
  const sheetHeight = 480;
  const releaseOpacity = 1 - (releaseDy / sheetHeight) * 0.85;

  interface GeometrySample {
    error?: string;
    durationMs?: number;
    animationName?: string;
    start?: { translate: string; opacity: string; top: number };
    end?: { translate: string; opacity: string; top: number };
  }

  try {
    execFileSync(
      path.join(webDir, 'node_modules', '.bin', 'tailwindcss'),
      ['-i', path.join(webDir, 'src', 'index.css'), '-o', cssOut, '--minify'],
      { cwd: webDir, stdio: 'pipe' },
    );
    const css = fs.readFileSync(cssOut, 'utf8');
    assert.ok(css.includes('--pb-sheet-out-from-y'), '编译产物必须引用退场起始位移变量');
    assert.ok(css.includes('--pb-fade-out-from'), '编译产物必须引用退场起始透明度变量');

    const sheetStyle = `position:fixed;left:0;right:0;bottom:0;height:${sheetHeight}px;width:100%;background:#fff`;
    const overlayStyle = 'position:fixed;inset:0;background:rgba(0,0,0,.4)';
    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>${css}</style>
</head>
<body>
  <!-- Sheet.tsx 底部抽屉路径：直接类名 + 内联松手变量 -->
  <div id="overlay" class="animate-out fade-out pointer-events-none" style="${overlayStyle};--pb-fade-out-from:${releaseOpacity}"></div>
  <div id="sheet" class="animate-sheet-bottom-out" style="${sheetStyle};--pb-sheet-out-from-y:${releaseDy}px"></div>
  <!-- DialogShell / Radix 底部抽屉路径：data-state=closed variant 类名 + 内联松手变量 -->
  <div id="overlay-dialog" data-state="closed" class="data-[state=closed]:animate-out data-[state=closed]:fade-out pointer-events-none" style="${overlayStyle};top:${sheetHeight + 10}px;--pb-fade-out-from:${releaseOpacity}"></div>
  <div id="sheet-dialog" data-mobile-sheet="true" data-state="closed" class="max-sm:data-[state=closed]:animate-sheet-bottom-out" style="${sheetStyle};right:${sheetHeight + 10}px;--pb-sheet-out-from-y:${releaseDy}px"></div>
  <!-- 对照组：未注入变量时应保持缺省 0px / 1 -->
  <div id="overlay-default" class="animate-out fade-out pointer-events-none" style="${overlayStyle};top:-${sheetHeight + 20}px"></div>
  <div id="sheet-default" class="animate-sheet-bottom-out" style="${sheetStyle};left:auto;right:0;width:10px"></div>
</body>
</html>`;
    fs.writeFileSync(htmlFile, html, 'utf8');

    browser = await launchChromium({ userDataDir: path.join(workDir, 'profile') });
    const page = await browser.newPage();
    await page.setViewport(390, 844, true);
    await page.navigate(pathToFileURL(htmlFile).href);
    await page.waitFor(
      'document.readyState === "complete" && document.getElementById("sheet").getAnimations().length > 0 && document.getElementById("sheet-dialog").getAnimations().length > 0',
    );

    const report = await page.evaluate<{
      sheet: GeometrySample;
      overlay: GeometrySample;
      sheetDialog: GeometrySample;
      overlayDialog: GeometrySample;
      sheetDefault: GeometrySample;
      overlayDefault: GeometrySample;
    }>(`(() => {
      const sample = (id) => {
        const el = document.getElementById(id);
        const [anim] = el.getAnimations();
        if (!anim) return { error: 'no-animation' };
        anim.pause();
        const durationMs = Number(anim.effect.getTiming().duration);
        const read = () => {
          const style = getComputedStyle(el);
          return { translate: style.translate, opacity: style.opacity, top: el.getBoundingClientRect().top };
        };
        anim.currentTime = 0;
        const start = read();
        anim.currentTime = durationMs;
        const end = read();
        return { durationMs, animationName: anim.animationName || '', start, end };
      };
      return {
        sheet: sample('sheet'),
        overlay: sample('overlay'),
        sheetDialog: sample('sheet-dialog'),
        overlayDialog: sample('overlay-dialog'),
        sheetDefault: sample('sheet-default'),
        overlayDefault: sample('overlay-default'),
      };
    })()`);

    const viewportHeight = 844;
    const restingTop = viewportHeight - sheetHeight;
    for (const [label, sheetSample, overlaySample] of [
      ['Sheet.tsx', report.sheet, report.overlay],
      ['DialogShell', report.sheetDialog, report.overlayDialog],
    ] as const) {
      assert.equal(sheetSample.error, undefined, `${label} 抽屉未拿到动画：${JSON.stringify(sheetSample)}`);
      assert.equal(overlaySample.error, undefined, `${label} 遮罩未拿到动画：${JSON.stringify(overlaySample)}`);
      assert.ok(
        Math.abs(sheetSample.start!.top - restingTop - releaseDy) <= 2,
        `${label} 退场首帧位移应 ≈ 松手位置 ${releaseDy}px，实际 ${(sheetSample.start!.top - restingTop).toFixed(2)}px（translate=${sheetSample.start!.translate}）`,
      );
      assert.ok(
        Math.abs(Number(overlaySample.start!.opacity) - releaseOpacity) <= 0.01,
        `${label} 退场首帧遮罩透明度应 ≈ 松手时 ${releaseOpacity.toFixed(4)}，实际 ${overlaySample.start!.opacity}`,
      );
      assert.ok(
        Math.abs(sheetSample.end!.top - restingTop - sheetHeight) <= 2,
        `${label} 退场终帧应滑出到 ${sheetHeight}px（100%），实际 ${(sheetSample.end!.top - restingTop).toFixed(2)}px`,
      );
      assert.ok(Number(overlaySample.end!.opacity) <= 0.01, `${label} 退场终帧遮罩应淡出到 0`);
      assert.ok(
        sheetSample.durationMs! <= DIALOG_EXIT_MS && sheetSample.durationMs! <= SHEET_EXIT_MS,
        `${label} 退场动画 ${sheetSample.durationMs}ms 必须在卸载窗口内`,
      );
      assert.ok(
        overlaySample.durationMs! <= DIALOG_EXIT_MS && overlaySample.durationMs! <= SHEET_EXIT_MS,
        `${label} 遮罩退场 ${overlaySample.durationMs}ms 必须在卸载窗口内`,
      );
    }

    // 缺省回退：未注入变量的其它页面/弹窗使用 pibot-slide-out-down / pibot-fade-out 时仍从 0px / 1 起
    assert.ok(
      Math.abs(report.sheetDefault.start!.top - restingTop) <= 0.5,
      `缺省 pibot-slide-out-down 仍应从 0px 起，实际顶部 ${report.sheetDefault.start!.top}px（translate=${report.sheetDefault.start!.translate}）`,
    );
    assert.ok(
      Math.abs(Number(report.overlayDefault.start!.opacity) - 1) <= 0.01,
      `缺省 pibot-fade-out 仍应从 opacity 1 起，实际 ${report.overlayDefault.start!.opacity}`,
    );
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

function createSwipeHarness() {
  const timers = installExitTimers();
  const globals = globalThis as unknown as Record<string, unknown>;
  const prevWindow = globals.window;
  const prevElement = globals.Element;
  const prevHTMLElement = globals.HTMLElement;
  const prevDateNow = Date.now;

  const createFakeStyle = () => {
    const style: Record<string, unknown> = {};
    style.setProperty = (name: string, value: string) => {
      style[name] = String(value);
    };
    style.removeProperty = (name: string) => {
      const previous = typeof style[name] === 'string' ? style[name] : '';
      delete style[name];
      return previous;
    };
    style.getPropertyValue = (name: string) => (typeof style[name] === 'string' ? style[name] : '');
    return style as Record<string, string> & {
      setProperty: (name: string, value: string) => void;
      removeProperty: (name: string) => string;
      getPropertyValue: (name: string) => string;
    };
  };

  class FakeElement {
    parentElement: FakeElement | null = null;
    dataset: Record<string, string> = {};
    style = createFakeStyle();
    scrollHeight = 100;
    clientHeight = 100;
    scrollTop = 0;
    listeners = new Map<string, Set<(ev: any) => void>>();
    constructor(
      private opts: {
        handle?: boolean;
        excluded?: boolean;
        overflowY?: string;
        tag?: string;
        role?: string;
      } = {},
    ) {}
    private matchesSimple(part: string): boolean {
      if (part === 'input' || part === 'textarea' || part === 'select' || part === 'button' || part === 'a') {
        return this.opts.tag === part;
      }
      if (part === '[data-sheet-handle]') return Boolean(this.opts.handle);
      if (part === '[data-no-sheet-drag]') return Boolean(this.opts.excluded);
      if (part === '[contenteditable="true"]' || part === '[contenteditable=""]') {
        return this.opts.role === 'contenteditable';
      }
      const roleMatch = /^\[role="([^"]+)"\]$/.exec(part);
      if (roleMatch) return this.opts.role === roleMatch[1];
      return false;
    }
    closest(selector: string): FakeElement | null {
      const parts = selector.split(',').map((part) => part.trim());
      if (parts.some((part) => this.matchesSimple(part))) return this;
      return this.parentElement ? this.parentElement.closest(selector) : null;
    }
    getBoundingClientRect() {
      return { height: 480 };
    }
    addEventListener(type: string, fn: (ev: any) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(fn);
    }
    removeEventListener(type: string, fn: (ev: any) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type: string, ev: any) {
      const fns = this.listeners.get(type);
      if (!fns) return;
      for (const fn of Array.from(fns)) fn(ev);
    }
    listenerCount(type: string) {
      return this.listeners.get(type)?.size ?? 0;
    }
    getOverflowY() {
      return this.opts.overflowY ?? 'visible';
    }
  }
  class FakeHTMLElement extends FakeElement {}

  globals.Element = FakeElement;
  globals.HTMLElement = FakeHTMLElement;
  globals.window = {
    innerWidth: 390,
    getComputedStyle: (el: FakeElement) => ({ overflowY: el.getOverflowY() }),
  };

  let fakeNow = 1000;
  Date.now = () => fakeNow;

  let dismissed = 0;
  let currentEnabled = true;
  let hook!: ReturnType<typeof useSheetSwipeDismiss>;
  const sheet = new FakeHTMLElement();
  const overlay = new FakeHTMLElement();
  const handle = new FakeHTMLElement({ handle: true });
  handle.parentElement = sheet;
  const scroller = new FakeHTMLElement({ overflowY: 'auto' });
  scroller.scrollHeight = 500;
  scroller.clientHeight = 200;
  scroller.parentElement = sheet;
  const body = new FakeHTMLElement();
  body.parentElement = sheet;

  function Probe({ enabled }: { enabled: boolean }) {
    hook = useSheetSwipeDismiss({
      enabled,
      onDismiss: () => {
        dismissed += 1;
      },
    });
    (hook.sheetRef as { current: unknown }).current = sheet;
    (hook.overlayRef as { current: unknown }).current = overlay;
    return h('div');
  }

  let tree: ReturnType<typeof create> | undefined;
  act(() => {
    tree = create(h(Probe, { enabled: currentEnabled }));
  });

  const move = (toY: number, atMs: number, toX = 50) => {
    fakeNow = atMs;
    sheet.emit('touchmove', {
      touches: [{ clientX: toX, clientY: toY }],
      cancelable: true,
      preventDefault() {},
    });
  };

  return {
    El: FakeHTMLElement,
    sheet,
    overlay,
    handle,
    scroller,
    body,
    timers,
    get dismissed() {
      return dismissed;
    },
    get hook() {
      return hook;
    },
    start(target: FakeElement, y = 100, atMs?: number) {
      if (atMs !== undefined) fakeNow = atMs;
      act(() => {
        hook.handleTouchStart({ touches: [{ clientX: 50, clientY: y }], target } as any);
      });
    },
    move,
    end() {
      act(() => {
        hook.handleTouchEnd({} as any);
      });
    },
    cancel() {
      act(() => {
        hook.handleTouchCancel();
      });
    },
    setNow(ms: number) {
      fakeNow = ms;
    },
    setEnabled(next: boolean) {
      currentEnabled = next;
      act(() => {
        tree!.update(h(Probe, { enabled: currentEnabled }));
      });
    },
    async flushDismissCheck() {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    },
    flushSnapBack() {
      act(() => {
        timers.flushAll();
      });
    },
    cleanup() {
      act(() => {
        tree?.unmount();
      });
      Date.now = prevDateNow;
      globals.window = prevWindow;
      globals.Element = prevElement;
      globals.HTMLElement = prevHTMLElement;
      timers.restore();
    },
  };
}

test('useSheetSwipeDismiss：阈值下拉关闭、浅拉回弹不重播入场、滚动/横滑拦截与手柄橡皮筋', () => {
  const hctl = createSwipeHarness();
  try {
    // 1. 超过阈值下拉：先请求 onDismiss 并停在当前拉动位置，由父组件 open=false（enabled=false）接管退场
    hctl.start(hctl.body, 100, 1000);
    hctl.move(260, 1300);
    assert.equal(hctl.sheet.dataset.sheetDragging, 'true');
    assert.equal(hctl.sheet.dataset.sheetInteracted, 'true');
    assert.equal(hctl.overlay.dataset.sheetDragging, 'true', '拖动期遮罩必须同步 sheetDragging 以关闭入场动画');
    assert.equal(hctl.overlay.dataset.sheetInteracted, 'true', '拖动期遮罩必须同步 sheetInteracted');
    assert.equal(hctl.sheet.style.translate, '0 160px');
    hctl.end();
    assert.equal(hctl.dismissed, 1);
    assert.equal(hctl.sheet.dataset.swipeDismissing, undefined);
    assert.equal(hctl.sheet.style.translate, '0 160px');
    assert.equal(hctl.sheet.style.getPropertyValue('--pb-sheet-out-from-y'), '160px', '松手时写入退场起始位移变量');
    const releasedOpacity = 1 - (160 / 480) * 0.85;
    assert.ok(
      Math.abs(Number(hctl.overlay.style.getPropertyValue('--pb-fade-out-from')) - releasedOpacity) < 1e-6,
      '松手时写入遮罩当前透明度变量',
    );

    // 父组件接受关闭：真实 enabled 生命周期清理内联样式与拖拽标记（不再手动 delete dataset）
    hctl.setEnabled(false);
    assert.equal(hctl.sheet.style.translate, '');
    assert.equal(hctl.sheet.style.transition, '');
    assert.equal(hctl.overlay.style.opacity, '');
    assert.equal(hctl.sheet.dataset.sheetDragging, undefined);
    assert.equal(hctl.overlay.dataset.sheetDragging, undefined);
    assert.equal(
      hctl.sheet.style.getPropertyValue('--pb-sheet-out-from-y'),
      '160px',
      'enabled=false 后必须保留退场起始位移，供 CSS 退场动画首帧接力',
    );
    assert.ok(
      Math.abs(Number(hctl.overlay.style.getPropertyValue('--pb-fade-out-from')) - releasedOpacity) < 1e-6,
      'enabled=false 后必须保留遮罩起始透明度，供 CSS 退场动画首帧接力',
    );

    // 重新打开后再次拖拽（interacted 在打开重置时清掉，让下次入场正常播放）
    hctl.setEnabled(true);
    assert.equal(hctl.sheet.dataset.sheetInteracted, undefined);
    assert.equal(hctl.overlay.dataset.sheetInteracted, undefined);
    assert.equal(hctl.sheet.style.getPropertyValue('--pb-sheet-out-from-y'), '', '重新打开清掉退场起始位移变量');
    assert.equal(hctl.overlay.style.getPropertyValue('--pb-fade-out-from'), '', '重新打开清掉遮罩起始透明度变量');

    // 2. 浅拉且低速 -> 回弹并保留 data-sheet-interacted="true"（遮罩同样保留，且收起 sheetDragging 后不再重播淡入）
    hctl.start(hctl.body, 100, 2000);
    hctl.move(130, 2800);
    hctl.end();
    assert.equal(hctl.dismissed, 1);
    assert.equal(hctl.sheet.style.translate, '0 0');
    assert.equal(hctl.sheet.dataset.sheetDragging, undefined);
    assert.equal(hctl.sheet.dataset.sheetInteracted, 'true');
    assert.equal(hctl.overlay.dataset.sheetInteracted, 'true', '回弹期间遮罩保留 sheetInteracted');
    assert.equal(hctl.sheet.style.getPropertyValue('--pb-sheet-out-from-y'), '', '浅拉回弹不写入退场起始位移');
    assert.equal(hctl.overlay.style.getPropertyValue('--pb-fade-out-from'), '', '浅拉回弹不写入遮罩起始透明度');
    hctl.flushSnapBack();
    assert.equal(hctl.sheet.style.translate, '');
    assert.equal(hctl.overlay.style.opacity, '');
    assert.equal(hctl.overlay.dataset.sheetDragging, undefined, '回弹收尾清掉遮罩 sheetDragging');
    assert.equal(
      hctl.overlay.dataset.sheetInteracted,
      'true',
      '回弹收尾后遮罩仍保留 sheetInteracted，避免 animate-in fade-in 重播闪屏',
    );

    // 3. 内部可滚动容器已下滚（scrollTop > 1）-> 拦截下拉关闭
    hctl.scroller.scrollTop = 24;
    hctl.start(hctl.scroller, 100, 2900);
    hctl.move(260, 2950);
    hctl.end();
    assert.equal(hctl.dismissed, 1);
    assert.equal(hctl.sheet.style.translate, '');
    hctl.scroller.scrollTop = 0;

    // 4. 横向手势 -> 拒绝接管
    hctl.start(hctl.body, 100, 3000);
    hctl.move(112, 3200, 110);
    hctl.end();
    assert.equal(hctl.dismissed, 1);
    assert.equal(hctl.sheet.style.translate, '');

    // 5. 手柄向上拖拽 -> 橡皮筋阻尼且不超过 -18px
    hctl.start(hctl.handle, 200, 4000);
    hctl.move(10, 4200);
    const match = hctl.sheet.style.translate.match(/^0 (-?\d+(?:\.\d+)?)px$/);
    assert.ok(match, `手柄上拉应设置负向位移，实际：${hctl.sheet.style.translate}`);
    const translateY = Number(match[1]);
    assert.ok(translateY < 0 && translateY >= -18, `橡皮筋位移应在 [-18, 0) 内，实际：${translateY}`);
    hctl.end();
    assert.equal(hctl.dismissed, 1);
    hctl.flushSnapBack();
  } finally {
    hctl.cleanup();
  }
});

test('useSheetSwipeDismiss：父组件拒绝关闭（enabled 仍为 true）时自动回弹复位，不卡在屏外也不重复触发 onDismiss', async () => {
  const hctl = createSwipeHarness();
  try {
    hctl.start(hctl.body, 100, 1000);
    hctl.move(300, 1080);
    hctl.end();

    assert.equal(hctl.dismissed, 1);
    assert.equal(hctl.sheet.dataset.swipeDismissing, undefined, '不能预设 swipeDismissing 卡死状态');
    assert.equal(hctl.sheet.style.translate, '0 200px', '未获父组件确认前只停在当前拉动位置，不抢先飞出屏幕');
    assert.equal(hctl.sheet.style.getPropertyValue('--pb-sheet-out-from-y'), '200px');
    assert.ok(
      Math.abs(Number(hctl.overlay.style.getPropertyValue('--pb-fade-out-from')) - (1 - (200 / 480) * 0.85)) < 1e-6,
    );

    // 父组件拒绝关闭：enabled 保持 true，延迟校验发现弹窗仍在打开 -> 回弹复位
    await hctl.flushDismissCheck();
    assert.equal(hctl.sheet.style.translate, '0 0');
    assert.equal(hctl.sheet.dataset.sheetInteracted, 'true');
    assert.equal(hctl.sheet.style.getPropertyValue('--pb-sheet-out-from-y'), '', '回弹时清除退场起始位移变量');
    assert.equal(hctl.overlay.style.getPropertyValue('--pb-fade-out-from'), '', '回弹时清除遮罩起始透明度变量');

    hctl.flushSnapBack();
    assert.equal(hctl.sheet.style.translate, '');
    assert.equal(hctl.sheet.style.transition, '');
    assert.equal(hctl.overlay.style.opacity, '');
    assert.equal(hctl.overlay.style.transition, '');
    assert.equal(hctl.sheet.dataset.sheetDragging, undefined);
    assert.equal(hctl.overlay.dataset.sheetDragging, undefined);
    assert.equal(hctl.sheet.dataset.sheetInteracted, 'true');
    assert.equal(hctl.overlay.dataset.sheetInteracted, 'true');
    assert.equal(hctl.sheet.listenerCount('transitionend'), 0);
    assert.equal(hctl.timers.pending().length, 0);

    // 拒绝关闭后弹窗仍在，后续再滑一次由父组件接受（enabled=false）可正常关闭，不重复触发 onDismiss
    hctl.start(hctl.body, 100, 2000);
    hctl.move(300, 2080);
    hctl.end();
    assert.equal(hctl.dismissed, 2);
    hctl.setEnabled(false);
    await hctl.flushDismissCheck();
    assert.equal(hctl.dismissed, 2);
    assert.equal(hctl.sheet.style.translate, '');
    assert.equal(hctl.sheet.dataset.swipeDismissing, undefined);
    assert.equal(
      hctl.sheet.style.getPropertyValue('--pb-sheet-out-from-y'),
      '200px',
      '父组件接受关闭后保留本次松手位移，避免退场从原点重播',
    );
    hctl.end();
    assert.equal(hctl.dismissed, 2, 'enabled=false 后的 touchEnd 不得再次触发 onDismiss');
  } finally {
    hctl.cleanup();
  }
});

test('useSheetSwipeDismiss：成功关闭退场首帧从松手位置/遮罩透明度接力（不跳回 0 / 1）', () => {
  const hctl = createSwipeHarness();
  try {
    hctl.start(hctl.body, 100, 1000);
    hctl.move(300, 1080); // dy = 200px，抽屉高 480px
    hctl.end();
    assert.equal(hctl.dismissed, 1);
    const releasedOpacity = 1 - (200 / 480) * 0.85;
    assert.equal(hctl.sheet.style.getPropertyValue('--pb-sheet-out-from-y'), '200px');
    assert.ok(Math.abs(Number(hctl.overlay.style.getPropertyValue('--pb-fade-out-from')) - releasedOpacity) < 1e-6);

    // 父组件接受关闭（open=false -> enabled=false）：内联位移/透明度被清掉，但退场首帧变量保留，
    // 且 sheetDragging 被清掉让 CSS 退场动画能启动。
    hctl.setEnabled(false);
    assert.equal(hctl.sheet.style.translate, '', '内联位移必须让位给退场动画');
    assert.equal(hctl.overlay.style.opacity, '', '内联透明度必须让位给退场动画');
    assert.equal(
      hctl.sheet.style.getPropertyValue('--pb-sheet-out-from-y'),
      '200px',
      '退场首帧起点必须取松手位移（≈dy），而不是 0',
    );
    assert.ok(
      Math.abs(Number(hctl.overlay.style.getPropertyValue('--pb-fade-out-from')) - releasedOpacity) < 1e-6,
      '退场首帧遮罩透明度必须取松手时值，而不是 1',
    );
    assert.equal(hctl.sheet.dataset.sheetDragging, undefined);
    assert.equal(hctl.overlay.dataset.sheetDragging, undefined);
    assert.equal(hctl.sheet.dataset.swipeDismissing, undefined);

    // 再次打开清掉变量，普通关闭（如 X 按钮）仍从缺省 0px / 1 起播
    hctl.setEnabled(true);
    assert.equal(hctl.sheet.style.getPropertyValue('--pb-sheet-out-from-y'), '');
    assert.equal(hctl.overlay.style.getPropertyValue('--pb-fade-out-from'), '');
  } finally {
    hctl.cleanup();
  }
});

test('useSheetSwipeDismiss：抬手速度按最后 touchmove 时间衰减，手指静止后小幅下拉不误关', () => {
  const hctl = createSwipeHarness();
  try {
    // 快速划到 42px（瞬时速度 > 0.45px/ms），随后手指静止 600ms 再抬手 -> 不触发关闭
    hctl.start(hctl.body, 100, 1000);
    hctl.move(142, 1016);
    hctl.setNow(1616);
    hctl.end();
    assert.equal(hctl.dismissed, 0, '静止 600ms 后抬手速度应衰减为 0');
    assert.equal(hctl.sheet.style.translate, '0 0');
    hctl.flushSnapBack();

    // 同样的 42px 快速滑动立即抬手 -> 速度有效，触发关闭
    hctl.start(hctl.body, 100, 2000);
    hctl.move(142, 2016);
    hctl.setNow(2024);
    hctl.end();
    assert.equal(hctl.dismissed, 1, '紧接 touchmove 抬手的快速轻扫应触发关闭');
    hctl.setEnabled(false);
  } finally {
    hctl.cleanup();
  }
});

test('useSheetSwipeDismiss：拖拽中途 enabled 变 false 立即解绑清理，退场不被 dragging 掐掉也不二次 onDismiss', () => {
  const hctl = createSwipeHarness();
  try {
    hctl.start(hctl.body, 100, 1000);
    hctl.move(190, 1080);
    assert.equal(hctl.sheet.dataset.sheetDragging, 'true');
    assert.equal(hctl.overlay.dataset.sheetDragging, 'true');
    assert.equal(hctl.sheet.listenerCount('touchmove'), 1);

    hctl.setEnabled(false);
    assert.equal(hctl.sheet.dataset.sheetDragging, undefined);
    assert.equal(hctl.overlay.dataset.sheetDragging, undefined);
    assert.equal(hctl.sheet.style.transition, '');
    assert.equal(hctl.sheet.style.translate, '');
    assert.equal(hctl.overlay.style.opacity, '');
    assert.equal(hctl.sheet.listenerCount('touchmove'), 0, 'enabled=false 后必须解绑原生 touchmove');

    hctl.move(300, 1120);
    hctl.end();
    assert.equal(hctl.dismissed, 0);
    assert.equal(hctl.sheet.dataset.sheetDragging, undefined);
    assert.equal(hctl.sheet.style.translate, '');
  } finally {
    hctl.cleanup();
  }
});

test('useSheetSwipeDismiss：浅拉回弹未完成即开始下次触摸时先收掉旧 transitionend 与内联样式', () => {
  const hctl = createSwipeHarness();
  try {
    hctl.start(hctl.body, 100, 1000);
    hctl.move(126, 1150);
    hctl.end();
    assert.equal(hctl.dismissed, 0);
    assert.equal(hctl.sheet.style.translate, '0 0');
    assert.equal(hctl.sheet.listenerCount('transitionend'), 1);
    assert.equal(hctl.timers.pending().length, 1);

    // 回弹尚未结束就再次按下
    hctl.start(hctl.body, 100, 1200);
    assert.equal(hctl.sheet.listenerCount('transitionend'), 0, '新 touchstart 必须移除旧 transitionend 监听');
    assert.equal(hctl.timers.pending().length, 0, '新 touchstart 必须取消旧回弹兜底定时器');
    assert.equal(hctl.sheet.style.transition, '');

    hctl.move(170, 1260);
    assert.equal(hctl.sheet.style.translate, '0 70px');
    assert.equal(hctl.sheet.style.transition, 'none');

    // 旧 transition 迟到的事件不得把新手势的 inline 样式抹掉
    hctl.sheet.emit('transitionend', { propertyName: 'translate' });
    assert.equal(hctl.sheet.style.translate, '0 70px');
    assert.equal(hctl.sheet.style.transition, 'none');

    hctl.cancel();
    hctl.flushSnapBack();
  } finally {
    hctl.cleanup();
  }
});

test('useSheetSwipeDismiss：header data-sheet-handle 内的 button/a/[role=button] 不触发拖拽，非交互标题区仍可拖', () => {
  const hctl = createSwipeHarness();
  try {
    const header = new hctl.El({ handle: true });
    header.parentElement = hctl.sheet;
    const closeBtn = new hctl.El({ tag: 'button' });
    closeBtn.parentElement = header;
    const linkEl = new hctl.El({ tag: 'a' });
    linkEl.parentElement = header;
    const roleBtn = new hctl.El({ role: 'button' });
    roleBtn.parentElement = header;
    const titleSpan = new hctl.El({ tag: 'span' });
    titleSpan.parentElement = header;

    for (const target of [closeBtn, linkEl, roleBtn]) {
      hctl.start(target, 40, 1000);
      assert.equal(hctl.sheet.listenerCount('touchmove'), 0, '交互元素不应进入手势接管');
      hctl.move(220, 1080);
      hctl.end();
      assert.equal(hctl.sheet.dataset.sheetDragging, undefined);
      assert.equal(hctl.sheet.style.translate, '');
    }
    assert.equal(hctl.dismissed, 0);

    // header 非交互区域仍是拖拽手柄
    hctl.start(titleSpan, 40, 2000);
    assert.equal(hctl.sheet.listenerCount('touchmove'), 1, 'header 非交互区仍允许手柄拖动');
    hctl.move(70, 2080);
    hctl.end();
    assert.equal(hctl.dismissed, 0);
    hctl.flushSnapBack();
  } finally {
    hctl.cleanup();
  }
});

test('toast/banner 退场窗口常量覆盖 animations.css 时长，DialogShell 移动端 footer 默认带安全区', async () => {
  const css = readWebSource('styles/animations.css');
  const readDur = (name: string) => {
    const match = css.match(new RegExp(`${name}:\\s*([\\d.]+)ms`));
    assert.ok(match, `animations.css 缺少 ${name}`);
    return Number(match[1]);
  };
  assert.ok(TOAST_EXIT_MS >= readDur('--pb-dur-toast-out'), 'TOAST_EXIT_MS 必须 >= --pb-dur-toast-out');
  assert.ok(BANNER_EXIT_MS >= readDur('--pb-dur-banner-out'), 'BANNER_EXIT_MS 必须 >= --pb-dur-banner-out');

  assert.ok(readWebSource('app/AppActionNotice.tsx').includes('usePresenceValue(noticeState, TOAST_EXIT_MS)'));
  assert.ok(readWebSource('app/App.tsx').includes('usePresenceValue(vscodeOpenNoticeState, TOAST_EXIT_MS)'));
  assert.ok(readWebSource('features/chat/ChatArea.tsx').includes('usePresenceValue(queueEdit.reply, BANNER_EXIT_MS)'));

  const sheetFooterHtml = await renderUi(
    h(
      DialogShell,
      {
        open: true,
        onOpenChange: () => {},
        title: '预览',
        mobileSheet: true,
        footer: h('button', { type: 'button' }, '关闭'),
      },
      h('p', null, '内容'),
    ),
  );
  assert.ok(sheetFooterHtml.includes('data-mobile-sheet="true"'));
  assert.ok(sheetFooterHtml.includes('max-sm:rounded-b-none'));
  assert.ok(sheetFooterHtml.includes('max-sm:pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))]'));

  // 征询/审批弹窗保留移动端底部抽屉外观但显式禁用滑动关闭（滑关会向服务端发 cancel）
  const elicitationSource = readWebSource('components/McpElicitationModal.tsx');
  assert.ok(elicitationSource.includes('max-sm:animate-sheet-bottom'));
  assert.ok(elicitationSource.includes('swipeDismiss={false}'));
});

test('SmoothCollapse：SSR 渲染与关闭延迟卸载对齐 COLLAPSE_EXIT_MS', async () => {
  assert.equal(await renderUi(h(SmoothCollapse, { open: false }, h('span', null, '隐藏'))), '');
  const openHtml = await renderUi(h(SmoothCollapse, { open: true }, h('span', null, '展开')));
  assert.ok(openHtml.includes('pibot-collapse'));
  assert.ok(openHtml.includes('data-open="true"'));
  assert.ok(openHtml.includes('展开'));

  const timers = installExitTimers();
  let tree: ReturnType<typeof create> | undefined;
  try {
    act(() => {
      tree = create(h(SmoothCollapse, { open: true }, h('span', null, '折叠体')));
    });
    assert.equal(tree!.root.findAllByType('span').length, 1);

    act(() => {
      tree!.update(h(SmoothCollapse, { open: false }, h('span', null, '折叠体')));
    });
    assert.equal(tree!.root.findAllByType('span').length, 1, '关闭期间应保持挂载以播放收起动画');
    assert.ok(timers.pending().map((item) => item.delay).includes(COLLAPSE_EXIT_MS));

    act(() => {
      timers.flushAll();
    });
    assert.equal(tree!.root.findAllByType('span').length, 0);
  } finally {
    act(() => {
      tree?.unmount();
    });
    timers.restore();
  }
});

test('QueuedMessagesPanel：收起退出窗口内保留高度上限与滚动，退出结束后才撤掉（#1296）', () => {
  const timers = installExitTimers();
  let tree: ReturnType<typeof create> | undefined;
  const queue = Array.from({ length: 6 }, (_, index) => ({
    id: `sub-${index + 1}`,
    text: `排队消息 ${index + 1}`,
    mode: 'followUp',
  }));
  const renderPanel = (expanded: boolean) =>
    h(QueuedMessagesPanel, { queue, expanded, onExpandedChange: () => {}, allBots: [] });
  const findList = () => {
    const matches = tree!.root.findAll(
      (node: any) => node.type === 'div' && node.props['data-queue-list'] !== undefined,
    );
    assert.equal(matches.length, 1, '排队列表容器应唯一');
    return matches[0];
  };
  const findCollapse = () =>
    tree!.root.findAll(
      (node: any) =>
        node.type === 'div' &&
        typeof node.props.className === 'string' &&
        node.props.className.split(/\s+/).includes('pibot-collapse'),
    );

  // 最小几何模型：排队行最小高度 ≥ py-1.5(12) + border(2) + text-xs/leading-relaxed(≈20) ≈ 34px；
  // 6 行 + 5×space-y-1.5(6px) ≈ 234px，超过 max-h-36 展开上限 144px——没有上限时首帧必然撑高聊天区。
  const EXPANDED_CAP_PX = 144;
  const naturalHeightPx = 6 * 34 + 5 * 6;
  const heightCapFromClass = (className: string): number | undefined =>
    className.split(/\s+/).includes('max-h-36') ? EXPANDED_CAP_PX : undefined;

  try {
    act(() => {
      tree = create(renderPanel(true));
    });
    const expandedList = findList();
    assert.match(expandedList.props.className, /max-h-36/);
    assert.match(expandedList.props.className, /sm:max-h-48/);
    assert.match(expandedList.props.className, /overflow-y-auto/);
    assert.equal(findCollapse().length, 1);

    act(() => {
      tree!.update(renderPanel(false));
    });

    // 收起首帧：SmoothCollapse 仍保留折叠区做 1fr → 0fr 退场，外层必须继续带高度上限。
    const exitingList = findList();
    assert.match(exitingList.props.className, /max-h-36/, '收起退出窗口内不得撤掉高度上限');
    assert.match(exitingList.props.className, /sm:max-h-48/);
    assert.match(exitingList.props.className, /overflow-y-auto/);
    assert.equal(findCollapse().length, 1, '退出窗口内 SmoothCollapse 仍应挂载');
    assert.ok(timers.pending().some((item) => item.delay === COLLAPSE_EXIT_MS));

    const exitingCap = heightCapFromClass(exitingList.props.className);
    assert.ok(naturalHeightPx > EXPANDED_CAP_PX, '自然高度应超过展开上限，才存在首帧撑高风险');
    const firstFrameHeight = exitingCap === undefined ? naturalHeightPx : Math.min(naturalHeightPx, exitingCap);
    assert.ok(
      firstFrameHeight <= EXPANDED_CAP_PX,
      `收起首帧高度 ${firstFrameHeight}px 超过展开上限 ${EXPANDED_CAP_PX}px`,
    );

    act(() => {
      timers.flushAll();
    });
    const settledList = findList();
    assert.doesNotMatch(settledList.props.className, /max-h-36|sm:max-h-48|overflow-y-auto/);
    assert.equal(findCollapse().length, 0, '退出结束后折叠区应卸载');
  } finally {
    act(() => {
      tree?.unmount();
    });
    timers.restore();
  }
});

test('ModalSkeleton 支持 dialog / sheet / fullscreen 三种移动端形态', async () => {
  const dialogHtml = await renderUi(h(ModalSkeleton, { label: '加载弹窗' }));
  assert.ok(dialogHtml.includes('animate-dialog-in'));
  assert.ok(!dialogHtml.includes('max-sm:items-end'));
  assert.ok(!dialogHtml.includes('max-sm:h-[100dvh]'));

  const sheetHtml = await renderUi(h(ModalSkeleton, { label: '加载抽屉', variant: 'sheet' }));
  assert.ok(sheetHtml.includes('max-sm:items-end'));
  assert.ok(sheetHtml.includes('max-sm:animate-none'), '移动端骨架不重复滑入，交给真弹窗滑入');
  assert.ok(!sheetHtml.includes('max-sm:animate-sheet-bottom'));

  const fullHtml = await renderUi(h(ModalSkeleton, { label: '加载全屏', variant: 'fullscreen' }));
  assert.ok(fullHtml.includes('max-sm:h-[100dvh]'));
  assert.ok(fullHtml.includes('max-sm:animate-none'), '移动端全屏骨架不重复滑入');
  assert.ok(!fullHtml.includes('max-sm:animate-sheet-bottom'));
});

test('后台任务、Swarm、能力与预览弹窗均接入退场 presence 窗口', () => {
  for (const [rel, needle] of [
    ['features/chat/area/useChatBackgroundJobs.tsx', 'usePresenceValue'],
    ['features/inspector/BackgroundJobsSection.tsx', 'usePresenceValue'],
    ['features/swarm/SwarmDrawer.tsx', 'SHEET_EXIT_MS'],
    ['features/swarm/SwarmDrawer.tsx', 'data-mobile-fullscreen="true"'],
    ['features/swarm/SwarmMemberTranscriptDialog.tsx', 'open = true'],
    ['features/swarm/SwarmCoordinatorTranscriptHost.tsx', 'DIALOG_HOST_EXIT_MS'],
    ['features/swarm/SwarmProgressTab.tsx', 'DIALOG_HOST_EXIT_MS'],
    ['features/swarm/SwarmMembersTab.tsx', 'DIALOG_HOST_EXIT_MS'],
    ['features/inspector/CapabilitiesSection.tsx', 'DIALOG_HOST_EXIT_MS'],
    ['features/chat/MessageRenderer.tsx', 'thinkZoomPresence'],
    ['features/chat/ToolExecutionCard.tsx', 'zoomPresence'],
    ['features/chat/process-step-group/group.tsx', 'zoomPresence'],
    ['features/chat/FilePreviewDialog.tsx', 'attachmentPresence'],
  ] as const) {
    assert.ok(readWebSource(rel).includes(needle), `${rel} 缺少退场/形态契约：${needle}`);
  }
});

