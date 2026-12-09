import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { createRequire } from 'node:module';
import { h, importWeb, readWebSource, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

test('防回归断言：useChatScrollFollow 源码中绝不出现 smooth 滚动动画', () => {
  // 必须真实读取文件，禁止 mock
  const source = readWebSource('features/chat/area/useChatScrollFollow.ts');

  assert.equal(
    /smooth/i.test(source),
    false,
    'useChatScrollFollow 源码中绝不许出现 smooth 字样（彻底去除平滑滚动动画）',
  );
  assert.match(
    source,
    /container\.scrollTo\(\{\s*top:\s*container\.scrollHeight,\s*behavior:\s*['"]auto['"]\s*\}\)/,
    '容器滚动必须明确使用 behavior: "auto"',
  );
  assert.match(
    source,
    /messagesEndRef\.current\?\.scrollIntoView\(\{\s*behavior:\s*['"]auto['"]\s*\}\)/,
    '兜底滚动必须明确使用 behavior: "auto"',
  );
  assert.equal(
    /shouldScrollInstant/.test(source),
    false,
    '不应再有时机判断函数 shouldScrollInstant',
  );
  assert.equal(
    /pendingInstant/.test(source),
    false,
    '不应再有 pendingInstant 标记',
  );
});

test('常量阈值保留：FOLLOW_THRESHOLD 为 60px', async () => {
  const { FOLLOW_THRESHOLD } = await importWeb<{ FOLLOW_THRESHOLD: number }>(
    'features/chat/area/useChatScrollFollow',
  );
  assert.equal(FOLLOW_THRESHOLD, 60, '保留上滑脱离跟随的 60px 距离阈值');
});

test('行为断言：用户上滑脱离跟随状态后，新消息到达不滚动、禁止自动已读并补挂未读锚点', () => {
  const source = readWebSource('features/chat/area/useChatScrollFollow.ts');

  // 1. 上滑检测：距离还小于 FOLLOW_THRESHOLD 时保持跟随、不得 detach；只有离开阈值才脱离
  const belowThresholdBlock = source.match(
    /if\s*\(\s*distance\s*<\s*FOLLOW_THRESHOLD\s*\)\s*\{([\s\S]*?)\}\s*if\s*\(\s*distance\s*>\s*prevDistance\s*\)/,
  );
  assert.ok(belowThresholdBlock, 'handleScroll 必须保留 distance < FOLLOW_THRESHOLD 的近距离分支');
  assert.doesNotMatch(
    belowThresholdBlock[1],
    /detachAutoFollow/,
    '距离还小于 FOLLOW_THRESHOLD 时不得脱离跟随，否则轻轻上拨就会弹出回到底部',
  );
  assert.match(
    belowThresholdBlock[1],
    /followingRef\.current\s*=\s*true;/,
    '距离还小于 FOLLOW_THRESHOLD 时必须保持跟随',
  );
  assert.match(
    source,
    /if\s*\(\s*distance\s*>\s*prevDistance\s*\)\s*\{[\s\S]*?followingRef\.current\s*=\s*false;[\s\S]*?setShowScrollToBottom\(true\);[\s\S]*?setActiveBotAutoReadAllowed\(false\);/,
    '距离达到阈值后继续远离底部，才标记 followingRef 为 false、显示回到底部按钮并关闭自动已读门控',
  );

  // 2. 脱离跟随态下的消息处理：不触发 scrollToBottom，保留锚点并返回
  assert.match(
    source,
    /if\s*\(\s*!followingRef\.current\s*\)\s*\{[\s\S]*?setActiveBotAutoReadAllowed\(false\);[\s\S]*?return;?\s*\}/,
    '脱离跟随状态下新消息到达绝不滚动且不自动标已读',
  );

  // 3. 退后台 / 挂机闲置期间冻结自动贴底与自动已读
  assert.match(
    source,
    /shouldFreezeAutoScroll\([\s\S]*?setActiveBotAutoReadAllowed\(false\);[\s\S]*?return;/,
    '退后台或挂机期间必须冻结贴底与自动已读',
  );
});

test('行为断言：点回到底部后恢复跟随、瞬时贴底并显式确认已读', () => {
  const source = readWebSource('features/chat/area/useChatScrollFollow.ts');

  assert.match(
    source,
    /const handleScrollToBottomClick\s*=\s*useCallback\(\(\)\s*=>\s*\{[\s\S]*?scrollToBottom\(\);[\s\S]*?confirmReadIfAllowed\(true\);[\s\S]*?\},/s,
    '点击回到底部必须调用 scrollToBottom 并显式确认已读',
  );

  assert.match(
    source,
    /const scrollToBottom\s*=\s*useCallback\(\(\)\s*=>\s*\{\s*followingRef\.current\s*=\s*true;\s*setShowScrollToBottom\(false\);/,
    'scrollToBottom 必须恢复跟随（followingRef=true）并隐藏回底按钮',
  );
});

test('行为断言：发消息时贴底（snapToBottomForSend）清除未读分割线、瞬时贴底并显式确认已读', () => {
  const source = readWebSource('features/chat/area/useChatScrollFollow.ts');

  assert.match(
    source,
    /const snapToBottomForSend\s*=\s*useCallback\(\(\)\s*=>\s*\{[\s\S]*?setAnchor\(null\);[\s\S]*?scrollToBottom\(\);[\s\S]*?confirmReadIfAllowed\(true\);[\s\S]*?\},/s,
    '发消息时调用 snapToBottomForSend 必须清除未读锚点、瞬时贴底并确认已读',
  );
});

test('行为断言（真 hook + ResizeObserver）：scrollHeight 不变仅 clientHeight 缩小时仍贴底，不误脱离跟随', async () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevRO = (globalThis as Record<string, unknown>).ResizeObserver;
  const resizeCallbacks: Array<() => void> = [];
  const rafQueue: Array<() => void> = [];
  (globalThis as Record<string, unknown>).ResizeObserver = class {
    constructor(cb: () => void) {
      resizeCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (globalThis as Record<string, unknown>).window = {
    requestAnimationFrame(cb: () => void) {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const { useChatScrollFollow } = await importWeb<{
      useChatScrollFollow: (params: Record<string, unknown>) => {
        scrollContainerRef: { current: unknown };
        showScrollToBottom: boolean;
      };
    }>('features/chat/area/useChatScrollFollow');

    const scrollToCalls: Array<{ top: number; behavior: string }> = [];
    const container = {
      scrollHeight: 1000,
      clientHeight: 500,
      scrollTop: 500,
      firstElementChild: {},
      scrollTo(opts: { top: number; behavior: string }) {
        scrollToCalls.push(opts);
        container.scrollTop = Math.max(0, Math.min(opts.top, container.scrollHeight - container.clientHeight));
      },
      querySelector: () => null,
      addEventListener() {},
      removeEventListener() {},
    };

    let latest: { showScrollToBottom: boolean } | undefined;
    function Host() {
      const state = useChatScrollFollow({
        entries: [{ id: 1, seq: 1, kind: 'app.chat', role: 'assistant', text: 'hi', ts: 1 }],
        activeBotId: 'bot-a',
        conversationId: 'conv-1',
        markdownReady: true,
        transcriptLoading: false,
        unreadHydrated: true,
        activeReadMark: 1,
        activeBotUnreadCount: 0,
      });
      state.scrollContainerRef.current = container;
      latest = state;
      return h('div', null);
    }

    let renderer: any;
    await act(async () => {
      renderer = create(h(Host));
    });
    try {
      assert.ok(resizeCallbacks.length > 0, 'hook 应当注册 ResizeObserver');
      scrollToCalls.length = 0;

      // 模拟输入框换行 / 底部面板展开 / 软键盘弹出：内容总高度不变，但可视高度 clientHeight 缩小 120px（超过 60px 阈值）。
      container.clientHeight = 380;
      await act(async () => {
        for (const cb of resizeCallbacks) cb();
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
      });

      assert.equal(scrollToCalls.length, 1, 'scrollHeight 不变而 clientHeight 变化时必须仍触发贴底 scrollTo');
      assert.deepEqual(scrollToCalls[0], { top: 1000, behavior: 'auto' });
      assert.equal(container.scrollTop, 620, '滚动条应随之推到新底部，不再停留在旧底 500 导致视口离开底部');
      assert.equal(latest?.showScrollToBottom, false, '仍应保持跟随态，不误弹回到底部');
    } finally {
      await act(async () => renderer.unmount());
    }
  } finally {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).ResizeObserver = prevRO;
  }
});

test('行为断言（真 hook）：距离不足 60px 保持跟随不弹按钮，达到 60px 才脱离；轻拨滚轮不脱离', async () => {
  const globals = globalThis as Record<string, unknown>;
  const prevWindow = globals.window;
  const prevDocument = globals.document;
  const prevResizeObserver = globals.ResizeObserver;
  const prevNode = globals.Node;
  const prevElement = globals.Element;

  const resizeCallbacks: Array<() => void> = [];
  const rafQueue: Array<() => void> = [];
  const wheelHandlers: Array<(event: { deltaY: number; target: unknown }) => void> = [];
  globals.ResizeObserver = class {
    constructor(cb: () => void) {
      resizeCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  class FakeNode {}
  class FakeElement extends FakeNode {}
  globals.Node = FakeNode;
  globals.Element = FakeElement;
  const wheelTarget = new FakeElement();

  globals.window = {
    requestAnimationFrame(cb: () => void) {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
    addEventListener(type: string, cb: (event: { deltaY: number; target: unknown }) => void) {
      if (type === 'wheel') wheelHandlers.push(cb);
    },
    removeEventListener(type: string, cb: (event: { deltaY: number; target: unknown }) => void) {
      if (type !== 'wheel') return;
      const index = wheelHandlers.indexOf(cb);
      if (index >= 0) wheelHandlers.splice(index, 1);
    },
    getComputedStyle() {
      return { overflowY: 'visible', overscrollBehaviorY: 'auto' };
    },
  };
  globals.document = {
    visibilityState: 'visible',
    hasFocus: () => true,
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const { useChatScrollFollow } = await importWeb<{
      useChatScrollFollow: (params: Record<string, unknown>) => {
        scrollContainerRef: { current: unknown };
        showScrollToBottom: boolean;
        handleScroll: () => void;
      };
    }>('features/chat/area/useChatScrollFollow');

    const scrollToCalls: Array<{ top: number; behavior: string }> = [];
    const container = {
      scrollHeight: 1000,
      clientHeight: 500,
      scrollTop: 500,
      firstElementChild: {},
      scrollTo(opts: { top: number; behavior: string }) {
        scrollToCalls.push(opts);
        container.scrollTop = Math.max(0, Math.min(opts.top, container.scrollHeight - container.clientHeight));
      },
      querySelector: () => null,
      contains: (target: unknown) => target === wheelTarget,
      addEventListener() {},
      removeEventListener() {},
    };

    let latest: { showScrollToBottom: boolean; handleScroll: () => void } | undefined;
    function Host() {
      const state = useChatScrollFollow({
        entries: [{ id: 1, seq: 1, kind: 'app.chat', role: 'assistant', text: 'hi', ts: 1 }],
        activeBotId: 'bot-a',
        conversationId: 'conv-1',
        markdownReady: true,
        transcriptLoading: false,
        unreadHydrated: true,
        activeReadMark: 1,
        activeBotUnreadCount: 0,
      });
      state.scrollContainerRef.current = container;
      latest = state;
      return h('div', null);
    }

    let renderer: any;
    await act(async () => {
      renderer = create(h(Host));
    });
    try {
      // 距离 0 → 20：仍在阈值内，保持跟随、不显示回到底部。
      container.scrollTop = 480;
      await act(async () => {
        latest!.handleScroll();
      });
      assert.equal(latest?.showScrollToBottom, false, '距离 20px 时必须保持跟随，不显示回到底部');

      // 跟随即证据：内容再长高 10px（累计离底 30px，仍不足 60），贴底仍把视口推到底。
      scrollToCalls.length = 0;
      container.scrollHeight = 1010;
      await act(async () => {
        for (const cb of resizeCallbacks) cb();
        while (rafQueue.length > 0) {
          rafQueue.shift()!();
        }
      });
      assert.equal(scrollToCalls.length, 1, '不足 60px 时仍应跟手贴底');
      assert.deepEqual(scrollToCalls[0], { top: 1010, behavior: 'auto' });
      assert.equal(container.scrollTop, 510, '跟随态下内容增长后应贴到新底部');

      // 距离 0 → 60：达到阈值才脱离并显示按钮。
      container.scrollTop = 450;
      await act(async () => {
        latest!.handleScroll();
      });
      assert.equal(latest?.showScrollToBottom, true, '距离达到 60px 才允许脱离并显示回到底部');
      assert.equal(container.scrollTop, 450, '脱离跟随不得把视口拉回底部');

      // 回到底部：恢复跟随并隐藏按钮。
      container.scrollTop = 510;
      await act(async () => {
        latest!.handleScroll();
      });
      assert.equal(latest?.showScrollToBottom, false, '回到 60px 内必须恢复跟随并隐藏按钮');

      // 轻拨滚轮（|deltaY| = 10 < 60）：不立即脱离，交给随后的 scroll 事件按距离判定。
      await act(async () => {
        for (const handler of wheelHandlers) handler({ deltaY: -10, target: wheelTarget });
      });
      assert.equal(latest?.showScrollToBottom, false, '|deltaY| < 60 的轻拨滚轮不得脱离跟随');

      // 达到阈值的一次向上滚轮（|deltaY| = 60）：立即脱离（#767 竞态仍保住）。
      await act(async () => {
        for (const handler of wheelHandlers) handler({ deltaY: -60, target: wheelTarget });
      });
      assert.equal(latest?.showScrollToBottom, true, '|deltaY| >= 60 的向上滚轮必须立即脱离');
    } finally {
      await act(async () => renderer.unmount());
    }
  } finally {
    globals.window = prevWindow;
    globals.document = prevDocument;
    globals.ResizeObserver = prevResizeObserver;
    globals.Node = prevNode;
    globals.Element = prevElement;
  }
});

interface WheelBox {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  overflowY: string;
  overscrollBehaviorY: string;
}

type WheelIntentModule = {
  isWheelUpMainTimelineIntent: (params: {
    deltaY: number;
    targetInsideContainer: boolean;
    boxes: readonly WheelBox[];
  }) => boolean;
};

function wheelBox(overrides: Partial<WheelBox> = {}): WheelBox {
  return {
    scrollTop: 120,
    scrollHeight: 600,
    clientHeight: 200,
    overflowY: 'auto',
    overscrollBehaviorY: 'auto',
    ...overrides,
  };
}

test('滚轮意图（#771）：内层滚动盒还能上滚时归它消费，不脱离跟底', async () => {
  const { isWheelUpMainTimelineIntent } = await importWeb<WheelIntentModule>(
    'features/chat/area/useChatScrollFollowIntent',
  );

  for (const overscrollBehaviorY of ['contain', 'auto']) {
    assert.equal(
      isWheelUpMainTimelineIntent({
        deltaY: -120,
        targetInsideContainer: true,
        boxes: [wheelBox({ scrollTop: 42, overscrollBehaviorY })],
      }),
      false,
      `内层盒 scrollTop 明显大于 2 且 overscroll-behavior-y=${overscrollBehaviorY} 时应由内层盒消费`,
    );
  }
});

test('滚轮意图（#771）：内层滚动盒已到顶且截断滚动链，不脱离跟底', async () => {
  const { isWheelUpMainTimelineIntent } = await importWeb<WheelIntentModule>(
    'features/chat/area/useChatScrollFollowIntent',
  );

  for (const scrollTop of [0, 2]) {
    for (const overscrollBehaviorY of ['contain', 'none']) {
      assert.equal(
        isWheelUpMainTimelineIntent({
          deltaY: -120,
          targetInsideContainer: true,
          boxes: [wheelBox({ scrollTop, overscrollBehaviorY })],
        }),
        false,
        `scrollTop=${scrollTop}、overscroll-behavior-y=${overscrollBehaviorY} 时滚轮到不了主时间线`,
      );
    }
  }
});

test('滚轮意图（#771）：内层滚动盒已到顶但滚动链外传，立即脱离跟底', async () => {
  const { isWheelUpMainTimelineIntent } = await importWeb<WheelIntentModule>(
    'features/chat/area/useChatScrollFollowIntent',
  );

  assert.equal(
    isWheelUpMainTimelineIntent({
      deltaY: -120,
      targetInsideContainer: true,
      boxes: [wheelBox({ scrollTop: 0, overscrollBehaviorY: 'auto' })],
    }),
    true,
    '到顶且 overscroll-behavior-y=auto 时滚轮会带动主时间线，必须立即脱离（#767）',
  );
});

test('滚轮意图（#771）：主时间线正文上的向上滚轮立即算翻历史', async () => {
  const { isWheelUpMainTimelineIntent } = await importWeb<WheelIntentModule>(
    'features/chat/area/useChatScrollFollowIntent',
  );

  assert.equal(
    isWheelUpMainTimelineIntent({
      deltaY: -120,
      targetInsideContainer: true,
      boxes: [],
    }),
    true,
    '目标在主容器内且没有内层滚动盒时，向上滚轮直接滚时间线',
  );
});

test('滚轮意图（#771）：非向上滚轮或容器外滚轮不算翻历史', async () => {
  const { isWheelUpMainTimelineIntent } = await importWeb<WheelIntentModule>(
    'features/chat/area/useChatScrollFollowIntent',
  );

  assert.equal(
    isWheelUpMainTimelineIntent({ deltaY: 0, targetInsideContainer: true, boxes: [] }),
    false,
    'deltaY >= 0 不脱离',
  );
  assert.equal(
    isWheelUpMainTimelineIntent({ deltaY: 120, targetInsideContainer: true, boxes: [] }),
    false,
    '向下滚轮不脱离',
  );
  assert.equal(
    isWheelUpMainTimelineIntent({ deltaY: -120, targetInsideContainer: false, boxes: [] }),
    false,
    '目标不在聊天容器内不脱离',
  );
});

test('滚轮意图（#771）：overflow-y: auto 但内容没高出视口，不算滚动盒', async () => {
  const { isWheelUpMainTimelineIntent } = await importWeb<WheelIntentModule>(
    'features/chat/area/useChatScrollFollowIntent',
  );

  for (const scrollTop of [0, 50]) {
    for (const overscrollBehaviorY of ['contain', 'auto']) {
      assert.equal(
        isWheelUpMainTimelineIntent({
          deltaY: -120,
          targetInsideContainer: true,
          boxes: [
            wheelBox({
              scrollTop,
              scrollHeight: 202,
              clientHeight: 200,
              overflowY: 'auto',
              overscrollBehaviorY,
            }),
          ],
        }),
        true,
        `内容只高出视口 2px（不算滚动盒），scrollTop=${scrollTop} 也不该挡住脱离`,
      );
    }
  }
});

test('滚轮意图（#771）：普通盒子包着真正的滚动盒时按滚动盒判定', async () => {
  const { isWheelUpMainTimelineIntent } = await importWeb<WheelIntentModule>(
    'features/chat/area/useChatScrollFollowIntent',
  );
  const plainBox = wheelBox({
    scrollTop: 0,
    scrollHeight: 200,
    clientHeight: 200,
    overflowY: 'visible',
    overscrollBehaviorY: 'auto',
  });

  // 普通盒子在滚动盒与主容器之间（滚动盒 → 普通盒子 → 容器）：中间层不该挡住滚动盒。
  const scrollBoxThenPlain = [
    wheelBox({ scrollTop: 80 }),
    plainBox,
  ];
  assert.equal(
    isWheelUpMainTimelineIntent({ deltaY: -120, targetInsideContainer: true, boxes: scrollBoxThenPlain }),
    false,
    '中间普通盒子不应掩盖里层可上滚的滚动盒',
  );
  assert.equal(
    isWheelUpMainTimelineIntent({
      deltaY: -120,
      targetInsideContainer: true,
      boxes: [wheelBox({ scrollTop: 0, overscrollBehaviorY: 'contain' }), plainBox],
    }),
    false,
    '中间普通盒子不应掩盖里层截断滚动链的滚动盒',
  );
  assert.equal(
    isWheelUpMainTimelineIntent({
      deltaY: -120,
      targetInsideContainer: true,
      boxes: [wheelBox({ scrollTop: 0, overscrollBehaviorY: 'auto' }), plainBox],
    }),
    true,
    '里层滚动盒到顶且滚动链外传时仍应脱离',
  );

  // 普通盒子在目标与滚动盒之间（普通盒子 → 滚动盒 → 容器）：同样只看滚动盒。
  const plainThenScrollBox = [
    plainBox,
    wheelBox({ scrollTop: 80 }),
  ];
  assert.equal(
    isWheelUpMainTimelineIntent({ deltaY: -120, targetInsideContainer: true, boxes: plainThenScrollBox }),
    false,
    '目标与滚动盒之间的普通盒子不应掩盖可上滚的滚动盒',
  );
  assert.equal(
    isWheelUpMainTimelineIntent({
      deltaY: -120,
      targetInsideContainer: true,
      boxes: [plainBox, wheelBox({ scrollTop: 0, overscrollBehaviorY: 'none' })],
    }),
    false,
    '目标与滚动盒之间的普通盒子不应掩盖截断滚动链的滚动盒',
  );
  assert.equal(
    isWheelUpMainTimelineIntent({
      deltaY: -120,
      targetInsideContainer: true,
      boxes: [plainBox, wheelBox({ scrollTop: 0, overscrollBehaviorY: 'auto' })],
    }),
    true,
    '普通盒子之后的滚动盒到顶且滚动链外传时仍应脱离',
  );
});
