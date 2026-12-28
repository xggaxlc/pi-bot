import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { h, importWeb, readWebSource } from './helpers/web.js';
import { installMinimalDom, renderElement, renderer } from './helpers/web-render.js';

const i18n = await importWeb<{ setLocalePreference: (pref: string) => string }>('lib/i18n');
const { INITIAL_STATE, resetStore } = await importWeb<{
  INITIAL_STATE: Record<string, unknown>;
  resetStore: (initial?: Record<string, unknown>) => void;
}>('store/state');
const swarmStore = await importWeb<{
  getSwarmState: () => { activeDrawerSwarmId: string | null };
  openSwarmDrawer: (swarmId: string) => void;
  closeSwarmDrawer: () => void;
  applySwarmEvent: (payload: Record<string, unknown>) => void;
}>('store/swarmStore');
const display = await importWeb<{
  resolvePauseReasonKey: (reason: string | undefined) => string | null;
  formatShortClock: (ts: number, nowMs?: number) => string;
  formatRemainingDuration: (ms: number) => string;
  insertMentionAtCursor: (
    draft: string,
    name: string,
    selectionStart: number,
    selectionEnd: number,
  ) => { nextDraft: string; cursor: number; inserted: boolean };
  hasInlineMention: (text: string) => boolean;
}>('features/swarm/swarmDisplay');
const { SwarmProgressTab } = await importWeb<{
  SwarmProgressTab: (props: { swarm: Record<string, unknown>; messages?: Record<string, unknown>[] }) => unknown;
}>('features/swarm/SwarmProgressTab');
const { SwarmBoardTab } = await importWeb<{
  SwarmBoardTab: (props: { swarm: Record<string, unknown>; messages: Record<string, unknown>[] }) => unknown;
}>('features/swarm/SwarmBoardTab');
const { SwarmMembersTab } = await importWeb<{
  SwarmMembersTab: (props: {
    swarm: Record<string, unknown>;
    availableModels: Record<string, unknown>[];
    messages?: Record<string, unknown>[];
  }) => unknown;
}>('features/swarm/SwarmMembersTab');
const { SwarmDrawer } = await importWeb<{
  SwarmDrawer: (props: { availableModels: Record<string, unknown>[] }) => unknown;
}>('features/swarm/SwarmDrawer');
const { SwarmMemberModelPicker } = await importWeb<{
  SwarmMemberModelPicker: (props: {
    member: Record<string, unknown>;
    availableModels: Record<string, unknown>[];
    disabled?: boolean;
    onSelectModel: (memberName: string, modelRef: string) => Promise<void>;
  }) => unknown;
}>('features/swarm/SwarmMemberModelPicker');
const { zhHansSwarm } = await importWeb<{ zhHansSwarm: Record<string, string> }>('lib/i18n/locales/zh-Hans/swarm');
const { zhHantSwarm } = await importWeb<{ zhHantSwarm: Record<string, string> }>('lib/i18n/locales/zh-Hant/swarm');
const { enSwarm } = await importWeb<{ enSwarm: Record<string, string> }>('lib/i18n/locales/en/swarm');

const originalFetch = globalThis.fetch;

i18n.setLocalePreference('zh-Hans');

afterEach(() => {
  globalThis.fetch = originalFetch;
  swarmStore.closeSwarmDrawer();
  resetStore();
  i18n.setLocalePreference('zh-Hans');
});

function findReactElementByTestId(node: any, testId: string): any {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findReactElementByTestId(item, testId);
      if (hit) return hit;
    }
    return null;
  }
  if (node.props?.['data-testid'] === testId) return node;
  if (node.props?.children) {
    return findReactElementByTestId(node.props.children, testId);
  }
  return null;
}

function allText(node: any): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node.findAll !== 'function') return '';
  return node
    .findAll((child: any) => Array.isArray(child.children) && child.children.some((c: unknown) => typeof c === 'string'))
    .flatMap((child: any) => child.children.filter((c: unknown) => typeof c === 'string'))
    .join(' ');
}

