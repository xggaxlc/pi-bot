import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { h, importWeb, renderUi, webRoot, webSrcRoot } from './helpers/web.js';
import { renderElement, renderer } from './helpers/web-render.js';

const i18n = await importWeb<{ setLocalePreference: (pref: string) => string }>('lib/i18n');
const display = await importWeb<{
  extractCloseSummary: (swarm: Record<string, unknown>, messages: Record<string, unknown>[]) => string;
  parseAutoFallbackBody: (body: string) => { isAutoFallback: boolean; cleanBody: string };
  parseCloseSystemMessage: (msg: Record<string, unknown>) => { outcome: string; summary: string } | null;
  resolveMemberDisplayGroup: (member: Record<string, unknown>, status: string) => string;
  memberStopReasonKey: (member: Record<string, unknown>, status: string) => string | null;
  formatSwarmDuration: (ms: number) => string;
  buildFlowSteps: (messages: Record<string, unknown>[]) => Record<string, unknown>[];
  isOverviewSummaryRedundant: (summary: string, goal: string) => boolean;
  isLongMessageBody: (body: string) => boolean;
}>('features/swarm/swarmDisplay');

const { SwarmProgressTab } = await importWeb<{
  SwarmProgressTab: (props: { swarm: Record<string, unknown>; messages?: Record<string, unknown>[] }) => unknown;
}>('features/swarm/SwarmProgressTab');

i18n.setLocalePreference('zh-Hans');

test('swarmDisplay helpers: close summary fallback, auto fallback cleanup, durations, and redundancy', () => {
  assert.deepEqual(
    display.parseAutoFallbackBody(
      '@coordinator [自动代发] 分身 agy 本轮结束未主动发帖，以下是最终回复摘要：\n\n双方数值一致。',
    ),
    { isAutoFallback: true, cleanBody: '双方数值一致。' },
  );
  assert.deepEqual(display.parseAutoFallbackBody('正常消息正文'), {
    isAutoFallback: false,
    cleanBody: '正常消息正文',
  });
  assert.deepEqual(
    display.parseAutoFallbackBody(
      '@coordinator [自动代发] 分身 agy 本轮结束未主动发帖，以下是最终回复摘要：   ',
    ),
    { isAutoFallback: true, cleanBody: '' },
  );

  assert.deepEqual(
    display.parseCloseSystemMessage({
      author: 'system',
      kind: 'system',
      body: 'Swarm已收口完成：全部对齐。',
    }),
    { outcome: 'completed', summary: '全部对齐。' },
  );
  assert.equal(
    display.extractCloseSummary(
      { status: 'completed', overview: { summary: 'kickoff', closeSummary: 'stored final', groups: [], updatedAt: 1 } },
      [{ author: 'system', kind: 'system', body: 'Swarm已收口完成：older' }],
    ),
    'stored final',
  );
  assert.equal(
    display.extractCloseSummary(
      { status: 'completed', overview: { summary: 'kickoff', groups: [], updatedAt: 1 } },
      [{ author: 'system', kind: 'system', body: 'Swarm已收口完成：来自系统消息的结论。' }],
    ),
    '来自系统消息的结论。',
  );
  assert.equal(
    display.extractCloseSummary(
      { status: 'cancelled', overview: { summary: 'kickoff', groups: [], updatedAt: 1 } },
      [{ author: 'system', kind: 'system', body: 'Swarm已取消：需求已变更。' }],
    ),
    '需求已变更。',
  );
  assert.equal(
    display.extractCloseSummary(
      { status: 'completed', goal: 'Original goal', overview: { summary: 'Manual final summary', groups: [], updatedAt: 1 } },
      [{ author: 'system', kind: 'system', body: 'Swarm已收口完成。' }],
    ),
    'Manual final summary',
  );
  assert.equal(
    display.extractCloseSummary(
      { status: 'completed', goal: 'Original goal', overview: { summary: 'Original goal', groups: [], updatedAt: 1 } },
      [{ author: 'system', kind: 'system', body: 'Swarm已收口完成。' }],
    ),
    '',
  );
  assert.equal(
    display.extractCloseSummary(
      { status: 'active', goal: 'Original goal', overview: { summary: 'Live summary', groups: [], updatedAt: 1 } },
      [],
    ),
    '',
  );

  assert.equal(display.formatSwarmDuration(42_000), '42s');
  assert.equal(display.formatSwarmDuration(80_000), '1m 20s');
  assert.equal(display.formatSwarmDuration(3_720_000), '1h 2m');

  assert.equal(
    display.isOverviewSummaryRedundant(
      '测试 Swarm ACP 协作能力：完成只读测量并核对',
      '测试 Swarm ACP 协作能力：完成只读测量并核对',
    ),
    true,
  );
  assert.equal(display.isLongMessageBody('a\n'.repeat(11)), true);
  assert.equal(display.isLongMessageBody('short'), false);
  assert.equal(display.isLongMessageBody('a'.repeat(420)), false);
  assert.equal(display.isLongMessageBody('a'.repeat(421)), true);
  assert.equal(display.isLongMessageBody('🚀'.repeat(420)), false);
  assert.equal(display.isLongMessageBody('🚀'.repeat(421)), true);
});

test('swarmDisplay helpers: member grouping and stop reason semantics', () => {
  assert.equal(display.resolveMemberDisplayGroup({ state: 'working', error: '' }, 'active'), 'working');
  assert.equal(display.resolveMemberDisplayGroup({ state: 'stopped', error: 'timeout' }, 'active'), 'stopped');
  assert.equal(display.resolveMemberDisplayGroup({ state: 'waiting', error: '' }, 'active'), 'waiting');
  assert.equal(display.resolveMemberDisplayGroup({ state: 'killed', error: '' }, 'active'), 'killed');
  assert.equal(display.resolveMemberDisplayGroup({ state: 'stopped', error: '' }, 'completed'), 'ended');
  assert.equal(display.resolveMemberDisplayGroup({ state: 'waiting', error: '' }, 'completed'), 'ended');
  assert.equal(display.resolveMemberDisplayGroup({ state: 'stopped', error: 'boom' }, 'completed'), 'failed_terminal');
  assert.equal(display.resolveMemberDisplayGroup({ state: 'killed', error: '' }, 'completed'), 'killed_terminal');

  assert.equal(display.memberStopReasonKey({ state: 'stopped', error: '本轮执行超时，已停止。' }, 'active'), 'timeout');
  assert.equal(display.memberStopReasonKey({ state: 'stopped', error: 'Request timeout' }, 'active'), 'timeout');
  assert.equal(display.memberStopReasonKey({ state: 'stopped', error: 'Turn timed out after 120s' }, 'active'), 'timeout');
  assert.equal(display.memberStopReasonKey({ state: 'stopped', error: 'time out waiting for reply' }, 'active'), 'timeout');
  assert.equal(display.memberStopReasonKey({ state: 'stopped', error: 'Runtime out of memory' }, 'active'), 'error');
  assert.equal(display.memberStopReasonKey({ state: 'stopped', error: 'mytimeout' }, 'active'), 'error');
  assert.equal(display.memberStopReasonKey({ state: 'stopped', error: 'boom' }, 'active'), 'error');
  assert.equal(display.memberStopReasonKey({ state: 'stopped', error: '' }, 'paused'), 'paused');
  assert.equal(display.memberStopReasonKey({ state: 'stopped', error: '' }, 'active'), 'aborted');
  assert.equal(display.memberStopReasonKey({ state: 'waiting', error: '' }, 'active'), null);

  const steps = display.buildFlowSteps([
    {
      swarmId: 'sw1',
      seq: 1,
      author: 'coordinator',
      kind: 'brief',
      mentions: ['agy'],
      urgent: false,
      body: '**start**',
      createdAt: 1000,
    },
    {
      swarmId: 'sw1',
      seq: 2,
      author: 'agy',
      kind: 'update',
      mentions: ['coordinator', 'cb'],
      urgent: false,
      body: '@coordinator [自动代发] 分身 agy 本轮结束未主动发帖，以下是最终回复摘要：\n\n完成。',
      createdAt: 2000,
    },
  ]);
  assert.equal(steps[0]!.preview, 'start');
  assert.deepEqual(steps[0]!.targets, ['agy']);
  assert.equal(steps[1]!.isAutoFallback, true);
  assert.equal(steps[1]!.preview, '完成。');
  assert.deepEqual(steps[1]!.targets, ['cb']);
});

test('SwarmProgressTab renders conclusion card on completed swarm and omits 1/1 progress bar', () => {
  const tree = renderElement(
    h(SwarmProgressTab, {
      swarm: {
        id: 'sw1',
        botId: 'b1',
        coordinatorConversationId: 'c1',
        title: 'Demo',
        goal: 'Run read-only check across two ACP agents',
        envId: 'local',
        status: 'completed',
        pauseReason: '',
        maxMembers: 8,
        maxConcurrent: 4,
        maxBoardMessages: 240,
        botMessageCount: 8,
        maxAutoWakes: 80,
        autoWakeCount: 6,
        boardSeq: 10,
        createdAt: 1000,
        updatedAt: 81_000,
        closedAt: 81_000,
        overview: {
          summary: 'Run read-only check across two ACP agents',
          closeSummary: 'Both agents agreed: 573 test files.',
          groups: [{ id: 'g1', title: 'Single group', status: 'done', members: ['codebuddy', 'agy'] }],
          updatedAt: 81_000,
        },
        memberCounts: { total: 2, working: 0, waiting: 1, stopped: 1, killed: 0 },
        members: [
          {
            swarmId: 'sw1',
            name: 'codebuddy',
            botId: 'b1',
            conversationId: 'c2',
            role: 'worker',
            state: 'stopped',
            lastDeliveredSeq: 2,
            lastReadSeq: 2,
            wakeCount: 2,
            error: '',
            createdAt: 1000,
            updatedAt: 81_000,
          },
        ],
      },
      messages: [
        {
          swarmId: 'sw1',
          seq: 1,
          author: 'coordinator',
          kind: 'brief',
          mentions: ['codebuddy'],
          urgent: false,
          body: 'Measure test files',
          createdAt: 1000,
        },
      ],
    }),
  );

  try {
    const conclusion = tree.root.find((node: any) => node.props?.['data-testid'] === 'swarm-overview-conclusion');
    assert.ok(conclusion);
    const text = tree.root
      .findAll((node: any) => typeof node.children?.[0] === 'string')
      .flatMap((node: any) => node.children.filter((c: unknown) => typeof c === 'string'))
      .join(' ');
    assert.match(text, /最终结论/);
    assert.match(text, /573 test files/);
    assert.equal(/已完成\s*1\/1/.test(text), false);
    assert.match(text, /耗时 1m 20s/);
    assert.equal(text.includes('8/240'), false);
  } finally {
    tree.unmount();
  }
});

