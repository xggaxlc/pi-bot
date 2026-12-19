/**
 * Swarm 成员卡：ACP 智能体成员的只读徽标展示（前端只读，不提供切换控件）。
 *
 * 判据：
 * - ACP 成员（`acpAgentId` 非空）只渲染 `swarm-member-acp-badge`，不渲染原生模型 / thinking 徽标；
 * - 徽标短标签走 `formatAcpPlatformLabel`（`antigravity` → `agy`），`title` / 无障碍标签给全名
 *   （优先 ACP 智能体配置里的展示名，取不到或未知 id 就用原始 id）；
 * - 原生模型成员（`acpAgentId` 空/缺省）的展示保持原样。
 */
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { h, importWeb } from './helpers/web.js';
import { renderElement } from './helpers/web-render.js';

const i18n = await importWeb<{ setLocalePreference: (pref: string) => string }>('lib/i18n');
const { INITIAL_STATE, resetStore } = await importWeb<{
  INITIAL_STATE: Record<string, unknown>;
  resetStore: (initial?: Record<string, unknown>) => void;
}>('store/state');
const { SwarmMembersTab, resolveMemberAcpAgentId, resolveMemberAcpDisplay } = await importWeb<{
  SwarmMembersTab: (props: { swarm: Record<string, unknown>; availableModels: Record<string, unknown>[] }) => unknown;
  resolveMemberAcpAgentId: (member: Record<string, unknown>) => string;
  resolveMemberAcpDisplay: (
    member: Record<string, unknown>,
    acpAgents: readonly { id: string; name: string }[],
  ) => { agentId: string; shortLabel: string; displayName: string } | null;
}>('features/swarm/SwarmMembersTab');

i18n.setLocalePreference('zh-Hans');

afterEach(() => {
  resetStore();
});

const baseMember = {
  swarmId: 'sw1',
  botId: 'b1',
  conversationId: 'c1',
  role: 'worker',
  state: 'waiting',
  workspaceMode: 'inherit',
  workspacePath: '',
  workspaceBranch: '',
  baseCommit: '',
  lastDeliveredSeq: 2,
  lastReadSeq: 2,
  wakeCount: 3,
  error: '',
  createdAt: 1000,
  updatedAt: 1000,
};

function makeSwarm(members: Record<string, unknown>[]) {
  return {
    id: 'sw1',
    botId: 'b1',
    coordinatorConversationId: 'c1',
    title: 'Test',
    goal: 'Goal',
    envId: 'local',
    repoPath: '',
    status: 'active' as const,
    pauseReason: '',
    maxMembers: 16,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 0,
    maxAutoWakes: 80,
    autoWakeCount: 0,
    boardSeq: 0,
    createdAt: 1000,
    updatedAt: 1000,
    memberCounts: { total: members.length, working: 0, waiting: members.length, stopped: 0, killed: 0 },
    members,
  };
}

const AVAILABLE_MODELS = [
  {
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5',
    provider: 'anthropic',
    thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
    contextWindow: 200000,
  },
];

function textOf(node: any): string {
  return node
    .findAll((child: any) => typeof child.children?.[0] === 'string')
    .flatMap((child: any) => child.children.filter((c: unknown) => typeof c === 'string'))
    .join('');
}

