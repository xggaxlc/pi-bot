import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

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
const { act, create } = requireFromWeb('react-test-renderer');
const { renderToStaticMarkup } = requireFromWeb('react-dom/server');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { usePresence, usePresenceValue } = await importWeb<
  typeof import('../web/src/lib/usePresence.js')
>('lib/usePresence');
const { DialogShell } = await importWeb<typeof import('../web/src/ui/DialogShell.js')>('ui/DialogShell');
const { Sheet } = await importWeb<typeof import('../web/src/ui/Sheet.js')>('ui/Sheet');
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
  assert.ok(pickerSource.includes('usePresence(open, 150)'));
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
