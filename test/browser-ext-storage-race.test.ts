import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// #824：不同对话各自把 pibot:workTabs / pibot:scopeGroups 整张映射读出来、改一项、再整体写回。
// chrome.storage 没有 CAS，读改写不排队时两个对话会互相覆盖（lost update）。
// 这里用内存 storage 替身（get/set 都异步且深拷贝，等于真实序列化）复现并发时序，
// 沙箱里原样执行扩展的 lib/logic.js + sw/state.js + sw/groups.js，不复制实现。

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools', 'browser-extension');

interface WorkTabRecord {
  tabId: number;
  groupId?: number;
  label?: string;
}
interface WorkTabMap {
  [scope: string]: WorkTabRecord;
}
interface ScopeGroupMap {
  [scope: string]: number;
}
interface TabLike {
  id: number;
  windowId: number;
  groupId: number;
  url: string;
  active: boolean;
  status: string;
}
interface GroupsApi {
  bindTabToScope: (tab: TabLike, scope: string, label?: string) => Promise<{ tab: TabLike; groupId: number }>;
  getWorkTabRecord: (scope: string) => Promise<WorkTabRecord | null>;
  getValidWorkTab: (scope: string) => Promise<TabLike | null>;
  setWorkTabRecord: (scope: string, tabId: number, groupId: number, label?: string) => Promise<void>;
  clearWorkTabRecord: (scope: string | null, tabId?: number | null) => Promise<void>;
}

type StoragePayload = Record<string, unknown>;
interface StorageHooks {
  // storage 每次 get/set 都异步（模拟 IPC），延时把「读」与「写」之间的窗口拉大到必然交错。
  getDelayMs?: number;
  setDelayMs?: number;
  // 返回字符串表示这次 set 抛错（整批不落盘，与 chrome.storage 语义一致）。
  beforeSet?: (payload: StoragePayload) => string | null;
}

const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createHarness(hooks: StorageHooks = {}) {
  const session: StoragePayload = {};
  const tabs = new Map<number, TabLike>();
  let nextGroupId = 1;

  const storageSession = {
    async get(keys: string | string[] | null | undefined): Promise<StoragePayload> {
      await delay(hooks.getDelayMs ?? 1);
      if (keys == null) return clone(session);
      const wanted = typeof keys === 'string' ? [keys] : keys;
      const out: StoragePayload = {};
      for (const key of wanted) if (key in session) out[key] = clone(session[key]);
      return out;
    },
    async set(payload: StoragePayload): Promise<void> {
      await delay(hooks.setDelayMs ?? 1);
      const failure = hooks.beforeSet ? hooks.beforeSet(payload) : null;
      if (failure) throw new Error(failure);
      // 与 chrome.storage 一致：一次 set 整批生效；先克隆再落地，调用方后续改对象不影响已存值。
      const staged = Object.entries(payload).map(([key, value]) => [key, clone(value)] as const);
      for (const [key, value] of staged) session[key] = value;
    },
    async remove(keys: string | string[]): Promise<void> {
      await delay(1);
      for (const key of typeof keys === 'string' ? [keys] : keys) delete session[key];
    },
  };

  const chrome = {
    storage: { session: storageSession },
    tabs: {
      async get(tabId: number): Promise<TabLike> {
        await delay(0);
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        return { ...tab };
      },
      async group(options: { tabIds: number[]; groupId?: number; createProperties?: { windowId: number } }): Promise<number> {
        await delay(0);
        const groupId = options.groupId ?? nextGroupId++;
        for (const tabId of options.tabIds) {
          const tab = tabs.get(tabId);
          if (tab) tab.groupId = groupId;
        }
        return groupId;
      },
      async query(queryInfo: { active?: boolean } = {}): Promise<TabLike[]> {
        await delay(0);
        return [...tabs.values()].filter((tab) => (queryInfo.active ? tab.active : true));
      },
      async remove(tabId: number): Promise<void> {
        tabs.delete(tabId);
      },
    },
    tabGroups: {
      async get(groupId: number): Promise<{ id: number; windowId: number }> {
        await delay(0);
        return { id: groupId, windowId: 1 };
      },
      async update(): Promise<Record<string, never>> {
        return {};
      },
    },
  };

  const sandbox: Record<string, unknown> = { chrome, setTimeout, clearTimeout, URL, console };
  const sources = ['lib/logic.js', 'sw/state.js', 'sw/groups.js']
    .map((file) => fs.readFileSync(path.join(extDir, file), 'utf8'))
    .join('\n');
  vm.runInNewContext(sources, sandbox, { filename: 'browser-ext-groups-harness.js' });
  const api = sandbox as unknown as GroupsApi;

  const addTab = (url: string, id = tabs.size + 1): TabLike => {
    const tab: TabLike = { id, windowId: 1, groupId: -1, url, active: false, status: 'complete' };
    tabs.set(id, tab);
    return tab;
  };
  const workTabs = (): WorkTabMap => clone((session['pibot:workTabs'] as WorkTabMap | undefined) ?? {});
  const scopeGroups = (): ScopeGroupMap => clone((session['pibot:scopeGroups'] as ScopeGroupMap | undefined) ?? {});

  return { api, addTab, workTabs, scopeGroups };
}

