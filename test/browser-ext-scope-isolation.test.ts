import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// sw/groups.js 的 resolveTargetTab 决定「这条命令作用在哪一页」——也就是扩展的隔离边界。
// 这里用 vm 跑真身（lib/logic.js + state.js + sw/groups.js）+ 假 chrome.storage/tabs：
// ① 显式 tabId 只能碰本 scope 自己的组，别的对话的页一律 tab_not_in_scope；
// ② 本对话还没有工作页时接管活动页，只能接管用户自己的页，不能抢别的对话的工作页；
// ③ 快照里列出的标签页只来自本 scope 的组。
const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');
const logicSource = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js'].map((f) => fs.readFileSync(path.join(extDir, f), 'utf8')).join('\n');
const stateSource = fs.readFileSync(path.join(extDir, 'sw/state.js'), 'utf8');
const groupsSource = fs.readFileSync(path.join(extDir, 'sw/groups.js'), 'utf8');

type FakeTab = { id: number; groupId: number; windowId: number; url: string; title: string; active: boolean };

type GroupsModule = {
  resolveTargetTab: (params: Record<string, unknown>) => Promise<FakeTab>;
  listScopeTabs: (scope: string, fallbackTab: FakeTab | null) => Promise<FakeTab[]>;
  scopeKeyOwningGroup: (groupId: number) => Promise<string | null>;
  readWorkTabsMap: () => Promise<Record<string, { tabId: number; groupId?: number }>>;
};

type Harness = {
  groups: GroupsModule;
  workTabs: Record<string, { tabId: number; groupId?: number }>;
  tabs: Map<number, FakeTab>;
  queryCalls: Array<Record<string, unknown>>;
  groupCalls: Array<Record<string, unknown>>;
};

function makeHarness(seed: {
  workTabs?: Record<string, { tabId: number; groupId?: number }>;
  scopeGroups?: Record<string, number>;
  tabs: FakeTab[];
  activeTabId?: number;
}): Harness {
  const stored = new Map<string, unknown>();
  if (seed.workTabs) stored.set('pibot:workTabs', seed.workTabs);
  if (seed.scopeGroups) stored.set('pibot:scopeGroups', seed.scopeGroups);
  const tabs = new Map<number, FakeTab>(seed.tabs.map((tab) => [tab.id, { ...tab }]));
  const queryCalls: Array<Record<string, unknown>> = [];
  const groupCalls: Array<Record<string, unknown>> = [];
  let nextGroupId = 900;

  const readValue = async (key: string | string[]) => {
    if (Array.isArray(key)) {
      const out: Record<string, unknown> = {};
      for (const k of key) if (stored.has(k)) out[k] = stored.get(k);
      return out;
    }
    return stored.has(key) ? { [key]: stored.get(key) } : {};
  };

  const chrome = {
    storage: {
      session: {
        get: readValue,
        set: async (obj: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(obj)) stored.set(key, value);
        },
        remove: async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) stored.delete(k);
        },
      },
    },
    tabs: {
      get: async (tabId: number) => {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        return { ...tab };
      },
      query: async (query: Record<string, unknown>) => {
        queryCalls.push(query);
        if (typeof query.groupId === 'number') {
          return [...tabs.values()].filter((tab) => tab.groupId === query.groupId).map((tab) => ({ ...tab }));
        }
        if (query.active === true) {
          return [...tabs.values()].filter((tab) => tab.id === seed.activeTabId).map((tab) => ({ ...tab }));
        }
        return [...tabs.values()].map((tab) => ({ ...tab }));
      },
      group: async (options: Record<string, unknown>) => {
        groupCalls.push(options);
        const tabIds = options.tabIds as number[];
        let groupId = typeof options.groupId === 'number' ? options.groupId : null;
        if (groupId == null) {
          groupId = nextGroupId;
          nextGroupId += 1;
        }
        for (const tabId of tabIds) {
          const tab = tabs.get(tabId);
          if (tab) tab.groupId = groupId;
        }
        return groupId;
      },
      remove: async (tabId: number) => {
        tabs.delete(tabId);
      },
    },
    tabGroups: {
      get: async (groupId: number) => ({ id: groupId, windowId: 1, title: '' }),
      update: async () => {},
    },
  };

  const sandbox: Record<string, unknown> = { console, URL, chrome };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(logicSource, sandbox, { filename: 'browser-extension/lib/logic.js' });
  const source = `${stateSource}\n${groupsSource}
;globalThis.__groups = { resolveTargetTab, listScopeTabs, scopeKeyOwningGroup, readWorkTabsMap };`;
  vm.runInContext(source, sandbox, { filename: 'browser-extension/sw/groups.js' });

  return {
    groups: sandbox.__groups as GroupsModule,
    workTabs: (stored.get('pibot:workTabs') as Record<string, { tabId: number; groupId?: number }>) || {},
    tabs,
    queryCalls,
    groupCalls,
  };
}

// 两个对话各有一个工作页（组 100 / 200），另外还有用户自己的页（不在任何组）。
const twoScopes = () =>
  makeHarness({
    scopeGroups: { 'conv-A': 100, 'conv-B': 200 },
    workTabs: {
      'conv-A': { tabId: 1, groupId: 100 },
      'conv-B': { tabId: 2, groupId: 200 },
    },
    activeTabId: 1,
    tabs: [
      { id: 1, groupId: 100, windowId: 1, url: 'https://a.test/', title: 'A', active: true },
      { id: 2, groupId: 200, windowId: 1, url: 'https://b.test/', title: 'B', active: false },
      { id: 3, groupId: -1, windowId: 1, url: 'https://user.test/', title: 'user', active: false },
    ],
  });

