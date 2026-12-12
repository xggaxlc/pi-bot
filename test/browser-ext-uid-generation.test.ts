import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// #842：导航时扩展删掉 pibot:uidmap:<tabId>，新页第一次快照的世代又从 1 开始，于是导航前后
// 同一元素的 uid 字符串完全相同（都是 e1g1）。导航回执说「旧 uid 已失效」并不成立：拿旧 uid 去点
// 会解析成功、点在新页元素上，还不报 stale。
// 修法：世代计数器 pibot:uidgen:<tabId> 跟标签页走，导航时保留并推进到「旧文档最后一代 + 1」，
// 新文档第一次快照直接消费这个号。这里跑真身（lib/logic.js + sw/state.js），用内存 storage 替身，
// 不复制实现。

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools', 'browser-extension');

interface UidRow {
  uid: string;
  role?: string;
  name?: string;
  locatorPath?: string;
  frameId?: number;
}
interface UidMapRecord {
  uids: Record<string, { cssPath: string; frameId: number }>;
  anchors: Record<string, { role: string; name: string; path: string; tag: string; frameId: number }>;
  url: string;
  savedAt: number;
  generation: number;
  fingerprints: Record<string, string>;
}
type LookupVerdict =
  | { ok: true; locator: Record<string, unknown> }
  | { ok: false; code: 'stale_generation' | 'stale_uid'; generation?: number; current?: number | null };
interface GenLogic {
  classifyUidLookup: (record: unknown, uid: string) => LookupVerdict;
  planSnapshotGeneration: (
    previous: unknown,
    rows: unknown,
    counterGeneration?: number,
  ) => { generation: number; reused: boolean; fingerprints: Record<string, string> };
  uidGenerationOf: (uid: unknown) => number | null;
}
interface GenApi {
  persistUidMap: (
    tabId: number,
    pageUrl: string,
    elements: UidRow[],
  ) => Promise<{ rows: UidRow[]; plan: { generation: number; reused: boolean }; saved: boolean }>;
  readUidMapRecord: (tabId: number) => Promise<UidMapRecord | null>;
  readUidGenerationCounter: (tabId: number) => Promise<number>;
  invalidateUidMapForNavigation: (tabId: number) => Promise<boolean>;
  removeUidMapRecord: (tabId: number) => Promise<boolean>;
}

type StoragePayload = Record<string, unknown>;
const clone = <T,>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Hooks {
  getDelayMs?: number;
  setDelayMs?: number;
  removeDelayMs?: number;
  // 返回字符串表示这次 set 抛错（整批不写，与 chrome.storage 语义一致）。
  beforeSet?: (payload: StoragePayload) => string | null;
  // 返回字符串表示这次 remove 抛错（整批不删，与 chrome.storage 语义一致）。
  beforeRemove?: (keys: string[]) => string | null;
}

function createHarness(hooks: Hooks = {}) {
  const session: StoragePayload = {};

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
      const staged = Object.entries(payload).map(([key, value]) => [key, clone(value)] as const);
      for (const [key, value] of staged) session[key] = value;
    },
    async remove(keys: string | string[]): Promise<void> {
      await delay(hooks.removeDelayMs ?? 1);
      const wanted = typeof keys === 'string' ? [keys] : keys;
      const failure = hooks.beforeRemove ? hooks.beforeRemove(wanted) : null;
      if (failure) throw new Error(failure);
      for (const key of wanted) delete session[key];
    },
  };

  const chrome = { storage: { session: storageSession } };
  const sandbox: Record<string, unknown> = { chrome, setTimeout, clearTimeout, URL, console };
  const sources = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js', 'sw/state.js']
    .map((file) => fs.readFileSync(path.join(extDir, file), 'utf8'))
    .join('\n');
  vm.runInNewContext(sources, sandbox, { filename: 'browser-ext-uid-generation-harness.js' });
  const api = sandbox as unknown as GenApi;

  const L = sandbox.BrowserExtLogic as GenLogic;
  return {
    api,
    L,
    uidRecord: (tabId: number): UidMapRecord | undefined =>
      clone(session[`pibot:uidmap:${tabId}`] as UidMapRecord | undefined),
    raw: (key: string): unknown => clone(session[key]),
    setRaw: (key: string, value: unknown): void => {
      session[key] = clone(value);
    },
  };
}

