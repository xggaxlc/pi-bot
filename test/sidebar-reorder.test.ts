import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sidebar-reorder-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { DomainStore } = await import('../src/domain/store.js');

const { Sidebar } = await importWeb<{ Sidebar: any }>('features/sidebar/Sidebar');
const { SidebarBotList } = await importWeb<{ SidebarBotList: any }>('features/sidebar/SidebarBotList');
const { SidebarBotRow } = await importWeb<{ SidebarBotRow: any }>('features/sidebar/SidebarBotRow');
const {
  groupUnpinnedBots,
  planBotReorder,
  planGroupReorder,
  resolveBotGroupId,
  sortPinnedBots,
  sortSectionBots,
  sortSidebarGroups,
} = await importWeb<typeof import('../web/src/features/sidebar/sidebarHelpers.js')>(
  'features/sidebar/sidebarHelpers',
);
const { evaluateSidebarDropPreview } = await importWeb<
  typeof import('../web/src/features/sidebar/useSidebarDrag.js')
>('features/sidebar/useSidebarDrag');
const { store, resetStore } = await importWeb<{
  store: { get(): { session: { bots: any[]; groups: any[] } } };
  resetStore: () => void;
}>('store/state');
const { setBots, setGroups } = await importWeb<{
  setBots: (next: any) => void;
  setGroups: (next: any) => void;
}>('app/appStore');
const { useBotActions } = await importWeb<{
  useBotActions: (params: {
    loadBootstrap: () => Promise<void>;
    onCreatedFromTemplate: () => void;
  }) => Record<string, any>;
}>('app/useBotActions');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