function makeMember(overrides: Record<string, unknown> = {}) {
  return {
    swarmId: 'sw-ux',
    name: 'dev',
    botId: 'b1',
    conversationId: 'c-dev',
    role: 'worker',
    state: 'waiting',
    lastDeliveredSeq: 2,
    lastReadSeq: 2,
    wakeCount: 3,
    error: '',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeSwarm(overrides: Record<string, unknown> = {}) {
  const members = (overrides.members as Record<string, unknown>[] | undefined) ?? [makeMember()];
  return {
    id: 'sw-ux',
    botId: 'b1',
    coordinatorConversationId: 'c1',
    title: 'UX Swarm',
    goal: 'Polish swarm UX',
    envId: 'local',
    status: 'active',
    pauseReason: '',
    maxMembers: 16,
    maxConcurrent: 4,
    maxBoardMessages: 400,
    botMessageCount: 120,
    maxAutoWakes: 160,
    autoWakeCount: 40,
    boardSeq: 5,
    createdAt: Date.now() - 10 * 60_000,
    updatedAt: Date.now(),
    memberCounts: {
      total: members.length,
      working: members.filter((m) => m.state === 'working').length,
      waiting: members.filter((m) => m.state === 'waiting').length,
      stopped: members.filter((m) => m.state === 'stopped').length,
      killed: members.filter((m) => m.state === 'killed').length,
    },
    members,
    ...overrides,
  };
}

const MODELS = [
  {
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5',
    provider: 'anthropic',
    thinkingLevels: ['off', 'low', 'medium', 'high'],
    contextWindow: 200000,
  },
  {
    id: 'gpt-5',
    name: 'GPT-5',
    provider: 'openai',
    thinkingLevels: ['off', 'medium', 'high'],
    contextWindow: 200000,
  },
];

function placeholdersOf(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!))].sort();
}

test('swarm i18n locales keep identical keys and placeholders across zh-Hans, zh-Hant, and en', () => {
  const hansKeys = Object.keys(zhHansSwarm).sort();
  const hantKeys = Object.keys(zhHantSwarm).sort();
  const enKeys = Object.keys(enSwarm).sort();
  assert.deepEqual(hantKeys, hansKeys);
  assert.deepEqual(enKeys, hansKeys);

  for (const key of hansKeys) {
    assert.deepEqual(
      placeholdersOf(zhHantSwarm[key]!),
      placeholdersOf(zhHansSwarm[key]!),
      `placeholder mismatch in zh-Hant for ${key}`,
    );
    assert.deepEqual(
      placeholdersOf(enSwarm[key]!),
      placeholdersOf(zhHansSwarm[key]!),
      `placeholder mismatch in en for ${key}`,
    );
  }
});

test('swarmDisplay UX helpers: pauseReason, cross-day clock, remaining duration, mention insertion', () => {
  for (const key of [
    'board_limit',
    'auto_wake_limit',
    'deadline',
    'user_paused',
    'coordinator_paused',
    'stop_all',
    'topic_reset',
  ]) {
    assert.equal(display.resolvePauseReasonKey(key), key);
  }
  assert.equal(display.resolvePauseReasonKey('unknown'), null);
  assert.equal(display.resolvePauseReasonKey(''), null);

  const now = new Date(2026, 11, 20, 14, 30, 0).getTime();
  const sameDay = new Date(2026, 11, 20, 9, 5, 0).getTime();
  const nextDay = new Date(2026, 11, 21, 8, 7, 0).getTime();
  assert.equal(display.formatShortClock(sameDay, now), '09:05');
  assert.equal(display.formatShortClock(nextDay, now), '12/21 08:07');

  assert.equal(display.formatRemainingDuration(0), '');
  assert.equal(display.formatRemainingDuration(-500), '');
  assert.equal(display.formatRemainingDuration(45_000), '1m');
  assert.equal(display.formatRemainingDuration(60 * 60_000), '1h');
  assert.equal(display.formatRemainingDuration(130 * 60_000), '2h 10m');

  // Insert in middle with clean spacing
  assert.deepEqual(display.insertMentionAtCursor('请检查进度', 'dev', 1, 1), {
    nextDraft: '请 @dev 检查进度',
    cursor: 7,
    inserted: true,
  });
  // Replace selected range
  assert.deepEqual(display.insertMentionAtCursor('hello world', 'dev', 6, 11), {
    nextDraft: 'hello @dev ',
    cursor: 11,
    inserted: true,
  });
  // Deduplicate exact mention (case-insensitive)
  assert.deepEqual(display.insertMentionAtCursor('hi @DEV please review', 'dev', 0, 0), {
    nextDraft: 'hi @DEV please review',
    cursor: 0,
    inserted: false,
  });
  // Do not confuse @dev-1 with @dev
  assert.deepEqual(display.insertMentionAtCursor('@dev-1 working', 'dev', 14, 14), {
    nextDraft: '@dev-1 working @dev ',
    cursor: 20,
    inserted: true,
  });
  // Chinese punctuation boundary counts as existing mention
  assert.deepEqual(display.insertMentionAtCursor('请@dev，看下', 'dev', 0, 0), {
    nextDraft: '请@dev，看下',
    cursor: 0,
    inserted: false,
  });
  assert.equal(display.hasInlineMention('请@dev看下'), true);
  assert.equal(display.hasInlineMention('no mention here'), false);
  assert.equal(display.hasInlineMention('email a@b.com'), false);
});

