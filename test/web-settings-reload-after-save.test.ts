/**
 * #875 回归：手动保存后的重新加载要等即时保存队列清空。
 *
 * 复现时序（真实用户操作）：
 * 1. 在手动保存页（如运行限制）改一个值；
 * 2. 切到通用页把模型 A 改成 B —— 即时保存请求在途；
 * 3. 模型请求还没返回，就点悬浮条保存限制；
 * 4. 限制先保存成功，`handleSave` 里的 `await load()` 此时读到的服务端快照里模型仍是 A → 界面被刷回 A；
 * 5. 随后模型 B 的成功响应只更新 `savedValuesRef`，不再刷新界面。
 * 结果：服务端两项都保存了，界面却显示模型 A，且 `dirty=false`。
 *
 * 根因：`handleSave` 的重新加载与 `saveSetting` 的串行即时保存队列并行，load 用早于在途请求的服务端
 * 快照覆盖了界面。修复：重新加载前先等队列清空（`settleSaveQueueThenReload`），再 `load()`。
 *
 * 测试边界与 #874 一致：现有前端基座（`renderToStaticMarkup`）不跑 effect、不能驱动 React hook。
 * 因此这里用**真实纯函数**（`decideSettingSave` / `planSettingFailure` / `settleSaveQueueThenReload` /
 * `computeSettingsDirty`）驱动一个与 `useSettingsForm` 同构的队列 + 手动保存模拟，用可控的异步请求
 * 精确还原上面的完成顺序；再按源码接线断言 hook 确实接的是这套闸门。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

type Stored = number | boolean | string;

const queue = await importWeb<{
  decideSettingSave: (
    confirmed: Stored | undefined,
    intent: Stored | undefined,
    next: Stored,
  ) => { enqueue: boolean; intent: Stored | undefined };
  planSettingFailure: (
    confirmed: Stored | undefined,
    intent: Stored | undefined,
    stored: Stored,
    fallback: Stored,
  ) => { rollback: boolean; target: Stored; intent: Stored | undefined };
  settingValuesEqual: (a: Stored | undefined, b: Stored | undefined) => boolean;
  settleSaveQueueThenReload: (
    readChain: () => Promise<void>,
    reload: () => Promise<void>,
    maxRounds?: number,
  ) => Promise<void>;
}>('features/settings/modal/settingsSaveQueue');

const { computeSettingsDirty } = await importWeb<{
  computeSettingsDirty: (input: any) => { dirty: boolean; dirtyCount: number; dirtyTabs: Set<string> };
}>('features/settings/modal/settingsDirty');

const control = await importWeb<{
  displayValue: (spec: any, stored: unknown) => string | boolean;
  toStoredValue: (spec: any, draft: string | boolean) => Stored;
}>('features/settings/SettingControl');

interface HarnessSpec {
  key: string;
  type: 'boolean' | 'string' | 'int';
  default: Stored;
  group?: string;
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * 与 `useSettingsForm` 同构的模拟：`saveSetting`（串行即时保存 + 乐观更新 + 判重/回滚）+ `handleSave`
 * （手动 PUT → 闸门 → load）。所有判定走生产纯函数；React state / api 换成可控的同步容器。
 *
 * 关键还原点：
 * - `reload()` = `load()`：发出时（而不是返回后）就固定服务端快照，模拟 GET 早于在途 PUT 落盘；
 * - `saveSetting` 的请求在 `run` 里 `await` 一个 defer，由测试决定谁先完成；
 * - `handleSave` 先 `await` 手动 PUT，再 `settleSaveQueueThenReload(() => chain, reload)`，与生产一致。
 */