// 两页 DOM 顺序不同：同一个 uid 前缀 e1 在 A 页是「保存」，在 B 页是「删除」。
const rowsA: UidRow[] = [
  { uid: 'e1', role: 'button', name: '保存', locatorPath: 'form > button:nth-of-type(1)', frameId: 0 },
  { uid: 'e2', role: 'button', name: '取消', locatorPath: 'form > button:nth-of-type(2)', frameId: 0 },
];
const rowsB: UidRow[] = [
  { uid: 'e1', role: 'button', name: '删除', locatorPath: 'form > button:nth-of-type(1)', frameId: 0 },
  { uid: 'e2', role: 'button', name: '保存', locatorPath: 'form > button:nth-of-type(2)', frameId: 0 },
];

test('#842: 导航后第一次快照的世代比旧页大，旧 uid 必须 stale（同结构页也不许复用）', async () => {
  const h = createHarness();
  const first = await h.api.persistUidMap(7, 'https://a.example/', rowsA);
  assert.equal(first.plan.generation, 1, '全新标签页第一次快照从第 1 代起');
  assert.deepEqual(
    first.rows.map((row) => row.uid),
    ['e1g1', 'e2g1'],
  );
  assert.equal(h.raw('pibot:uidgen:7'), 1, '计数器随快照前进');

  const oldUid = 'e1g1';

  // 导航：删 uid 表、保留并推进计数器。
  assert.equal(await h.api.invalidateUidMapForNavigation(7), true);
  assert.equal(h.uidRecord(7), undefined, '导航后旧 uid 表清空');

  // 新页第一次快照：即使行指纹与旧页完全一致（最坏情况），也必须换世代。
  const second = await h.api.persistUidMap(7, 'https://b.example/', rowsA);

  // 核心断言放在最前面：导航前的 uid 绝不能解析成功（解析成功就会点到新页的同名元素）。
  const record = h.uidRecord(7)!;
  const verdict = h.L.classifyUidLookup(record, oldUid);
  assert.equal(verdict.ok, false, '导航前的 uid 绝不能解析成功（否则会点到新页的同名元素）');
  assert.equal(!verdict.ok && verdict.code, 'stale_generation', '必须报「上一版快照」，不能静默命中');
  assert.equal(second.plan.generation, 2, '导航后第一次快照从旧世代 + 1 起，不许回到第 1 代');
  assert.equal(second.plan.reused, false, '跨导航的快照绝不沿用旧世代');
  assert.deepEqual(
    second.rows.map((row) => row.uid),
    ['e1g2', 'e2g2'],
  );
  assert.equal(h.raw('pibot:uidgen:7'), 2, '世代计数器保留并推进到旧世代 + 1');
  assert.equal(h.L.classifyUidLookup(record, 'e1g2').ok, true, '新世代 uid 正常可用');
  assert.equal(h.L.classifyUidLookup(record, 'e9g2').ok === false, true, '不存在的 uid 仍报 stale_uid');
});

test('#842: 世代只增不减：同代复取沿用、变化 +1，连续三次导航后仍单调', async () => {
  const h = createHarness();
  const seen: number[] = [];
  const snap = async (url: string, rows: UidRow[]) => {
    const out = await h.api.persistUidMap(21, url, rows);
    seen.push(out.plan.generation);
    return out;
  };

  const first = await snap('https://a.example/', rowsA);
  assert.equal(first.plan.generation, 1);
  const same = await snap('https://a.example/', rowsA);
  assert.equal(same.plan.generation, 1, '页面没变（指纹一致）时沿用同代，uid 不白换');
  assert.equal(same.plan.reused, true);
  const changed = await snap('https://a.example/', rowsB);
  assert.equal(changed.plan.generation, 2, '页面变了才 +1');

  let last = changed.plan.generation;
  for (let round = 1; round <= 3; round += 1) {
    const before = h.uidRecord(21)!;
    const staleUid = `e1g${before.generation}`;
    assert.equal(typeof staleUid, 'string');
    assert.equal(await h.api.invalidateUidMapForNavigation(21), true);
    const after = await snap(`https://round-${round}.example/`, rowsB);
    assert.ok(after.plan.generation > last, `第 ${round} 次导航后世代必须前进（${after.plan.generation} > ${last}）`);
    last = after.plan.generation;
    const record = h.uidRecord(21)!;
    const verdict = h.L.classifyUidLookup(record, staleUid);
    assert.equal(!verdict.ok && verdict.code, 'stale_generation', `第 ${round} 次导航前的 uid 必须 stale`);
  }

  for (let i = 1; i < seen.length; i += 1) {
    assert.ok(seen[i]! >= seen[i - 1]!, `世代序列单调不回退（${seen.join(',')}）`);
  }
  assert.ok(new Set(seen).size >= 4, '至少经过 1/2/3/4 四个世代');
});