// 两个普通对话同时保存工作页（bindTabToScope 建组 + 写两张映射）。
async function saveConcurrently() {
  const h = createHarness();
  const tabA = h.addTab('https://a.example/');
  const tabB = h.addTab('https://b.example/');
  await Promise.all([
    h.api.bindTabToScope(tabA, 'dm:bot-a', 'Bot A'),
    h.api.bindTabToScope(tabB, 'dm:bot-b', 'Bot B'),
  ]);
  return { h, tabA, tabB };
}

test('#824: 两个对话并发保存工作页，两条绑定与两条分组记录都保留', async () => {
  const { h, tabA, tabB } = await saveConcurrently();

  const workTabs = h.workTabs();
  assert.deepEqual(Object.keys(workTabs).sort(), ['dm:bot-a', 'dm:bot-b'], '并发保存后两条工作页映射都要在');
  assert.equal(workTabs['dm:bot-a']!.tabId, tabA.id);
  assert.equal(workTabs['dm:bot-b']!.tabId, tabB.id);

  const groups = h.scopeGroups();
  assert.deepEqual(Object.keys(groups).sort(), ['dm:bot-a', 'dm:bot-b'], '并发保存后两条分组记录都要在');
  assert.equal(typeof groups['dm:bot-a'], 'number');
  assert.equal(typeof groups['dm:bot-b'], 'number');
  assert.notEqual(groups['dm:bot-a'], groups['dm:bot-b'], '两个对话各用各的标签组');
  assert.equal(workTabs['dm:bot-a']!.groupId, groups['dm:bot-a']);
  assert.equal(workTabs['dm:bot-b']!.groupId, groups['dm:bot-b']);

  // 每个对话解析回来仍是自己那一页。
  assert.equal((await h.api.getWorkTabRecord('dm:bot-a'))!.tabId, tabA.id);
  assert.equal((await h.api.getWorkTabRecord('dm:bot-b'))!.tabId, tabB.id);
  assert.equal((await h.api.getValidWorkTab('dm:bot-a'))!.id, tabA.id);
  assert.equal((await h.api.getValidWorkTab('dm:bot-b'))!.id, tabB.id);
});