test('SwarmProgressTab renders pauseReason, deadline countdown/expired, and remaining bot message quota', () => {
  const pausedTree = renderElement(
    h(SwarmProgressTab, {
      swarm: makeSwarm({
        status: 'paused',
        pauseReason: 'auto_wake_limit',
        botMessageCount: 150,
        maxBoardMessages: 400,
        deadlineAt: Date.now() + 90 * 60_000,
      }),
      messages: [],
    }),
  );
  try {
    const collapsedText = allText(pausedTree.root);
    assert.match(collapsedText, /已暂停：已达连续自动唤醒上限/);
    // Non-urgent quota & future deadline stay hidden until Run Details is expanded.
    assert.equal(pausedTree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-progress-deadline').length, 0);
    const toggle = pausedTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-run-details-toggle');
    renderer.act(() => {
      toggle.props.onClick();
    });
    const expandedText = allText(pausedTree.root);
    assert.match(expandedText, /剩 250\/400（已用 150）/);
    const deadlineNode = pausedTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-progress-deadline');
    assert.ok(deadlineNode);
    assert.match(allText(deadlineNode), /截止 .+（剩 \d+h/);
  } finally {
    pausedTree.unmount();
  }

  const expiredTree = renderElement(
    h(SwarmProgressTab, {
      swarm: makeSwarm({
        status: 'active',
        deadlineAt: Date.now() - 5 * 60_000,
      }),
      messages: [],
    }),
  );
  try {
    const deadlineNode = expiredTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-progress-deadline');
    assert.ok(deadlineNode);
    assert.match(allText(deadlineNode), /已到期/);
  } finally {
    expiredTree.unmount();
  }
});

test('SwarmDrawer shows pause reason and remaining budget, supports close summary dialog and Esc guard', async () => {
  const restoreDom = installMinimalDom();
  const capturedRequests: Array<{ url: string; method: string; body: unknown }> = [];
  const listeners = new Map<string, Set<(e: any) => void>>();
  (globalThis.document as any).addEventListener = (type: string, fn: (e: any) => void) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type)!.add(fn);
  };
  (globalThis.document as any).removeEventListener = (type: string, fn: (e: any) => void) => {
    listeners.get(type)?.delete(fn);
  };
  (globalThis.document as any).querySelectorAll = () => [];

  const pausedDetail = makeSwarm({
    status: 'paused',
    pauseReason: 'board_limit',
    autoWakeCount: 40,
    maxAutoWakes: 160,
    botMessageCount: 120,
    maxBoardMessages: 400,
  });

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    capturedRequests.push({
      url,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.endsWith('/close')) {
      return new Response(JSON.stringify({ ok: true, message: 'ok', swarm: { ...pausedDetail, status: 'completed' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/messages')) {
      return new Response(JSON.stringify({ messages: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(pausedDetail), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  swarmStore.openSwarmDrawer('sw-ux');
  const focused: string[] = [];
  const firstBtn = { name: 'first', getAttribute: () => null, getClientRects: () => [{ width: 10, height: 10 }], focus() { focused.push('first'); } };
  const lastBtn = { name: 'last', getAttribute: () => null, getClientRects: () => [{ width: 10, height: 10 }], focus() { focused.push('last'); } };
  const mockDrawerEl = {
    focus() {},
    contains: (el: unknown) => el === firstBtn || el === lastBtn,
    getClientRects: () => [{ width: 860, height: 800 }],
    querySelectorAll: () => [firstBtn, lastBtn],
  };
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  let rawTree: any;
  await renderer.act(async () => {
    rawTree = (renderer.create as any)(h(SwarmDrawer, { availableModels: MODELS }), {
      createNodeMock: (el: any) => (el?.type === 'aside' ? mockDrawerEl : { focus() {}, contains: () => false, getClientRects: () => [], querySelectorAll: () => [] }),
    });
  });
  const tree = { root: rawTree.root, unmount: () => renderer.act(() => rawTree.unmount()) };
  try {
    await renderer.act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // role="dialog" belongs on the right-side <aside> panel, never on the full-screen fixed wrapper
    // (app-skins paints an opaque --bg-elevated background onto every [role="dialog"]).
    const outerWrapper = tree.root.find(
      (n: any) => n.type === 'div' && typeof n.props?.className === 'string' && n.props.className.includes('fixed inset-0'),
    );
    assert.equal(outerWrapper.props.role, undefined);
    assert.equal(outerWrapper.props['aria-modal'], undefined);
    assert.equal(outerWrapper.props['aria-label'], undefined);
    const drawerAside = outerWrapper.find((n: any) => n.type === 'aside');
    assert.equal(drawerAside.props.role, 'dialog');
    assert.equal(drawerAside.props['aria-modal'], 'true');
    assert.equal(drawerAside.props['aria-label'], 'Swarm');
    const pauseBadge = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-pause-reason');
    assert.match(allText(pauseBadge), /已达成员发言上限/);

    // Budget stays hidden in drawer header when below the 75% warning threshold.
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-drawer-budget').length, 0);
    // Near-limit (>=75%) brings budget warning back into the drawer header.
    await renderer.act(async () => {
      swarmStore.applySwarmEvent({
        botId: pausedDetail.botId,
        conversationId: pausedDetail.coordinatorConversationId,
        swarmId: pausedDetail.id,
        kind: 'updated',
        swarm: { ...pausedDetail, autoWakeCount: 130, updatedAt: pausedDetail.updatedAt + 10 },
      });
    });
    const budget = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-drawer-budget');
    assert.match(allText(budget), /自动唤醒剩 30\/160/);

    // Open complete dialog and submit summary
    const completeBtn = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-action-complete');
    await renderer.act(async () => {
      completeBtn.props.onClick();
    });
    const getDialogShell = () =>
      tree.root.find((n: any) => n.props && 'maxWidthClassName' in n.props && 'footer' in n.props);
    const summaryInput = findReactElementByTestId(getDialogShell().props.children, 'swarm-close-summary-input');
    assert.ok(summaryInput);
    assert.equal(summaryInput.props.maxLength, 1000);
    await renderer.act(async () => {
      summaryInput.props.onChange({ target: { value: '  All checks passed  ' } });
    });
    const confirmBtn = findReactElementByTestId(getDialogShell().props.footer, 'swarm-close-confirm');
    assert.ok(confirmBtn);
    await renderer.act(async () => {
      confirmBtn.props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    const closeReq = capturedRequests.find((r) => r.url.endsWith('/close'));
    assert.ok(closeReq);
    assert.deepEqual(closeReq.body, { outcome: 'completed', summary: 'All checks passed' });

    // Esc and Tab are ignored when another dialog is stacked above SwarmDrawer
    let nestedPrevented = false;
    (globalThis.document as any).querySelectorAll = () => [mockDrawerEl, { other: true }];
    (globalThis.document as any).activeElement = lastBtn;
    await renderer.act(async () => {
      for (const fn of listeners.get('keydown') ?? []) {
        fn({
          key: 'Escape',
          defaultPrevented: false,
          preventDefault() {
            nestedPrevented = true;
          },
        });
        fn({
          key: 'Tab',
          shiftKey: false,
          defaultPrevented: false,
          preventDefault() {
            nestedPrevented = true;
          },
        });
      }
    });
    assert.equal(nestedPrevented, false);
    assert.deepEqual(focused, []);
    assert.equal(swarmStore.getSwarmState().activeDrawerSwarmId, 'sw-ux');

    // Tab focus wrap works inside the aside panel when topmost
    (globalThis.document as any).querySelectorAll = () => [mockDrawerEl];
    let tabForwardPrevented = false;
    (globalThis.document as any).activeElement = lastBtn;
    await renderer.act(async () => {
      for (const fn of listeners.get('keydown') ?? []) {
        fn({
          key: 'Tab',
          shiftKey: false,
          defaultPrevented: false,
          preventDefault() {
            tabForwardPrevented = true;
          },
        });
      }
    });
    let tabBackPrevented = false;
    (globalThis.document as any).activeElement = firstBtn;
    await renderer.act(async () => {
      for (const fn of listeners.get('keydown') ?? []) {
        fn({
          key: 'Tab',
          shiftKey: true,
          defaultPrevented: false,
          preventDefault() {
            tabBackPrevented = true;
          },
        });
      }
    });
    assert.equal(tabForwardPrevented, true);
    assert.equal(tabBackPrevented, true);
    assert.deepEqual(focused, ['first', 'last']);

    // Esc key closes drawer when topmost dialog
    let prevented = false;
    (globalThis.document as any).querySelectorAll = () => [mockDrawerEl];
    await renderer.act(async () => {
      for (const fn of listeners.get('keydown') ?? []) {
        fn({
          key: 'Escape',
          defaultPrevented: false,
          preventDefault() {
            prevented = true;
          },
        });
      }
    });
    assert.equal(prevented, true);
    assert.equal(swarmStore.getSwarmState().activeDrawerSwarmId, null);
  } finally {
    tree.unmount();
    restoreDom();
  }
});

test('SwarmBoardTab: messages error retry/dismiss, urgent toggle, @all confirm, and no-mention hint', async () => {
  const restoreDom = installMinimalDom();
  const calls: Array<{ url: string; method: string; body: any }> = [];
  const confirms: string[] = [];
  let confirmResult = false;
  (globalThis.window as any).confirm = (text: string) => {
    confirms.push(text);
    return confirmResult;
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === 'POST' && url.includes('/messages')) {
      return new Response(
        JSON.stringify({
          ok: true,
          message: 'sent',
          entry: {
            swarmId: 'sw-ux',
            seq: 6,
            author: 'user',
            kind: 'user_note',
            mentions: ['coordinator'],
            urgent: true,
            body: 'hurry up',
            createdAt: Date.now(),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/messages')) {
      return new Response(JSON.stringify({ messages: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(makeSwarm()), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const swarm = makeSwarm({
    members: [
      makeMember({ name: 'dev-1', state: 'waiting' }),
      makeMember({ name: 'dev-2', state: 'working' }),
      makeMember({ name: 'gone', state: 'killed' }),
    ],
  });

  // Seed store messagesError via failed fetch
  const origFetchFail = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'Network down' }), { status: 500 })) as typeof fetch;
  const { fetchSwarmMessages } = await importWeb<{ fetchSwarmMessages: (id: string) => Promise<void> }>('store/swarmStore');
  await fetchSwarmMessages('sw-ux');
  globalThis.fetch = origFetchFail;

  const tree = renderElement(h(SwarmBoardTab, { swarm, messages: [] }));
  try {
    // Error alert rendered with retry and dismiss
    const errBox = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-board-messages-error');
    assert.match(allText(errBox), /Network down/);
    const dismissBtn = errBox.find((n: any) => n.type === 'button' && n.props['aria-label'] === '关闭消息错误提示');
    await renderer.act(async () => {
      dismissBtn.props.onClick();
    });
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-board-messages-error').length, 0);

    // @all confirm: reject first (no insert), then confirm (inserts)
    const mentionAllBtn = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-mention-all');
    await renderer.act(async () => {
      mentionAllBtn.props.onClick();
    });
    assert.equal(confirms.length, 1);
    assert.match(confirms[0]!, /全部 2 个存活成员/);
    let textarea = tree.root.findByType('textarea');
    assert.equal(textarea.props.value, '');

    confirmResult = true;
    await renderer.act(async () => {
      mentionAllBtn.props.onClick();
    });
    textarea = tree.root.findByType('textarea');
    assert.match(textarea.props.value, /@all/);

    // Typing without mention shows hint; urgent toggle sends urgent: true
    await renderer.act(async () => {
      textarea.props.onChange({ target: { value: 'status check' } });
    });
    assert.ok(tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-board-no-mention-hint'));

    const urgentToggle = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-board-urgent-toggle');
    await renderer.act(async () => {
      urgentToggle.props.onChange({ target: { checked: true } });
    });
    const sendBtn = tree.root.find((n: any) => n.type === 'button' && allText(n).includes('发送'));
    await renderer.act(async () => {
      sendBtn.props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });
    const postCall = calls.find((c) => c.method === 'POST' && c.url.includes('/messages'));
    assert.ok(postCall);
    assert.equal(postCall.body.urgent, true);
    assert.equal(postCall.body.body, 'status check');
  } finally {
    tree.unmount();
    restoreDom();
  }
});

test('SwarmMembersTab: live transcript member snapshot, model picker visibility, and tree jump scroll/clear', async () => {
  const restoreDom = installMinimalDom();
  let scrolledMember = '';
  const origQueryAll = (globalThis.document as any).querySelectorAll;
  (globalThis.document as any).querySelectorAll = (sel: string) => {
    if (sel === '[data-member]') {
      return [
        {
          getAttribute: (name: string) => (name === 'data-member' ? 'sub-1' : null),
          scrollIntoView: () => {
            scrolledMember = 'sub-1';
          },
        },
      ];
    }
    return [];
  };
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ entries: [], nextCursor: null }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  resetStore({
    ...INITIAL_STATE,
    session: {
      ...(INITIAL_STATE.session as Record<string, unknown>),
      acpAgents: [{ id: 'antigravity', name: 'Antigravity' }],
    },
  });

  const initialSwarm = makeSwarm({
    members: [
      makeMember({ name: 'lead', state: 'waiting', modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5', wakeCount: 1, lastReadSeq: 2 }),
      makeMember({ name: 'sub-1', parentName: 'lead', depth: 2, state: 'working', modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5' }),
      makeMember({ name: 'acp-1', acpAgentId: 'antigravity', state: 'waiting' }),
      makeMember({ name: 'dead', state: 'killed' }),
    ],
  });

  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  let tree: any;
  await renderer.act(async () => {
    tree = renderer.create(h(SwarmMembersTab, { swarm: initialSwarm, availableModels: MODELS }));
  });
  try {
    // Only native non-killed members get a model switch button (sub-1 sorted first: working/disabled, lead waiting/enabled).
    const switchBtns = tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-member-model-switch');
    assert.equal(switchBtns.length, 2);
    assert.equal(switchBtns[0]!.props.disabled, true);
    assert.equal(switchBtns[1]!.props.disabled, false);

    // Open transcript for 'lead', then update prop with newer wakeCount/lastReadSeq
    const leadCard = tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-member-card')
      .find((n: any) => n.findAll((c: any) => c.type === 'span' && c.props?.title === 'lead').length > 0);
    const leadRecordBtn = leadCard.find((n: any) => n.type === 'button' && n.props['aria-label'] === '会话记录');
    await renderer.act(async () => {
      leadRecordBtn.props.onClick();
      await Promise.resolve();
    });
    const getTranscriptProps = () => {
      const dialog = tree.root.find((n: any) => n.props && 'member' in n.props && 'onClose' in n.props);
      return dialog.props.member as Record<string, unknown>;
    };
    assert.equal(getTranscriptProps().name, 'lead');
    assert.equal(getTranscriptProps().wakeCount, 1);
    assert.equal(getTranscriptProps().lastReadSeq, 2);

    const updatedSwarm = makeSwarm({
      members: [
        makeMember({ name: 'lead', state: 'working', modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5', wakeCount: 7, lastReadSeq: 19, updatedAt: 9999 }),
        makeMember({ name: 'sub-1', parentName: 'lead', depth: 2, state: 'working', modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5' }),
        makeMember({ name: 'acp-1', acpAgentId: 'antigravity', state: 'waiting' }),
        makeMember({ name: 'dead', state: 'killed' }),
      ],
    });
    await renderer.act(async () => {
      tree.update(h(SwarmMembersTab, { swarm: updatedSwarm, availableModels: MODELS }));
      await Promise.resolve();
    });
    assert.equal(getTranscriptProps().name, 'lead');
    assert.equal(getTranscriptProps().state, 'working');
    assert.equal(getTranscriptProps().wakeCount, 7);
    assert.equal(getTranscriptProps().lastReadSeq, 19);

    // Verify source guards for live viewingMemberName + refresh + scrollIntoView + 2s clear
    const membersSrc = readWebSource('features/swarm/SwarmMembersTab.tsx');
    assert.match(membersSrc, /viewingMemberName/);
    assert.match(membersSrc, /scrollIntoView\(\{ block: 'center', behavior: 'smooth' \}\)/);
    assert.match(membersSrc, /2000/);

    const parentLink = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-member-parent-link');
    await renderer.act(async () => {
      parentLink.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(scrolledMember, 'sub-1');
  } finally {
    (globalThis.document as any).querySelectorAll = origQueryAll;
    await renderer.act(async () => {
      tree.unmount();
    });
    restoreDom();
  }
});

test('SwarmMemberTranscriptDialog exposes refresh button and uses live member props', () => {
  const src = readWebSource('features/swarm/SwarmMemberTranscriptDialog.tsx');
  assert.match(src, /data-testid="swarm-transcript-refresh"/);
  assert.match(src, /refreshLatest/);
  assert.match(src, /memberVersion/);
  assert.match(src, /swarm\.members\.stats/);
});

test('SwarmMemberModelPicker opens menu, marks current model disabled, selects new model, and disables when working', async () => {
  const selected: Array<{ member: string; model: string }> = [];
  const waitingTree = renderElement(
    h(SwarmMemberModelPicker, {
      member: makeMember({ name: 'dev', state: 'waiting', modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5' }),
      availableModels: MODELS,
      onSelectModel: async (member: string, model: string) => {
        selected.push({ member, model });
      },
    }),
  );
  try {
    const trigger = waitingTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-member-model-switch');
    assert.equal(trigger.props.disabled, false);
    await renderer.act(async () => {
      trigger.props.onClick();
    });
    const menu = waitingTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-member-model-menu');
    const items = menu.findAllByType('button');
    assert.equal(items.length, 2);
    assert.equal(items[0]!.props.disabled, true);
    assert.equal(items[1]!.props.disabled, false);
    await renderer.act(async () => {
      items[1]!.props.onClick();
      await Promise.resolve();
    });
    assert.deepEqual(selected, [{ member: 'dev', model: 'openai/gpt-5' }]);
    assert.equal(
      waitingTree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-member-model-menu').length,
      0,
    );
  } finally {
    waitingTree.unmount();
  }

  const workingTree = renderElement(
    h(SwarmMemberModelPicker, {
      member: makeMember({ name: 'dev', state: 'working', modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5' }),
      availableModels: MODELS,
      onSelectModel: async () => {},
    }),
  );
  try {
    const trigger = workingTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-member-model-switch');
    assert.equal(trigger.props.disabled, true);
  } finally {
    workingTree.unmount();
  }
});
