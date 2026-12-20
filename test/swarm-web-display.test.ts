import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb } from './helpers/web.js';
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
      mentions: ['coordinator'],
      urgent: false,
      body: '@coordinator [自动代发] 分身 agy 本轮结束未主动发帖，以下是最终回复摘要：\n\n完成。',
      createdAt: 2000,
    },
  ]);
  assert.equal(steps[0]!.preview, 'start');
  assert.equal(steps[1]!.isAutoFallback, true);
  assert.equal(steps[1]!.preview, '完成。');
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
        repoPath: '',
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
            workspaceMode: 'inherit',
            workspacePath: '',
            workspaceBranch: '',
            baseCommit: '',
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
    assert.equal(text.includes('1/1'), false);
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
        repoPath: '',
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
            workspaceMode: 'inherit',
            workspacePath: '',
            workspaceBranch: '',
            baseCommit: '',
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

function allButtonText(node: any): string {
  return node
    .findAll((child: any) => typeof child.children?.[0] === 'string')
    .flatMap((child: any) => child.children.filter((c: unknown) => typeof c === 'string'))
    .join('');
}