test('scope isolation r19a: 显式 tabId 指向别的对话的页 → tab_not_in_scope，且不改别人绑定', async () => {
  const h = twoScopes();
  await assert.rejects(
    () => h.groups.resolveTargetTab({ scope: 'conv-B', tabId: 1, botLabel: 'B' }),
    (error: Error & { extCode?: string }) => {
      assert.equal(error.extCode, 'tab_not_in_scope');
      assert.match(error.message, /不属于本对话/, '文案要说明归属');
      assert.match(error.message, /browser_navigate/, '文案要给出可执行下一步');
      assert.match(error.message, /不传 tabId/, '文案要给出第二条可执行路径');
      return true;
    },
  );
  assert.equal(h.workTabs['conv-B']?.tabId, 2, 'B 的绑定没被改');
  assert.equal(h.tabs.get(1)?.groupId, 100, 'A 的页没被重新归组');
  assert.deepEqual(h.groupCalls, [], '拒绝路径不许对别人的页做任何归组操作');
});

test('scope isolation r19a: 不传 tabId 时用本对话自己的工作页（不碰别人的）', async () => {
  const h = twoScopes();
  const tab = await h.groups.resolveTargetTab({ scope: 'conv-B' });
  assert.equal(tab.id, 2);
  const own = await h.groups.resolveTargetTab({ scope: 'conv-A' });
  assert.equal(own.id, 1);
  const explicitOwn = await h.groups.resolveTargetTab({ scope: 'conv-A', tabId: 1 });
  assert.equal(explicitOwn.id, 1, '显式传自己组的 tabId 照常可用');
});

test('scope isolation r19a: 没有工作页时显式传用户自己的页 → 自动接管（原有能力保留）', async () => {
  const h = twoScopes();
  const tab = await h.groups.resolveTargetTab({ scope: 'conv-C', tabId: 3, botLabel: 'C' });
  assert.equal(tab.id, 3);
  assert.equal(h.workTabs['conv-C']?.tabId, 3, '接管后要记在自己名下');
  assert.equal(h.tabs.get(3)?.groupId, 900, '用户页被归进 C 自己的新组');
});

test('scope isolation r19a: 接管活动页时，活动页是别的对话的工作页 → 拒绝，不抢过来', async () => {
  const h = twoScopes();
  await assert.rejects(
    () => h.groups.resolveTargetTab({ scope: 'conv-D', botLabel: 'D' }),
    (error: Error & { extCode?: string }) => {
      assert.equal(error.extCode, 'tab_not_in_scope');
      assert.match(error.message, /当前活动标签页属于其他对话/);
      assert.match(error.message, /browser_navigate/);
      return true;
    },
  );
  assert.equal(h.workTabs['conv-D'], undefined, '被拒绝就不许留下 D 的绑定');
  assert.equal(h.tabs.get(1)?.groupId, 100, 'A 的页仍在 A 的组里');
});

test('scope isolation r19a: 接管活动页时，活动页是用户自己的页 → 允许接管', async () => {
  const h = makeHarness({
    scopeGroups: { 'conv-A': 100 },
    workTabs: { 'conv-A': { tabId: 1, groupId: 100 } },
    activeTabId: 5,
    tabs: [
      { id: 1, groupId: 100, windowId: 1, url: 'https://a.test/', title: 'A', active: false },
      { id: 5, groupId: -1, windowId: 1, url: 'https://user.test/', title: 'user', active: true },
    ],
  });
  const tab = await h.groups.resolveTargetTab({ scope: 'conv-E', botLabel: 'E' });
  assert.equal(tab.id, 5);
  assert.equal(h.workTabs['conv-E']?.tabId, 5);
});

test('scope isolation r19a: 快照列出的标签页只来自本 scope 组（不列别人的页）', async () => {
  const h = twoScopes();
  const tabsA = await h.groups.listScopeTabs('conv-A', null);
  // 注意：返回值来自 vm realm，转成宿主数组再比较，避免跨 realm 的原型差异干扰断言。
  assert.deepEqual([...tabsA].map((tab) => tab.id), [1], '只列 A 自己组里的页');
  assert.equal(h.queryCalls.at(-1)?.['groupId'], 100, '查询用的是本 scope 的组 id，不是「随便一个组」');
  const tabsB = await h.groups.listScopeTabs('conv-B', null);
  assert.deepEqual([...tabsB].map((tab) => tab.id), [2]);
  assert.equal(h.queryCalls.at(-1)?.['groupId'], 200);
});

test('scope isolation r19a wiring: 归属只认 scope 记录，快照不再用「任意一个组」列页', () => {
  const groups = fs.readFileSync(path.join(extDir, 'sw/groups.js'), 'utf8');
  const commands = fs.readFileSync(path.join(extDir, 'sw/commands.js'), 'utf8');
  assert.match(groups, /scopeKeyOwningGroup\(tab\.groupId\)/, '显式 tab 的归属要查 scope 记录');
  assert.match(groups, /scopeKeyOwningGroup\(active\.groupId\)/, '接管活动页前也要查 scope 记录');
  assert.equal(/inWorkGroup:/.test(groups), false, '归属判断不再用「所有对话的组」集合');
  assert.match(commands, /listScopeTabs\(scope, tab\)/, '快照列页走本 scope 的组');
  assert.equal(/getGroupId\(\)/.test(commands), false, 'commands.js 不得再用「任意一个组」列页');
});