function createHarness(specs: HarnessSpec[], initial: Record<string, Stored>) {
  const specByKey = new Map(specs.map((spec) => [spec.key, spec]));
  const saved: Record<string, Stored> = { ...initial };
  let intent: Record<string, Stored | undefined> = {};
  const payloadValues: Record<string, Stored> = { ...initial };
  const drafts: Record<string, string | boolean> = Object.fromEntries(
    specs.map((spec) => [spec.key, control.displayValue(spec, initial[spec.key])]),
  );
  const server: Record<string, Stored> = { ...initial };
  let chain: Promise<void> = Promise.resolve();

  const settingReqs: Array<{
    key: string;
    stored: Stored;
    next: string | boolean;
    deferred: { promise: Promise<boolean>; resolve: (ok: boolean) => void };
  }> = [];
  const manualReqs: Array<{
    patch: Record<string, Stored>;
    deferred: { promise: Promise<boolean>; resolve: (ok: boolean) => void };
  }> = [];
  const loadSnapshots: Array<Record<string, Stored>> = [];

  async function reload() {
    // 请求发出时就读服务端快照：在途 PUT 还没落盘时读到的是旧值，这正是 #875 的 bug 来源。
    const snapshot = { ...server };
    await Promise.resolve();
    for (const spec of specs) {
      const value = snapshot[spec.key];
      payloadValues[spec.key] = value;
      drafts[spec.key] = control.displayValue(spec, value);
      saved[spec.key] = value;
    }
    intent = {};
    loadSnapshots.push(snapshot);
  }

  return {
    saved,
    payloadValues,
    drafts,
    server,
    loadSnapshots,
    setDraft(key: string, next: string | boolean) {
      drafts[key] = next;
    },
    saveSetting(key: string, next: string | boolean) {
      const spec = specByKey.get(key);
      if (!spec) throw new Error(`未知 key：${key}`);
      const stored = control.toStoredValue(spec, next);
      const decision = queue.decideSettingSave(saved[key], intent[key], stored);
      if (!decision.enqueue) {
        drafts[key] = next;
        return;
      }
      intent[key] = decision.intent;
      drafts[key] = next;
      payloadValues[key] = stored;
      const deferred = makeDeferred<boolean>();
      settingReqs.push({ key, stored, next, deferred });
      const run = async () => {
        const ok = await deferred.promise;
        if (ok) {
          server[key] = stored;
          saved[key] = stored;
          return;
        }
        const plan = queue.planSettingFailure(saved[key], intent[key], stored, spec.default);
        if (plan.rollback) {
          intent[key] = plan.intent;
          if (drafts[key] === next) drafts[key] = control.displayValue(spec, plan.target);
          if (queue.settingValuesEqual(payloadValues[key], stored)) payloadValues[key] = plan.target;
        }
      };
      chain = chain.then(run, run);
    },
    /** 让下一个即时保存请求完成（成功 / 失败）。 */
    resolveSetting(ok: boolean) {
      const req = settingReqs.shift();
      if (!req) throw new Error('没有在途的即时保存请求');
      req.deferred.resolve(ok);
    },
    /** 让手动保存的 PUT 完成（成功 / 失败）。 */
    resolveManual(ok: boolean) {
      const req = manualReqs.shift();
      if (!req) throw new Error('没有在途的手动保存请求');
      req.deferred.resolve(ok);
    },
    /** 与 `handleSave` 同构：手动 PUT → 等队列 → load。 */
    handleSave() {
      const patch: Record<string, Stored> = {};
      for (const spec of specs) {
        const stored = control.toStoredValue(spec, drafts[spec.key]);
        if (!queue.settingValuesEqual(stored, payloadValues[spec.key])) patch[spec.key] = stored;
      }
      const deferred = makeDeferred<boolean>();
      manualReqs.push({ patch, deferred });
      return (async () => {
        const ok = await deferred.promise;
        if (ok) {
          for (const [key, value] of Object.entries(patch)) {
            server[key] = value;
            saved[key] = value;
            payloadValues[key] = value;
          }
        }
        await queue.settleSaveQueueThenReload(() => chain, reload);
      })();
    },
    dirty(): boolean {
      return computeSettingsDirty({
        payload: {
          schema: specs.map((spec) => ({
            key: spec.key,
            group: spec.group ?? 'general',
            label: spec.key,
            type: spec.type,
            default: spec.default,
            overridable: false,
          })),
          values: { ...payloadValues },
          sources: {},
          modelCompaction: {},
        },
        drafts: { ...drafts },
        overrideModels: [],
        overrideDrafts: {},
        pluginsPayload: null,
        codemodeScope: 'off',
      }).dirty;
    },
  };
}

const SPECS: HarnessSpec[] = [
  { key: 'model.default', type: 'string', default: 'A' },
  { key: 'compaction.maxOutputTokens', type: 'int', default: 100000 },
];

