import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb, readWebSource } from './helpers/web.js';

const {
  isTouchDevice,
  getComposerActionState,
  decideEnterKeyAction,
} = await importWeb('features/chat/Composer');

test('isTouchDevice: detects touch environments and falls back safely', () => {
  const origWindow = globalThis.window;
  const origNavigator = globalThis.navigator;

  try {
    // 1. SSR / Node.js 宿主环境（window 或 navigator 未定义）
    // @ts-expect-error test-only teardown
    delete globalThis.window;
    // @ts-expect-error test-only teardown
    delete globalThis.navigator;
    assert.equal(isTouchDevice(), false, 'Missing window/navigator must safely return false');

    // 2. 模拟标准桌面端浏览器（无触控支持）
    // @ts-expect-error mock window
    globalThis.window = {
      matchMedia: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    };
    // @ts-expect-error mock navigator
    globalThis.navigator = { maxTouchPoints: 0 };
    assert.equal(isTouchDevice(), false, 'Desktop with 0 maxTouchPoints and fine pointer must return false');

    // 3. 移动端特性 A: window.ontouchstart 存在
    // @ts-expect-error mock ontouchstart
    globalThis.window.ontouchstart = null;
    assert.equal(isTouchDevice(), true, 'Window with ontouchstart must return true');
    // @ts-expect-error cleanup
    delete globalThis.window.ontouchstart;

    // 4. 移动端特性 B: navigator.maxTouchPoints > 0 (如 iPadOS, 触摸屏笔记本等)
    // @ts-expect-error mock maxTouchPoints
    globalThis.navigator = { maxTouchPoints: 5 };
    assert.equal(isTouchDevice(), true, 'navigator.maxTouchPoints > 0 must return true');

    // 5. 移动端特性 C: CSS 媒体查询 pointer: coarse
    // @ts-expect-error mock maxTouchPoints
    globalThis.navigator = { maxTouchPoints: 0 };
    // @ts-expect-error mock coarse pointer
    globalThis.window = {
      matchMedia: (query: string) => ({
        matches: query === '(pointer: coarse)',
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    };
    assert.equal(isTouchDevice(), true, 'pointer: coarse must return true');

    // 6. 防御性回退：matchMedia 不是函数且 maxTouchPoints 为负数/未定义
    // @ts-expect-error mock weird window
    globalThis.window = {};
    // @ts-expect-error mock weird navigator
    globalThis.navigator = { maxTouchPoints: -1 };
    assert.equal(isTouchDevice(), false, 'Malformed navigator/window properties must return false');
  } finally {
    // 恢复全局环境
    if (origWindow !== undefined) {
      globalThis.window = origWindow;
    } else {
      // @ts-expect-error cleanup
      delete globalThis.window;
    }
    if (origNavigator !== undefined) {
      globalThis.navigator = origNavigator;
    } else {
      // @ts-expect-error cleanup
      delete globalThis.navigator;
    }
  }
});

test('decideEnterKeyAction: mobile touchscreen vs desktop enter key decoupling', () => {
  // --- 移动端 / 触摸设备 ---
  // 核心原则：触摸设备无论什么按键组合，Enter 一律放行默认换行 (\n)，严禁拦截或发送
  assert.equal(
    decideEnterKeyAction({
      isTouch: true,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
    }),
    'newline',
    'Mobile touch Enter key must yield newline',
  );

  assert.equal(
    decideEnterKeyAction({
      isTouch: true,
      shiftKey: true,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
    }),
    'newline',
    'Mobile touch Shift+Enter must also yield newline',
  );

  assert.equal(
    decideEnterKeyAction({
      isTouch: true,
      shiftKey: false,
      ctrlKey: true,
      metaKey: false,
      isComposing: false,
    }),
    'newline',
    'Mobile touch Ctrl+Enter must yield newline',
  );

  // --- 桌面端环境 ---
  // 1. 普通 Enter 发送
  assert.equal(
    decideEnterKeyAction({
      isTouch: false,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
    }),
    'send',
    'Desktop Enter must trigger send',
  );

  // 2. 桌面端 Shift+Enter 换行
  assert.equal(
    decideEnterKeyAction({
      isTouch: false,
      shiftKey: true,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
    }),
    'newline',
    'Desktop Shift+Enter must yield newline',
  );

  // 3. 桌面端修饰键组合发送 (Cmd+Enter / Ctrl+Enter)
  assert.equal(
    decideEnterKeyAction({
      isTouch: false,
      shiftKey: false,
      ctrlKey: true,
      metaKey: false,
      isComposing: false,
    }),
    'send',
    'Desktop Ctrl+Enter must trigger send',
  );

  assert.equal(
    decideEnterKeyAction({
      isTouch: false,
      shiftKey: false,
      ctrlKey: false,
      metaKey: true,
      isComposing: false,
    }),
    'send',
    'Desktop Cmd+Enter must trigger send',
  );

  // 4. 桌面端 Shift+Cmd+Enter 组合依然是发送
  assert.equal(
    decideEnterKeyAction({
      isTouch: false,
      shiftKey: true,
      ctrlKey: false,
      metaKey: true,
      isComposing: false,
    }),
    'send',
    'Desktop Shift+Cmd+Enter must trigger send',
  );

  // 5. 中文等输入法 IME 选词中 (isComposing = true 或 keyCode = 229)
  assert.equal(
    decideEnterKeyAction({
      isTouch: false,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: true,
    }),
    'ignore',
    'Desktop Enter during IME composition must be ignored',
  );

  assert.equal(
    decideEnterKeyAction({
      isTouch: false,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
      keyCode: 229,
    }),
    'ignore',
    'Desktop keyCode 229 must be ignored',
  );
});

test('getComposerActionState: tri-state button state machine decoupling', () => {
  // 状态 A: Bot 空闲 (!running)
  assert.equal(
    getComposerActionState(false, false),
    'idle',
    'Bot idle with empty text is State A (idle)',
  );
  assert.equal(
    getComposerActionState(false, true),
    'idle',
    'Bot idle with content is State A (idle)',
  );

  // 状态 B: Bot 运行中且输入框无内容 (running && !hasContent)
  assert.equal(
    getComposerActionState(true, false),
    'running-empty',
    'Bot running with no content is State B (running-empty)',
  );

  // 状态 C: Bot 运行中且用户输入了内容 (running && hasContent)
  assert.equal(
    getComposerActionState(true, true),
    'running-with-content',
    'Bot running with content is State C (running-with-content)',
  );
});

test('handoff console / queued message edit share decideEnterKeyAction; swarm board leaves plain Enter for newline', () => {
  const handoffSrc = readWebSource('features/chat/handoff/use-bot-handoff/hook.ts');
  assert.ok(
    handoffSrc.includes('decideEnterKeyAction({') && handoffSrc.includes('isTouch: isTouchDevice()'),
    '分身/任务控制台输入框应与主对话共用 decideEnterKeyAction + isTouchDevice 策略',
  );
  assert.ok(
    handoffSrc.indexOf("if (action === 'newline') return;") < handoffSrc.indexOf('e.preventDefault();', handoffSrc.indexOf('decideEnterKeyAction({')),
    '分身/任务控制台应在移动端换行分支先返回，不阻止默认换行',
  );

  const queuedSrc = readWebSource('features/chat/QueuedMessageRow.tsx');
  assert.ok(
    queuedSrc.includes('decideEnterKeyAction({') && queuedSrc.includes('isTouch: isTouchDevice()'),
    '排队消息编辑框应与主对话共用 decideEnterKeyAction + isTouchDevice 策略',
  );
  assert.ok(
    queuedSrc.indexOf("if (action === 'newline') return;") < queuedSrc.indexOf('e.preventDefault();', queuedSrc.indexOf('decideEnterKeyAction({')),
    '排队消息编辑框应在换行分支先返回，且不先拦截 IME 选词',
  );

  const swarmSrc = readWebSource('features/swarm/SwarmBoardComposer.tsx');
  assert.ok(
    swarmSrc.includes("e.key === 'Enter' && (e.metaKey || e.ctrlKey)"),
    'Swarm 消息板应仅在 Ctrl/Cmd+Enter 时发送，保留普通 Enter 换行',
  );
});