function jsonPut(urlPath: string, body: unknown) {
  return app.request(`http://localhost${urlPath}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function jsonPatch(urlPath: string, body: unknown) {
  return app.request(`http://localhost${urlPath}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('后端排序：置顶只能组内调序，非置顶可组内调序、跨组移动、移出到全部智能体并持久化', async () => {
  const gWork = platform.store.createGroup('工作');
  const gLife = platform.store.createGroup('生活');

  const p1 = platform.store.createBot({ name: '置顶甲', group: gWork.id });
  const p2 = platform.store.createBot({ name: '置顶乙' });
  await jsonPatch(`/api/bots/${p1.id}`, { pinned: true });
  await jsonPatch(`/api/bots/${p2.id}`, { pinned: true });

  const w1 = platform.store.createBot({ name: '工作一', group: gWork.id });
  const w2 = platform.store.createBot({ name: '工作二', group: gWork.id });
  const l1 = platform.store.createBot({ name: '生活一', group: gLife.id });
  const u1 = platform.store.createBot({ name: '自由一' });
  const untouched = platform.store.createBot({ name: '未改动Bot', group: gLife.id });
  const untouchedBeforeYaml = fs.readFileSync(path.join(data, 'bots', untouched.id, 'bot.yaml'), 'utf8');

  // 1. 置顶区组内排序：只写 pinnedOrder，不改 group
  const resPinned = await jsonPut('/api/bots/reorder', {
    section: 'pinned',
    botIds: [p2.id, p1.id],
  });
  assert.equal(resPinned.status, 200);
  const p1After = platform.store.getBot(p1.id)!;
  const p2After = platform.store.getBot(p2.id)!;
  assert.equal(p2After.pinnedOrder, 0);
  assert.equal(p1After.pinnedOrder, 1);
  assert.equal(p1After.group, gWork.id, '置顶内重排不得破坏原分组归属');

  // 2. 反控：置顶与非置顶严禁越界重排
  const badPinIntoGroup = await jsonPut('/api/bots/reorder', {
    section: 'group',
    groupId: gWork.id,
    botIds: [p1.id, w1.id],
  });
  assert.equal(badPinIntoGroup.status, 400);

  const badPinIntoUngrouped = await jsonPut('/api/bots/reorder', {
    section: 'ungrouped',
    botIds: [p2.id, u1.id],
  });
  assert.equal(badPinIntoUngrouped.status, 400);

  const badUnpinnedIntoPinned = await jsonPut('/api/bots/reorder', {
    section: 'pinned',
    botIds: [p1.id, w1.id],
  });
  assert.equal(badUnpinnedIntoPinned.status, 400);

  // 3. 工作组内调序，并顺带把「生活一」跨组拖入工作组第 1 位，同时把「自由一」也排进工作组
  const resGroupMove = await jsonPut('/api/bots/reorder', {
    section: 'group',
    groupId: gWork.id,
    botIds: [w2.id, l1.id, w1.id],
  });
  assert.equal(resGroupMove.status, 200);
  assert.equal(platform.store.getBot(w2.id)?.sortOrder, 0);
  assert.equal(platform.store.getBot(l1.id)?.group, gWork.id);
  assert.equal(platform.store.getBot(l1.id)?.sortOrder, 1);
  assert.equal(platform.store.getBot(w1.id)?.sortOrder, 2);

  // 未涉及的 Bot yaml 不得被改写
  const untouchedAfterYaml = fs.readFileSync(path.join(data, 'bots', untouched.id, 'bot.yaml'), 'utf8');
  assert.equal(untouchedAfterYaml, untouchedBeforeYaml, '重排其他分组时不得顺手写回无关 Bot 文件');

  // 4. 拖出工作组到「全部智能体」（ungrouped）并排在「自由一」前面
  const resUngrouped = await jsonPut('/api/bots/reorder', {
    section: 'ungrouped',
    botIds: [w1.id, u1.id],
  });
  assert.equal(resUngrouped.status, 200);
  assert.equal(platform.store.getBot(w1.id)?.group, null);
  assert.equal(platform.store.getBot(w1.id)?.sortOrder, 0);
  assert.equal(platform.store.getBot(u1.id)?.group, null);
  assert.equal(platform.store.getBot(u1.id)?.sortOrder, 1);

  // 5. 取消置顶：清掉 pinnedOrder，同时保留原分组归属与原组内 sortOrder
  const pinnedOrdered = platform.store.createBot({ name: '带序置顶', group: gWork.id });
  await jsonPut('/api/bots/reorder', {
    section: 'group',
    groupId: gWork.id,
    botIds: [w2.id, pinnedOrdered.id, l1.id],
  });
  await jsonPatch(`/api/bots/${pinnedOrdered.id}`, { pinned: true });
  await jsonPut('/api/bots/reorder', {
    section: 'pinned',
    botIds: [pinnedOrdered.id, p2.id, p1.id],
  });
  const resUnpinOrdered = await jsonPatch(`/api/bots/${pinnedOrdered.id}`, { pinned: false, pinnedOrder: 99 });
  assert.equal(resUnpinOrdered.status, 200);
  assert.equal(platform.store.getBot(pinnedOrdered.id)?.pinnedOrder, undefined, '取消置顶必须清除 pinnedOrder');
  assert.equal(platform.store.getBot(pinnedOrdered.id)?.sortOrder, 1, '取消置顶必须保留原组内 sortOrder');

  // 同时再测试 p1 取消置顶与 PATCH group: null 清 sortOrder
  const resUnpin = await jsonPatch(`/api/bots/${p1.id}`, { pinned: false });
  assert.equal(resUnpin.status, 200);
  const p1Unpinned = platform.store.getBot(p1.id)!;
  assert.equal(p1Unpinned.pinned, undefined);
  assert.equal(p1Unpinned.pinnedOrder, undefined);
  assert.equal(p1Unpinned.group, gWork.id);
  const p1Yaml = fs.readFileSync(path.join(data, 'bots', p1.id, 'bot.yaml'), 'utf8');
  assert.doesNotMatch(p1Yaml, /pinnedOrder:/);

  const resDetachGroup = await jsonPatch(`/api/bots/${pinnedOrdered.id}`, { group: null });
  assert.equal(resDetachGroup.status, 200);
  assert.equal(platform.store.getBot(pinnedOrdered.id)?.group, null);
  assert.equal(platform.store.getBot(pinnedOrdered.id)?.sortOrder, undefined, '移出分组后应清掉原组 sortOrder');

  // 还原 w2 / l1 顺序以供后续断言
  await jsonPut('/api/bots/reorder', {
    section: 'group',
    groupId: gWork.id,
    botIds: [w2.id, l1.id],
  });

  // 6. 冷启动重读与 bootstrap 一致性
  const coldStore = new DomainStore();
  const coldWorkBots = coldStore.listBots().filter((b) => !b.pinned && b.group === gWork.id);
  assert.deepEqual(
    coldWorkBots.map((b) => b.id),
    [w2.id, l1.id, p1.id],
    '已排序的在前，未设置 sortOrder 的同组 Bot 排在后面',
  );
  const coldUngrouped = coldStore.listBots().filter((b) => !b.pinned && !b.group);
  assert.deepEqual(
    coldUngrouped.map((b) => b.id),
    [w1.id, u1.id, 'pi-bot', pinnedOrdered.id],
    '已排序的未分组 Bot 在前，未设 sortOrder 的默认种子 pi-bot 与新移出 Bot 按 createdAt 排在后面',
  );

  // 6b. 通过 PATCH /api/bots/:id 菜单式移组会清掉旧 sortOrder，避免直接抢占目标组首位
  const patchedMove = await jsonPatch(`/api/bots/${u1.id}`, { group: gWork.id });
  assert.equal(patchedMove.status, 200);
  assert.equal(platform.store.getBot(u1.id)?.group, gWork.id);
  assert.equal(platform.store.getBot(u1.id)?.sortOrder, undefined);
  assert.deepEqual(
    platform.store
      .listBots()
      .filter((b) => !b.pinned && b.group === gWork.id)
      .map((b) => b.id),
    [w2.id, l1.id, p1.id, u1.id],
  );

  // 7. 隐藏 Bot 撞号保护：同一分组内的隐藏 Bot 在重排可见 Bot 后顺延到末尾
  const hiddenBot = platform.store.createBot({ name: '隐藏成员', group: gWork.id });
  platform.store.saveBot({ ...hiddenBot, hidden: true, sortOrder: 0 });
  const resWithHidden = await jsonPut('/api/bots/reorder', {
    section: 'group',
    groupId: gWork.id,
    botIds: [l1.id, w2.id],
  });
  assert.equal(resWithHidden.status, 200);
  assert.equal(platform.store.getBot(hiddenBot.id)?.sortOrder, 2);

  // 7b. 批量重排只触发一次全局 bots 通知
  let botNotifications = 0;
  const freshNotifyStore = new DomainStore();
  freshNotifyStore.setChangeListener((what) => {
    if (what === 'bots') botNotifications += 1;
  });
  freshNotifyStore.reorderBots({ section: 'group', groupId: gWork.id, botIds: [w2.id, l1.id] });
  assert.equal(botNotifications, 1, '一次批量重排最多只发一次 bots 变更通知');

  // 8. 非法入参校验：404 / 400
  assert.equal(
    (await jsonPut('/api/bots/reorder', { section: 'ungrouped', botIds: ['no-such-bot'] })).status,
    404,
  );
  assert.equal(
    (await jsonPut('/api/bots/reorder', { section: 'group', groupId: 'no-such-group', botIds: [w2.id] })).status,
    404,
  );
  assert.equal(
    (await jsonPut('/api/bots/reorder', { section: 'ungrouped', botIds: [] })).status,
    400,
  );
  assert.equal(
    (await jsonPut('/api/bots/reorder', { section: 'ungrouped', botIds: [w1.id, w1.id] })).status,
    400,
  );
});