test('SwarmBoardTab hides empty user filter, strips auto-fallback prefix, and toggles to flow view', async () => {
  const { SwarmBoardTab } = await importWeb<{
    SwarmBoardTab: (props: { swarm: Record<string, unknown>; messages: Record<string, unknown>[] }) => unknown;
  }>('features/swarm/SwarmBoardTab');

  const tree = renderElement(
    h(SwarmBoardTab, {
      swarm: {
        id: 'sw1',
        botId: 'b1',
        coordinatorConversationId: 'c1',
        title: 'Demo',
        goal: 'Goal',
        envId: 'local',
        status: 'completed',
        pauseReason: '',
        maxMembers: 8,
        maxConcurrent: 4,
        maxBoardMessages: 240,
        botMessageCount: 2,
        maxAutoWakes: 80,
        autoWakeCount: 2,
        boardSeq: 3,
        createdAt: 1000,
        updatedAt: 81_000,
        closedAt: 81_000,
        memberCounts: { total: 1, working: 0, waiting: 1, stopped: 0, killed: 0 },
        members: [
          {
            swarmId: 'sw1',
            name: 'agy',
            botId: 'b1',
            conversationId: 'c2',
            role: 'worker',
            state: 'waiting',
            lastDeliveredSeq: 1,
            lastReadSeq: 1,
            wakeCount: 1,
            error: '',
            createdAt: 1000,
            updatedAt: 2000,
          },
        ],
      },
      messages: [
        {
          swarmId: 'sw1',
          seq: 1,
          author: 'coordinator',
          kind: 'brief',
          mentions: ['agy'],
          urgent: false,
          body: 'Measure files',
          createdAt: 1000,
        },
        {
          swarmId: 'sw1',
          seq: 2,
          author: 'agy',
          kind: 'update',
          mentions: ['coordinator'],
          urgent: false,
          body: '@coordinator [自动代发] 分身 agy 本轮结束未主动发帖，以下是最终回复摘要：\n\nDone measuring.',
          createdAt: 2000,
        },
        {
          swarmId: 'sw1',
          seq: 3,
          author: 'system',
          kind: 'system',
          mentions: [],
          urgent: false,
          body: 'Swarm已收口完成：573 tests verified.',
          createdAt: 3000,
        },
      ],
    }),
  );

  try {
    const allText = () =>
      tree.root
        .findAll((node: any) => typeof node.children?.[0] === 'string')
        .flatMap((node: any) => node.children.filter((c: unknown) => typeof c === 'string'))
        .join(' ');

    const chatText = allText();
    assert.match(chatText, /关键节点/);
    assert.match(chatText, /自动汇总/);
    assert.equal(chatText.includes('[自动代发]'), false);
    assert.equal(chatText.includes('Done measuring.'), true);
    assert.equal(
      tree.root.findAll((node: any) => node.type === 'button' && allButtonText(node) === '我').length,
      0,
    );

    const flowBtn = tree.root.find((node: any) => node.props?.['data-testid'] === 'swarm-board-view-flow');
    renderer.act(() => {
      flowBtn.props.onClick();
    });
    assert.ok(tree.root.find((node: any) => node.props?.['data-testid'] === 'swarm-board-flow'));
    assert.match(allText(), /573 tests verified/);
  } finally {
    tree.unmount();
  }
});

test('SwarmBoardTab: reply preview sanitizes auto-fallback, non-all filter resets on jump, highlights system/close, chips & flow empty state', async () => {
  const { SwarmBoardTab } = await importWeb<{
    SwarmBoardTab: (props: { swarm: Record<string, unknown>; messages: Record<string, unknown>[] }) => unknown;
  }>('features/swarm/SwarmBoardTab');
  const { SwarmBoardFlow } = await importWeb<{
    SwarmBoardFlow: (props: Record<string, unknown>) => unknown;
  }>('features/swarm/SwarmBoardFlow');

  const swarm = {
    id: 'sw-p2',
    botId: 'b1',
    coordinatorConversationId: 'c1',
    title: 'P2 Demo',
    goal: 'Verify reply & filter UX',
    envId: 'local',
    status: 'completed',
    pauseReason: '',
    maxMembers: 8,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 3,
    maxAutoWakes: 80,
    autoWakeCount: 2,
    boardSeq: 6,
    createdAt: 1000,
    updatedAt: 81_000,
    closedAt: 81_000,
    memberCounts: { total: 2, working: 0, waiting: 2, stopped: 0, killed: 0 },
    members: [
      {
        swarmId: 'sw-p2',
        name: 'agy',
        botId: 'b1',
        conversationId: 'c2',
        role: 'worker',
        state: 'waiting',
        lastDeliveredSeq: 1,
        lastReadSeq: 1,
        wakeCount: 1,
        error: '',
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        swarmId: 'sw-p2',
        name: 'silent-worker',
        botId: 'b1',
        conversationId: 'c3',
        role: 'verifier',
        state: 'waiting',
        lastDeliveredSeq: 0,
        lastReadSeq: 0,
        wakeCount: 0,
        error: '',
        createdAt: 1000,
        updatedAt: 2000,
      },
    ],
  };

  const longSysBody = '系统目标：' + '长'.repeat(160);
  const longRegularBody = '正文'.repeat(230);
  const messages = [
    {
      swarmId: 'sw-p2',
      seq: 1,
      author: 'system',
      kind: 'system',
      mentions: [],
      urgent: false,
      body: longSysBody,
      createdAt: 1000,
    },
    {
      swarmId: 'sw-p2',
      seq: 2,
      author: 'agy',
      kind: 'update',
      mentions: ['coordinator'],
      urgent: false,
      body: '@coordinator [自动代发] 分身 agy 本轮结束未主动发帖，以下是最终回复摘要：\n\nClean summary line.',
      createdAt: 2000,
    },
    {
      swarmId: 'sw-p2',
      seq: 3,
      author: 'coordinator',
      kind: 'verdict',
      mentions: ['agy'],
      urgent: false,
      replyToSeq: 2,
      body: 'Verified result.',
      createdAt: 3000,
    },
    {
      swarmId: 'sw-p2',
      seq: 4,
      author: 'agy',
      kind: 'update',
      mentions: ['coordinator'],
      urgent: false,
      body: '@coordinator [自动代发] 分身 agy 本轮结束未主动发帖，以下是最终回复摘要：   ',
      createdAt: 3500,
    },
    {
      swarmId: 'sw-p2',
      seq: 5,
      author: 'coordinator',
      kind: 'update',
      mentions: [],
      urgent: false,
      replyToSeq: 4,
      body: longRegularBody,
      createdAt: 4000,
    },
    {
      swarmId: 'sw-p2',
      seq: 6,
      author: 'coordinator',
      kind: 'update',
      mentions: [],
      urgent: false,
      replyToSeq: 99,
      body: 'Missing reply target test.',
      createdAt: 5000,
    },
    {
      swarmId: 'sw-p2',
      seq: 7,
      author: 'system',
      kind: 'system',
      mentions: [],
      urgent: false,
      body: 'Swarm已收口完成：All done.',
      createdAt: 6000,
    },
  ];

  const tree = renderElement(h(SwarmBoardTab, { swarm, messages }));
  try {
    const allText = () =>
      tree.root
        .findAll((node: any) => typeof node.children?.[0] === 'string')
        .flatMap((node: any) => node.children.filter((c: unknown) => typeof c === 'string'))
        .join(' ');

    // No raw auto-fallback marker anywhere (including reply previews and empty auto-fallback body).
    assert.equal(allText().includes('[自动代发]'), false);
    assert.match(allText(), /回复 agy：Clean summary line\./);
    assert.match(allText(), /回复 agy：自动汇总/);

    // Author chips include coordinator + unposted member; hide user when absent; carry aria-pressed.
    const filterButtons = tree.root.findAll((node: any) => node.type === 'button' && node.props?.['aria-pressed'] !== undefined && !String(node.props?.['data-testid'] ?? '').startsWith('swarm-board-view-'));
    const filterLabels = filterButtons.map((b: any) => allButtonText(b));
    assert.deepEqual(filterLabels, ['全部', '关键节点', '协调者', 'agy', 'silent-worker']);
    assert.equal(filterButtons[0]!.props['aria-pressed'], true);

    // Long system message has title and expandable button with aria-expanded.
    const sysNode = tree.root.find((node: any) => node.props?.['data-swarm-msg-seq'] === 1);
    const sysBtn = sysNode.findByType('button');
    assert.equal(sysBtn.props.title, longSysBody);
    assert.equal(sysBtn.props['aria-expanded'], false);
    renderer.act(() => {
      sysBtn.props.onClick();
    });
    assert.match(allText(), new RegExp(longSysBody));
    const sysExpandedBtn = tree.root.find((node: any) => node.props?.['data-swarm-msg-seq'] === 1).findByType('button');
    assert.equal(sysExpandedBtn.props['aria-expanded'], true);
    assert.equal(sysExpandedBtn.props.title, longSysBody);

    // Long regular message is collapsed with data-collapsed="true" and aria-expanded toggle.
    const msg5 = tree.root.find((node: any) => node.props?.['data-swarm-msg-seq'] === 5);
    assert.equal(msg5.find((n: any) => n.props?.['data-collapsed'] === 'true') !== undefined, true);
    const expandBtn = msg5.findAllByType('button').find((b: any) => allButtonText(b).includes('展开全文'));
    assert.equal(expandBtn?.props['aria-expanded'], false);

    // Clicking reply jump while filtered to "key" resets filterMode to "all" and highlights target seq=2.
    const keyBtn = filterButtons.find((b: any) => allButtonText(b) === '关键节点')!;
    renderer.act(() => {
      keyBtn.props.onClick();
    });
    assert.equal(keyBtn.props['aria-pressed'], true);
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-swarm-msg-seq'] === 2).length, 0);

    const msg3 = tree.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 3);
    const jumpTo2 = msg3.find((n: any) => n.props?.['data-testid'] === 'swarm-reply-jump');
    renderer.act(() => {
      jumpTo2.props.onClick();
    });
    const refreshedFilterBtns = tree.root.findAll((node: any) => node.type === 'button' && node.props?.['aria-pressed'] !== undefined && !String(node.props?.['data-testid'] ?? '').startsWith('swarm-board-view-'));
    assert.equal(refreshedFilterBtns[0]!.props['aria-pressed'], true);
    const msg2Highlighted = tree.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 2);
    assert.match(String(msg2Highlighted.props.className), /ring-2/);

    // Jump to system divider (seq=1) and close conclusion card (seq=7) apply highlight ring too.
    const treeSysClose = renderElement(
      h(SwarmBoardTab, {
        swarm,
        messages: [
          ...messages,
          { swarmId: 'sw-p2', seq: 8, author: 'coordinator', kind: 'update', mentions: [], urgent: false, replyToSeq: 1, body: 'Ref sys', createdAt: 7000 },
          { swarmId: 'sw-p2', seq: 9, author: 'coordinator', kind: 'update', mentions: [], urgent: false, replyToSeq: 7, body: 'Ref close', createdAt: 8000 },
        ],
      }),
    );
    try {
      const refSys = treeSysClose.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 8).find((n: any) => n.props?.['data-testid'] === 'swarm-reply-jump');
      renderer.act(() => { refSys.props.onClick(); });
      assert.match(String(treeSysClose.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 1).props.className), /ring-2/);

      const refClose = treeSysClose.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 9).find((n: any) => n.props?.['data-testid'] === 'swarm-reply-jump');
      renderer.act(() => { refClose.props.onClick(); });
      assert.match(String(treeSysClose.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 7).props.className), /ring-2/);
    } finally {
      treeSysClose.unmount();
    }

    // Active filter chip does not vanish even if that author disappears from loaded messages; user chip shows when user posts.
    const rawTreeUser = renderer.create(
      h(SwarmBoardTab, {
        swarm,
        messages: [
          ...messages,
          { swarmId: 'sw-p2', seq: 10, author: 'user', kind: 'user_note', mentions: ['coordinator'], urgent: false, body: 'Hi team', createdAt: 9000 },
        ],
      }),
    );
    try {
      const userFilterBtn = rawTreeUser.root.findAll((node: any) => node.type === 'button' && allButtonText(node) === '我');
      assert.equal(userFilterBtn.length, 1);
      assert.equal(userFilterBtn[0]!.props['aria-pressed'], false);
      renderer.act(() => {
        userFilterBtn[0]!.props.onClick();
      });
      assert.equal(
        rawTreeUser.root.findAll((node: any) => node.type === 'button' && allButtonText(node) === '我')[0]!.props['aria-pressed'],
        true,
      );
      renderer.act(() => {
        rawTreeUser.update(h(SwarmBoardTab, { swarm, messages }));
      });
      const persistedUserChip = rawTreeUser.root.findAll((node: any) => node.type === 'button' && allButtonText(node) === '我');
      assert.equal(persistedUserChip.length, 1);
      assert.equal(persistedUserChip[0]!.props['aria-pressed'], true);
    } finally {
      renderer.act(() => rawTreeUser.unmount());
    }

    // Clicking unloaded replyToSeq=99 shows locate hint when hasOlder is false.
    const msg6 = tree.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 6);
    const jumpTo99 = msg6.find((n: any) => n.props?.['data-testid'] === 'swarm-reply-jump');
    renderer.act(() => {
      jumpTo99.props.onClick();
    });
    const hint = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-board-locate-hint');
    assert.match(allButtonText(hint), /#99/);

    // Flow empty state distinguishes empty board vs empty filtered results.
    const flowEmpty = renderElement(
      h(SwarmBoardFlow, {
        swarm,
        steps: [],
        hasAnyMessages: false,
        authorLabel: (n: string) => n,
        msgKindLabel: (k: string) => k,
        onLocateInChat: () => {},
      }),
    );
    const flowFiltered = renderElement(
      h(SwarmBoardFlow, {
        swarm,
        steps: [],
        hasAnyMessages: true,
        authorLabel: (n: string) => n,
        msgKindLabel: (k: string) => k,
        onLocateInChat: () => {},
      }),
    );
    try {
      const textOf = (tr: any) =>
        tr.root
          .findAll((n: any) => typeof n.children?.[0] === 'string')
          .flatMap((n: any) => n.children.filter((c: unknown) => typeof c === 'string'))
          .join(' ');
      assert.match(textOf(flowEmpty), /消息板暂无消息/);
      assert.match(textOf(flowFiltered), /当前筛选下暂无消息/);
    } finally {
      flowEmpty.unmount();
      flowFiltered.unmount();
    }
  } finally {
    tree.unmount();
  }
});

