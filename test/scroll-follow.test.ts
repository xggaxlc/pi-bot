import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createRequire } from 'node:module';
import { h, importWeb, readWebSource, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const scrollFollowSourcePath = path.resolve(
  currentDir,
  '../web/src/features/chat/area/useChatScrollFollow.ts',
);

test('防回归断言：useChatScrollFollow 源码中绝不出现 smooth 滚动动画', () => {
  // 必须真实读取文件，禁止 mock
  const source = fs.readFileSync(scrollFollowSourcePath, 'utf8');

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

  // 1. 上滑检测：distance > prevDistance 时脱离跟随、显示回到底部按钮并关闭自动已读门控
  assert.match(
    source,
    /if\s*\(\s*distance\s*>\s*prevDistance\s*\)\s*\{[\s\S]*?followingRef\.current\s*=\s*false;[\s\S]*?setShowScrollToBottom\(true\);[\s\S]*?setActiveBotAutoReadAllowed\(false\);/,
    '上滑时必须标记 followingRef 为 false、显示回到底部按钮并关闭自动已读门控',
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