test('#824: 并发保存后关闭自己的页，只解除自己那条绑定', async () => {
  const { h, tabA, tabB } = await saveConcurrently();
  const groupB = h.scopeGroups()['dm:bot-b'];

  // cmdClose 解除绑定走 clearWorkTabRecord(scope, tabId)：只删本作用域，
  // 且正好是自己那条记录时才删。
  await h.api.clearWorkTabRecord('dm:bot-a', tabA.id);
  let workTabs = h.workTabs();
  assert.equal(workTabs['dm:bot-a'], undefined, '关掉自己的页后本对话不再有工作页');
  assert.equal(workTabs['dm:bot-b']!.tabId, tabB.id, '不能顺手清掉另一条绑定');
  assert.equal(h.scopeGroups()['dm:bot-b'], groupB, '另一对话的分组记录保留，下次可复用');

  // 作用域与 tabId 不匹配时不得删除（防止误伤同名记录）。
  await h.api.clearWorkTabRecord('dm:bot-b', tabA.id);
  workTabs = h.workTabs();
  assert.equal(workTabs['dm:bot-b']!.tabId, tabB.id, 'tabId 对不上时不动记录');

  // 用户手动关掉 B 的页（tabs.onRemoved → clearWorkTabRecord(null, tabId)）只清指向该页的作用域。
  await h.api.clearWorkTabRecord(null, tabB.id);
  workTabs = h.workTabs();
  assert.deepEqual(Object.keys(workTabs), [], '只有指向被关页面的一条被清掉');
  assert.deepEqual(Object.keys(h.scopeGroups()).sort(), ['dm:bot-a', 'dm:bot-b'], '清绑定不动分组记录');
});

async function runInOrder(order: Array<'a' | 'b'>) {
  const h = createHarness();
  const tabOf = { a: h.addTab('https://a.example/', 1), b: h.addTab('https://b.example/', 2) };
  for (const key of order) {
    await h.api.bindTabToScope(tabOf[key], `dm:bot-${key}`, `Bot ${key}`);
  }
  const workTabs = h.workTabs();
  const groups = h.scopeGroups();
  return {
    scopes: Object.keys(workTabs).sort(),
    tabByScope: Object.fromEntries(Object.entries(workTabs).map(([scope, rec]) => [scope, rec.tabId])),
    groupLinked: Object.fromEntries(Object.keys(workTabs).map((scope) => [scope, workTabs[scope]!.groupId === groups[scope]])),
    distinctGroups: new Set(Object.values(groups)).size,
  };
}

test('#824: 先 A 后 B 与先 B 后 A 的落盘结果一致（顺序无关）', async () => {
  const forward = await runInOrder(['a', 'b']);
  const reverse = await runInOrder(['b', 'a']);
  assert.deepEqual(forward, reverse);
  assert.deepEqual(forward.scopes, ['dm:bot-a', 'dm:bot-b']);
  assert.deepEqual(forward.tabByScope, { 'dm:bot-a': 1, 'dm:bot-b': 2 });
  assert.deepEqual(forward.groupLinked, { 'dm:bot-a': true, 'dm:bot-b': true });
  assert.equal(forward.distinctGroups, 2);
});

test('#824: 一个保存失败不影响另一个，且不留下半写状态、不卡死后续写入', async () => {
  let failBoom = true;
  const h = createHarness({
    beforeSet: (payload) => {
      const map = payload['pibot:workTabs'] as Record<string, unknown> | undefined;
      return failBoom && map && 'dm:boom' in map ? 'storage unavailable' : null;
    },
  });
  const tabBoom = h.addTab('https://boom.example/');
  const tabOk = h.addTab('https://ok.example/');
  await Promise.all([
    h.api.bindTabToScope(tabBoom, 'dm:boom', 'Boom'),
    h.api.bindTabToScope(tabOk, 'dm:ok', 'Ok'),
  ]);

  const workTabs = h.workTabs();
  assert.deepEqual(Object.keys(workTabs), ['dm:ok'], '失败方不落盘半条，成功方必须保留');
  assert.equal(workTabs['dm:ok']!.tabId, tabOk.id);
  assert.equal('dm:boom' in workTabs, false);

  // 一次 rejection 不能把同一 key 的写队列卡死：恢复后同一作用域还能正常保存。
  failBoom = false;
  await h.api.bindTabToScope(tabBoom, 'dm:boom', 'Boom');
  assert.deepEqual(Object.keys(h.workTabs()).sort(), ['dm:boom', 'dm:ok']);
  assert.equal(h.workTabs()['dm:boom']!.tabId, tabBoom.id);
});
