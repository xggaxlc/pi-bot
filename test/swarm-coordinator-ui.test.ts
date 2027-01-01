import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';
import { installMinimalDom, renderElement, renderer } from './helpers/web-render.js';

installSsrDialogPortal();

const i18n = await importWeb<{ setLocalePreference: (pref: string) => string }>('lib/i18n');
const { resetStore } = await importWeb<{ resetStore: () => void }>('store/state');
const swarmStore = await importWeb<{
  getSwarmState: () => Record<string, any>;
  resetSwarmStoreForTest: () => void;
  openSwarmDrawer: (swarmId: string, tab?: string) => void;
  closeSwarmDrawer: () => void;
  openCoordinatorTranscript: (swarmId: string) => void;
  closeCoordinatorTranscript: () => void;
  openSwarmBoardAtSeq: (swarmId: string, seq: number) => void;
  clearPendingBoardLocate: () => void;
  fetchSwarmDetail: (swarmId: string) => Promise<unknown>;
  applySwarmEvent: (payload: Record<string, unknown>) => void;
}>('store/swarmStore');
const { collapsesIntoDispatchCard } = await importWeb<{
  collapsesIntoDispatchCard: (entry: Record<string, unknown>, prev: Record<string, unknown> | undefined) => boolean;
}>('lib/dispatchCollapse');
const { buildWorkCardLayout } = await importWeb<{
  buildWorkCardLayout: (entries: Record<string, unknown>[], tasks?: Record<string, unknown>[]) => {
    cards: Array<{ taskId: string; items?: unknown[] }>;
    hidden: Set<number>;
  };
}>('lib/workCard');
const { formatTranscriptClock } = await importWeb<{
  formatTranscriptClock: (ts: number, nowMs?: number) => string;
}>('features/swarm/swarmDisplay');
const { SwarmCoordinatorStrip } = await importWeb<{
  SwarmCoordinatorStrip: (props: Record<string, unknown>) => unknown;
}>('features/swarm/SwarmCoordinatorStrip');
const { SwarmMembersTab } = await importWeb<{
  SwarmMembersTab: (props: Record<string, unknown>) => unknown;
}>('features/swarm/SwarmMembersTab');
const { SwarmProgressTab } = await importWeb<{
  SwarmProgressTab: (props: Record<string, unknown>) => unknown;
}>('features/swarm/SwarmProgressTab');
const { SwarmCard } = await importWeb<{
  SwarmCard: (props: Record<string, unknown>) => unknown;
}>('features/swarm/SwarmCard');
const { SwarmNoticeRow } = await importWeb<{
  SwarmNoticeRow: (props: Record<string, unknown>) => unknown;
}>('features/swarm/SwarmNoticeRow');
const { SwarmBoardTab } = await importWeb<{
  SwarmBoardTab: (props: Record<string, unknown>) => unknown;
}>('features/swarm/SwarmBoardTab');
const { SwarmMemberTranscriptDialog } = await importWeb<{
  SwarmMemberTranscriptDialog: (props: Record<string, unknown>) => unknown;
}>('features/swarm/SwarmMemberTranscriptDialog');
const { SwarmCoordinatorTranscriptHost } = await importWeb<{
  SwarmCoordinatorTranscriptHost: () => unknown;
}>('features/swarm/SwarmCoordinatorTranscriptHost');
const { ChatEntryRow } = await importWeb<{
  ChatEntryRow: (props: Record<string, unknown>) => unknown;
}>('features/chat/ChatEntryRow');
const { WorkProgressEntryRow } = await importWeb<{
  WorkProgressEntryRow: (props: Record<string, unknown>) => unknown;
}>('features/chat/entry/StructuredEntryRows');

const originalFetch = globalThis.fetch;

i18n.setLocalePreference('zh-Hans');

afterEach(() => {
  globalThis.fetch = originalFetch;
  swarmStore.resetSwarmStoreForTest();
  resetStore();
  i18n.setLocalePreference('zh-Hans');
});

function makeSwarm(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sw-coord',
    botId: 'bot-1',
    coordinatorConversationId: 'dm-1',
    title: 'UI 评审',
    goal: '完成 Phase 3',
    envId: 'env-1',
    status: 'active',
    pauseReason: '',
    maxMembers: 6,
    maxConcurrent: 3,
    maxBoardMessages: 80,
    botMessageCount: 4,
    maxAutoWakes: 40,
    autoWakeCount: 3,
    boardSeq: 12,
    memberCounts: { total: 1, working: 0, waiting: 1, stopped: 0, killed: 0 },
    members: [
      {
        swarmId: 'sw-coord',
        name: 'dev-1',
        botId: 'bot-1',
        conversationId: 'sw:sw-coord:dev-1',
        role: 'worker',
        state: 'waiting',
        lastDeliveredSeq: 10,
        lastReadSeq: 10,
        wakeCount: 2,
        error: '',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_010_000,
      },
    ],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_020_000,
    ...overrides,
  };
}

function nodeText(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (node.children) return node.children.map(nodeText).join('');
  return '';
}