test('#842: 导航删表失败（旧记录还在）时，下一次快照也必须换世代', async () => {
  // 模拟「计数器已推进、但 uid 表没删掉」：最坏的中断时序。旧记录的世代 < 计数器，
  // planSnapshotGeneration 的 base = max(计数器, 旧记录) 会把它顶上去，绝不沿用旧世代。
  const h = createHarness();
  await h.api.persistUidMap(31, 'https://a.example/', rowsA); // g1
  h.setRaw('pibot:uidgen:31', 2); // 导航推进了计数器
  const next = await h.api.persistUidMap(31, 'https://b.example/', rowsA); // 旧记录还在且指纹一致
  assert.equal(next.plan.generation, 3, '旧记录世代 1 < 计数器 2：只能从 2 + 1 = 3 起');
  assert.equal(next.plan.reused, false);
  const verdict = h.L.classifyUidLookup(h.uidRecord(31), 'e1g1');
  assert.equal(!verdict.ok && verdict.code, 'stale_generation');
});

test('#842: 关标签页后 pibot:uidgen:* 与 uid 表一起删除（读回 undefined）', async () => {
  const h = createHarness();
  await h.api.persistUidMap(41, 'https://a.example/', rowsA);
  await h.api.invalidateUidMapForNavigation(41);
  await h.api.persistUidMap(41, 'https://b.example/', rowsB);
  assert.equal(h.raw('pibot:uidgen:41'), 2);
  assert.equal(await h.api.removeUidMapRecord(41), true);
  assert.equal(h.uidRecord(41), undefined, 'uid 表删除');
  assert.equal(h.raw('pibot:uidgen:41'), undefined, '世代计数器一并删除，不留垃圾');
  assert.equal(await h.api.readUidGenerationCounter(41), 0, '读回 0（键不存在）');
});

test('#842: 计数器是纯函数输入：planSnapshotGeneration 的第三种参数把世代顶到计数器之上', () => {
  const h = createHarness();
  const base = [
    { uid: 'e1', role: 'button', name: '保存', locatorPath: 'form > button' },
  ];
  const fp = h.L.planSnapshotGeneration(null, base).fingerprints;
  // 没有旧记录：直接消费计数器（导航预留的号）。
  assert.equal(h.L.planSnapshotGeneration(null, base, 4).generation, 4);
  // 旧记录世代 1、计数器 4：指纹一致也不许沿用。
  const bumped = h.L.planSnapshotGeneration({ generation: 1, fingerprints: fp }, base, 4);
  assert.equal(bumped.generation, 5);
  assert.equal(bumped.reused, false);
  // 旧记录世代 == 计数器：同代复取仍沿用（不倒退、也不白涨）。
  const reused = h.L.planSnapshotGeneration({ generation: 4, fingerprints: fp }, base, 4);
  assert.equal(reused.generation, 4);
  assert.equal(reused.reused, true);
  // 老调用（两个参数、没有计数器）语义不变：全新从 1 起、同代沿用、变了 +1。
  assert.equal(h.L.planSnapshotGeneration(null, base).generation, 1);
  assert.equal(h.L.planSnapshotGeneration({ generation: 2, fingerprints: fp }, base).generation, 2);
  assert.equal(
    h.L.planSnapshotGeneration({ generation: 2, fingerprints: fp }, [{ ...base[0], name: '另存为' }]).generation,
    3,
  );
});

// ---------------------------------------------------------------- 计数器写失败：不许照删 uid 表