test('SwarmProgressTab manual close falls back to overview.summary without duplicating it; shows loaded-messages hint', async () => {
  const swarmStore = await importWeb<{
    resetSwarmStoreForTest: () => void;
    fetchSwarmMessages: (swarmId: string) => Promise<void>;
  }>('store/swarmStore');
  const { SwarmMembersTab } = await importWeb<{
    SwarmMembersTab: (props: { swarm: Record<string, unknown>; availableModels: Record<string, unknown>[]; messages?: Record<string, unknown>[] }) => unknown;
  }>('features/swarm/SwarmMembersTab');

  swarmStore.resetSwarmStoreForTest();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        messages: Array.from({ length: 200 }, (_, i) => ({
          swarmId: 'sw-fallback',
          seq: i + 10,
          author: 'coordinator',
          kind: 'update',
          mentions: [],
          urgent: false,
          body: 'm',
          createdAt: 1000 + i,
        })),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;

  try {
    await swarmStore.fetchSwarmMessages('sw-fallback');
    const swarm = {
      id: 'sw-fallback',
      botId: 'b1',
      coordinatorConversationId: 'c1',
      title: 'Fallback',
      goal: 'Ship release',
      envId: 'local',
      status: 'completed',
      pauseReason: '',
      maxMembers: 8,
      maxConcurrent: 4,
      maxBoardMessages: 240,
      botMessageCount: 1,
      maxAutoWakes: 80,
      autoWakeCount: 1,
      boardSeq: 209,
      createdAt: 1000,
      updatedAt: 5000,
      closedAt: 5000,
      overview: {
        summary: 'All checks passed before manual close.',
        groups: [],
        updatedAt: 4000,
      },
      memberCounts: { total: 1, working: 0, waiting: 1, stopped: 0, killed: 0 },
      members: [
        {
          swarmId: 'sw-fallback',
          name: 'very-long-worker-name',
          botId: 'b1',
          conversationId: 'c2',
          role: 'worker',
          state: 'waiting',
          lastDeliveredSeq: 1,
          lastReadSeq: 1,
          wakeCount: 1,
          error: '',
          createdAt: 1000,
          updatedAt: 2000,
        },
      ],
    };

    const progressTree = renderElement(
      h(SwarmProgressTab, {
        swarm,
        messages: [
          { swarmId: 'sw-fallback', seq: 1, author: 'coordinator', kind: 'verdict', mentions: [], urgent: false, body: 'done', createdAt: 2000 },
          { swarmId: 'sw-fallback', seq: 2, author: 'system', kind: 'system', mentions: [], urgent: false, body: 'Swarm已收口完成。', createdAt: 5000 },
        ],
      }),
    );
    const membersTree = renderElement(
      h(SwarmMembersTab, { swarm, availableModels: [], messages: [] }),
    );
    try {
      const progressText = progressTree.root
        .findAll((n: any) => typeof n.children?.[0] === 'string')
        .flatMap((n: any) => n.children.filter((c: unknown) => typeof c === 'string'))
        .join(' ');
      assert.equal(progressText.split('All checks passed before manual close.').length - 1, 1);
      assert.equal(progressText.includes('未填写收口结论'), false);
      assert.ok(progressTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-progress-loaded-hint'));

      assert.ok(membersTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-members-loaded-hint'));
      const card = membersTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-member-card');
      const nameSpan = card.findAllByType('span').find((s: any) => s.props.title === 'very-long-worker-name');
      assert.match(String(nameSpan?.props.className), /flex-1/);
    } finally {
      progressTree.unmount();
      membersTree.unmount();
    }
  } finally {
    globalThis.fetch = prevFetch;
    swarmStore.resetSwarmStoreForTest();
  }
});

test('swarm web components use only valid Tailwind opacity modifiers and compile cleanly with tailwind.config.js', async () => {
  const swarmDir = path.join(webSrcRoot, 'features', 'swarm');
  const files = fs.readdirSync(swarmDir).filter((f) => /\.(ts|tsx)$/.test(f)).map((f) => path.join(swarmDir, f));
  const validOpacities = new Set([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100]);
  const opacityRe = /\b(?:bg|text|border|ring|divide|outline|from|via|to|fill|stroke|shadow|placeholder|decoration|accent|caret)(?:-[a-z0-9[\]()_:-]+)?\/(\d{1,3})\b/g;
  const legacyVarRe = /[a-z-]+-\[[^[\]]*var\(--[^)]*\)\]\/\d/g;
  const offenders: string[] = [];

  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      for (const m of line.matchAll(opacityRe)) {
        if (!validOpacities.has(Number(m[1]))) {
          offenders.push(`${path.relative(webRoot, file)}:${idx + 1} invalid opacity ${m[0]}`);
        }
      }
      for (const m of line.matchAll(legacyVarRe)) {
        offenders.push(`${path.relative(webRoot, file)}:${idx + 1} legacy var opacity ${m[0]}`);
      }
    });
  }
  assert.deepEqual(offenders, []);

  const requireWeb = createRequire(path.join(webRoot, 'package.json'));
  const postcss = requireWeb('postcss');
  const tailwindcss = requireWeb('tailwindcss');
  const configMod = await import(pathToFileURL(path.join(webRoot, 'tailwind.config.js')).href);
  const baseConfig = configMod.default ?? configMod;
  const result = await postcss([
    tailwindcss({
      ...baseConfig,
      content: [path.join(swarmDir, '**/*.{ts,tsx}')],
    }),
  ]).process('@tailwind utilities;', { from: undefined });
  const css = result.css as string;

  for (const selectorFragment of [
    'bg-emerald-500\\/\\[0\\.12\\]',
    'bg-amber-500\\/\\[0\\.12\\]',
    'bg-sky-500\\/\\[0\\.12\\]',
    'bg-indigo-500\\/\\[0\\.12\\]',
    'color-mix(in srgb,var(--accent-brand) 40%,transparent)',
    'color-mix(in srgb,var(--accent-brand) 18%,transparent)',
    'color-mix(in srgb,var(--bg-hover) 70%,transparent)',
    'color-mix(in srgb,var(--bg-surface) 80%,transparent)',
  ]) {
    assert.ok(css.includes(selectorFragment), `Expected compiled Tailwind CSS to include: ${selectorFragment}`);
  }
});