function mockFetchSwarm(swarmData: Record<string, unknown>, onCall?: (url: string, init?: RequestInit) => void) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    onCall?.(url, init);
    if (url.includes('/resume')) {
      return new Response(JSON.stringify({ ok: true, message: 'resumed', swarm: { ...swarmData, status: 'active' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/close')) {
      return new Response(JSON.stringify({ ok: true, message: 'closed', swarm: { ...swarmData, status: 'completed' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(swarmData), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

test('dispatchCollapse and workCard exclude structured swarmNotice notes', () => {
  const dispatchPrev = {
    id: '1',
    conversationId: 'dm-1',
    kind: 'tool.result',
    role: 'tool',
    isDispatch: true,
    text: '',
    ts: 1000,
    seq: 1,
  };
  const plainNote = {
    id: '2',
    conversationId: 'dm-1',
    kind: 'app.note',
    role: 'note',
    text: '普通通知',
    ts: 1001,
    seq: 2,
  };
  const swarmNoticeNote = {
    ...plainNote,
    id: '3',
    seq: 3,
    taskId: 't-1',
    swarmNotice: {
      swarmId: 'sw-coord',
      event: 'closed',
      outcome: 'completed',
      summary: 'done',
      hasWorkSession: true,
    },
  };

  assert.equal(collapsesIntoDispatchCard(plainNote, dispatchPrev), true);
  assert.equal(collapsesIntoDispatchCard(swarmNoticeNote, dispatchPrev), false);
  const layout = buildWorkCardLayout([
    { ...dispatchPrev, taskId: 't-1' },
    { ...plainNote, taskId: 't-1' },
    swarmNoticeNote,
  ]);
  assert.equal(layout.hidden.has(1), true, 'plain note with taskId folds into its work card');
  assert.equal(layout.hidden.has(2), false, 'swarmNotice note never folds into a work card');
});

test('formatTranscriptClock prints HH:mm:ss today and M/D HH:mm:ss cross-day', () => {
  const now = new Date(2026, 11, 20, 14, 30, 0).getTime();
  const sameDay = new Date(2026, 11, 20, 9, 5, 7).getTime();
  const prevDay = new Date(2026, 11, 19, 23, 59, 58).getTime();

  assert.equal(formatTranscriptClock(sameDay, now), '09:05:07');
  assert.equal(formatTranscriptClock(prevDay, now), '12/19 23:59:58');
  assert.equal(formatTranscriptClock(0, now), '');
  assert.equal(formatTranscriptClock(Number.NaN, now), '');
});

test('SwarmCoordinatorStrip and SwarmMembersTab distinguish work session vs main chat and surface coordinator failures', async () => {
  const fetched: string[] = [];
  const workSwarm = makeSwarm({
    coordinatorWorkConversationId: 'swc:sw-coord',
    coordinatorStatus: 'failed',
    coordinatorLastError: 'rate limit 429',
    coordinatorWakeCount: 6,
    coordinatorLastDeliveredSeq: 28,
  });
  mockFetchSwarm(workSwarm, (url) => fetched.push(url));

  const html = await renderUi(h(SwarmMembersTab, { swarm: workSwarm, availableModels: [] }));
  assert.ok(html.includes('协调者：独立工作会话'));
  assert.ok(html.includes('不计入成员数'));
  assert.ok(html.includes('协调者失败'));
  assert.ok(html.includes('rate limit 429'));
  assert.ok(html.includes('唤醒 6 · 已投递 #28'));
  assert.ok(html.includes('aria-label="协调者会话记录"'));

  // Clicking the transcript button opens coordinatorTranscriptSwarmId
  const tree = renderElement(h(SwarmMembersTab, { swarm: workSwarm, availableModels: [] }));
  try {
    const btn = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-coordinator-transcript-btn');
    renderer.act(() => {
      btn.props.onClick();
    });
    assert.equal(swarmStore.getSwarmState().coordinatorTranscriptSwarmId, 'sw-coord');
  } finally {
    tree.unmount();
  }

  // Empty members still show the coordinator strip
  const emptyHtml = await renderUi(h(SwarmMembersTab, { swarm: makeSwarm({ members: [], coordinatorWorkConversationId: 'swc:sw-empty', coordinatorStatus: 'idle' }), availableModels: [] }));
  assert.ok(emptyHtml.includes('data-testid="swarm-coordinator-strip"'));
  assert.ok(emptyHtml.includes('尚未添加成员。'));

  // Legacy swarm without work session shows main chat label and no transcript button
  const legacyHtml = await renderUi(h(SwarmMembersTab, { swarm: makeSwarm({}), availableModels: [] }));
  assert.ok(legacyHtml.includes('协调者：当前主对话'));
  assert.ok(legacyHtml.includes('未启用独立工作会话'));
  assert.equal(legacyHtml.includes('未分离'), false);
  assert.equal(legacyHtml.includes('swarm-coordinator-transcript-btn'), false);

  i18n.setLocalePreference('zh-Hant');
  const legacyHantHtml = await renderUi(h(SwarmMembersTab, { swarm: makeSwarm({}), availableModels: [] }));
  assert.ok(legacyHantHtml.includes('未啟用獨立工作會話'));
  i18n.setLocalePreference('en');
  const legacyEnHtml = await renderUi(h(SwarmMembersTab, { swarm: makeSwarm({}), availableModels: [] }));
  assert.ok(legacyEnHtml.includes('No dedicated work session'));
  i18n.setLocalePreference('zh-Hans');
  assert.equal(legacyHtml.includes('swarm-coordinator-status'), false);

  // Tree root switches label and includes transcript button when work session exists
  const hierSwarm = makeSwarm({
    coordinatorWorkConversationId: 'swc:sw-coord',
    coordinatorStatus: 'working',
    members: [
      { ...makeSwarm().members[0]!, name: 'lead', state: 'working' },
      { ...makeSwarm().members[0]!, name: 'sub', parentName: 'lead', depth: 2, state: 'waiting' },
    ],
  });
  const hierTree = renderElement(h(SwarmMembersTab, { swarm: hierSwarm, availableModels: [] }));
  try {
    const treeBtn = hierTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-members-view-tree');
    renderer.act(() => {
      treeBtn.props.onClick();
    });
    const rootNode = hierTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-coordinator-root');
    assert.ok(nodeText(rootNode).includes('协调者 · 独立工作会话'));
    assert.ok(rootNode.find((n: any) => n.props?.['data-testid'] === 'swarm-coordinator-transcript-btn'));
  } finally {
    hierTree.unmount();
  }

  // Strip standalone with undefined status does not fabricate a status pill
  const noStatusStrip = await renderUi(
    h(SwarmCoordinatorStrip, {
      coordinator: { coordinatorWorkConversationId: 'swc:1' },
      variant: 'strip',
      onOpenTranscript: () => {},
    }),
  );
  assert.equal(noStatusStrip.includes('swarm-coordinator-status'), false);
  assert.ok(noStatusStrip.includes('swarm-coordinator-transcript-btn'));

  // Non-active swarm masks stale coordinator failure state in SwarmCoordinatorStrip
  for (const status of ['paused', 'closing', 'completed', 'cancelled'] as const) {
    const maskedStrip = await renderUi(
      h(SwarmCoordinatorStrip, {
        coordinator: {
          status,
          coordinatorWorkConversationId: 'swc:1',
          coordinatorStatus: 'failed',
          coordinatorLastError: 'stale 429',
        },
        variant: 'strip',
        onOpenTranscript: () => {},
      }),
    );
    assert.equal(maskedStrip.includes('协调者失败'), false, `strip should hide failure when ${status}`);
    assert.equal(maskedStrip.includes('swarm-coordinator-error'), false, `strip should hide error when ${status}`);
    assert.equal(maskedStrip.includes('stale 429'), false, `strip should hide stale error text when ${status}`);
    assert.ok(maskedStrip.includes('待命'), `strip should show idle when ${status}`);
  }
});

test('SwarmProgressTab shows coordinator status, failure alert, and transcript link on live and terminal swarms', async () => {
  const failedLive = makeSwarm({
    members: [],
    coordinatorWorkConversationId: 'swc:sw-coord',
    coordinatorStatus: 'failed',
    coordinatorLastError: 'timeout contacting model',
    coordinatorWakeCount: 2,
    coordinatorLastDeliveredSeq: 7,
  });
  const liveHtml = await renderUi(h(SwarmProgressTab, { swarm: failedLive, messages: [] }));
  assert.ok(liveHtml.includes('data-testid="swarm-overview-live"'));
  assert.ok(liveHtml.includes('border-amber-500/30'));
  assert.ok(liveHtml.includes('timeout contacting model'));
  assert.ok(liveHtml.includes('协调者记录 →'));
  // Coordinator stats moved inside default-collapsed Run Details.
  assert.equal(liveHtml.includes('唤醒 2 · 已投递 #7'), false);
  const liveExpanded = renderElement(h(SwarmProgressTab, { swarm: failedLive, messages: [] }));
  try {
    const toggle = liveExpanded.root.find((n: any) => n.props?.['data-testid'] === 'swarm-run-details-toggle');
    await renderer.act(async () => {
      toggle.props.onClick();
    });
    assert.ok(liveExpanded.json().includes('唤醒 2 · 已投递 #7'));
  } finally {
    liveExpanded.unmount();
  }

  const doneHtml = await renderUi(
    h(SwarmProgressTab, {
      swarm: makeSwarm({
        status: 'completed',
        closedAt: 1_700_000_060_000,
        overview: { closeSummary: '全部完成', groups: [], updatedAt: 1_700_000_060_000 },
        coordinatorWorkConversationId: 'swc:sw-coord',
        coordinatorStatus: 'idle',
      }),
      messages: [],
    }),
  );
  assert.ok(doneHtml.includes('data-testid="swarm-overview-conclusion"'));
  assert.ok(doneHtml.includes('协调者记录 →'));

  const legacyHtml = await renderUi(h(SwarmProgressTab, { swarm: makeSwarm({}), messages: [] }));
  assert.equal(legacyHtml.includes('swarm-progress-coordinator-transcript'), false);

  // Non-active swarms suppress stale coordinator failure banner and error text
  for (const status of ['paused', 'closing', 'completed', 'cancelled'] as const) {
    const maskedHtml = await renderUi(
      h(SwarmProgressTab, {
        swarm: makeSwarm({
          status,
          closedAt: status === 'completed' || status === 'cancelled' ? 1_700_000_060_000 : undefined,
          coordinatorWorkConversationId: 'swc:sw-coord',
          coordinatorStatus: 'failed',
          coordinatorLastError: 'stale timeout',
        }),
        messages: [],
      }),
    );
    assert.equal(maskedHtml.includes('协调者失败'), false, `progress should hide failure when ${status}`);
    assert.equal(maskedHtml.includes('stale timeout'), false, `progress should hide stale error when ${status}`);
    assert.ok(maskedHtml.includes('待命'), `progress should show idle when ${status}`);
  }
});

test('SwarmCard surfaces coordinator failure badge and error text', async () => {
  const swarm = makeSwarm({
    coordinatorWorkConversationId: 'swc:sw-coord',
    coordinatorStatus: 'failed',
    coordinatorLastError: 'upstream 503',
  });
  swarmStore.applySwarmEvent({
    botId: 'bot-1',
    conversationId: 'dm-1',
    swarmId: 'sw-coord',
    kind: 'updated',
    swarm,
  });
  const cardTree = renderElement(
    h(SwarmCard, {
      entry: {
        id: '10',
        conversationId: 'dm-1',
        kind: 'app.swarm-card',
        role: 'swarm-card',
        text: '',
        ts: 1_700_000_000_000,
        seq: 10,
        swarmCard: { swarmId: 'sw-coord', botId: 'bot-1', title: 'UI 评审', goal: '完成 Phase 3', at: 1_700_000_000_000 },
      },
    }),
  );
  try {
    const errNode = cardTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-coordinator-error');
    assert.ok(nodeText(errNode).includes('upstream 503'));
  } finally {
    cardTree.unmount();
  }

  let ts = 1_700_000_030_000;
  for (const status of ['paused', 'closing', 'completed', 'cancelled'] as const) {
    ts += 1000;
    swarmStore.applySwarmEvent({
      botId: 'bot-1',
      conversationId: 'dm-1',
      swarmId: 'sw-coord',
      kind: 'updated',
      swarm: makeSwarm({
        status,
        updatedAt: ts,
        coordinatorWorkConversationId: 'swc:sw-coord',
        coordinatorStatus: 'failed',
        coordinatorLastError: 'stale 503',
      }),
    });
    const maskedTree = renderElement(
      h(SwarmCard, {
        entry: {
          id: '10',
          conversationId: 'dm-1',
          kind: 'app.swarm-card',
          role: 'swarm-card',
          text: '',
          ts: 1_700_000_000_000,
          seq: 10,
          swarmCard: { swarmId: 'sw-coord', botId: 'bot-1', title: 'UI 评审', goal: '完成 Phase 3', at: 1_700_000_000_000 },
        },
      }),
    );
    try {
      const errNodes = maskedTree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-card-coordinator-error');
      assert.equal(errNodes.length, 0, `card should hide coordinator error when ${status}`);
    } finally {
      maskedTree.unmount();
    }
  }
});

test('SwarmNoticeRow handles paused, closed, coordinator_failed, and resume action; ChatEntryRow keeps plain notes', async () => {
  const calls: Array<{ url: string; body?: string }> = [];
  const pausedSwarm = makeSwarm({ status: 'paused', pauseReason: 'coordinator_paused', coordinatorWorkConversationId: 'swc:sw-coord' });
  mockFetchSwarm(pausedSwarm, (url, init) => calls.push({ url, body: init?.body ? String(init.body) : undefined }));
  swarmStore.applySwarmEvent({
    botId: 'bot-1',
    conversationId: 'dm-1',
    swarmId: 'sw-coord',
    kind: 'updated',
    swarm: pausedSwarm,
  });

  // Paused notice renders reason + view + transcript + inline resume/close
  const pausedEntry = {
    id: '20',
    conversationId: 'dm-1',
    kind: 'app.note',
    role: 'note',
    text: 'fallback text',
    ts: 1_700_000_000_000,
    seq: 20,
    swarmNotice: {
      swarmId: 'sw-coord',
      event: 'paused',
      pauseReason: '请确认接口兼容策略',
      hasWorkSession: true,
      at: 1_700_000_000_000,
    },
  };
  const pausedTree = renderElement(h(SwarmNoticeRow, { entry: pausedEntry }));
  try {
    const text = pausedTree.json();
    assert.ok(text.includes('已由协调者暂停'));
    assert.ok(text.includes('请确认接口兼容策略'));
    assert.ok(pausedTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-open-btn'));
    assert.ok(pausedTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-transcript-btn'));
    assert.ok(pausedTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-close-btn'));

    const resumeBtn = pausedTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-resume-btn');
    await renderer.act(async () => {
      resumeBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 10));
    });
    const resumeCall = calls.find((c) => c.url.includes('/api/swarms/sw-coord/resume'));
    assert.ok(resumeCall);
    assert.deepEqual(JSON.parse(resumeCall!.body!), { resetBudget: true });
  } finally {
    pausedTree.unmount();
  }

  // Closed completed notice with long summary expands/collapses
  const longSummary = '已完成全部改动。'.repeat(40);
  const closedHtml = await renderUi(
    h(SwarmNoticeRow, {
      entry: {
        ...pausedEntry,
        id: '21',
        swarmNotice: {
          swarmId: 'sw-coord',
          event: 'closed',
          outcome: 'completed',
          summary: longSummary,
          hasWorkSession: true,
        },
      },
    }),
  );
  assert.ok(closedHtml.includes('已完成'));
  assert.ok(closedHtml.includes('展开摘要'));
  assert.ok(closedHtml.includes('查看结论'));
  assert.ok(closedHtml.includes('协调者记录'));

  // Coordinator failed without work session shows only View Swarm
  const failedNoWorkHtml = await renderUi(
    h(SwarmNoticeRow, {
      entry: {
        ...pausedEntry,
        id: '22',
        swarmNotice: {
          swarmId: 'sw-legacy',
          event: 'coordinator_failed',
          summary: 'model timeout',
          hasWorkSession: false,
        },
      },
    }),
  );
  assert.ok(failedNoWorkHtml.includes('协调者唤醒失败'));
  assert.ok(failedNoWorkHtml.includes('model timeout'));
  assert.equal(failedNoWorkHtml.includes('swarm-notice-transcript-btn'), false);

  // ChatEntryRow does NOT collapse swarmNotice even when collapsedIntoPrev is true
  const noticeRowHtml = await renderUi(
    h(ChatEntryRow, {
      entry: pausedEntry,
      rowKey: 'note-20',
      index: 1,
      hidden: false,
      collapsedIntoPrev: true,
      showTurnHeader: false,
      turnStreaming: false,
      hideBubbleHeader: false,
      thinkingFolded: false,
      activeBot: { id: 'bot-1', name: 'Bot' },
      allBots: [],
      showThinking: false,
      showTools: false,
      workCardExpanded: false,
      reportExpanded: false,
      onToggleWorkCard: () => {},
      onToggleReport: () => {},
      onSelectBot: () => {},
      onAnswerDecision: () => {},
    }),
  );
  assert.ok(noticeRowHtml.includes('data-swarm-notice="paused"'));

  // Plain app.note without swarmNotice still renders SystemNoteRow
  const plainRowHtml = await renderUi(
    h(ChatEntryRow, {
      entry: {
        id: '23',
        conversationId: 'dm-1',
        kind: 'app.note',
        role: 'note',
        text: '这是一条普通提示',
        ts: 1_700_000_000_000,
        seq: 23,
      },
      rowKey: 'note-23',
      index: 2,
      hidden: false,
      collapsedIntoPrev: false,
      showTurnHeader: false,
      turnStreaming: false,
      hideBubbleHeader: false,
      thinkingFolded: false,
      activeBot: { id: 'bot-1', name: 'Bot' },
      allBots: [],
      showThinking: false,
      showTools: false,
      workCardExpanded: false,
      reportExpanded: false,
      onToggleWorkCard: () => {},
      onToggleReport: () => {},
      onSelectBot: () => {},
      onAnswerDecision: () => {},
    }),
  );
  assert.ok(plainRowHtml.includes('data-thread-note=""'));
  assert.ok(plainRowHtml.includes('这是一条普通提示'));
});


function installDialogStubs() {
  const restoreDom = installMinimalDom();
  const globals = globalThis as Record<string, any>;
  const origGetComputedStyle = globals.getComputedStyle;
  const origMutationObserver = globals.MutationObserver;
  const origNodeFilter = globals.NodeFilter;
  globals.getComputedStyle = () => ({
    animationName: 'none',
    paddingRight: '0px',
    paddingLeft: '0px',
    paddingTop: '0px',
    paddingBottom: '0px',
    overflow: 'visible',
    overflowX: 'visible',
    overflowY: 'visible',
  });
  globals.MutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  globals.NodeFilter = { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3, FILTER_REJECT: 2 };
  const origCE = globals.document.createElement;
  globals.document.createElement = (...a: any[]) => ({
    ...origCE(...a),
    remove() {},
    ownerDocument: globals.document,
    children: [],
    parentNode: globals.document.body,
    contains: () => false,
  });
  globals.document.dispatchEvent = () => true;
  globals.document.createTreeWalker = () => ({ nextNode: () => null });
  globals.document.body.insertAdjacentElement = () => {};
  globals.document.body.contains = () => true;
  globals.document.body.ownerDocument = globals.document;
  globals.document.body.children = [];
  globals.document.head.ownerDocument = globals.document;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const createNodeMock = () => ({
    ownerDocument: globals.document,
    parentNode: globals.document.body,
    children: [],
    style: {},
    focus() {},
    blur() {},
    remove() {},
    contains: () => false,
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
    getClientRects: () => [],
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    scrollHeight: 0,
    scrollTop: 0,
    clientHeight: 0,
  });
  const restore = () => {
    if (origGetComputedStyle === undefined) delete globals.getComputedStyle;
    else globals.getComputedStyle = origGetComputedStyle;
    if (origMutationObserver === undefined) delete globals.MutationObserver;
    else globals.MutationObserver = origMutationObserver;
    if (origNodeFilter === undefined) delete globals.NodeFilter;
    else globals.NodeFilter = origNodeFilter;
    restoreDom();
  };
  return { createNodeMock, restore };
}

test('SwarmMemberTranscriptDialog coordinator mode renders rule, session-only labels, wake preview, and jump action', async () => {
  installSsrDialogPortal();
  const { DialogShell } = await importWeb<{ DialogShell: any }>('ui/DialogShell');
  const { createNodeMock, restore } = installDialogStubs();
  const jumped: number[] = [];
  const entries = [
    {
      id: '1',
      conversationId: 'swc:sw-coord',
      kind: 'app.swarm-wake',
      role: 'swarm-wake',
      text: 'preview',
      ts: new Date(2026, 11, 19, 10, 0, 5).getTime(),
      seq: 1,
      swarmWake: {
        swarmId: 'sw-coord',
        fromSeq: 3,
        toSeq: 5,
        count: 3,
        authors: ['dev-1', 'dev-2'],
        preview: 'dev-1 completed API split',
        at: new Date(2026, 11, 19, 10, 0, 5).getTime(),
      },
    },
    {
      id: '2',
      conversationId: 'swc:sw-coord',
      kind: 'app.chat',
      role: 'user',
      text: 'system prompt wake payload',
      ts: new Date(2026, 11, 19, 10, 0, 6).getTime(),
      seq: 2,
    },
    {
      id: '3',
      conversationId: 'swc:sw-coord',
      kind: 'app.chat',
      role: 'assistant',
      text: '已通知 dev-1 继续。',
      ts: new Date(2026, 11, 19, 10, 0, 8).getTime(),
      seq: 3,
    },
  ];
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ entries, nextCursor: null }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  let raw: any;
  let tree: any;
  try {
    await renderer.act(async () => {
      raw = (renderer.create as any)(
        h(SwarmMemberTranscriptDialog, {
          conversationId: 'swc:sw-coord',
          variant: 'coordinator',
          title: '协调者 · 会话记录',
          wakeCount: 3,
          lastDeliveredSeq: 5,
          onJumpToBoardSeq: (seq: number) => jumped.push(seq),
          onClose: () => {},
        }),
        { createNodeMock },
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    tree = { root: raw.root, unmount: () => raw.unmount() };

    const dialogEl = tree.root.find((n: any) => n.type === DialogShell);
    const titleHtml = await renderUi(dialogEl.props.title);
    const subheaderHtml = await renderUi(dialogEl.props.subheader);
    assert.ok(titleHtml.includes('协调者 · 会话记录'));
    assert.ok(titleHtml.includes('独立工作会话 · 唤醒 3 · 已投递 #5'));
    assert.ok(subheaderHtml.includes('仅展示板面自动唤醒记录'));
    assert.equal(subheaderHtml.includes('swarm-transcript-coordinator-status'), false);

    const fullJson = JSON.stringify(raw.toJSON());
    assert.ok(fullJson.includes('系统投递'));
    assert.ok(fullJson.includes('协调者（仅本会话）'));
    assert.ok(fullJson.includes('12/19 10:00:05'));

    const wakeBtn = tree.root.find((n: any) => n.type === 'button' && n.props?.['aria-expanded'] === false);
    await renderer.act(async () => {
      wakeBtn.props.onClick();
    });
    assert.ok(JSON.stringify(raw.toJSON()).includes('dev-1 completed API split'));
    const jumpBtn = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-transcript-wake-jump');
    await renderer.act(async () => {
      jumpBtn.props.onClick();
    });
    assert.deepEqual(jumped, [5]);
  } finally {
    if (tree) await renderer.act(async () => { tree.unmount(); });
    restore();
  }
});

test('SwarmMemberTranscriptDialog member mode preserves 回复/输入/stats labels and state pill', async () => {
  installSsrDialogPortal();
  const { DialogShell } = await importWeb<{ DialogShell: any }>('ui/DialogShell');
  const { createNodeMock, restore } = installDialogStubs();
  const memberEntries = [
    { id: '1', conversationId: 'sw:sw-coord:dev-1', kind: 'app.chat', role: 'user', text: 'do task', ts: Date.now(), seq: 1 },
    { id: '2', conversationId: 'sw:sw-coord:dev-1', kind: 'app.chat', role: 'assistant', text: 'done task', ts: Date.now(), seq: 2 },
  ];
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ entries: memberEntries, nextCursor: null }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  let raw: any;
  let tree: any;
  try {
    await renderer.act(async () => {
      raw = (renderer.create as any)(
        h(SwarmMemberTranscriptDialog, { member: makeSwarm().members[0], onClose: () => {} }),
        { createNodeMock },
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    tree = { root: raw.root, unmount: () => raw.unmount() };
    const dialogEl = tree.root.find((n: any) => n.type === DialogShell);
    const titleHtml = await renderUi(dialogEl.props.title);
    const subheaderHtml = await renderUi(dialogEl.props.subheader);
    assert.ok(titleHtml.includes('dev-1 · 会话记录'));
    assert.ok(titleHtml.includes('唤醒 2 · 已读 #10'));
    assert.ok(subheaderHtml.includes('待命'));
    assert.equal(subheaderHtml.includes('swarm-transcript-rule'), false);

    const fullJson = JSON.stringify(raw.toJSON());
    assert.ok(fullJson.includes('输入'));
    assert.ok(fullJson.includes('回复'));
    assert.equal(fullJson.includes('协调者（仅本会话）'), false);
  } finally {
    if (tree) await renderer.act(async () => { tree.unmount(); });
    restore();
  }
});

test('SwarmBoardTab links coordinator author label only when work session exists; store helpers manage transcript and locate state', async () => {
  const msg = {
    swarmId: 'sw-coord',
    seq: 1,
    author: 'coordinator',
    kind: 'brief',
    mentions: ['dev-1'],
    urgent: false,
    body: '开工',
    createdAt: 1_700_000_000_000,
  };
  const withWork = await renderUi(
    h(SwarmBoardTab, { swarm: makeSwarm({ coordinatorWorkConversationId: 'swc:sw-coord' }), messages: [msg] }),
  );
  assert.ok(withWork.includes('data-testid="swarm-board-coordinator-link"'));

  const withoutWork = await renderUi(h(SwarmBoardTab, { swarm: makeSwarm({}), messages: [msg] }));
  assert.equal(withoutWork.includes('swarm-board-coordinator-link'), false);

  mockFetchSwarm(makeSwarm({ coordinatorWorkConversationId: 'swc:sw-coord' }));
  swarmStore.openCoordinatorTranscript('sw-coord');
  assert.equal(swarmStore.getSwarmState().coordinatorTranscriptSwarmId, 'sw-coord');

  swarmStore.openSwarmBoardAtSeq('sw-coord', 42);
  const st = swarmStore.getSwarmState();
  assert.equal(st.coordinatorTranscriptSwarmId, null);
  assert.equal(st.activeDrawerSwarmId, 'sw-coord');
  assert.equal(st.activeDrawerTab, 'board');
  assert.deepEqual(st.pendingBoardLocate, { swarmId: 'sw-coord', seq: 42 });

  swarmStore.closeSwarmDrawer();
  assert.equal(swarmStore.getSwarmState().pendingBoardLocate, null);
});

test('WorkProgressEntryRow renders swcoord decision card without misleading task labels and passes swcoord workId', async () => {
  let answeredWorkId = '';
  const entry = {
    id: 'dec-1',
    conversationId: 'dm-1',
    kind: 'app.work-progress',
    role: 'work-progress',
    progressKind: 'decision',
    workId: 'swcoord:sw-coord',
    text: '是否继续合并？',
    options: [
      { id: 'yes', label: '继续' },
      { id: 'no', label: '暂停' },
    ],
    ts: 1_700_000_000_000,
    seq: 99,
  };
  const html = await renderUi(
    h(WorkProgressEntryRow, {
      entry,
      showTools: false,
      onAnswerDecision: (w: string) => {
        answeredWorkId = w;
      },
    }),
  );
  assert.ok(html.includes('是否继续合并？'));
  assert.equal(html.includes('工单'), false);
  assert.equal(html.includes('任务'), false);

  const tree = renderElement(
    h(WorkProgressEntryRow, {
      entry,
      showTools: false,
      onAnswerDecision: (w: string) => {
        answeredWorkId = w;
      },
    }),
  );
  try {
    const yesBtn = tree.root.find((n: any) => n.type === 'button' && nodeText(n).includes('继续'));
    yesBtn.props.onClick();
    assert.equal(answeredWorkId, 'swcoord:sw-coord');
  } finally {
    tree.unmount();
  }
});


test('SwarmNoticeRow prefers live hasWorkSession, falls back unknown events to SystemNoteRow, and confirms inline close', async () => {
  const calls: Array<{ url: string; body?: string }> = [];
  const baseEntry = {
    id: '30',
    conversationId: 'dm-1',
    kind: 'app.note',
    role: 'note',
    text: 'fallback text',
    ts: 1_700_000_000_000,
    seq: 30,
  };

  // 1) Cold history (no live swarm) falls back to notice.hasWorkSession = true
  const coldHtml = await renderUi(
    h(SwarmNoticeRow, {
      entry: {
        ...baseEntry,
        swarmNotice: { swarmId: 'sw-cold', event: 'coordinator_failed', summary: 'lost', hasWorkSession: true },
      },
    }),
  );
  assert.ok(coldHtml.includes('swarm-notice-transcript-btn'));

  // 2) Live swarm loaded WITHOUT coordinatorWorkConversationId overrides stale notice.hasWorkSession = true
  const clearedSwarm = makeSwarm({ id: 'sw-cleared', coordinatorWorkConversationId: '' });
  mockFetchSwarm(clearedSwarm);
  await swarmStore.fetchSwarmDetail('sw-cleared');
  const liveOverridesTree = renderElement(
    h(SwarmNoticeRow, {
      entry: {
        ...baseEntry,
        swarmNotice: { swarmId: 'sw-cleared', event: 'coordinator_failed', summary: 'lost', hasWorkSession: true },
      },
    }),
  );
  try {
    assert.equal(liveOverridesTree.json().includes('swarm-notice-transcript-btn'), false);
    assert.ok(liveOverridesTree.json().includes('swarm-notice-open-btn'));
  } finally {
    liveOverridesTree.unmount();
  }

  // 3) Unknown event falls back to SystemNoteRow instead of coordinator_failed styling
  const unknownHtml = await renderUi(
    h(SwarmNoticeRow, {
      entry: {
        ...baseEntry,
        text: '未来通知类型',
        swarmNotice: { swarmId: 'sw-coord', event: 'future_event' as any, summary: 'x' },
      },
    }),
  );
  assert.ok(unknownHtml.includes('data-thread-note=""'));
  assert.ok(unknownHtml.includes('未来通知类型'));
  assert.equal(unknownHtml.includes('协调者唤醒失败'), false);

  // 4) Inline close confirmation: cancel -> no close call; confirm cancel -> cancelled; confirm complete -> completed
  const pausedSwarm = makeSwarm({ id: 'sw-inline-close', status: 'paused', pauseReason: 'coordinator_paused' });
  mockFetchSwarm(pausedSwarm, (url, init) => {
    calls.push({ url, body: init?.body ? String(init.body) : undefined });
  });
  swarmStore.applySwarmEvent({
    botId: 'bot-1',
    conversationId: 'dm-1',
    swarmId: 'sw-inline-close',
    kind: 'updated',
    swarm: pausedSwarm,
  });
  const pausedEntry = {
    ...baseEntry,
    swarmNotice: { swarmId: 'sw-inline-close', event: 'paused', pauseReason: 'coordinator_paused' },
  };

  const tree1 = renderElement(h(SwarmNoticeRow, { entry: pausedEntry }));
  try {
    await renderer.act(async () => {
      tree1.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-close-btn').props.onClick();
    });
    const cancelBtn = tree1.root.find((n: any) => n.type === 'button' && nodeText(n) === '返回');
    await renderer.act(async () => {
      cancelBtn.props.onClick();
    });
    assert.equal(calls.some((c) => c.url.includes('/close')), false, '取消二次确认不应调 close');

    await renderer.act(async () => {
      tree1.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-close-btn').props.onClick();
    });
    await renderer.act(async () => {
      tree1.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-confirm-cancel').props.onClick();
      await new Promise((r) => setTimeout(r, 10));
    });
    const cancelClose = calls.find((c) => c.url.includes('/api/swarms/sw-inline-close/close'));
    assert.ok(cancelClose);
    assert.deepEqual(JSON.parse(cancelClose!.body!), { outcome: 'cancelled' });
  } finally {
    tree1.unmount();
  }

  calls.length = 0;
  const tree2 = renderElement(h(SwarmNoticeRow, { entry: pausedEntry }));
  try {
    await renderer.act(async () => {
      tree2.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-close-btn').props.onClick();
    });
    await renderer.act(async () => {
      tree2.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-confirm-complete').props.onClick();
      await new Promise((r) => setTimeout(r, 10));
    });
    const completeClose = calls.find((c) => c.url.includes('/api/swarms/sw-inline-close/close'));
    assert.ok(completeClose);
    assert.deepEqual(JSON.parse(completeClose!.body!), { outcome: 'completed' });
  } finally {
    tree2.unmount();
  }
});

test('SwarmCoordinatorTranscriptHost renders unavailable, error with retry, and loading states', async () => {
  installSsrDialogPortal();
  await importWeb('ui/DialogShell');
  const { createNodeMock, restore } = installDialogStubs();
  try {
    // 1) Unavailable: detail loaded without coordinatorWorkConversationId
    mockFetchSwarm(makeSwarm({ id: 'sw-no-work', coordinatorWorkConversationId: '' }));
    await swarmStore.fetchSwarmDetail('sw-no-work');
    swarmStore.openCoordinatorTranscript('sw-no-work');
    const unavailableTree = renderElement(h(SwarmCoordinatorTranscriptHost), { createNodeMock });
    try {
      assert.ok(unavailableTree.json().includes('该 Swarm 未启用协调者独立工作会话'));
    } finally {
      unavailableTree.unmount();
    }

    // 2) Detail error with retry triggers fetch
    let detailCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/swarms/sw-err')) {
        detailCalls += 1;
        return new Response(JSON.stringify({ error: 'boom 500' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    swarmStore.resetSwarmStoreForTest();
    swarmStore.openCoordinatorTranscript('sw-err');
    await new Promise((r) => setTimeout(r, 15));
    const errTree = renderElement(h(SwarmCoordinatorTranscriptHost), { createNodeMock });
    try {
      assert.ok(errTree.json().includes('boom 500'));
      const beforeRetry = detailCalls;
      const retryBtn = errTree.root.find((n: any) => n.type === 'button' && nodeText(n).includes('重试'));
      await renderer.act(async () => {
        retryBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 15));
      });
      assert.equal(detailCalls, beforeRetry + 1);
    } finally {
      errTree.unmount();
    }

    // 3) Loading: fetch pending, no detail, no error
    globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
    swarmStore.resetSwarmStoreForTest();
    swarmStore.openCoordinatorTranscript('sw-loading');
    const loadingTree = renderElement(h(SwarmCoordinatorTranscriptHost), { createNodeMock });
    try {
      assert.ok(loadingTree.json().includes('正在加载协调者信息'));
    } finally {
      loadingTree.unmount();
    }
  } finally {
    restore();
  }
});

test('pendingBoardLocate clears across swarms in both openSwarmDrawer and SwarmBoardTab effect', async () => {
  mockFetchSwarm(makeSwarm({ id: 'sw-a' }));
  swarmStore.openSwarmBoardAtSeq('sw-a', 42);
  assert.deepEqual(swarmStore.getSwarmState().pendingBoardLocate, { swarmId: 'sw-a', seq: 42 });

  // openSwarmDrawer to a different swarm clears stale pendingBoardLocate
  swarmStore.openSwarmDrawer('sw-b', 'progress');
  assert.equal(swarmStore.getSwarmState().pendingBoardLocate, null);

  // SwarmBoardTab effect also actively clears mismatched pendingBoardLocate
  swarmStore.openSwarmBoardAtSeq('sw-other', 9);
  assert.deepEqual(swarmStore.getSwarmState().pendingBoardLocate, { swarmId: 'sw-other', seq: 9 });
  const boardTree = renderElement(
    h(SwarmBoardTab, { swarm: makeSwarm({ id: 'sw-coord' }), messages: [] }),
  );
  try {
    await renderer.act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(swarmStore.getSwarmState().pendingBoardLocate, null);
  } finally {
    boardTree.unmount();
  }
});

test('ChatAreaModals reset dialog lets user choose pause vs cancel when Swarm is active/paused, and useThreadActions sends swarmAction', async () => {
  installSsrDialogPortal();
  const { ChatAreaModals } = await importWeb<{
    ChatAreaModals: (props: Record<string, unknown>) => unknown;
  }>('features/chat/area/ChatAreaModals');
  const { useThreadActions } = await importWeb<{
    useThreadActions: (params: {
      activeBotId: string | null;
      conversationId: string | null;
      loadTopics: () => Promise<void>;
    }) => {
      handleResetThread: (options?: { swarmAction?: 'pause' | 'cancel' }) => Promise<void>;
    };
  }>('app/useThreadActions');
  const { createNodeMock, restore } = installDialogStubs();

  const baseProps = {
    activeBot: null,
    allBots: [],
    botById: () => undefined,
    conversationId: null,
    display: { showTools: false, showThinking: false },
    preview: {
      currentHandoffTask: null,
      openTopic: null,
      openTopicNextId: null,
      onCloseTopic: () => {},
      queueItem: null,
      onCloseQueueItem: () => {},
      botMessage: null,
      onCloseBotMessage: () => {},
      compaction: null,
      onCloseCompaction: () => {},
    },
    schedule: {
      modalOpen: false,
      onModalOpenChange: () => {},
      editing: null,
      runsSchedule: null,
      runsRunId: null,
      onCloseRuns: () => {},
    },
    session: {
      stopAllConversationId: '',
      confirmResetOpen: true,
      resetHasActiveSwarm: true,
      resetCanCancelSwarm: true,
      resetSwarmAction: 'pause' as const,
      onResetSwarmActionChange: () => {},
      onConfirmResetOpenChange: () => {},
      resetError: '',
      onClearResetError: () => {},
      resetting: false,
      onConfirmReset: async () => {},
      stopAllOpen: false,
      onStopAllOpenChange: () => {},
    },
    lightbox: {
      active: null,
      images: [],
      onIndexChange: () => {},
    },
    onSelectBot: () => {},
  };

  let pickedAction = '';
  let tree: any;
  try {
    await renderer.act(async () => {
      tree = (renderer.create as any)(
        h(ChatAreaModals, {
          ...baseProps,
          session: {
            ...baseProps.session,
            onResetSwarmActionChange: (action: string) => {
              pickedAction = action;
            },
          },
        }),
        { createNodeMock },
      );
    });
    const text = JSON.stringify(tree.toJSON());
    assert.ok(text.includes('开启新话题时如何处理'));
    const pauseRadio = tree.root.find((n: any) => n.props?.['data-testid'] === 'reset-swarm-action-pause');
    const cancelRadio = tree.root.find((n: any) => n.props?.['data-testid'] === 'reset-swarm-action-cancel');
    assert.equal(pauseRadio.props.checked, true);
    assert.equal(cancelRadio.props.checked, false);
    cancelRadio.props.onChange();
    assert.equal(pickedAction, 'cancel');

    // Closing-only swarm falls back to static warning without radio options.
    await renderer.act(async () => {
      tree.update(
        h(ChatAreaModals, {
          ...baseProps,
          session: { ...baseProps.session, resetCanCancelSwarm: false },
        }),
      );
    });
    assert.ok(JSON.stringify(tree.toJSON()).includes('开启新话题会先暂停该 Swarm'));
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'reset-swarm-action-cancel').length, 0);
  } finally {
    if (tree) await renderer.act(async () => tree.unmount());
    restore();
  }

  // Verify useThreadActions forwards swarmAction only when provided.
  const resetBodies: unknown[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/reset')) {
      resetBodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  let handleReset!: (options?: { swarmAction?: 'pause' | 'cancel' }) => Promise<void>;
  const Harness = () => {
    handleReset = useThreadActions({
      activeBotId: 'bot-1',
      conversationId: 'dm-1',
      loadTopics: async () => {},
    }).handleResetThread;
    return null;
  };
  const hTree = renderElement(h(Harness));
  try {
    await handleReset();
    await handleReset({ swarmAction: 'cancel' });
    assert.deepEqual(resetBodies, [{}, { swarmAction: 'cancel' }]);
  } finally {
    hTree.unmount();
  }
});

test('Followup Commit 2: stalled notice, coordinator_failed/stalled retry buttons, SwarmCard retry, and SwarmCoordinatorStrip retry', async () => {
  const retryUrls: string[] = [];
  const activeFailedSwarm = makeSwarm({
    id: 'sw-retry-ui',
    status: 'active',
    coordinatorWorkConversationId: 'swc:sw-retry-ui',
    coordinatorStatus: 'failed',
    coordinatorLastError: 'model timeout',
    coordinatorWakeCount: 3,
    coordinatorLastDeliveredSeq: 12,
  });
  swarmStore.resetSwarmStoreForTest();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/coordinator/retry') && init?.method === 'POST') {
      retryUrls.push(url);
      return new Response(JSON.stringify({ ok: true, message: 'ok', swarm: activeFailedSwarm }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(activeFailedSwarm), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  await swarmStore.fetchSwarmDetail('sw-retry-ui');

  // 1) SwarmNoticeRow stalled notice renders warning + Retry wake button when active.
  const stalledTree = renderElement(
    h(SwarmNoticeRow, {
      entry: {
        id: '91',
        seq: 91,
        role: 'note',
        text: 'stalled fallback',
        ts: Date.now(),
        swarmNotice: {
          swarmId: 'sw-retry-ui',
          event: 'stalled',
          summary: '已连续约 30 分钟无真实进展',
          hasWorkSession: true,
        },
      },
    }),
  );
  try {
    assert.ok(stalledTree.json().includes('疑似停滞'));
    assert.ok(stalledTree.json().includes('已连续约 30 分钟无真实进展'));
    const retryBtn = stalledTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-retry-btn');
    await renderer.act(async () => {
      retryBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.ok(retryUrls.some((u) => u.includes('/api/swarms/sw-retry-ui/coordinator/retry')));
  } finally {
    stalledTree.unmount();
  }

  // 2) SwarmCard failed banner renders Retry wake button when active.
  const cardTree = renderElement(
    h(SwarmCard, {
      entry: {
        id: '92',
        seq: 92,
        role: 'swarm-card',
        text: '',
        ts: Date.now(),
        swarmCard: { swarmId: 'sw-retry-ui', botId: 'bot-1', title: 'Retry', goal: 'retry', at: Date.now() },
      },
    }),
  );
  try {
    const btn = cardTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-retry-coordinator-btn');
    assert.ok(btn);
    await renderer.act(async () => {
      btn.props.onClick();
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(retryUrls.length >= 2, true);
  } finally {
    cardTree.unmount();
  }

  // 3) SwarmCoordinatorStrip renders Retry wake button only when active + failed + onRetry provided.
  let stripRetried = 0;
  const stripTree = renderElement(
    h(SwarmCoordinatorStrip, {
      coordinator: activeFailedSwarm,
      variant: 'strip',
      onOpenTranscript: () => {},
      onRetry: () => {
        stripRetried += 1;
      },
    }),
  );
  try {
    const stripBtn = stripTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-coordinator-retry-btn');
    renderer.act(() => stripBtn.props.onClick());
    assert.equal(stripRetried, 1);
  } finally {
    stripTree.unmount();
  }

  // T3 + C6: negative cases for SwarmNoticeRow, SwarmCard, SwarmCoordinatorStrip, and C7 SwarmProgressTab.
  const activeIdleSwarm = makeSwarm({
    id: 'sw-retry-idle',
    status: 'active',
    coordinatorWorkConversationId: 'swc:sw-retry-idle',
    coordinatorStatus: 'idle',
  });
  const pausedFailedSwarm = makeSwarm({
    id: 'sw-retry-paused',
    status: 'paused',
    coordinatorWorkConversationId: 'swc:sw-retry-paused',
    coordinatorStatus: 'failed',
    coordinatorLastError: 'old error',
  });
  let failRetry400 = false;
  const t3Urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/coordinator/retry') && init?.method === 'POST') {
      t3Urls.push(url);
      if (failRetry400) {
        return new Response(JSON.stringify({ error: 'deadline reached' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, message: 'ok', swarm: activeFailedSwarm }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('sw-retry-idle')) return new Response(JSON.stringify(activeIdleSwarm), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('sw-retry-paused')) return new Response(JSON.stringify(pausedFailedSwarm), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(activeFailedSwarm), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  await swarmStore.fetchSwarmDetail('sw-retry-idle');
  await swarmStore.fetchSwarmDetail('sw-retry-paused');

  // C6: coordinator_failed hides retry when coordinator recovered (idle) or swarm is paused.
  const recoveredNotice = renderElement(
    h(SwarmNoticeRow, {
      entry: {
        id: '93',
        seq: 93,
        role: 'note',
        text: 'old fail',
        ts: Date.now(),
        swarmNotice: { swarmId: 'sw-retry-idle', event: 'coordinator_failed', summary: 'old fail', hasWorkSession: true },
      },
    }),
  );
  try {
    assert.equal(recoveredNotice.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-notice-retry-btn').length, 0);
  } finally {
    recoveredNotice.unmount();
  }

  const pausedNotice = renderElement(
    h(SwarmNoticeRow, {
      entry: {
        id: '94',
        seq: 94,
        role: 'note',
        text: 'stalled',
        ts: Date.now(),
        swarmNotice: { swarmId: 'sw-retry-paused', event: 'stalled', summary: 'stalled', hasWorkSession: true },
      },
    }),
  );
  try {
    assert.equal(pausedNotice.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-notice-retry-btn').length, 0);
  } finally {
    pausedNotice.unmount();
  }

  // C6 + T3: coordinator_failed 400 keeps button enabled and shows error; subsequent 200 disables button.
  failRetry400 = true;
  const failNotice = renderElement(
    h(SwarmNoticeRow, {
      entry: {
        id: '95',
        seq: 95,
        role: 'note',
        text: 'fail',
        ts: Date.now(),
        swarmNotice: { swarmId: 'sw-retry-ui', event: 'coordinator_failed', summary: 'timeout', hasWorkSession: true },
      },
    }),
  );
  try {
    const btn1 = failNotice.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-retry-btn');
    await renderer.act(async () => {
      btn1.props.onClick();
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.ok(failNotice.json().includes('deadline reached'));
    assert.equal(failNotice.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-retry-btn').props.disabled, false);

    failRetry400 = false;
    await renderer.act(async () => {
      failNotice.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-retry-btn').props.onClick();
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(
      failNotice.root.find((n: any) => n.props?.['data-testid'] === 'swarm-notice-retry-btn').props.disabled,
      true,
      'notice retry button must stay disabled after success',
    );
  } finally {
    failNotice.unmount();
  }

  // T3: SwarmCard hides retry when paused/idle and displays error on 400.
  const pausedCard = renderElement(
    h(SwarmCard, {
      entry: { id: '96', seq: 96, role: 'swarm-card', text: '', ts: Date.now(), swarmCard: { swarmId: 'sw-retry-paused', botId: 'bot-1', title: 'P', goal: 'p', at: Date.now() } },
    }),
  );
  try {
    assert.equal(pausedCard.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-card-retry-coordinator-btn').length, 0);
  } finally {
    pausedCard.unmount();
  }
  failRetry400 = true;
  const errCard = renderElement(
    h(SwarmCard, {
      entry: { id: '97', seq: 97, role: 'swarm-card', text: '', ts: Date.now(), swarmCard: { swarmId: 'sw-retry-ui', botId: 'bot-1', title: 'R', goal: 'r', at: Date.now() } },
    }),
  );
  try {
    await renderer.act(async () => {
      errCard.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-retry-coordinator-btn').props.onClick();
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.ok(errCard.json().includes('deadline reached'));
  } finally {
    errCard.unmount();
  }

  // T3: SwarmCoordinatorStrip hides retry when paused, idle, or onRetry omitted.
  for (const props of [
    { coordinator: pausedFailedSwarm, variant: 'strip', onOpenTranscript: () => {}, onRetry: () => {} },
    { coordinator: activeIdleSwarm, variant: 'strip', onOpenTranscript: () => {}, onRetry: () => {} },
    { coordinator: activeFailedSwarm, variant: 'strip', onOpenTranscript: () => {} },
  ]) {
    const negStrip = renderElement(h(SwarmCoordinatorStrip, props));
    try {
      assert.equal(negStrip.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-coordinator-retry-btn').length, 0);
    } finally {
      negStrip.unmount();
    }
  }

  // C7: SwarmProgressTab shows retry button on active + failed, surfaces 400 error, hides when paused or idle.
  failRetry400 = true;
  const progressFailed = renderElement(h(SwarmProgressTab, { swarm: activeFailedSwarm, messages: [] }));
  try {
    const pBtn = progressFailed.root.find((n: any) => n.props?.['data-testid'] === 'swarm-progress-coordinator-retry-btn');
    await renderer.act(async () => {
      pBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.ok(t3Urls.length >= 3);
    assert.ok(progressFailed.json().includes('deadline reached'));
  } finally {
    progressFailed.unmount();
  }
  for (const negSwarm of [pausedFailedSwarm, activeIdleSwarm]) {
    const negProgress = renderElement(h(SwarmProgressTab, { swarm: negSwarm, messages: [] }));
    try {
      assert.equal(negProgress.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-progress-coordinator-retry-btn').length, 0);
    } finally {
      negProgress.unmount();
    }
  }
  swarmStore.resetSwarmStoreForTest();
});