test('后端分组排序：置顶分组与未置顶分组各自区段内调整顺序并持久化', async () => {
  const ga = platform.store.createGroup('A组');
  const gb = platform.store.createGroup('B组');
  const gp1 = platform.store.createGroup('置顶组1');
  const gp2 = platform.store.createGroup('置顶组2');
  await jsonPatch(`/api/groups/${gp1.id}`, { pinned: true });
  await jsonPatch(`/api/groups/${gp2.id}`, { pinned: true });

  // 置顶分组调序
  const rPinned = await jsonPut('/api/groups/reorder', {
    pinned: true,
    groupIds: [gp2.id, gp1.id],
  });
  assert.equal(rPinned.status, 200);
  assert.equal(platform.store.getGroup(gp2.id)?.pinnedOrder, 0);
  assert.equal(platform.store.getGroup(gp1.id)?.pinnedOrder, 1);

  // 未置顶分组调序
  const rUnpinned = await jsonPut('/api/groups/reorder', {
    pinned: false,
    groupIds: [gb.id, ga.id],
  });
  assert.equal(rUnpinned.status, 200);
  assert.equal(platform.store.getGroup(gb.id)?.sortOrder, 0);
  assert.equal(platform.store.getGroup(ga.id)?.sortOrder, 1);

  // 反控：跨区混排直接拒绝
  assert.equal(
    (await jsonPut('/api/groups/reorder', { pinned: true, groupIds: [gp2.id, ga.id] })).status,
    400,
  );
  assert.equal(
    (await jsonPut('/api/groups/reorder', { pinned: false, groupIds: [gb.id, gp1.id] })).status,
    400,
  );
  assert.equal(
    (await jsonPut('/api/groups/reorder', { pinned: false, groupIds: ['missing-group'] })).status,
    404,
  );

  // 冷启动重读与前端排序一致性
  const coldGroups = new DomainStore().listGroups();
  const sorted = sortSidebarGroups(coldGroups);
  assert.equal(sorted[0]?.id, gp2.id);
  assert.equal(sorted[1]?.id, gp1.id);
  const gbIdx = sorted.findIndex((g) => g.id === gb.id);
  const gaIdx = sorted.findIndex((g) => g.id === ga.id);
  assert.ok(gbIdx > 1 && gbIdx < gaIdx);

  // 取消分组置顶后清掉 pinnedOrder 并保留原 sortOrder
  await jsonPatch(`/api/groups/${gp1.id}`, { pinned: false });
  assert.equal(platform.store.getGroup(gp1.id)?.pinned, undefined);
  assert.equal(platform.store.getGroup(gp1.id)?.pinnedOrder, undefined);
});