test('#875：切模型 B 在途 + 保存限制，最终界面 / payload / saved / 服务端一致，且不脏', async () => {
  const h = createHarness(SPECS, { 'model.default': 'A', 'compaction.maxOutputTokens': 100000 });

  // 1. 运行限制页改值（手动保存的草稿）。
  h.setDraft('compaction.maxOutputTokens', '200000');
  // 2. 通用页把模型 A 改成 B —— 即时保存请求在途。
  h.saveSetting('model.default', 'B');
  // 3. 模型请求没返回就点悬浮条保存限制。
  const saving = h.handleSave();

  // 4. 限制先保存成功。此刻模型 B 仍在途，闸门必须还在等队列，不能提前 load（否则读到旧模型 A）。
  h.resolveManual(true);
  await flush();
  assert.equal(h.loadSnapshots.length, 0, '模型请求在途时不应提前 load');

  // 5. 模型 B 随后成功。
  h.resolveSetting(true);
  await saving;

  // 最终一致：模型 B + 新限制。
  assert.equal(h.server['model.default'], 'B', '服务端模型是 B');
  assert.equal(h.server['compaction.maxOutputTokens'], 200000, '服务端限制是新值');
  assert.equal(h.drafts['model.default'], 'B', '界面模型显示 B（不被旧快照刷回 A）');
  assert.equal(h.drafts['compaction.maxOutputTokens'], '200000', '界面限制显示新值');
  assert.equal(h.payloadValues['model.default'], 'B', 'payload.values 模型是 B');
  assert.equal(h.payloadValues['compaction.maxOutputTokens'], 200000, 'payload.values 限制是新值');
  assert.equal(h.saved['model.default'], 'B', 'savedValuesRef 模型是 B');
  assert.equal(h.saved['compaction.maxOutputTokens'], 200000, 'savedValuesRef 限制是新值');
  assert.equal(h.dirty(), false, '两项都落盘后不脏，不出现未保存条');

  // 最后一次重新加载读到的服务端快照必须同时含两项新值：这才是「等队列后再 load」的证据。
  const last = h.loadSnapshots[h.loadSnapshots.length - 1];
  assert.equal(last['model.default'], 'B', '重新加载必须读到模型 B，而不是旧值 A');
  assert.equal(last['compaction.maxOutputTokens'], 200000, '重新加载必须读到新限制');
});

test('闸门：在途请求落盘前不 reload', async () => {
  const value = { v: 'A' };
  let chain: Promise<void> = Promise.resolve();
  let resolveReq!: () => void;
  const req = new Promise<void>((resolve) => {
    resolveReq = resolve;
  });
  chain = chain.then(async () => {
    await req;
    value.v = 'B';
  });

  let reloads = 0;
  let saw = '';
  const done = queue.settleSaveQueueThenReload(
    () => chain,
    async () => {
      reloads += 1;
      saw = value.v;
    },
  );

  await Promise.resolve();
  assert.equal(reloads, 0, '请求未落盘前不应 reload');
  resolveReq();
  await done;
  assert.equal(reloads, 1, '队列稳定后 reload 一次');
  assert.equal(saw, 'B', 'reload 读到的是落盘后的新值');
});

test('闸门：队列稳定时只 reload 一次', async () => {
  const stable = Promise.resolve();
  let reloads = 0;
  await queue.settleSaveQueueThenReload(
    () => stable,
    async () => {
      reloads += 1;
    },
  );
  assert.equal(reloads, 1, '没有在途请求时只 load 一次');
});

test('闸门：load 期间又入队新请求，会再等一轮并重读到最新', async () => {
  const value = { v: 'A' };
  let chain: Promise<void> = Promise.resolve();
  const loads: string[] = [];
  let enqueuedOnce = false;

  const reload = async () => {
    loads.push(value.v);
    if (enqueuedOnce) return;
    enqueuedOnce = true;
    // 模拟用户在 load 期间又点开关：往链上追加一个请求，并立即让它落盘。
    const prev = chain;
    chain = prev.then(async () => {
      value.v = 'C';
    });
  };

  await queue.settleSaveQueueThenReload(() => chain, reload);
  assert.ok(loads.length >= 2, 'load 期间有新请求时要再读一轮');
  assert.equal(loads[loads.length - 1], 'C', '最后一轮读到新请求落盘后的值');
});

test('闸门：持续入队时最多 reload maxRounds+1 次后停下（不死循环）', async () => {
  let chain: Promise<void> = Promise.resolve();
  let reloads = 0;
  await queue.settleSaveQueueThenReload(
    () => chain,
    async () => {
      reloads += 1;
      // 每次 reload 都追加一个空请求，制造「链永远在变」的极端场景。
      const prev = chain;
      chain = prev.then(async () => {});
    },
    3,
  );
  assert.equal(reloads, 4, '3 轮各一次 + 兜底一次，且能返回');
});

test('接线：handleSave 在 load 前调用 settleSaveQueueThenReload 等待即时保存队列', () => {
  const src = readWebSource('features/settings/modal/useSettingsForm.ts');
  assert.match(src, /settleSaveQueueThenReload\(/, 'handleSave 要接队列闸门');
  assert.match(src, /\(\) => saveChainRef\.current/, '闸门要读即时保存串行链');
  // 不再保留「保存后直接 await load()」的旧写法。
  assert.doesNotMatch(
    src,
    /Object\.keys\(modelPatch\)\.length > 0\) await load\(\)/,
    '不能保存后不等队列就直接 load',
  );
});