test('resolveMemberAcpAgentId/resolveMemberAcpDisplay: 规范化、短标签、展示名与未知 id 回退', () => {
  assert.equal(resolveMemberAcpAgentId({}), '');
  assert.equal(resolveMemberAcpAgentId({ acpAgentId: '   ' }), '');
  assert.equal(resolveMemberAcpAgentId({ acpAgentId: ' antigravity ' }), 'antigravity');

  assert.equal(resolveMemberAcpDisplay({}, []), null);
  assert.equal(resolveMemberAcpDisplay({ acpAgentId: '' }, [{ id: 'antigravity', name: 'Antigravity' }]), null);

  // 已知 id + 配置里有展示名：短标签仍是 agy，全名用展示名。
  assert.deepEqual(
    resolveMemberAcpDisplay({ acpAgentId: 'antigravity' }, [{ id: 'antigravity', name: 'Antigravity' }]),
    { agentId: 'antigravity', shortLabel: 'agy', displayName: 'Antigravity' },
  );

  // 配置还没加载到 / 名称为空：全名回退原始 id。
  assert.deepEqual(resolveMemberAcpDisplay({ acpAgentId: 'codex' }, []), {
    agentId: 'codex',
    shortLabel: 'codex',
    displayName: 'codex',
  });
  assert.deepEqual(resolveMemberAcpDisplay({ acpAgentId: '  codebuddy  ' }, [{ id: 'codebuddy', name: '  ' }]), {
    agentId: 'codebuddy',
    shortLabel: 'codebuddy',
    displayName: 'codebuddy',
  });

  // 未知 id 原样显示（不因为查不到就空白）。
  assert.deepEqual(resolveMemberAcpDisplay({ acpAgentId: 'my-custom-agent' }, [{ id: 'antigravity', name: 'Antigravity' }]), {
    agentId: 'my-custom-agent',
    shortLabel: 'my-custom-agent',
    displayName: 'my-custom-agent',
  });
});

test('SwarmMembersTab: ACP 成员只渲染 ACP 徽标，不渲染模型/thinking 徽标；原生成员不变', () => {
  resetStore({
    ...INITIAL_STATE,
    session: {
      ...(INITIAL_STATE.session as Record<string, unknown>),
      acpAgents: [{ id: 'antigravity', name: 'Antigravity' }],
    },
  });

  const tree = renderElement(
    h(SwarmMembersTab, {
      swarm: makeSwarm([
        {
          ...baseMember,
          name: 'native',
          modelProvider: 'anthropic',
          modelId: 'claude-sonnet-4-5',
          thinkingLevel: 'xhigh',
        },
        {
          ...baseMember,
          name: 'agy-member',
          acpAgentId: 'antigravity',
          // 即便后端残留了原生模型字段，ACP 成员也不展示它们。
          modelProvider: 'anthropic',
          modelId: 'claude-sonnet-4-5',
          thinkingLevel: 'xhigh',
        },
        {
          ...baseMember,
          name: 'custom-member',
          acpAgentId: 'my-custom-agent',
        },
        {
          ...baseMember,
          name: 'blank-acp',
          acpAgentId: '   ',
          modelId: 'solo-model',
        },
        {
          ...baseMember,
          name: 'agent-without-name',
          acpAgentId: 'codex',
        },
      ]),
      availableModels: AVAILABLE_MODELS,
    }),
  );

  try {
    // 原生成员（native、blank-acp 的 acpAgentId 是空白 => 原生）保持模型徽标。
    const modelBadges = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-model-badge');
    assert.equal(modelBadges.length, 2);
    assert.deepEqual(
      modelBadges.map((badge: any) => badge.props.title),
      ['anthropic/claude-sonnet-4-5', 'solo-model'],
    );

    const thinkingBadges = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-thinking-badge');
    assert.equal(thinkingBadges.length, 1);
    assert.match(String(thinkingBadges[0]?.props.title), /XHigh/);

    // ACP 成员：agy-member（配置里有展示名）、custom-member（未知 id）、agent-without-name（配置里没有）。
    const acpBadges = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-acp-badge');
    assert.equal(acpBadges.length, 3);
    assert.deepEqual(acpBadges.map((badge: any) => textOf(badge)), [
      'ACP · agy',
      'ACP · my-custom-agent',
      'ACP · codex',
    ]);
    assert.deepEqual(
      acpBadges.map((badge: any) => badge.props.title),
      ['ACP 智能体：Antigravity', 'ACP 智能体：my-custom-agent', 'ACP 智能体：codex'],
    );
    assert.deepEqual(
      acpBadges.map((badge: any) => badge.props['aria-label']),
      ['ACP 智能体：Antigravity', 'ACP 智能体：my-custom-agent', 'ACP 智能体：codex'],
    );

    // 成员卡保持只读：没有下拉、没有可切换模型的交互控件。
    assert.equal(tree.root.findAllByType('select').length, 0);
    assert.equal(
      tree.root.findAll((node: any) => node.type === 'button' && /ACP/.test(textOf(node))).length,
      0,
    );
  } finally {
    tree.unmount();
  }
});