test('前端排序规划与纯函数：组内 / 跨组 / 移出分组 / 置顶隔离 / 分组调序', () => {
  const groups = [
    { id: 'g1', name: '工作', sortOrder: 1, createdAt: 1, updatedAt: 1 },
    { id: 'g2', name: '项目', sortOrder: 0, createdAt: 2, updatedAt: 2 },
    { id: 'gp', name: '高频', pinned: true, pinnedOrder: 0, createdAt: 3, updatedAt: 3 },
  ];
  assert.deepEqual(
    sortSidebarGroups([...groups]).map((g) => g.id),
    ['gp', 'g2', 'g1'],
  );

  const bots = [
    { id: 'p1', name: '置顶1', group: 'g1', pinned: true, pinnedOrder: 1, sortOrder: 0, createdAt: 1, updatedAt: 1 },
    { id: 'p2', name: '置顶2', group: null, pinned: true, pinnedOrder: 0, createdAt: 2, updatedAt: 2 },
    { id: 'b1', name: 'Bot1', group: 'g1', sortOrder: 0, createdAt: 3, updatedAt: 3 },
    { id: 'b2', name: 'Bot2', group: 'g1', sortOrder: 1, createdAt: 4, updatedAt: 4 },
    { id: 'b3', name: 'Bot3', group: 'g2', sortOrder: 0, createdAt: 5, updatedAt: 5 },
    { id: 'b4', name: 'Bot4', group: null, createdAt: 6, updatedAt: 6 },
  ] as any[];

  assert.deepEqual(
    sortPinnedBots(bots.filter((b) => b.pinned)).map((b) => b.id),
    ['p2', 'p1'],
  );
  assert.deepEqual(
    sortSectionBots(bots.filter((b) => !b.pinned && b.group === 'g1')).map((b) => b.id),
    ['b1', 'b2'],
  );
  const grouped = groupUnpinnedBots(bots.filter((b) => !b.pinned));
  assert.deepEqual(grouped.groupMap.get('g1')?.map((b) => b.id), ['b1', 'b2']);
  assert.deepEqual(grouped.ungroupedBots.map((b) => b.id), ['b4']);

  // 落回自身位置（index=0 或 index=1）视为无变化
  assert.deepEqual(
    planBotReorder({ bots, groups, botId: 'b1', target: { section: 'group', groupId: 'g1', index: 0 } }),
    { ok: true, changed: false },
  );
  assert.deepEqual(
    planBotReorder({ bots, groups, botId: 'b1', target: { section: 'group', groupId: 'g1', index: 1 } }),
    { ok: true, changed: false },
  );

  // 组内移动：b1 移到 b2 后（index=2）
  const intra = planBotReorder({ bots, groups, botId: 'b1', target: { section: 'group', groupId: 'g1', index: 2 } });
  assert.equal(intra.ok && intra.changed, true);
  if (intra.ok && intra.changed) {
    assert.deepEqual(intra.payload, { section: 'group', groupId: 'g1', botIds: ['b2', 'b1'] });
  }

  // 跨组移动：b3 从 g2 拖入 g1 第 1 位
  const cross = planBotReorder({ bots, groups, botId: 'b3', target: { section: 'group', groupId: 'g1', index: 1 } });
  assert.equal(cross.ok && cross.changed, true);
  if (cross.ok && cross.changed) {
    assert.deepEqual(cross.payload, { section: 'group', groupId: 'g1', botIds: ['b1', 'b3', 'b2'] });
    assert.equal(cross.nextBots.find((b) => b.id === 'b3')?.group, 'g1');
  }

  // 拖出分组到「全部智能体」第 0 位
  const out = planBotReorder({ bots, groups, botId: 'b2', target: { section: 'ungrouped', index: 0 } });
  assert.equal(out.ok && out.changed, true);
  if (out.ok && out.changed) {
    assert.deepEqual(out.payload, { section: 'ungrouped', botIds: ['b2', 'b4'] });
    assert.equal(out.nextBots.find((b) => b.id === 'b2')?.group, null);
  }

  // 置顶隔离拦截
  assert.deepEqual(
    planBotReorder({ bots, groups, botId: 'p1', target: { section: 'group', groupId: 'g1', index: 0 } }),
    { ok: false },
  );
  assert.deepEqual(
    planBotReorder({ bots, groups, botId: 'b1', target: { section: 'pinned', index: 0 } }),
    { ok: false },
  );

  // 分组排序：g1 移到 g2 前面
  const grpPlan = planGroupReorder({ groups, groupId: 'g1', targetIndex: 0 });
  assert.equal(grpPlan.ok && grpPlan.changed, true);
  if (grpPlan.ok && grpPlan.changed) {
    assert.deepEqual(grpPlan.payload, { pinned: false, groupIds: ['g1', 'g2'] });
  }
});

