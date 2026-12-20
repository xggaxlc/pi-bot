import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb } from './helpers/web.js';
import { renderElement, renderer } from './helpers/web-render.js';

const i18n = await importWeb<{ setLocalePreference: (pref: string) => string }>('lib/i18n');
const display = await importWeb<{
  hasMemberHierarchy: (members: Record<string, unknown>[]) => boolean;
  countAliveDescendants: (members: Record<string, unknown>[], rootName: string) => number;
  ancestorMemberNames: (members: Record<string, unknown>[], targetName: string) => string[];
  buildMemberTree: (members: Record<string, unknown>[], status: string) => Record<string, any>[];
  parseAutoFallbackBody: (body: string) => { isAutoFallback: boolean; cleanBody: string };
}>('features/swarm/swarmDisplay');

const { SwarmMembersTab } = await importWeb<{
  SwarmMembersTab: (props: { swarm: Record<string, unknown>; availableModels: Record<string, unknown>[] }) => unknown;
}>('features/swarm/SwarmMembersTab');

i18n.setLocalePreference('zh-Hans');

function makeMember(overrides: Record<string, unknown>) {
  return {
    swarmId: 'sw1',
    botId: 'b1',
    conversationId: `c-${String(overrides.name)}`,
    role: 'worker',
    state: 'waiting',
    parentName: '',
    depth: 1,
    workspaceMode: 'inherit',
    workspacePath: '',
    workspaceBranch: '',
    baseCommit: '',
    lastDeliveredSeq: 0,
    lastReadSeq: 0,
    wakeCount: 0,
    error: '',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeSwarm(members: Record<string, unknown>[], status = 'active') {
  return {
    id: 'sw1',
    botId: 'b1',
    coordinatorConversationId: 'c0',
    title: 'HierarchyUI',
    goal: 'Test tree view',
    envId: 'local',
    repoPath: '',
    status,
    pauseReason: '',
    maxMembers: 48,
    maxConcurrent: 8,
    maxBoardMessages: 400,
    botMessageCount: 0,
    maxAutoWakes: 160,
    autoWakeCount: 0,
    maxDepth: 2,
    maxChildrenPerMember: 6,
    boardSeq: 0,
    createdAt: 1000,
    updatedAt: 1000,
    memberCounts: {
      total: members.length,
      working: members.filter((m) => m.state === 'working').length,
      waiting: members.filter((m) => m.state === 'waiting').length,
      stopped: members.filter((m) => m.state === 'stopped').length,
      killed: members.filter((m) => m.state === 'killed').length,
    },
    members,
  };
}

test('hierarchy display helpers: auto-fallback parent target, tree sorting, orphan fallback, and cycle safety', () => {
  assert.deepEqual(
    display.parseAutoFallbackBody(
      '@lead-a [自动代发] 分身 sub-a1 本轮结束未主动发帖，以下是最终回复摘要：\n\n汇报父节点。',
    ),
    { isAutoFallback: true, cleanBody: '汇报父节点。' },
  );

  assert.equal(display.hasMemberHierarchy([makeMember({ name: 'a' })]), false);
  const members = [
    makeMember({ name: 'lead-a', state: 'waiting', createdAt: 1 }),
    makeMember({ name: 'sub-a1', parentName: 'lead-a', depth: 2, state: 'working', createdAt: 2 }),
    makeMember({ name: 'sub-a2', parentName: 'lead-a', depth: 2, state: 'killed', createdAt: 3 }),
    makeMember({ name: 'orphan', parentName: 'ghost', depth: 2, state: 'waiting', createdAt: 4 }),
    makeMember({ name: 'cyc-1', parentName: 'cyc-2', depth: 2, state: 'waiting', createdAt: 5 }),
    makeMember({ name: 'cyc-2', parentName: 'cyc-1', depth: 2, state: 'waiting', createdAt: 6 }),
  ];
  assert.equal(display.hasMemberHierarchy(members), true);
  assert.equal(display.countAliveDescendants(members, 'lead-a'), 1);
  assert.deepEqual(display.ancestorMemberNames(members, 'sub-a1'), ['lead-a']);

  const tree = display.buildMemberTree(members, 'active');
  const rootNames = tree.map((n) => n.member.name);
  assert.equal(rootNames.includes('lead-a'), true);
  assert.equal(rootNames.includes('orphan'), true);
  assert.equal(rootNames.includes('cyc-1') || rootNames.includes('cyc-2'), true);
  const leadNode = tree.find((n) => n.member.name === 'lead-a')!;
  assert.equal(leadNode.descendantCount, 2);
  assert.equal(leadNode.workingDescendantCount, 1);
  assert.deepEqual(
    leadNode.children.map((c: any) => c.member.name),
    ['sub-a1', 'sub-a2'],
  );
  const orphanNode = tree.find((n) => n.member.name === 'orphan')!;
  assert.equal(orphanNode.orphanParent, 'ghost');
});

test('SwarmMembersTab hides view switch when flat, shows grouped/tree switch with hierarchy, and jumps via parent chip', () => {
  const flatTree = renderElement(
    h(SwarmMembersTab, {
      swarm: makeSwarm([makeMember({ name: 'only-l1' })]),
      availableModels: [],
    }),
  );
  try {
    assert.equal(
      flatTree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-members-view-tree').length,
      0,
    );
  } finally {
    flatTree.unmount();
  }

  const nestedTree = renderElement(
    h(SwarmMembersTab, {
      swarm: makeSwarm([
        makeMember({ name: 'lead-active', state: 'waiting' }),
        makeMember({ name: 'sub-work', parentName: 'lead-active', depth: 2, state: 'working' }),
        makeMember({ name: 'lead-idle', state: 'waiting' }),
        makeMember({ name: 'sub-idle', parentName: 'lead-idle', depth: 2, state: 'waiting' }),
      ]),
      availableModels: [],
    }),
  );
  try {
    // Starts in grouped view with parent link buttons on depth-2 cards.
    const parentLinks = nestedTree.root.findAll(
      (node: any) => node.props?.['data-testid'] === 'swarm-member-parent-link',
    );
    assert.equal(parentLinks.length, 2);

    // Clicking parent link jumps into tree view.
    renderer.act(() => {
      parentLinks[0]!.props.onClick();
    });
    assert.ok(nestedTree.root.find((node: any) => node.props?.['data-testid'] === 'swarm-members-tree'));
    // Active subtree auto-expanded (sub-work visible), idle subtree collapsed by default (sub-idle hidden).
    const visibleMembers = nestedTree.root
      .findAll((node: any) => node.props?.['data-testid'] === 'swarm-tree-node')
      .map((node: any) => node.props['data-member']);
    assert.equal(visibleMembers.includes('sub-work'), true);
    assert.equal(visibleMembers.includes('sub-idle'), false);
  } finally {
    nestedTree.unmount();
  }
});