// 归因（P1）：`invalidateUidMapForNavigation` 把 `setUidGenerationCounterUnlocked` 的返回值丢了，
// 计数器写失败（内部 catch 返回 false）照样删表 → 新页快照没有旧记录、计数器还是旧值，
// 又从第 1 代发号 e1g1，旧 uid 解析成功、点到新页元素（#842 复发）。
// 现有「删表失败」用例抓不到这条：它手动把计数器写成 2，覆盖的是另一条路径。
function createFailureHarness() {
  const fail = { uidgen: false, allSets: false, allRemoves: false };
  const h = createHarness({
    beforeSet: (payload) => {
      if (fail.allSets) return '测试注入：storage.session.set 失败';
      if (fail.uidgen && Object.keys(payload).some((key) => key.startsWith('pibot:uidgen:'))) {
        return '测试注入：世代计数器写入失败';
      }
      return null;
    },
    beforeRemove: () => (fail.allRemoves ? '测试注入：storage.session.remove 失败' : null),
  });
  return { h, fail };
}

test('#842(P1): 计数器写失败 → 不删 uid 表，旧 uid 立刻 stale，下一次快照世代仍前进', async () => {
  const { h, fail } = createFailureHarness();
  const first = await h.api.persistUidMap(7, 'https://a.example/', rowsA);
  assert.equal(first.plan.generation, 1);
  assert.equal(h.raw('pibot:uidgen:7'), 1);

  fail.uidgen = true; // 导航时计数器写不进去
  const ok = await h.api.invalidateUidMapForNavigation(7);
  assert.equal(ok, true, '降级写成功也算「旧 uid 已作废」');

  // 关键 1：计数器没写进去就绝不能删表（旧实现照删 → 新页从第 1 代重新发号，uid 字符串复用）。
  assert.equal(h.raw('pibot:uidgen:7'), 1, '计数器还是旧值（这次写失败了）');
  const record = h.uidRecord(7);
  assert.ok(record, '计数器写失败时 uid 表不许删（旧实现这里已经是 undefined）');
  assert.deepEqual(record.uids, {}, '降级后旧 uid 查不到（不会解析到新页元素）');
  assert.deepEqual(record.anchors, {}, '降级后没有重锚点（按名字也重锚不出来）');
  assert.equal(record.fingerprints, undefined, '指纹清掉：下一次快照不许沿用旧世代');
  const stale = h.L.classifyUidLookup(record, 'e1g1');
  assert.equal(stale.ok, false, '导航前的 uid 绝不许解析成功');
  assert.equal(stale.ok === false && stale.code, 'stale_uid');

  // 关键 2：下一次快照（新旧页面结构完全一致）也必须换世代，旧 uid 必然 stale。
  fail.uidgen = false;
  const second = await h.api.persistUidMap(7, 'https://b.example/', rowsA);
  assert.ok(
    second.plan.generation > first.plan.generation,
    `计数器没推进时，下一次快照也要靠「无指纹 → base+1」换世代（${second.plan.generation} vs ${first.plan.generation}）`,
  );
  assert.equal(second.plan.generation, 2);
  assert.equal(second.plan.reused, false, '同结构页面也不许沿用旧世代');
  const after = h.uidRecord(7)!;
  assert.equal(h.L.classifyUidLookup(after, 'e1g1').ok, false, '旧 uid 在新世代下也 stale');
  assert.equal(h.L.classifyUidLookup(after, 'e1g2').ok, true, '新世代 uid 正常可用');
});

test('#842(P1): 计数器与 uid 表都写不进去 → 返回 false（调用方要重试并如实回执，不许假称已作废）', async () => {
  const { h, fail } = createFailureHarness();
  await h.api.persistUidMap(8, 'https://a.example/', rowsA);

  fail.uidgen = true;
  fail.allSets = true;
  fail.allRemoves = true;
  const ok = await h.api.invalidateUidMapForNavigation(8);
  assert.equal(ok, false, '两次写都失败必须返回 false（导航据此重试 / 回执如实说没作废）');
  // 存储整个写不进去时什么都改不了：旧记录原样留着（这也是为什么调用方必须看返回值）。
  const record = h.uidRecord(8)!;
  assert.deepEqual(Object.keys(record.uids), ['e1g1', 'e2g1'], '写不进存储时旧记录只能原样留着');
});