test('useBotActions.handleReorderBots/Groups：乐观更新并在失败时回滚', async () => {
  const realFetch = globalThis.fetch;
  const realError = console.error;
  console.error = () => {};
  resetStore();

  const initialBots = [
    { id: 'a', name: 'A', group: null, sortOrder: 0, createdAt: 1, updatedAt: 1 },
    { id: 'b', name: 'B', group: null, sortOrder: 1, createdAt: 2, updatedAt: 2 },
  ];
  const initialGroups = [
    { id: 'g1', name: 'G1', sortOrder: 0, createdAt: 1, updatedAt: 1 },
    { id: 'g2', name: 'G2', sortOrder: 1, createdAt: 2, updatedAt: 2 },
  ];
  setBots(initialBots);
  setGroups(initialGroups);

  let actions: Record<string, any> | undefined;
  const Probe = () => {
    actions = useBotActions({ loadBootstrap: async () => {}, onCreatedFromTemplate: () => {} });
    return null;
  };
  await renderUi(h(Probe));
  assert.ok(actions);

  const requests: Array<{ url: string; method?: string; body: any }> = [];
  try {
    // 成功路径
    const serverBots = [
      { id: 'b', name: 'B', group: null, sortOrder: 0, createdAt: 2, updatedAt: 10 },
      { id: 'a', name: 'A', group: null, sortOrder: 1, createdAt: 1, updatedAt: 10 },
    ];
    globalThis.fetch = (async (url: any, init: any) => {
      requests.push({ url: String(url), method: init?.method, body: JSON.parse(init?.body) });
      return new Response(JSON.stringify({ ok: true, bots: serverBots }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await actions.handleReorderBots({ section: 'ungrouped', botIds: ['b', 'a'] }, serverBots);
    assert.equal(requests[0]?.url, '/api/bots/reorder');
    assert.equal(requests[0]?.method, 'PUT');
    assert.deepEqual(
      store.get().session.bots.map((b) => b.id),
      ['b', 'a'],
    );

    // 失败回滚路径
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: '服务器错误' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const optimisticBad = [
      { id: 'g2', name: 'G2', sortOrder: 0, createdAt: 2, updatedAt: 2 },
      { id: 'g1', name: 'G1', sortOrder: 1, createdAt: 1, updatedAt: 1 },
    ];
    await actions.handleReorderGroups({ pinned: false, groupIds: ['g2', 'g1'] }, optimisticBad);
    assert.deepEqual(
      store.get().session.groups.map((g) => g.id),
      ['g1', 'g2'],
      '接口失败后必须回滚分组顺序',
    );
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
  }
});

test('Sidebar SSR 渲染：按 pinnedOrder / sortOrder 输出正确 DOM 顺序及无障碍/拖拽属性', async () => {
  const html = await renderUi(
    h(Sidebar, {
      bots: [
        { id: 'p-old', name: '置顶旧', pinned: true, pinnedOrder: 1, group: null, createdAt: 1, updatedAt: 1 },
        { id: 'p-new', name: '置顶新', pinned: true, pinnedOrder: 0, group: null, createdAt: 2, updatedAt: 2 },
        { id: 'b-second', name: '组内二号', group: 'g-work', sortOrder: 1, createdAt: 1, updatedAt: 1 },
        { id: 'b-first', name: '组内一号', group: 'g-work', sortOrder: 0, createdAt: 2, updatedAt: 2 },
        { id: 'u-second', name: '未分组二', group: null, sortOrder: 1, createdAt: 1, updatedAt: 1 },
        { id: 'u-first', name: '未分组一', group: null, sortOrder: 0, createdAt: 2, updatedAt: 2 },
      ],
      groups: [
        { id: 'g-work', name: '工作组', pinned: true, sortOrder: 1, createdAt: 1, updatedAt: 1 },
        { id: 'g-other', name: '第二组', sortOrder: 0, createdAt: 2, updatedAt: 2 },
      ],
      activeBotId: 'b-first',
      onSelectBot: () => {},
      onOpenSettings: () => {},
      onCreateBot: () => {},
      onCreateGroup: () => {},
      onMoveBot: async () => {},
      onReorderBots: async () => {},
      onReorderGroups: async () => {},
      onEditBot: () => {},
      onCloneBot: () => {},
      onDeleteBot: async () => {},
      onToggleBotPin: () => {},
      onToggleBotLocked: async () => {},
      onToggleGroupPin: () => {},
    }),
  );

  assert.ok(html.indexOf('置顶新') < html.indexOf('置顶旧'), '置顶区按 pinnedOrder 渲染');
  assert.ok(html.indexOf('组内一号') < html.indexOf('组内二号'), '分组内按 sortOrder 渲染');
  assert.ok(html.indexOf('未分组一') < html.indexOf('未分组二'), '全部智能体按 sortOrder 渲染');
  assert.ok(html.indexOf('工作组') < html.indexOf('第二组'), '置顶分组优先于未置顶分组');
  assert.ok(html.includes('data-bot-row="b-first"'), '可见 Bot 行带有拖拽标记');
  assert.ok(html.includes('data-drag-grip="bot"'), '可拖拽 Bot 行应渲染拖拽把手图标');
  assert.ok(html.includes('data-drag-grip="group"'), '可拖拽分组标题应渲染拖拽把手图标');
  assert.ok(html.includes('aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"'), '可拖拽项声明键盘调序快捷键');
  assert.ok(html.includes('data-drop-group-id="g-work"'), '分组带有放置目标标记');
  assert.ok(html.includes('aria-live="polite"'), '包含排序播报 live region');
});

test('旧版 group.name 归并、防同名跨组抢占与并发重排状态竞争保护', async () => {
  const groups = [
    { id: 'g1', name: 'Ops', createdAt: 1, updatedAt: 1 },
    { id: 'Ops', name: 'Other', createdAt: 2, updatedAt: 2 },
    { id: 'g3', name: 'LegacyName', createdAt: 3, updatedAt: 3 },
  ];
  const bots = [
    { id: 'b-exact', name: 'Exact', group: 'Ops', createdAt: 1, updatedAt: 1 },
    { id: 'b-legacy', name: 'Legacy', group: 'LegacyName', createdAt: 2, updatedAt: 2 },
    { id: 'b-id', name: 'IdMatch', group: 'g3', createdAt: 3, updatedAt: 3 },
  ] as any[];

  // exact group.id ('Ops') 必须匹配到 id='Ops'，绝不被 name='Ops' 的 g1 抢走
  assert.equal(resolveBotGroupId(bots[0], groups), 'Ops');
  assert.equal(resolveBotGroupId(bots[1], groups), 'g3');
  assert.equal(resolveBotGroupId(bots[2], groups), 'g3');

  const { groupMap } = groupUnpinnedBots(bots, groups);
  assert.deepEqual(groupMap.get('g1') ?? [], []);
  assert.deepEqual(groupMap.get('Ops')?.map((b) => b.id), ['b-exact']);
  assert.deepEqual(groupMap.get('g3')?.map((b) => b.id), ['b-legacy', 'b-id']);

  // 并发竞态测试：请求 1 未返回时发起请求 2 且请求 2 失败 → 应回滚到请求 1 之前的已确认态
  const realFetch = globalThis.fetch;
  const realError = console.error;
  console.error = () => {};
  resetStore();

  const confirmed = [
    { id: 'a', name: 'A', group: null, sortOrder: 0, createdAt: 1, updatedAt: 1 },
    { id: 'b', name: 'B', group: null, sortOrder: 1, createdAt: 2, updatedAt: 2 },
    { id: 'c', name: 'C', group: null, sortOrder: 2, createdAt: 3, updatedAt: 3 },
  ];
  const opt1 = [confirmed[1]!, confirmed[0]!, confirmed[2]!];
  const opt2 = [confirmed[2]!, confirmed[1]!, confirmed[0]!];
  setBots(confirmed);

  let actions: Record<string, any> | undefined;
  const Probe = () => {
    actions = useBotActions({ loadBootstrap: async () => {}, onCreatedFromTemplate: () => {} });
    return null;
  };
  await renderUi(h(Probe));
  assert.ok(actions);

  let resolveReq1!: (res: Response) => void;
  let callIndex = 0;
  try {
    globalThis.fetch = (() => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Promise<Response>((resolve) => {
          resolveReq1 = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
    }) as typeof fetch;

    const p1 = actions.handleReorderBots({ section: 'ungrouped', botIds: ['b', 'a', 'c'] }, opt1);
    const p2 = actions.handleReorderBots({ section: 'ungrouped', botIds: ['c', 'b', 'a'] }, opt2);
    await p2;
    assert.deepEqual(
      store.get().session.bots.map((b) => b.id),
      ['a', 'b', 'c'],
      '最新请求失败后必须回滚到请求 1 之前的已确认状态，而不是停留在请求 1 的乐观态',
    );
    resolveReq1(
      new Response(JSON.stringify({ ok: true, bots: opt1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await p1;
    assert.deepEqual(
      store.get().session.bots.map((b) => b.id),
      ['a', 'b', 'c'],
      '过期请求 1 迟到成功不得覆盖最新确认状态',
    );
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
  }
});

test('拖拽几何落点与结构校验：水平越界取消、折叠分组悬停展开后精确定位、space-y-4 不偏移指示线', () => {
  const groups = [
    { id: 'gp', name: '置顶组', pinned: true, createdAt: 1, updatedAt: 1 },
    { id: 'g1', name: '工作', createdAt: 2, updatedAt: 2 },
    { id: 'g2', name: '项目', createdAt: 3, updatedAt: 3 },
  ];
  const bots = [
    { id: 'p1', name: '置顶1', group: 'g1', pinned: true, createdAt: 1, updatedAt: 1 },
    { id: 'b1', name: '组1甲', group: 'g1', sortOrder: 0, createdAt: 2, updatedAt: 2 },
    { id: 'b2', name: '组1乙', group: 'g1', sortOrder: 1, createdAt: 3, updatedAt: 3 },
    { id: 'b3', name: '组2甲', group: 'g2', sortOrder: 0, createdAt: 4, updatedAt: 4 },
  ] as any[];
  const { groupMap } = groupUnpinnedBots(bots.filter((b) => !b.pinned), groups);

  const rect = (top: number, height: number, left = 0, right = 240) => ({
    top,
    bottom: top + height,
    left,
    right,
    height,
  });

  const baseLayout = {
    containerRect: rect(0, 600, 0, 250),
    scrollTop: 0,
    clientWidth: 250,
    pinnedSection: { rect: rect(10, 60), rowRects: [rect(32, 36)] },
    groupSections: [
      { group: groups[0]!, rect: rect(80, 30), headerRect: rect(80, 28), rowRects: [] },
      { group: groups[1]!, rect: rect(120, 110), headerRect: rect(120, 28), rowRects: [rect(152, 36), rect(190, 36)] },
      { group: groups[2]!, rect: rect(245, 30), headerRect: rect(245, 28), rowRects: [] }, // 折叠态
    ],
    ungroupedSection: { rect: rect(290, 64), rowRects: [] }, // 拖拽时显示的空全部智能体区
    hiddenRect: rect(400, 30),
  };

  const draggingB1 = {
    kind: 'bot' as const,
    bot: bots[1],
    isPinned: false,
    sourceGroupId: 'g1',
    pointerId: 1,
    pointerX: 100,
    pointerY: 255,
    width: 220,
  };

  // 1. 水平拖出侧栏 → 取消落点
  const outX = evaluateSidebarDropPreview({
    drag: draggingB1,
    clientX: 400,
    clientY: 160,
    layout: baseLayout,
    bots,
    groups,
    groupMap,
    isGroupCollapsed: (id) => id === 'g2',
  });
  assert.equal(outX.preview?.kind === 'bot' && outX.preview.target, null);
  assert.equal(outX.preview?.hintTone, 'cancel');
  assert.equal(outX.hoverExpandGroupId, null);

  // 2. 拖到折叠分组 g2 标题栏 → 既支持松手进末尾，又触发 hoverExpandGroupId='g2'
  const overCollapsed = evaluateSidebarDropPreview({
    drag: draggingB1,
    clientX: 100,
    clientY: 256,
    layout: baseLayout,
    bots,
    groups,
    groupMap,
    isGroupCollapsed: (id) => id === 'g2',
  });
  assert.equal(overCollapsed.hoverExpandGroupId, 'g2');
  assert.equal(overCollapsed.preview?.hintTone, 'valid');
  assert.deepEqual(overCollapsed.preview?.kind === 'bot' && overCollapsed.preview.target, {
    section: 'group',
    groupId: 'g2',
    index: 1,
  });

  // 3. 悬停展开后（g2 变成展开态且有行矩形）→ 即使鼠标位置没变，也立即算出精确插入行 index=0 与指示线
  const expandedLayout = {
    ...baseLayout,
    groupSections: [
      baseLayout.groupSections[0]!,
      baseLayout.groupSections[1]!,
      { group: groups[2]!, rect: rect(245, 76), headerRect: rect(245, 28), rowRects: [rect(277, 36)] },
    ],
  };
  const afterExpand = evaluateSidebarDropPreview({
    drag: draggingB1,
    clientX: 100,
    clientY: 280,
    layout: expandedLayout,
    bots,
    groups,
    groupMap,
    isGroupCollapsed: () => false,
  });
  assert.equal(afterExpand.hoverExpandGroupId, null);
  assert.deepEqual(afterExpand.preview?.kind === 'bot' && afterExpand.preview.target, {
    section: 'group',
    groupId: 'g2',
    index: 0,
  });
  assert.ok(afterExpand.preview?.line, '展开后应算出精确指示线');
  assert.equal(afterExpand.preview?.lineLabel, '第 1 位');
  assert.equal(afterExpand.preview?.hintTone, 'valid');

  // 4. 拖到空「全部智能体」虚线区 → target.section='ungrouped'
  const overUngrouped = evaluateSidebarDropPreview({
    drag: draggingB1,
    clientX: 100,
    clientY: 320,
    layout: baseLayout,
    bots,
    groups,
    groupMap,
    isGroupCollapsed: () => false,
  });
  assert.deepEqual(overUngrouped.preview?.kind === 'bot' && overUngrouped.preview.target, {
    section: 'ungrouped',
    index: 0,
  });

  // 5. 拖到「已隐藏」与「置顶」区域不应误落入全部智能体，且应标明 blockedSection 与 blocked 语气
  const overHidden = evaluateSidebarDropPreview({
    drag: draggingB1,
    clientX: 100,
    clientY: 410,
    layout: baseLayout,
    bots,
    groups,
    groupMap,
    isGroupCollapsed: () => false,
  });
  assert.equal(overHidden.preview?.kind === 'bot' && overHidden.preview.target, null);
  assert.equal(overHidden.preview?.kind === 'bot' && overHidden.preview.blockedSection, 'hidden');
  assert.equal(overHidden.preview?.hintTone, 'blocked');

  const overPinnedBlocked = evaluateSidebarDropPreview({
    drag: draggingB1,
    clientX: 100,
    clientY: 40,
    layout: baseLayout,
    bots,
    groups,
    groupMap,
    isGroupCollapsed: () => false,
  });
  assert.equal(overPinnedBlocked.preview?.kind === 'bot' && overPinnedBlocked.preview.target, null);
  assert.equal(overPinnedBlocked.preview?.kind === 'bot' && overPinnedBlocked.preview.blockedSection, 'pinned');
  assert.equal(overPinnedBlocked.preview?.hintTone, 'blocked');

  // 6. 置顶 Bot 拖出置顶区 → target=null
  const draggingPinned = {
    kind: 'bot' as const,
    bot: bots[0],
    isPinned: true,
    sourceGroupId: 'g1',
    pointerId: 2,
    pointerX: 100,
    pointerY: 160,
    width: 220,
  };
  const pinnedOut = evaluateSidebarDropPreview({
    drag: draggingPinned,
    clientX: 100,
    clientY: 160,
    layout: baseLayout,
    bots,
    groups,
    groupMap,
    isGroupCollapsed: () => false,
  });
  assert.equal(pinnedOut.preview?.kind === 'bot' && pinnedOut.preview.target, null);
  assert.equal(pinnedOut.preview?.hintTone, 'blocked');

  // 7. 分组拖拽按标题栏中线换位（高展开分组也能在拖过标题栏后就换位）
  const draggingGroupG1 = {
    kind: 'group' as const,
    group: groups[1]!,
    isPinned: false,
    pointerId: 3,
    pointerX: 100,
    pointerY: 265,
    width: 220,
  };
  const groupReorder = evaluateSidebarDropPreview({
    drag: draggingGroupG1,
    clientX: 100,
    clientY: 265,
    layout: expandedLayout,
    bots,
    groups,
    groupMap,
    isGroupCollapsed: () => false,
  });
  assert.equal(groupReorder.preview?.kind === 'group' && groupReorder.preview.targetIndex, 2);
  assert.ok(groupReorder.preview?.line);
  assert.equal(groupReorder.preview?.lineLabel, '移至第 2 位');
  assert.equal(groupReorder.preview?.hintTone, 'valid');

  // 8. 结构检查：SidebarBotList 中 absolute 指示线与 sr-only 必须位于 space-y-4 外层，避免被注入 +16px margin-top
  const listSrc = readWebSource('features/sidebar/SidebarBotList.tsx');
  const lineIdx = listSrc.indexOf('dropPreview?.line');
  const spaceY4Idx = listSrc.indexOf('<div className="space-y-4">');
  assert.ok(lineIdx > 0 && spaceY4Idx > lineIdx, '指示线与 sr-only 必须放在 space-y-4 外部');
  const groupSrc = readWebSource('features/sidebar/SidebarGroupRow.tsx');
  assert.equal(
    listSrc.includes('var(--accent-brand-soft)_') || groupSrc.includes('var(--accent-brand-soft)_'),
    false,
    '高亮背景不得再对已半透明的 --accent-brand-soft 二次稀释导致透明到看不见',
  );
});

test('拖拽激活态渲染：落点线位置标签、分组移入徽标、禁放区提示与被拖行占位框', async () => {
  const groups = [
    { id: 'g1', name: '工作', createdAt: 1, updatedAt: 1 },
    { id: 'g2', name: '项目', createdAt: 2, updatedAt: 2 },
  ];
  const pinnedBot = { id: 'p1', name: '置顶一号', pinned: true, group: null, createdAt: 1, updatedAt: 1 };
  const bot1 = { id: 'b1', name: '工作甲', group: 'g1', sortOrder: 0, createdAt: 2, updatedAt: 2 };
  const bot2 = { id: 'b2', name: '项目甲', group: 'g2', sortOrder: 0, createdAt: 3, updatedAt: 3 };
  const hiddenBot = { id: 'h1', name: '隐藏甲', hidden: true, group: null, createdAt: 4, updatedAt: 4 };
  const groupMap = new Map([
    ['g1', [bot1]],
    ['g2', [bot2]],
  ]);

  const baseListProps = {
    normalizedQuery: '',
    filteredBots: [],
    pinnedBots: [pinnedBot],
    sortedGroups: groups,
    groupMap,
    ungroupedBots: [],
    hiddenBots: [hiddenBot],
    showHidden: false,
    onToggleShowHidden: () => {},
    unreadByBot: {},
    activeBotId: 'b1',
    isGroupCollapsed: (id: string) => id === 'g2',
    onToggleGroup: () => {},
    onToggleGroupPin: () => {},
    canReorderGroups: true,
    activeDrag: {
      kind: 'bot' as const,
      bot: bot1,
      isPinned: false,
      sourceGroupId: 'g1',
      pointerId: 1,
      pointerX: 80,
      pointerY: 140,
      width: 220,
    },
    renderBotItem: (bot: any, opts?: { draggable?: boolean }) =>
      h(SidebarBotRow, {
        key: bot.id,
        bot,
        isActive: bot.id === 'b1',
        running: false,
        unread: 0,
        pendingApprovalsCount: 0,
        botSchedules: [],
        canDrag: Boolean(opts?.draggable),
        isDragging: bot.id === 'b1',
        onSelect: () => {},
        menuContent: null,
      }),
  };

  // 1. 移入折叠分组：显示「放入末尾」、落点指示线与位置徽标、空未分组区「拖到此处移出分组」
  const collapsedHtml = await renderUi(
    h(SidebarBotList, {
      ...baseListProps,
      dropPreview: {
        kind: 'bot',
        target: { section: 'group', groupId: 'g2', index: 1 },
        line: { top: 64, left: 8, width: 220, viewportTop: 64 },
        lineLabel: '第 1 位',
        highlightGroupId: 'g2',
        highlightUngrouped: false,
        blockedSection: null,
        hintLabel: '放入「项目」末尾',
        hintTone: 'valid',
      },
    }),
  );
  assert.ok(collapsedHtml.includes('data-drop-line="true"'), '应渲染显式落点指示线');
  assert.ok(collapsedHtml.includes('第 1 位'), '指示线旁应显示落点位次徽标');
  assert.ok(collapsedHtml.includes('放入末尾'), '折叠分组作为可移入目标时应显示「放入末尾」');
  assert.ok(collapsedHtml.includes('拖到此处移出分组'), '未悬停空未分组区应提示可拖入移出分组');
  assert.ok(collapsedHtml.includes('border-dashed'), '被拖动的 Bot 原始行应显示虚线占位框');

  // 2. 移入展开的非空分组：显示「移入此组」；悬停禁放置顶区：显示「不可移入」
  const expandedAndBlockedHtml = await renderUi(
    h(SidebarBotList, {
      ...baseListProps,
      isGroupCollapsed: () => false,
      dropPreview: {
        kind: 'bot',
        target: null,
        line: null,
        lineLabel: null,
        highlightGroupId: 'g2',
        highlightUngrouped: false,
        blockedSection: 'pinned',
        hintLabel: '置顶区不接收拖拽移入',
        hintTone: 'blocked',
      },
    }),
  );
  assert.ok(expandedAndBlockedHtml.includes('移入此组'), '展开分组作为跨组目标时应在标题栏显示「移入此组」');
  assert.ok(expandedAndBlockedHtml.includes('不可移入'), '非置顶 Bot 悬停置顶区时应显示「不可移入」');
});
