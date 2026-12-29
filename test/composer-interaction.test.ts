import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb, readWebSource } from './helpers/web.js';

const {
  isTouchDevice,
  shouldUseMobileAttachMenu,
  getComposerActionState,
  decideEnterKeyAction,
} = await importWeb('features/chat/Composer');

const makeMatchMedia = (coarse: boolean) => (query: string) => ({
  matches: coarse && query === '(pointer: coarse)',
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
});

test('isTouchDevice: matches coarse pointer or mobile UA and shares logic with shouldUseMobileAttachMenu', () => {
  const origWindow = globalThis.window;
  const origNavigator = globalThis.navigator;

  try {
    // 1. SSR / Node.js 宿主环境（window 或 navigator 未定义）
    // @ts-expect-error test-only teardown
    delete globalThis.window;
    // @ts-expect-error test-only teardown
    delete globalThis.navigator;
    assert.equal(isTouchDevice(), false, 'Missing window/navigator must safely return false');
    assert.equal(shouldUseMobileAttachMenu(), isTouchDevice());

    // 2. 普通桌面浏览器（fine 指针、maxTouchPoints=0、桌面 UA）
    // @ts-expect-error mock window
    globalThis.window = { matchMedia: makeMatchMedia(false) };
    // @ts-expect-error mock navigator
    globalThis.navigator = {
      maxTouchPoints: 0,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36',
    };
    assert.equal(isTouchDevice(), false, 'Desktop with 0 maxTouchPoints and fine pointer must return false');
    assert.equal(shouldUseMobileAttachMenu(), isTouchDevice());

    // 3. 触屏笔记本：Windows 桌面 UA + fine 指针 + maxTouchPoints > 0 + ontouchstart
    // @ts-expect-error mock ontouchstart
    globalThis.window.ontouchstart = null;
    // @ts-expect-error mock navigator
    globalThis.navigator = {
      maxTouchPoints: 10,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0',
    };
    assert.equal(
      isTouchDevice(),
      false,
      'Touchscreen laptop with fine pointer and desktop UA must return false',
    );
    assert.equal(shouldUseMobileAttachMenu(), isTouchDevice());
    // @ts-expect-error cleanup
    delete globalThis.window.ontouchstart;

    // 4. 仅有 maxTouchPoints > 0 且无 coarse/移动 UA（桌面触屏场景）
    // @ts-expect-error mock navigator
    globalThis.navigator = { maxTouchPoints: 5, userAgent: '' };
    assert.equal(isTouchDevice(), false, 'maxTouchPoints > 0 without coarse pointer or mobile UA must return false');
    assert.equal(shouldUseMobileAttachMenu(), isTouchDevice());

    // 5. 使用桌面 UA 的 iPad（coarse 指针）
    // @ts-expect-error mock coarse pointer
    globalThis.window = { matchMedia: makeMatchMedia(true) };
    // @ts-expect-error mock navigator
    globalThis.navigator = {
      maxTouchPoints: 5,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15',
    };
    assert.equal(isTouchDevice(), true, 'iPad with desktop UA and coarse pointer must return true');
    assert.equal(shouldUseMobileAttachMenu(), isTouchDevice());

    // 6. Android（即使 matchMedia 返回 fine 指针仍识别移动 UA）
    // @ts-expect-error mock fine pointer
    globalThis.window = { matchMedia: makeMatchMedia(false) };
    // @ts-expect-error mock navigator
    globalThis.navigator = {
      maxTouchPoints: 5,
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/135.0.0.0 Mobile Safari/537.36',
    };
    assert.equal(isTouchDevice(), true, 'Android UA must return true');
    assert.equal(shouldUseMobileAttachMenu(), isTouchDevice());

    // 7. iPhone（即使 matchMedia 返回 fine 指针仍识别移动 UA）
    // @ts-expect-error mock navigator
    globalThis.navigator = {
      maxTouchPoints: 5,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
    };
    assert.equal(isTouchDevice(), true, 'iPhone UA must return true');
    assert.equal(shouldUseMobileAttachMenu(), isTouchDevice());

    // 8. 防御性回退：matchMedia 不是函数且 maxTouchPoints/userAgent 畸形
    // @ts-expect-error mock weird window
    globalThis.window = {};
    // @ts-expect-error mock weird navigator
    globalThis.navigator = { maxTouchPoints: -1, userAgent: 123 };
    assert.equal(isTouchDevice(), false, 'Malformed navigator/window properties must return false');
    assert.equal(shouldUseMobileAttachMenu(), isTouchDevice());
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

test('touch vs desktop input hints match real Enter behavior across all three locales', async () => {
  const { h, renderUi } = await import('./helpers/web.js');
  const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');
  const { ChatInputBar } = await importWeb<{ ChatInputBar: any }>('features/chat/ChatInputBar');
  const { SlashCommandMenu } = await importWeb<{ SlashCommandMenu: any }>(
    'features/chat/composer/SlashCommandMenu',
  );
  const { HandoffInstructionBar } = await importWeb<{ HandoffInstructionBar: any }>(
    'features/chat/handoff/HandoffInstructionBar',
  );
  const { SwarmBoardComposer } = await importWeb<{ SwarmBoardComposer: any }>(
    'features/swarm/SwarmBoardComposer',
  );
  const { resolveDecisionKeyAction } = await importWeb<{
    resolveDecisionKeyAction: (input: any) => { type: string };
  }>('lib/workDecision');
  const i18n = await importWeb<{
    LOCALE_MESSAGES: Record<string, Record<string, string>>;
    setLocalePreference: (pref: string) => string;
    resetLocaleStateForTests: () => void;
  }>('lib/i18n');

  const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origFetch = globalThis.fetch;

  const storage = new Map<string, string>();
  const setEnv = (touch: boolean) => {
    const win = {
      matchMedia: (query: string) => ({
        matches: touch && query === '(pointer: coarse)',
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, value);
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
      },
    };
    const nav = { maxTouchPoints: touch ? 5 : 0, languages: ['zh-CN'], language: 'zh-CN' };
    Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
    assert.equal(isTouchDevice(), touch);
  };

  const restoreEnv = () => {
    if (origWindowDesc) Object.defineProperty(globalThis, 'window', origWindowDesc);
    else delete (globalThis as any).window;
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    else delete (globalThis as any).navigator;
    globalThis.fetch = origFetch;
    i18n.resetLocaleStateForTests();
  };

  // HTML 属性值里的单引号/双引号/尖括号在 renderToStaticMarkup 中会被转义
  const decodeAttr = (s: string) =>
    s
      .replaceAll('&quot;', '"')
      .replaceAll('&#x27;', "'")
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&');
  const extractPlaceholder = (html: string): string => {
    const match = html.match(/placeholder="([^"]*)"/);
    assert.ok(match, `expected placeholder attribute in: ${html.slice(0, 300)}`);
    return decodeAttr(match[1]!);
  };

  const locales = ['zh-Hans', 'zh-Hant', 'en'] as const;
  const botName = 'Helper';
  const expectedKeyPairs: ReadonlyArray<[desktop: string, touch: string]> = [
    ['chat.input.editQueuePlaceholder', 'chat.input.editQueuePlaceholderTouch'],
    ['chat.input.editIdlePlaceholder', 'chat.input.editIdlePlaceholderTouch'],
    ['chat.input.placeholderRunning', 'chat.input.placeholderRunningTouch'],
    ['chat.input.placeholderIdle', 'chat.input.placeholderIdleTouch'],
    ['chat.slash.skillsFooter', 'chat.slash.skillsFooterTouch'],
    ['chat.slash.commandsFooter', 'chat.slash.commandsFooterTouch'],
    ['chat.handoff.instrPlaceholderActive', 'chat.handoff.instrPlaceholderActiveTouch'],
    ['swarm.board.inputPlaceholder', 'swarm.board.inputPlaceholderTouch'],
  ];

  // 决定卡单行输入框未区分触摸设备，手机按 Enter 仍会提交自定义答案，文案须保留 Enter 提示
  assert.deepEqual(
    resolveDecisionKeyAction({
      key: 'Enter',
      optionCount: 2,
      allowCustom: true,
      multiSelect: false,
      activeIndex: 2,
      customOpen: true,
      inTextInput: true,
      inCustomInput: true,
      isComposing: false,
      hasModifier: false,
      open: true,
    }),
    { type: 'submit-custom' },
  );

  try {
    (globalThis as any).fetch = async () => new Response(JSON.stringify({ skills: [] }), { status: 200 });

    // 三语成对键值齐全，且触摸文案不含不成立的键盘提示
    for (const locale of locales) {
      const cat = i18n.LOCALE_MESSAGES[locale]!;
      for (const [desktopKey, touchKey] of expectedKeyPairs) {
        assert.ok(cat[desktopKey]?.trim(), `${locale} 缺桌面文案 ${desktopKey}`);
        assert.ok(cat[touchKey]?.trim(), `${locale} 缺触摸文案 ${touchKey}`);
        assert.doesNotMatch(
          cat[touchKey]!,
          /Enter|Shift|Ctrl|Cmd|↑|↓|Tab/i,
          `${locale} 触摸文案 ${touchKey} 不应含键盘提示：${cat[touchKey]}`,
        );
      }
      for (const decisionKey of ['ws.decision.inputSubmit', 'ws.decision.inputSend', 'ws.decision.inputConfirm']) {
        assert.match(cat[decisionKey]!, /Enter/, `${locale} ${decisionKey} 应保留 Enter 提示以匹配实际提交行为`);
      }
    }

    const activeBot = { id: 'bot-1', name: botName };
    const noop = async () => {};
    const slashBaseProps = {
      slashOpen: true,
      slashSkillEmpty: false,
      slashListboxId: 'slash-hint-test',
      slashSkillsLoading: false,
      slashSkills: [],
      filteredSlashItems: [
        {
          kind: 'command' as const,
          key: 'cmd:help',
          command: '/help',
          label: 'Help',
          description: 'Help desc',
        },
      ],
      activeSlashIndex: 0,
      slashOptionRefs: { current: [] },
      onHoverIndex: () => {},
      onPickItem: () => {},
    };

    for (const locale of locales) {
      i18n.setLocalePreference(locale);
      const cat = i18n.LOCALE_MESSAGES[locale]!;

      for (const touch of [false, true]) {
        setEnv(touch);

        // 1. ChatInputBar 四种状态
        const cases: ReadonlyArray<{
          label: string;
          running: boolean;
          queueEditMode: { busy: boolean } | null;
          key: string;
        }> = [
          {
            label: 'idle',
            running: false,
            queueEditMode: null,
            key: touch ? 'chat.input.placeholderIdleTouch' : 'chat.input.placeholderIdle',
          },
          {
            label: 'running',
            running: true,
            queueEditMode: null,
            key: touch ? 'chat.input.placeholderRunningTouch' : 'chat.input.placeholderRunning',
          },
          {
            label: 'edit-idle',
            running: false,
            queueEditMode: { busy: false },
            key: touch ? 'chat.input.editIdlePlaceholderTouch' : 'chat.input.editIdlePlaceholder',
          },
          {
            label: 'edit-queue',
            running: true,
            queueEditMode: { busy: true },
            key: touch ? 'chat.input.editQueuePlaceholderTouch' : 'chat.input.editQueuePlaceholder',
          },
        ];

        for (const c of cases) {
          const html = await renderUi(
            h(
              TooltipProvider,
              null,
              h(ChatInputBar, {
                activeBot,
                availableModels: [],
                onUpdateBot: noop,
                onSendMessage: noop,
                running: c.running,
                queueEditMode: c.queueEditMode,
              }),
            ),
          );
          const expected = cat[c.key]!.replaceAll('{name}', botName);
          assert.equal(
            extractPlaceholder(html),
            expected,
            `${locale} touch=${touch} ChatInputBar(${c.label}) placeholder mismatch`,
          );
        }

        // 2. SlashCommandMenu 两种底栏/顶栏提示
        for (const hasSkillOptions of [true, false]) {
          const html = await renderUi(h(SlashCommandMenu, { ...slashBaseProps, hasSkillOptions }));
          const key = hasSkillOptions
            ? touch
              ? 'chat.slash.skillsFooterTouch'
              : 'chat.slash.skillsFooter'
            : touch
              ? 'chat.slash.commandsFooterTouch'
              : 'chat.slash.commandsFooter';
          const text = decodeAttr(html);
          assert.ok(
            text.includes(cat[key]!),
            `${locale} touch=${touch} SlashCommandMenu(skills=${hasSkillOptions}) expected "${cat[key]}"`,
          );
          if (touch) {
            assert.doesNotMatch(text, /↑↓|Enter|Tab/);
          }
        }

        // 3. HandoffInstructionBar
        const handoffHtml = await renderUi(
          h(HandoffInstructionBar, {
            subagent: false,
            isActive: true,
            canAppend: true,
            sending: false,
            cancelling: false,
            instructionText: '',
            actionError: null,
            textareaRef: { current: null },
            onInstructionChange: () => {},
            onKeyDown: () => {},
            onSend: () => {},
            onCancel: () => {},
          }),
        );
        const handoffKey = touch
          ? 'chat.handoff.instrPlaceholderActiveTouch'
          : 'chat.handoff.instrPlaceholderActive';
        assert.equal(
          extractPlaceholder(handoffHtml),
          cat[handoffKey]!,
          `${locale} touch=${touch} HandoffInstructionBar placeholder mismatch`,
        );

        // 4. SwarmBoardComposer
        const swarmHtml = await renderUi(
          h(SwarmBoardComposer, {
            swarmStatus: 'running',
            aliveMembers: [],
            draft: '',
            onDraftChange: () => {},
            urgent: false,
            onUrgentChange: () => {},
            autoResume: false,
            onAutoResumeChange: () => {},
            sending: false,
            error: '',
            onSend: () => {},
          }),
        );
        const swarmKey = touch ? 'swarm.board.inputPlaceholderTouch' : 'swarm.board.inputPlaceholder';
        assert.equal(
          extractPlaceholder(swarmHtml),
          cat[swarmKey]!,
          `${locale} touch=${touch} SwarmBoardComposer placeholder mismatch`,
        );
      }
    }
  } finally {
    restoreEnv();
  }
});