function allButtonText(node: any): string {
  return node
    .findAll((child: any) => typeof child.children?.[0] === 'string')
    .flatMap((child: any) => child.children.filter((c: unknown) => typeof c === 'string'))
    .join('');
}

test('SwarmProgressTab uses shared liveClock minute ticks for active swarms and cleans up on unmount', async () => {
  const realNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const longTimers: { id: number; delay: number; fn: () => void }[] = [];
  const clearedIds: number[] = [];
  let nextId = 900_001;
  let fakeNow = 1_700_000_020_000;

  Date.now = () => fakeNow;
  globalThis.setTimeout = ((fn: () => void, delay = 0, ...args: unknown[]) => {
    if (delay >= 1000) {
      const id = nextId++;
      longTimers.push({ id, delay, fn: () => (fn as (...a: unknown[]) => void)(...args) });
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    if (typeof id === 'number' && id >= 900_001) {
      clearedIds.push(id);
      return;
    }
    realClearTimeout(id as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;

  const readText = (tree: any): string =>
    tree.root
      .findAll((n: any) => Array.isArray(n.children))
      .flatMap((n: any) => n.children.filter((c: unknown) => typeof c === 'string'))
      .join(' ');

  const baseSwarm = {
    id: 'sw-clock',
    botId: 'b1',
    coordinatorConversationId: 'c1',
    title: 'Clock demo',
    goal: 'Verify liveClock ticks',
    envId: 'local',
    pauseReason: '',
    maxMembers: 8,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 1,
    maxAutoWakes: 80,
    autoWakeCount: 0,
    boardSeq: 1,
    createdAt: fakeNow - 20_000,
    updatedAt: fakeNow - 20_000,
    memberCounts: { total: 1, working: 1, waiting: 0, stopped: 0, killed: 0 },
    members: [
      {
        swarmId: 'sw-clock',
        name: 'worker-1',
        botId: 'b1',
        conversationId: 'c2',
        role: 'worker',
        state: 'working',
        lastDeliveredSeq: 1,
        lastReadSeq: 1,
        wakeCount: 1,
        error: '',
        createdAt: fakeNow - 20_000,
        updatedAt: fakeNow - 20_000,
      },
    ],
  };

  let activeTree: any;
  let terminalTree: any;
  try {
    await renderer.act(async () => {
      activeTree = renderer.create(h(SwarmProgressTab, { swarm: { ...baseSwarm, status: 'active' } }));
    });
    assert.ok(readText(activeTree).includes('20s'), `expected initial 20s, got: ${readText(activeTree)}`);
    assert.equal(longTimers.length, 1, 'active swarm should arm a single liveClock timer');
    assert.equal(longTimers[0]!.delay, 40_050, 'should tick on the next minute boundary from createdAt (+50ms buffer)');

    fakeNow += 40_050;
    await renderer.act(async () => {
      longTimers[0]!.fn();
    });
    assert.ok(readText(activeTree).includes('1m'), `expected updated 1m, got: ${readText(activeTree)}`);
    assert.equal(longTimers.length, 2, 'liveClock should re-arm the next minute boundary after ticking');

    const latestTimerId = longTimers[longTimers.length - 1]!.id;
    await renderer.act(async () => {
      activeTree.unmount();
    });
    activeTree = undefined;
    assert.ok(clearedIds.includes(latestTimerId), 'unmount should unsubscribe and clear the liveClock timer');

    const timersBeforeTerminal = longTimers.length;
    await renderer.act(async () => {
      terminalTree = renderer.create(
        h(SwarmProgressTab, {
          swarm: { ...baseSwarm, status: 'completed', closedAt: fakeNow },
        }),
      );
    });
    assert.equal(longTimers.length, timersBeforeTerminal, 'terminal swarm should not arm a liveClock timer');
    await renderer.act(async () => {
      terminalTree.unmount();
    });
    terminalTree = undefined;
  } finally {
    if (activeTree) await renderer.act(async () => activeTree.unmount());
    if (terminalTree) await renderer.act(async () => terminalTree.unmount());
    Date.now = realNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

test('SwarmProgressTab handles slightly future createdAt by falling back to current time for liveClock', async () => {
  const realNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const longTimers: { id: number; delay: number; fn: () => void }[] = [];
  const clearedIds: number[] = [];
  let nextId = 910_001;
  let fakeNow = 1_700_000_020_000;

  Date.now = () => fakeNow;
  globalThis.setTimeout = ((fn: () => void, delay = 0, ...args: unknown[]) => {
    if (delay >= 1000) {
      const id = nextId++;
      longTimers.push({ id, delay, fn: () => (fn as (...a: unknown[]) => void)(...args) });
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    if (typeof id === 'number' && id >= 910_001) {
      clearedIds.push(id);
      return;
    }
    realClearTimeout(id as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;

  const readText = (tree: any): string =>
    tree.root
      .findAll((n: any) => Array.isArray(n.children))
      .flatMap((n: any) => n.children.filter((c: unknown) => typeof c === 'string'))
      .join(' ');

  let tree: any;
  try {
    await renderer.act(async () => {
      tree = renderer.create(
        h(SwarmProgressTab, {
          swarm: {
            id: 'sw-skew',
            botId: 'b1',
            coordinatorConversationId: 'c1',
            title: 'Skew demo',
            goal: 'Verify skew fallback',
            envId: 'local',
            status: 'active',
            pauseReason: '',
            maxMembers: 8,
            maxConcurrent: 4,
            maxBoardMessages: 240,
            botMessageCount: 1,
            maxAutoWakes: 80,
            autoWakeCount: 0,
            boardSeq: 1,
            createdAt: fakeNow + 2_000,
            updatedAt: fakeNow + 2_000,
            memberCounts: { total: 1, working: 1, waiting: 0, stopped: 0, killed: 0 },
            members: [
              {
                swarmId: 'sw-skew',
                name: 'worker-1',
                botId: 'b1',
                conversationId: 'c2',
                role: 'worker',
                state: 'working',
                lastDeliveredSeq: 1,
                lastReadSeq: 1,
                wakeCount: 1,
                error: '',
                createdAt: fakeNow + 2_000,
                updatedAt: fakeNow + 2_000,
              },
            ],
          },
        }),
      );
    });
    assert.ok(readText(tree).includes('0s'), `expected initial 0s, got: ${readText(tree)}`);
    assert.equal(longTimers.length, 1, 'future createdAt should still arm a fallback liveClock timer');
    assert.equal(longTimers[0]!.delay, 60_050);

    fakeNow += 60_050;
    await renderer.act(async () => {
      longTimers[0]!.fn();
    });
    assert.ok(readText(tree).includes('58s'), `expected updated 58s, got: ${readText(tree)}`);
    const latestTimerId = longTimers[longTimers.length - 1]!.id;
    await renderer.act(async () => {
      tree.unmount();
    });
    tree = undefined;
    assert.ok(clearedIds.includes(latestTimerId));
  } finally {
    if (tree) await renderer.act(async () => tree.unmount());
    Date.now = realNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

test('SwarmBoardTab CollapsibleMessageBody toggles inert attribute when collapsed and expanded', async () => {
  const { SwarmBoardTab } = await importWeb<{
    SwarmBoardTab: (props: { swarm: Record<string, unknown>; messages: Record<string, unknown>[] }) => unknown;
  }>('features/swarm/SwarmBoardTab');

  const collapsibleNodes: Array<{
    attrs: Map<string, string>;
    setCalls: Array<[string, string]>;
    removeCalls: string[];
  }> = [];

  const createNodeMock = (element: any) => {
    if (element?.type === 'div' && element.props?.['data-collapsed'] === 'true') {
      const node = {
        attrs: new Map<string, string>(),
        setCalls: [] as Array<[string, string]>,
        removeCalls: [] as string[],
        setAttribute(name: string, value: string) {
          node.attrs.set(name, value);
          node.setCalls.push([name, value]);
        },
        removeAttribute(name: string) {
          node.attrs.delete(name);
          node.removeCalls.push(name);
        },
        hasAttribute(name: string) {
          return node.attrs.has(name);
        },
        getAttribute(name: string) {
          return node.attrs.get(name) ?? null;
        },
      };
      collapsibleNodes.push(node);
      return node;
    }
    return null;
  };

  const swarm = {
    id: 'sw-inert',
    botId: 'b1',
    coordinatorConversationId: 'c1',
    title: 'Inert demo',
    goal: 'Verify collapsible inert',
    envId: 'local',
    status: 'active',
    pauseReason: '',
    maxMembers: 8,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 1,
    maxAutoWakes: 80,
    autoWakeCount: 0,
    boardSeq: 1,
    createdAt: 1000,
    updatedAt: 2000,
    memberCounts: { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0 },
    members: [],
  };
  const longBody = Array.from({ length: 16 }, (_, i) => `Line ${i + 1}: long message body`).join('\n');
  const messages = [
    {
      swarmId: 'sw-inert',
      seq: 1,
      author: 'coordinator',
      kind: 'update',
      mentions: [],
      urgent: false,
      body: longBody,
      createdAt: 2000,
    },
  ];

  let tree: any;
  try {
    await renderer.act(async () => {
      tree = (renderer as any).create(h(SwarmBoardTab, { swarm, messages }), { createNodeMock });
    });
    assert.equal(collapsibleNodes.length, 1, 'should capture the collapsed message body DOM ref');
    const bodyNode = collapsibleNodes[0]!;
    assert.equal(bodyNode.attrs.has('inert'), true, 'collapsed body should have inert attribute');
    assert.equal(bodyNode.attrs.get('inert'), '');

    const expandBtn = tree.root.find((n: any) => n.type === 'button' && n.props?.['aria-expanded'] === false);
    await renderer.act(async () => {
      expandBtn.props.onClick();
    });
    assert.equal(bodyNode.attrs.has('inert'), false, 'expanded body should remove inert attribute');
    assert.ok(bodyNode.removeCalls.includes('inert'));

    const collapseBtn = tree.root.find((n: any) => n.type === 'button' && n.props?.['aria-expanded'] === true);
    await renderer.act(async () => {
      collapseBtn.props.onClick();
    });
    assert.equal(bodyNode.attrs.has('inert'), true, 're-collapsed body should set inert attribute again');
  } finally {
    if (tree) await renderer.act(async () => tree.unmount());
  }
});

test('SwarmBoardTab locate jump with hasOlder=true auto-loads multiple pages up to MAX_LOCATE_AUTO_PAGES', async () => {
  const swarmStore = await importWeb<{
    resetSwarmStoreForTest: () => void;
    fetchSwarmMessages: (swarmId: string) => Promise<void>;
    getSwarmState: () => Record<string, any>;
    useSwarmSelector: <T>(selector: (s: Record<string, any>) => T) => T;
  }>('store/swarmStore');
  const { SwarmBoardTab, MAX_LOCATE_AUTO_PAGES } = await importWeb<{
    SwarmBoardTab: (props: { swarm: Record<string, unknown>; messages: Record<string, unknown>[] }) => unknown;
    MAX_LOCATE_AUTO_PAGES: number;
  }>('features/swarm/SwarmBoardTab');

  assert.equal(MAX_LOCATE_AUTO_PAGES, 10);

  const textOfNode = (node: any): string =>
    node
      .findAll((n: any) => Array.isArray(n.children))
      .flatMap((n: any) => n.children.filter((c: unknown) => typeof c === 'string'))
      .join('')
      .trim();

  const makePage = (swarmId: string, startSeq: number, count: number, extraLast?: Record<string, unknown>) =>
    Array.from({ length: count }, (_, i) => {
      const seq = startSeq + i;
      return {
        swarmId,
        seq,
        author: 'coordinator',
        kind: 'update',
        mentions: [],
        urgent: false,
        body: `msg ${seq}`,
        createdAt: 1000 + seq,
        ...(i === count - 1 ? extraLast : undefined),
      };
    });

  const makeActiveSwarm = (id: string, boardSeq: number) => ({
    id,
    botId: 'b1',
    coordinatorConversationId: 'c1',
    title: 'Locate older',
    goal: 'Verify multi-page hasOlder locate flow',
    envId: 'local',
    status: 'active',
    pauseReason: '',
    maxMembers: 8,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 1,
    maxAutoWakes: 80,
    autoWakeCount: 0,
    boardSeq,
    createdAt: 1000,
    updatedAt: 2000,
    memberCounts: { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0 },
    members: [],
  });

  // Case 1: target #50 is found on the second auto-loaded page.
  const swarmId1 = 'sw-locate-multi';
  const initialMessages = makePage(swarmId1, 300, 200, { replyToSeq: 50 });
  const page1 = makePage(swarmId1, 100, 200);
  const page2 = makePage(swarmId1, 1, 99);
  const swarm1 = makeActiveSwarm(swarmId1, 499);

  swarmStore.resetSwarmStoreForTest();
  const prevFetch = globalThis.fetch;
  let tree: any;

  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ messages: initialMessages }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    await swarmStore.fetchSwarmMessages(swarmId1);

    const requestedUrls: string[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    globalThis.fetch = (async (input: any) => {
      requestedUrls.push(String(input));
      return new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      });
    }) as typeof fetch;

    await renderer.act(async () => {
      tree = renderer.create(h(SwarmBoardTab, { swarm: swarm1, messages: initialMessages }));
    });

    const msg499 = tree.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 499);
    const jumpTo50 = msg499.find((n: any) => n.props?.['data-testid'] === 'swarm-reply-jump');
    await renderer.act(async () => {
      jumpTo50.props.onClick();
    });

    assert.equal(requestedUrls.length, 1);
    assert.match(requestedUrls[0]!, /beforeSeq=300/);
    const loadingHint = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-board-locate-hint');
    assert.equal(textOfNode(loadingHint), '正在加载更早消息以定位 #50…');

    // Resolving page 1 (100..299) automatically triggers page 2 (beforeSeq=100).
    await renderer.act(async () => {
      resolvers[0]!(
        new Response(JSON.stringify({ messages: page1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await Promise.resolve();
      tree.update(h(SwarmBoardTab, { swarm: swarm1, messages: [...page1, ...initialMessages] }));
    });

    assert.equal(requestedUrls.length, 2);
    assert.match(requestedUrls[1]!, /beforeSeq=100/);

    // Resolving page 2 (1..99) finds #50 and clears the hint.
    await renderer.act(async () => {
      resolvers[1]!(
        new Response(JSON.stringify({ messages: page2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await Promise.resolve();
      tree.update(h(SwarmBoardTab, { swarm: swarm1, messages: [...page2, ...page1, ...initialMessages] }));
    });

    assert.equal(
      tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-board-locate-hint').length,
      0,
    );
    assert.ok(tree.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 50));
    await renderer.act(async () => tree.unmount());
    tree = undefined;

    // Case 2: stops after MAX_LOCATE_AUTO_PAGES pages and prompts manual load.
    const swarmId2 = 'sw-locate-cap';
    const swarm2 = makeActiveSwarm(swarmId2, 2399);
    const capInitial = makePage(swarmId2, 2200, 200, { replyToSeq: 50 });
    swarmStore.resetSwarmStoreForTest();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ messages: capInitial }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    await swarmStore.fetchSwarmMessages(swarmId2);

    const capUrls: string[] = [];
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      capUrls.push(url);
      const match = /beforeSeq=(\d+)/.exec(url);
      const before = Number(match?.[1] ?? 0);
      return new Response(JSON.stringify({ messages: makePage(swarmId2, before - 200, 200) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const LiveCapBoard = () => {
      const liveMessages = swarmStore.useSwarmSelector(
        (s) => (s.messagesBySwarm[swarmId2] ?? []) as Record<string, unknown>[],
      );
      return h(SwarmBoardTab, { swarm: swarm2, messages: liveMessages });
    };

    await renderer.act(async () => {
      tree = renderer.create(h(LiveCapBoard));
    });

    const msg2399 = tree.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 2399);
    const jumpCap = msg2399.find((n: any) => n.props?.['data-testid'] === 'swarm-reply-jump');
    await renderer.act(async () => {
      jumpCap.props.onClick();
    });

    for (let step = 0; step < MAX_LOCATE_AUTO_PAGES + 4; step += 1) {
      await renderer.act(async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
    }

    assert.equal(capUrls.length, MAX_LOCATE_AUTO_PAGES);
    const needOlderHint = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-board-locate-hint');
    assert.equal(textOfNode(needOlderHint), '消息 #50 尚未加载，请点击“加载更早消息”继续查找。');
  } finally {
    if (tree) await renderer.act(async () => tree.unmount());
    globalThis.fetch = prevFetch;
    swarmStore.resetSwarmStoreForTest();
  }
});

test('SwarmSection uses collapsible InspectorSection, keeps terminal swarms in history, and isolates active states', async () => {
  const swarmStore = await importWeb<{
    resetSwarmStoreForTest: () => void;
    applySwarmEvent: (payload: Record<string, unknown>) => void;
    getSwarmState: () => Record<string, any>;
  }>('store/swarmStore');
  const { SwarmSection } = await importWeb<{
    SwarmSection: (props: { activeBot: { name: string } | null; conversationId?: string | null }) => unknown;
  }>('features/swarm/SwarmSection');

  const mk = (id: string, title: string, status: string, updatedAt: number, convId = 'c-hist') => ({
    id,
    botId: 'b1',
    coordinatorConversationId: convId,
    title,
    goal: 'g',
    envId: 'local',
    status,
    pauseReason: '',
    maxMembers: 8,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 0,
    maxAutoWakes: 80,
    autoWakeCount: 0,
    boardSeq: 0,
    createdAt: 1000,
    updatedAt,
    memberCounts: { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0 },
  });

  const storage = new Map<string, string>();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, String(value));
      },
    },
    matchMedia: () => ({ matches: true }),
  };
  i18n.setLocalePreference('zh-Hans');

  const textOfNode = (node: any): string =>
    node == null
      ? ''
      : typeof node === 'string' || typeof node === 'number'
        ? String(node)
        : (node.children ?? []).map((c: any) => textOfNode(c)).join('');

  const getHeaderButton = (root: any) => {
    const section = root.find((n: any) => n.props?.['data-inspector-section'] === 'swarm');
    return section.find((n: any) => n.type === 'button' && typeof n.props?.['aria-expanded'] === 'boolean' && n.props?.['data-testid'] !== 'swarm-history-toggle');
  };

  swarmStore.resetSwarmStoreForTest();
  let tree: any;
  try {
    // 0. Empty conversation renders nothing
    await renderer.act(async () => {
      tree = renderer.create(h(SwarmSection, { activeBot: { name: 'Alpha' }, conversationId: 'c-hist' }));
    });
    assert.equal(tree.toJSON(), null);

    // 1. Single terminal (completed) swarm: no primary card, shows empty state, item goes to history
    swarmStore.applySwarmEvent({
      botId: 'b1',
      conversationId: 'c-hist',
      swarmId: 'sw-single',
      kind: 'updated',
      swarm: mk('sw-single', 'Only Swarm', 'completed', 1000),
    });
    await renderer.act(async () => {
      tree.update(h(SwarmSection, { activeBot: { name: 'Alpha' }, conversationId: 'c-hist' }));
    });
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-section-primary').length, 0);
    const emptyNode = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-section-empty');
    assert.equal(textOfNode(emptyNode), '当前没有进行中的 Swarm');
    const singleHeader = getHeaderButton(tree.root);
    assert.equal(singleHeader.props['aria-expanded'], true);
    assert.ok(textOfNode(singleHeader).includes('Alpha 参与的 Swarm 协作'));
    assert.ok(textOfNode(singleHeader).includes('0 / 1'));
    const singleToggle = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-history-toggle');
    assert.equal(textOfNode(singleToggle), '查看历史 Swarm(1 条)');

    // 2. Multiple terminal swarms (completed + cancelled): all in history, none promoted to primary
    swarmStore.applySwarmEvent({
      botId: 'b1',
      conversationId: 'c-hist',
      swarmId: 'sw-old',
      kind: 'updated',
      swarm: mk('sw-old', 'Older Cancelled', 'cancelled', 500),
    });
    await renderer.act(async () => {
      tree.update(h(SwarmSection, { activeBot: null, conversationId: 'c-hist' }));
    });
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-section-primary').length, 0);
    const anonHeader = getHeaderButton(tree.root);
    assert.ok(textOfNode(anonHeader).includes('多智能体 Swarm 协作'));
    assert.ok(textOfNode(anonHeader).includes('0 / 2'));
    const termToggle = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-history-toggle');
    assert.equal(termToggle.props['aria-expanded'], false);
    assert.equal(textOfNode(termToggle), '查看历史 Swarm(2 条)');
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-history-list').length, 0);

    await renderer.act(async () => {
      termToggle.props.onClick();
    });
    const termItems = tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-history-item');
    assert.equal(termItems.length, 2);
    assert.deepEqual(
      termItems.map((i: any) => i.props['data-swarm-id']).sort(),
      ['sw-old', 'sw-single'],
    );

    // Clicking a history item opens the Swarm drawer
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(mk('sw-single', 'Only Swarm', 'completed', 1000)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    try {
      await renderer.act(async () => {
        termItems.find((i: any) => i.props['data-swarm-id'] === 'sw-single')!.props.onClick();
      });
      assert.equal(swarmStore.getSwarmState().activeDrawerSwarmId, 'sw-single');
    } finally {
      globalThis.fetch = prevFetch;
    }

    // Collapse & expand InspectorSection header (persists to localStorage and switches subtitle to collapsedSummary)
    await renderer.act(async () => {
      getHeaderButton(tree.root).props.onClick();
    });
    const collapsedHeader = getHeaderButton(tree.root);
    assert.equal(collapsedHeader.props['aria-expanded'], false);
    assert.equal(storage.get('pi-inspector-section-v2-swarm'), 'false');
    assert.ok(textOfNode(collapsedHeader).includes('空闲 · 2 条历史 Swarm'));
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-history-toggle').length, 0);

    await renderer.act(async () => {
      getHeaderButton(tree.root).props.onClick();
    });
    assert.equal(getHeaderButton(tree.root).props['aria-expanded'], true);
    assert.equal(storage.get('pi-inspector-section-v2-swarm'), 'true');

    // 3. Active, paused, and closing swarms become primary without duplicating into history
    for (const [id, title, status, label] of [
      ['sw-live', 'Active Swarm', 'active', '进行中'],
      ['sw-live', 'Paused Swarm', 'paused', '已暂停'],
      ['sw-live', 'Closing Swarm', 'closing', '收口中'],
    ] as const) {
      swarmStore.applySwarmEvent({
        botId: 'b1',
        conversationId: 'c-hist',
        swarmId: id,
        kind: 'updated',
        swarm: mk(id, title, status, status === 'active' ? 2000 : status === 'paused' ? 2100 : 2200),
      });
      await renderer.act(async () => {
        tree.update(h(SwarmSection, { activeBot: { name: 'Alpha' }, conversationId: 'c-hist' }));
      });
      const primary = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-section-primary');
      assert.equal(primary.props['data-swarm-id'], 'sw-live');
      assert.ok(textOfNode(primary).includes(title));
      assert.ok(textOfNode(primary).includes(label));
      assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-section-empty').length, 0);

      const liveItems = tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-history-item');
      assert.equal(liveItems.length, 2);
      assert.equal(
        liveItems.some((i: any) => i.props['data-swarm-id'] === 'sw-live'),
        false,
      );
      assert.equal(
        textOfNode(tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-history-toggle')),
        '查看历史 Swarm(2 条)',
      );
      assert.ok(textOfNode(getHeaderButton(tree.root)).includes(status === 'active' ? '1 进行中' : label));

      await renderer.act(async () => {
        getHeaderButton(tree.root).props.onClick();
      });
      assert.ok(textOfNode(getHeaderButton(tree.root)).includes(`${label}：${title}`));
      await renderer.act(async () => {
        getHeaderButton(tree.root).props.onClick();
      });
    }

    // 4. Synthetic multiple non-terminal swarms: none leak into history
    swarmStore.applySwarmEvent({
      botId: 'b1',
      conversationId: 'c-hist',
      swarmId: 'sw-second-active',
      kind: 'updated',
      swarm: mk('sw-second-active', 'Second Active', 'active', 2300),
    });
    await renderer.act(async () => {
      tree.update(h(SwarmSection, { activeBot: { name: 'Alpha' }, conversationId: 'c-hist' }));
    });
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-section-primary').length, 1);
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-section-active').length, 1);
    const multiHistItems = tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-history-item');
    assert.equal(multiHistItems.length, 2);
    assert.ok(textOfNode(getHeaderButton(tree.root)).includes('2 进行中'));
    await renderer.act(async () => {
      getHeaderButton(tree.root).props.onClick();
    });
    assert.ok(textOfNode(getHeaderButton(tree.root)).includes('等 2 项'));

    // 5. Remount honors persisted collapsed state from localStorage
    await renderer.act(async () => {
      tree.unmount();
    });
    storage.set('pi-inspector-section-v2-swarm', 'false');
    await renderer.act(async () => {
      tree = renderer.create(h(SwarmSection, { activeBot: { name: 'Alpha' }, conversationId: 'c-hist' }));
    });
    assert.equal(getHeaderButton(tree.root).props['aria-expanded'], false);
  } finally {
    if (tree) await renderer.act(async () => tree.unmount());
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
    swarmStore.resetSwarmStoreForTest();
  }
});

test('SwarmProgressTab shows subtle workDir chip with tooltip only when workDir is non-empty', async () => {
  const { SwarmProgressTab } = await importWeb<{
    SwarmProgressTab: (props: { swarm: Record<string, unknown>; messages: Record<string, unknown>[] }) => unknown;
  }>('features/swarm/SwarmProgressTab');
  const base = {
    id: 'sw-wd',
    botId: 'b1',
    coordinatorConversationId: 'c1',
    title: 'WD',
    goal: 'Check workDir chip',
    envId: 'local',
    status: 'active',
    pauseReason: '',
    maxMembers: 8,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 0,
    maxAutoWakes: 80,
    autoWakeCount: 0,
    boardSeq: 0,
    createdAt: 1000,
    updatedAt: 2000,
    memberCounts: { total: 1, working: 1, waiting: 0, stopped: 0, killed: 0 },
    members: [
      {
        swarmId: 'sw-wd',
        name: 'dev',
        botId: 'b1',
        conversationId: 'sw:sw-wd:dev',
        role: 'worker',
        state: 'working',
        lastDeliveredSeq: 0,
        lastReadSeq: 0,
        wakeCount: 1,
        error: '',
        createdAt: 1000,
        updatedAt: 1000,
      },
    ],
  };

  // workDir now lives inside default-collapsed Run Details.
  const withDirCollapsed = await renderUi(
    h(SwarmProgressTab, { swarm: { ...base, workDir: '/Users/dev/my-very-long-workspace-repo' }, messages: [] }),
  );
  assert.equal(withDirCollapsed.includes('swarm-progress-workdir'), false);
  const withDirTree = renderElement(
    h(SwarmProgressTab, { swarm: { ...base, workDir: '/Users/dev/my-very-long-workspace-repo' }, messages: [] }),
  );
  try {
    const toggle = withDirTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-run-details-toggle');
    await renderer.act(async () => {
      toggle.props.onClick();
    });
    const workDirNode = withDirTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-progress-workdir');
    assert.equal(workDirNode.props.title, '/Users/dev/my-very-long-workspace-repo');
  } finally {
    withDirTree.unmount();
  }

  const withoutDirTree = renderElement(h(SwarmProgressTab, { swarm: { ...base, workDir: '' }, messages: [] }));
  try {
    const toggle = withoutDirTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-run-details-toggle');
    await renderer.act(async () => {
      toggle.props.onClick();
    });
    assert.equal(withoutDirTree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-progress-workdir').length, 0);
  } finally {
    withoutDirTree.unmount();
  }
});

test('SwarmBoardTab does not run stale locateRequest against the new swarm when swarm.id changes mid-locate', async () => {
  const swarmStore = await importWeb<{
    resetSwarmStoreForTest: () => void;
    fetchSwarmMessages: (swarmId: string) => Promise<void>;
  }>('store/swarmStore');
  const { SwarmBoardTab } = await importWeb<{
    SwarmBoardTab: (props: { swarm: Record<string, unknown>; messages: Record<string, unknown>[] }) => unknown;
  }>('features/swarm/SwarmBoardTab');

  const mkSwarm = (id: string) => ({
    id,
    botId: 'b1',
    coordinatorConversationId: 'c1',
    title: id,
    goal: 'g',
    envId: 'local',
    status: 'active',
    pauseReason: '',
    maxMembers: 8,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 0,
    maxAutoWakes: 80,
    autoWakeCount: 0,
    boardSeq: 200,
    createdAt: 1000,
    updatedAt: 2000,
    memberCounts: { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0 },
    members: [],
  });

  const makeMsg = (swarmId: string, seq: number, replyToSeq?: number) => ({
    swarmId,
    seq,
    author: 'coordinator',
    kind: 'update',
    mentions: [],
    urgent: false,
    body: `msg ${seq}`,
    createdAt: 1000 + seq,
    ...(replyToSeq !== undefined ? { replyToSeq } : undefined),
  });

  const msgsA = Array.from({ length: 200 }, (_, i) => makeMsg('sw-a', 100 + i, i === 199 ? 50 : undefined));
  const msgsB = [makeMsg('sw-b', 50), makeMsg('sw-b', 51)];
  const prevFetch = globalThis.fetch;
  const requestedUrls: string[] = [];
  let tree: any;

  try {
    swarmStore.resetSwarmStoreForTest();
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/sw-a/messages') && url.includes('tail=1')) {
        return new Response(JSON.stringify({ messages: msgsA }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/sw-b/messages') && url.includes('tail=1')) {
        return new Response(JSON.stringify({ messages: msgsB }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      // Keep older fetch for sw-a pending.
      return new Promise<Response>(() => {});
    }) as typeof fetch;

    await swarmStore.fetchSwarmMessages('sw-a');
    await swarmStore.fetchSwarmMessages('sw-b');
    requestedUrls.length = 0;

    await renderer.act(async () => {
      tree = renderer.create(h(SwarmBoardTab, { swarm: mkSwarm('sw-a'), messages: msgsA }));
    });

    const msg299 = tree.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 299);
    const jump50 = msg299.find((n: any) => n.props?.['data-testid'] === 'swarm-reply-jump');
    await renderer.act(async () => {
      jump50.props.onClick();
    });
    assert.equal(requestedUrls.some((u) => u.includes('/sw-a/messages')), true);
    requestedUrls.length = 0;

    // Switch to sw-b (which happens to contain seq 50) while sw-a's locateRequest is still active.
    await renderer.act(async () => {
      tree.update(h(SwarmBoardTab, { swarm: mkSwarm('sw-b'), messages: msgsB }));
    });

    assert.equal(requestedUrls.some((u) => u.includes('/sw-b/messages')), false);
    assert.equal(
      tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-board-locate-hint').length,
      0,
    );
    const msg50InB = tree.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 50);
    assert.equal(String(msg50InB.props.className).includes('ring-2'), false);
  } finally {
    if (tree) await renderer.act(async () => tree.unmount());
    globalThis.fetch = prevFetch;
    swarmStore.resetSwarmStoreForTest();
  }
});

test('SwarmBoardTab waits silently when loadedInitial is false during pendingBoardLocate, then locates once loaded', async () => {
  const { SwarmBoardTab } = await importWeb<{ SwarmBoardTab: any }>('features/swarm/SwarmBoardTab');
  const swarmStore = await importWeb<{
    resetSwarmStoreForTest: () => void;
    openSwarmBoardAtSeq: (swarmId: string, seq: number) => void;
    fetchSwarmMessages: (swarmId: string) => Promise<void>;
    getSwarmState: () => { pendingBoardLocate: { swarmId: string; seq: number } | null; loadedInitialBySwarm: Record<string, boolean> };
  }>('store/swarmStore');
  swarmStore.resetSwarmStoreForTest();
  const prevFetch = globalThis.fetch;
  const requestedUrls: string[] = [];
  const loadedMessages = [
    { swarmId: 'sw-loading', seq: 42, author: 'worker1', kind: 'update', mentions: ['coordinator'], urgent: false, body: 'target 42', createdAt: 1000 },
  ];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requestedUrls.push(String(input));
    return new Response(JSON.stringify({ messages: loadedMessages, hasOlder: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  let tree: any;
  const swarm = {
    id: 'sw-loading',
    botId: 'bot-1',
    coordinatorConversationId: 'dm-1',
    title: 'Loading',
    goal: 'wait for initial fetch',
    envId: 'local',
    status: 'active',
    pauseReason: '',
    maxMembers: 8,
    maxConcurrent: 4,
    maxBoardMessages: 100,
    botMessageCount: 0,
    maxAutoWakes: 40,
    autoWakeCount: 0,
    boardSeq: 42,
    memberCounts: { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0 },
    members: [],
    createdAt: 1,
    updatedAt: 1,
  };
  try {
    swarmStore.openSwarmBoardAtSeq('sw-loading', 42);
    await renderer.act(async () => {
      tree = renderer.create(h(SwarmBoardTab, { swarm, messages: [] }));
    });
    assert.equal(
      tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-board-locate-hint').length,
      0,
    );
    assert.deepEqual(
      swarmStore.getSwarmState().pendingBoardLocate,
      { swarmId: 'sw-loading', seq: 42 },
      'pendingBoardLocate must stay queued while loadedInitial is false',
    );
    assert.equal(requestedUrls.length, 0, 'must not trigger loadOlder before initial load completes');

    await renderer.act(async () => {
      await swarmStore.fetchSwarmMessages('sw-loading');
      tree.update(h(SwarmBoardTab, { swarm, messages: loadedMessages }));
    });
    assert.equal(swarmStore.getSwarmState().loadedInitialBySwarm['sw-loading'], true);
    assert.equal(
      swarmStore.getSwarmState().pendingBoardLocate,
      null,
      'pendingBoardLocate must be consumed once loadedInitial becomes true',
    );
    const msg42 = tree.root.find((n: any) => n.props?.['data-swarm-msg-seq'] === 42);
    assert.equal(String(msg42.props.className).includes('ring-2'), true, 'target message should be highlighted after initial load');
  } finally {
    if (tree) await renderer.act(async () => tree.unmount());
    globalThis.fetch = prevFetch;
    swarmStore.resetSwarmStoreForTest();
  }
});

test('SwarmSection uses WorkHistoryArchive for paginated history with load-more, error retry, and all-loaded states', async () => {
  const i18n = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');
  const swarmStore = await importWeb<{
    resetSwarmStoreForTest: () => void;
    fetchSwarmsForConversation: (conversationId: string) => Promise<void>;
    getSwarmState: () => Record<string, any>;
  }>('store/swarmStore');
  const { SwarmSection } = await importWeb<{
    SwarmSection: (props: { activeBot: { name: string } | null; conversationId?: string | null }) => unknown;
  }>('features/swarm/SwarmSection');

  const mk = (id: string, title: string, status: string, createdAt: number, convId = 'c-page') => ({
    id,
    botId: 'b1',
    coordinatorConversationId: convId,
    title,
    goal: 'g',
    envId: 'local',
    status,
    pauseReason: '',
    maxMembers: 8,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 0,
    maxAutoWakes: 80,
    autoWakeCount: 0,
    boardSeq: 0,
    createdAt,
    updatedAt: createdAt,
    memberCounts: { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0 },
  });

  const storage = new Map<string, string>();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevFetch = globalThis.fetch;
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, String(value));
      },
    },
    matchMedia: () => ({ matches: true }),
  };
  i18n.setLocalePreference('zh-Hans');
  swarmStore.resetSwarmStoreForTest();

  const textOfNode = (node: any): string =>
    node == null
      ? ''
      : typeof node === 'string' || typeof node === 'number'
        ? String(node)
        : (node.children ?? []).map((c: any) => textOfNode(c)).join('');

  // 1 active + 55 archived = 56 total. Page 1 returns active + 49 archived (50 rows).
  const active = mk('sw-act', 'Live Swarm', 'active', 2000);
  const archivedAll = Array.from({ length: 55 }, (_, i) =>
    mk(`sw-a-${String(i).padStart(2, '0')}`, `Archived ${i}`, 'completed', 1999 - i),
  );
  const page1 = [active, ...archivedAll.slice(0, 49)];
  const page2 = archivedAll.slice(49);

  const requestedUrls: string[] = [];
  let failNextPage2 = true;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requestedUrls.push(url);
    if (!url.includes('cursor=')) {
      return new Response(
        JSON.stringify({
          swarms: page1,
          nextCursor: 'cur-page-2',
          counts: { total: 56, active: 1, archived: 55 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (failNextPage2) {
      failNextPage2 = false;
      return new Response(JSON.stringify({ error: '后端暂不可用' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        swarms: page2,
        nextCursor: null,
        counts: { total: 56, active: 1, archived: 55 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  let tree: any;
  try {
    await swarmStore.fetchSwarmsForConversation('c-page');
    assert.match(requestedUrls[0]!, /limit=50/);

    await renderer.act(async () => {
      tree = renderer.create(h(SwarmSection, { activeBot: { name: 'Alpha' }, conversationId: 'c-page' }));
    });
    const toggle = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-history-toggle');
    assert.equal(textOfNode(toggle), '查看历史 Swarm(55 条)');
    assert.equal(toggle.props['aria-expanded'], false);

    // Expand history archive -> shows 49 loaded items and remaining 6.
    await renderer.act(async () => {
      toggle.props.onClick();
    });
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-history-list').length, 1);
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-history-item').length, 49);
    const loadMoreBtn = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-load-more');
    assert.equal(textOfNode(loadMoreBtn), '加载更早记录（还有 6 条）');

    // First click fails -> displays error and retry label while keeping cursor.
    await renderer.act(async () => {
      loadMoreBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.match(requestedUrls[1]!, /cursor=cur-page-2/);
    const errNode = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-load-more-error');
    assert.ok(textOfNode(errNode).includes('加载失败：'));
    const retryBtn = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-load-more');
    assert.equal(textOfNode(retryBtn), '重试加载更多（还有 6 条）');

    // Retry succeeds -> merges remaining 6 items (55 total) and shows all-loaded footer.
    await renderer.act(async () => {
      retryBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.match(requestedUrls[2]!, /cursor=cur-page-2/);
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-history-item').length, 55);
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-load-more').length, 0);
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-load-more-error').length, 0);
    const allLoaded = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-history-all-loaded');
    assert.equal(textOfNode(allLoaded), '已显示全部 55 条历史记录');
  } finally {
    if (tree) await renderer.act(async () => tree.unmount());
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
    swarmStore.resetSwarmStoreForTest();
  }
});

test('SwarmSection and SwarmCard render upgraded metadata, summaries, deadlines, and absolute timestamps', async () => {
  const swarmStore = await importWeb<{
    resetSwarmStoreForTest: () => void;
    applySwarmEvent: (payload: Record<string, unknown>) => void;
  }>('store/swarmStore');
  const { SwarmSection } = await importWeb<{
    SwarmSection: (props: { activeBot: { name: string } | null; conversationId?: string | null }) => unknown;
  }>('features/swarm/SwarmSection');
  const { SwarmCard } = await importWeb<{
    SwarmCard: (props: { entry: Record<string, unknown> }) => unknown;
  }>('features/swarm/SwarmCard');
  const { formatTime } = await importWeb<{
    formatTime: (ts?: number) => string;
  }>('features/chat/handoff/handoffDescribe');

  const today = new Date();
  today.setHours(10, 15, 0, 0);
  const createdToday = today.getTime();
  const updatedLaterToday = createdToday + 2 * 60 * 60 * 1000;
  const deadlineLaterToday = createdToday + 5 * 60 * 60 * 1000;

  const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
  const closedYesterday = yesterday.getTime() + 60 * 60 * 1000;
  const prevDay = new Date(today.getTime() - 2 * 24 * 60 * 60 * 1000);
  const updatedPrevDay = prevDay.getTime() + 30 * 60 * 1000;

  const textOfNode = (node: any): string =>
    node == null
      ? ''
      : typeof node === 'string' || typeof node === 'number'
        ? String(node)
        : (node.children ?? []).map((c: any) => textOfNode(c)).join('');

  const mk = (overrides: Record<string, unknown>) => ({
    id: 'sw-default',
    botId: 'b1',
    coordinatorConversationId: 'c-detail',
    title: 'Default Swarm',
    goal: 'Default goal',
    envId: 'local',
    status: 'active',
    pauseReason: '',
    maxMembers: 8,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 0,
    maxAutoWakes: 80,
    autoWakeCount: 3,
    boardSeq: 0,
    createdAt: createdToday,
    updatedAt: updatedLaterToday,
    memberCounts: { total: 4, working: 2, waiting: 1, stopped: 0, killed: 0 },
    ...overrides,
  });

  const storage = new Map<string, string>();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, String(value));
      },
    },
    matchMedia: () => ({ matches: true }),
  };

  i18n.setLocalePreference('zh-Hans');
  swarmStore.resetSwarmStoreForTest();

  let tree: any;
  let cardTree: any;
  try {
    // Active primary with stopped > 0 and deadline; second active with blank goal and no stopped/deadline.
    const activePrimary = mk({
      id: 'sw-act-1',
      title: 'A very long active swarm title that wraps cleanly across two lines instead of truncating',
      goal: 'Coordinate implementation and verification',
      status: 'active',
      autoWakeCount: 5,
      maxAutoWakes: 60,
      updatedAt: updatedLaterToday + 1000,
      deadlineAt: deadlineLaterToday,
      memberCounts: { total: 5, working: 2, waiting: 1, stopped: 1, killed: 1 },
    });
    const activeSecondary = mk({
      id: 'sw-act-2',
      title: 'Secondary Active',
      createdAt: createdToday - 60_000,
      goal: '   ',
      status: 'paused',
      autoWakeCount: 1,
      maxAutoWakes: 20,
      memberCounts: { total: 2, working: 0, waiting: 2, stopped: 0, killed: 0 },
    });
    // Terminal with closeSummary taking precedence over goal and explicit closedAt.
    const doneWithSummary = mk({
      id: 'sw-done-summary',
      title: 'Done With Summary',
      goal: 'Original goal should yield to closeSummary',
      status: 'completed',
      autoWakeCount: 12,
      maxAutoWakes: 80,
      createdAt: updatedPrevDay - 3600_000,
      updatedAt: updatedPrevDay,
      closedAt: closedYesterday,
      overview: { summary: 's', closeSummary: 'Shipped PR and verified all checks', groups: [] },
      memberCounts: { total: 4, working: 0, waiting: 0, stopped: 0, killed: 0 },
    });
    // Terminal without closeSummary falls back to goal and updatedAt when closedAt is missing.
    const doneGoalFallback = mk({
      id: 'sw-done-goal',
      title: 'Done Goal Fallback',
      goal: 'Fallback goal visible',
      status: 'cancelled',
      autoWakeCount: 7,
      maxAutoWakes: 40,
      createdAt: updatedPrevDay - 7200_000,
      updatedAt: updatedPrevDay,
      overview: { summary: 's', closeSummary: '   ', groups: [] },
      memberCounts: { total: 3, working: 0, waiting: 0, stopped: 0, killed: 0 },
    });
    // Terminal with neither closeSummary nor goal omits summary node; uses createdAt if updatedAt missing.
    const doneNoSummary = mk({
      id: 'sw-done-empty',
      title: 'Done Empty Summary',
      goal: '',
      status: 'completed',
      createdAt: updatedPrevDay - 10_800_000,
      updatedAt: 0,
      memberCounts: { total: 2, working: 0, waiting: 0, stopped: 0, killed: 0 },
    });

    for (const s of [activeSecondary, activePrimary, doneWithSummary, doneGoalFallback, doneNoSummary]) {
      swarmStore.applySwarmEvent({
        botId: 'b1',
        conversationId: 'c-detail',
        swarmId: s.id,
        kind: 'updated',
        swarm: s,
      });
    }

    await renderer.act(async () => {
      tree = renderer.create(h(SwarmSection, { activeBot: { name: 'Alpha' }, conversationId: 'c-detail' }));
    });

    const primaryNode = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-section-primary');
    assert.equal(primaryNode.props['data-swarm-id'], 'sw-act-1');
    assert.ok(String(primaryNode.props.className).includes('bg-[var(--bg-surface)]'));
    const primaryTitle = primaryNode.find((n: any) => typeof n.props?.className === 'string' && n.props.className.includes('line-clamp-2') && n.type === 'span');
    assert.equal(textOfNode(primaryTitle), activePrimary.title);
    assert.equal(String(primaryTitle.props.className).includes('truncate'), false);
    assert.equal(textOfNode(primaryNode.find((n: any) => n.props?.['data-testid'] === 'swarm-card-summary')), 'Coordinate implementation and verification');
    const primaryMeta = textOfNode(primaryNode.find((n: any) => n.props?.['data-testid'] === 'swarm-card-meta'));
    assert.ok(primaryMeta.includes('2 工作中'));
    assert.ok(primaryMeta.includes('1 待命'));
    assert.ok(primaryMeta.includes('1 已停止'));
    assert.ok(primaryMeta.includes('唤醒 5/60'));
    assert.ok(primaryMeta.includes(`截止 ${formatTime(deadlineLaterToday)}`));
    const primaryTime = textOfNode(primaryNode.find((n: any) => n.props?.['data-testid'] === 'swarm-card-time'));
    assert.equal(primaryTime, formatTime(createdToday));
    assert.notEqual(primaryTime, formatTime(updatedLaterToday));
    assert.equal(primaryTime.includes('刚刚'), false);
    assert.ok(textOfNode(primaryNode).includes('查看详情'));

    const secondaryNode = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-section-active');
    assert.equal(secondaryNode.props['data-swarm-id'], 'sw-act-2');
    assert.equal(secondaryNode.findAll((n: any) => n.props?.['data-testid'] === 'swarm-card-summary').length, 0);
    assert.equal(secondaryNode.findAll((n: any) => n.props?.['data-testid'] === 'swarm-card-deadline').length, 0);
    const secondaryMeta = textOfNode(secondaryNode.find((n: any) => n.props?.['data-testid'] === 'swarm-card-meta'));
    assert.equal(secondaryMeta.includes('已停止'), false);
    assert.ok(secondaryMeta.includes('唤醒 1/20'));

    // Expand history and assert archive styling, summaries, memberTotal, and timestamp fallbacks.
    await renderer.act(async () => {
      tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-history-toggle').props.onClick();
    });
    const histItems = tree.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-history-item');
    assert.equal(histItems.length, 3);
    const byId = (id: string) => histItems.find((n: any) => n.props['data-swarm-id'] === id);

    const histSummaryNode = byId('sw-done-summary');
    assert.ok(String(histSummaryNode.props.className).includes('bg-transparent'));
    assert.equal(textOfNode(histSummaryNode.find((n: any) => n.props?.['data-testid'] === 'swarm-card-summary')), 'Shipped PR and verified all checks');
    const histSummaryMeta = textOfNode(histSummaryNode.find((n: any) => n.props?.['data-testid'] === 'swarm-card-meta'));
    assert.ok(histSummaryMeta.includes('4 名成员'));
    assert.equal(histSummaryMeta.includes('工作中'), false);
    assert.ok(histSummaryMeta.includes('唤醒 12/80'));
    assert.equal(textOfNode(histSummaryNode.find((n: any) => n.props?.['data-testid'] === 'swarm-history-card-time')), formatTime(closedYesterday));
    assert.ok(textOfNode(histSummaryNode).includes('查看详情'));

    const histGoalNode = byId('sw-done-goal');
    assert.equal(textOfNode(histGoalNode.find((n: any) => n.props?.['data-testid'] === 'swarm-card-summary')), 'Fallback goal visible');
    assert.equal(textOfNode(histGoalNode.find((n: any) => n.props?.['data-testid'] === 'swarm-history-card-time')), formatTime(updatedPrevDay));

    const histEmptyNode = byId('sw-done-empty');
    assert.equal(histEmptyNode.findAll((n: any) => n.props?.['data-testid'] === 'swarm-card-summary').length, 0);
    assert.equal(textOfNode(histEmptyNode.find((n: any) => n.props?.['data-testid'] === 'swarm-history-card-time')), formatTime(updatedPrevDay - 10_800_000));

    // Verify zh-Hant and en translations for the new card labels.
    i18n.setLocalePreference('zh-Hant');
    await renderer.act(async () => {
      tree.update(h(SwarmSection, { activeBot: { name: 'Alpha' }, conversationId: 'c-detail' }));
    });
    const zhHantPrimary = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-section-primary');
    assert.ok(textOfNode(zhHantPrimary).includes('喚醒 5/60'));
    assert.ok(textOfNode(zhHantPrimary).includes(`截止 ${formatTime(deadlineLaterToday)}`));
    assert.ok(textOfNode(zhHantPrimary).includes('檢視詳情'));

    i18n.setLocalePreference('en');
    await renderer.act(async () => {
      tree.update(h(SwarmSection, { activeBot: { name: 'Alpha' }, conversationId: 'c-detail' }));
    });
    const enPrimary = tree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-section-primary');
    assert.ok(textOfNode(enPrimary).includes('Wakes 5/60'));
    assert.ok(textOfNode(enPrimary).includes(`Due ${formatTime(deadlineLaterToday)}`));
    assert.ok(textOfNode(enPrimary).includes('View details'));

    // Main chat SwarmCard timestamps: initializing (anchor.at), active (createdAt), terminal (closedAt ?? updatedAt ?? createdAt).
    i18n.setLocalePreference('zh-Hans');
    const makeEntry = (swarmId: string, at: number) => ({
      id: `e-${swarmId}`,
      conversationId: 'c-detail',
      kind: 'app.swarm-card',
      role: 'swarm-card',
      text: '',
      ts: at,
      seq: 1,
      swarmCard: { swarmId, botId: 'b1', title: 'Card', goal: 'Goal', at },
    });

    await renderer.act(async () => {
      cardTree = renderer.create(h(SwarmCard, { entry: makeEntry('sw-unloaded', createdToday) }));
    });
    assert.equal(textOfNode(cardTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-time')), formatTime(createdToday));

    await renderer.act(async () => {
      cardTree.update(h(SwarmCard, { entry: makeEntry('sw-act-1', updatedPrevDay) }));
    });
    assert.equal(textOfNode(cardTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-time')), formatTime(createdToday));
    assert.ok(textOfNode(cardTree.root).includes('暂停'));
    assert.ok(textOfNode(cardTree.root).includes('打开 Swarm'));

    await renderer.act(async () => {
      cardTree.update(h(SwarmCard, { entry: makeEntry('sw-done-summary', createdToday) }));
    });
    assert.equal(textOfNode(cardTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-time')), formatTime(closedYesterday));

    await renderer.act(async () => {
      cardTree.update(h(SwarmCard, { entry: makeEntry('sw-done-goal', createdToday) }));
    });
    assert.equal(textOfNode(cardTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-time')), formatTime(updatedPrevDay));
  } finally {
    if (cardTree) await renderer.act(async () => cardTree.unmount());
    if (tree) await renderer.act(async () => tree.unmount());
    i18n.setLocalePreference('zh-Hans');
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
    swarmStore.resetSwarmStoreForTest();
  }
});
